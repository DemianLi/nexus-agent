//! 子行程：怎麼起、控制通道怎麼讀寫、stderr 怎麼轉送、怎麼收。

use super::memory::{HEAP_LINE_PREFIX, HEAP_MARKER, HEAP_TAIL};
use crate::protocol::{frame, take_frame_within, DecodeError, MAX_FRAME};
use crate::sys::{errno, pollfd};
use std::ffi::{CStr, CString, OsString};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

/// `receive` 與 stderr 轉送一次最多讀這麼多：對方一直寫也會交回迴圈，計時器、訊號與別的通道照樣輪得到。
pub const READ_BUDGET: usize = 64 * 1024;

fn set_nonblocking(fd: &OwnedFd) {
    // SAFETY: `F_GETFL`、`F_SETFL` 只收整數；`fd` 是借來的 `OwnedFd`，呼叫期間開著。
    unsafe {
        let flags = libc::fcntl(fd.as_raw_fd(), libc::F_GETFL);
        libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK);
    }
}

/// 起一個子行程：stdin、stdout 是給監督行程的 pipe（這一側非阻塞）。`tap_stderr` 時 stderr 也接到監督行程（[`StderrTap`]），
/// 否則照監督行程的。
///
/// 子行程在 exec 之前：清空訊號遮罩（監督行程擋著的訊號改由 signalfd 收，不能傳下去）、自成一個行程群組（之後殺整個群組）、
/// 設 `PR_SET_PDEATHSIG` 為 SIGKILL（監督行程死了它跟著死），設好之後再核一次父行程還是監督行程（fork 之後、prctl 之前監督行程若已經死了，PDEATHSIG 不會再觸發）。
pub fn spawn(
    program: &OsString,
    args: &[OsString],
    tap_stderr: bool,
) -> std::io::Result<(libc::pid_t, Chan, Option<StderrTap>)> {
    spawn_with(program, args, tap_stderr, false, &Confine::default())
}

/// 對話行程多加的限制：自己的暫存目錄（設成 `TMPDIR`）、exec 之前套用的 Landlock 規則（`crate::landlock::write_ruleset` 建好的 fd），
/// 與要調高的 `oom_score_adj` 檔（[`OOM_SCORE_ADJ_PATH`]，測試建置可換）。
#[derive(Default)]
pub struct Confine<'a> {
    pub tmpdir: Option<&'a std::path::Path>,
    pub ruleset: Option<std::os::fd::RawFd>,
    pub oom_score_adj: Option<&'a CStr>,
}

/// 對話行程（葉子）與宿主起的 stdio MCP server exec 之前把自己的 `oom_score_adj` 調到這個值：記憶體不夠時核心先挑它們，不挑監督行程、宿主、前台與組合行程。
/// 核心的分數約是「RSS 佔可用記憶體的千分比加 `oom_score_adj`」，加 800 之後，沒調過的行程要佔掉八成以上的記憶體才排得到調過的前面。
/// 調過的（葉子、stdio server 與它們的子行程）之間仍照 RSS 比，吃最多的先死。
pub const KILL_FIRST_OOM_SCORE_ADJ: i32 = 800;
/// [`KILL_FIRST_OOM_SCORE_ADJ`] 寫進檔的樣子：`pre_exec` 裡不配置記憶體，不能當場轉字串。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const KILL_FIRST_OOM_SCORE_ADJ_BYTES: &[u8] = b"800";
pub const OOM_SCORE_ADJ_PATH: &CStr = c"/proc/self/oom_score_adj";

/// 調高 `oom_score_adj` 寫的檔。測試建置可用 `NEXUS_SPAWNER_TEST_OOM_SCORE_ADJ_PATH` 換成寫不進去的路徑。
#[cfg(feature = "test-hooks")]
pub fn oom_score_adj_path() -> CString {
    std::env::var_os("NEXUS_SPAWNER_TEST_OOM_SCORE_ADJ_PATH")
        .and_then(|path| CString::new(std::os::unix::ffi::OsStringExt::into_vec(path)).ok())
        .unwrap_or_else(|| OOM_SCORE_ADJ_PATH.to_owned())
}

#[cfg(not(feature = "test-hooks"))]
pub fn oom_score_adj_path() -> CString {
    OOM_SCORE_ADJ_PATH.to_owned()
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_oom_score_adj(bytes: &[u8]) -> Option<i32> {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let (negative, digits) = match bytes.split_first() {
        Some((b'-', rest)) => (true, rest),
        _ => (false, bytes),
    };
    if digits.is_empty() || digits.len() > 4 {
        return None;
    }
    let mut value = 0i32;
    for &b in digits {
        if !b.is_ascii_digit() {
            return None;
        }
        value = value * 10 + i32::from(b - b'0');
    }
    Some(if negative { -value } else { value })
}

/// 把自己的 `oom_score_adj` 調到 [`KILL_FIRST_OOM_SCORE_ADJ`]；繼承的值已經到了就不寫。寫不進去什麼都不做，要講的人另用 [`probe_oom_score_adj`]。
///
/// # Safety
///
/// 在 fork 之後、exec 之前呼叫：只做系統呼叫、讀進堆疊上的緩衝區，不配置記憶體。
#[cfg(target_os = "linux")]
pub unsafe fn raise_oom_score_adj(path: &CStr) {
    let fd = libc::open(path.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
    if fd < 0 {
        return;
    }
    let mut buf = [0u8; 16];
    let n = libc::pread(fd, buf.as_mut_ptr().cast(), buf.len(), 0);
    let inherited = usize::try_from(n)
        .ok()
        .and_then(|n| parse_oom_score_adj(&buf[..n]));
    if !inherited.is_some_and(|value| value >= KILL_FIRST_OOM_SCORE_ADJ) {
        libc::pwrite(
            fd,
            KILL_FIRST_OOM_SCORE_ADJ_BYTES.as_ptr().cast(),
            KILL_FIRST_OOM_SCORE_ADJ_BYTES.len(),
            0,
        );
    }
    libc::close(fd);
}

/// `path` 開不開得了寫；開不了回 errno。
#[cfg(target_os = "linux")]
pub fn probe_oom_score_adj(path: &CStr) -> Result<(), i32> {
    // SAFETY: `path` 是 `CStr`，以 NUL 結尾，`open` 只讀它。
    let fd = unsafe { libc::open(path.as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(0));
    }
    // SAFETY: `fd` 是上面剛開成功的，只有這裡持有，關了就不再用。
    unsafe { libc::close(fd) };
    Ok(())
}

/// 同 [`spawn`]，stderr 接到監督行程，另照 `confine` 加限制。給對話行程用。
pub fn spawn_confined(
    program: &OsString,
    args: &[OsString],
    confine: &Confine<'_>,
) -> std::io::Result<(libc::pid_t, Chan, Option<StderrTap>)> {
    spawn_with(program, args, true, false, confine)
}

/// 同 [`spawn`]，但子行程自成一個 session（兼一組，pgid＝sid＝pid）而不只是一組：它底下不論再分成幾組都還在這個 session 裡，
/// 結束時 [`super::sweep`] 才找得到。給宿主用。
pub fn spawn_in_session(
    program: &OsString,
    args: &[OsString],
) -> std::io::Result<(libc::pid_t, Chan, Option<StderrTap>)> {
    spawn_with(program, args, false, true, &Confine::default())
}

fn spawn_with(
    program: &OsString,
    args: &[OsString],
    tap_stderr: bool,
    session: bool,
    confine: &Confine<'_>,
) -> std::io::Result<(libc::pid_t, Chan, Option<StderrTap>)> {
    let parent = std::process::id() as libc::pid_t;
    let ruleset = confine.ruleset;
    let oom_score_adj = confine.oom_score_adj.map(CStr::to_owned);
    let mut cmd = Command::new(program);
    cmd.args(args).stdin(Stdio::piped()).stdout(Stdio::piped());
    if let Some(tmpdir) = confine.tmpdir {
        cmd.env(
            super::SERVE_TMPDIR_ENV,
            std::env::var_os("TMPDIR").unwrap_or_default(),
        );
        cmd.env("TMPDIR", tmpdir);
    }
    cmd.stderr(if tap_stderr {
        Stdio::piped()
    } else {
        Stdio::inherit()
    });
    // SAFETY: 這個閉包在 fork 之後的子行程裡跑，只做系統呼叫，不配置記憶體、不拿鎖：`oom_score_adj` 的字串與 `ruleset` 的 fd 在 fork 之前就備好，`raise_oom_score_adj` 要求的呼叫位置也正是這裡。`sigset_t` 全零合法。
    unsafe {
        cmd.pre_exec(move || {
            let mut set: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut set);
            if libc::sigprocmask(libc::SIG_SETMASK, &set, std::ptr::null_mut()) != 0
                || (if session {
                    libc::setsid() < 0
                } else {
                    libc::setpgid(0, 0) != 0
                })
            {
                return Err(std::io::Error::last_os_error());
            }
            #[cfg(target_os = "linux")]
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::getppid() != parent {
                return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
            }
            #[cfg(target_os = "linux")]
            if let Some(path) = &oom_score_adj {
                raise_oom_score_adj(path);
            }
            #[cfg(not(target_os = "linux"))]
            let _ = &oom_score_adj;
            #[cfg(target_os = "linux")]
            if let Some(ruleset) = ruleset {
                crate::landlock::enforce(ruleset).map_err(std::io::Error::from_raw_os_error)?;
            }
            #[cfg(not(target_os = "linux"))]
            let _ = ruleset;
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    let pid = child.id() as libc::pid_t;
    let stdin = child.stdin.take().map(OwnedFd::from);
    let stdout = child.stdout.take().map(OwnedFd::from);
    let stderr = child.stderr.take().map(OwnedFd::from);
    for fd in [&stdin, &stdout, &stderr].into_iter().flatten() {
        set_nonblocking(fd);
    }
    let chan = Chan {
        write: stdin,
        read: stdout,
        inbox: Vec::new(),
        outbox: Vec::new(),
        finishing: false,
        max_frame: MAX_FRAME,
    };
    Ok((pid, chan, stderr.map(StderrTap::new)))
}

/// 送訊號給整個行程群組（群組號就是 leader 的 pid）。錯一律不理（例如群組已空的 ESRCH）。
pub fn signal_group(pid: libc::pid_t, signal: libc::c_int) {
    // SAFETY: `kill` 只收整數。leader 收屍之前它的 pid 不會被別人拿去用，見 `reap`。
    unsafe { libc::kill(-pid, signal) };
}

/// 收掉所有已經結束的子行程，每一個叫一次 `on_exit(pid, status)`。
///
/// 先用 `WNOWAIT` 看是誰結束，叫 `before_reap(pid)` 之後才真的收：leader 還是 zombie 時，它的 pid（也是它的群組號）不會被重用，
/// 這時對群組送的 SIGKILL 不會打到別人。
pub fn reap(
    mut before_reap: impl FnMut(libc::pid_t),
    mut on_exit: impl FnMut(libc::pid_t, libc::c_int),
) {
    loop {
        // SAFETY: `siginfo_t` 是純資料，全零合法；`waitid` 成功才讀 `si_pid()`，WNOHANG 下沒有結束的子行程時它留在 0。
        let pid = unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            if libc::waitid(
                libc::P_ALL,
                0,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            ) != 0
            {
                return;
            }
            info.si_pid()
        };
        if pid == 0 {
            return;
        }
        before_reap(pid);
        let mut status = 0;
        // SAFETY: `status` 是這個 frame 上可寫的 `c_int`；`pid` 剛由 WNOWAIT 看到已結束、還沒收屍，不會被重用。
        if unsafe { libc::waitpid(pid, &mut status, 0) } == pid {
            on_exit(pid, status);
        }
    }
}

/// 一條控制通道：寫子行程的 stdin、讀它的 stdout，兩邊都非阻塞。關掉的那一邊換成 `None`，不再放進 poll。
pub struct Chan {
    write: Option<OwnedFd>,
    read: Option<OwnedFd>,
    inbox: Vec<u8>,
    outbox: Vec<u8>,
    /// 排著的寫完就關寫端。
    finishing: bool,
    /// 一框最長多少；`inbox` 最多放 [`INBOX_FRAMES`] 個這麼長的框。
    max_frame: usize,
}

/// 每條通道還沒切成框的位元組，最多幾個框長。
pub const INBOX_FRAMES: usize = 2;

impl Chan {
    /// 用現成的 fd 建一條通道（兩邊設成非阻塞），一框最長 `max_frame`。同一個 socket 兩個方向都用的，傳兩個 dup 出來的 fd。
    pub fn from_fds(read: OwnedFd, write: OwnedFd, max_frame: usize) -> Chan {
        set_nonblocking(&read);
        set_nonblocking(&write);
        Chan {
            write: Some(write),
            read: Some(read),
            inbox: Vec::new(),
            outbox: Vec::new(),
            finishing: false,
            max_frame,
        }
    }

    /// 讀端讀到 EOF 或讀錯了。
    pub fn read_closed(&self) -> bool {
        self.read.is_none()
    }

    /// 排著還沒寫出去的位元組數。
    pub fn queued(&self) -> usize {
        self.outbox.len()
    }

    /// 寫端關了（對方不收，或叫過 `close_write`）。
    pub fn write_closed(&self) -> bool {
        self.write.is_none()
    }

    /// 要 poll 的 fd：讀端還開著就要 `POLLIN`；寫端只在還有沒寫完的才要 `POLLOUT`。
    pub fn poll_fds(&self) -> (Option<libc::c_int>, Option<libc::c_int>) {
        let read = self.read.as_ref().map(AsRawFd::as_raw_fd);
        let write = self
            .write
            .as_ref()
            .filter(|_| !self.outbox.is_empty())
            .map(AsRawFd::as_raw_fd);
        (read, write)
    }

    /// 排一框，能寫多少寫多少。寫端關了就丟掉。
    pub fn send(&mut self, payload: &[u8]) {
        if self.write.is_none() {
            return;
        }
        self.outbox.extend_from_slice(&frame(payload));
        self.flush();
    }

    /// 把排著的寫出去，寫到 EAGAIN 為止；寫完了而且叫過 `finish` 就關寫端。對方不收了（EPIPE 之類）就關掉寫端、丟掉排著的。
    pub fn flush(&mut self) {
        let Some(fd) = self.write.as_ref().map(AsRawFd::as_raw_fd) else {
            return;
        };
        while !self.outbox.is_empty() {
            // SAFETY: 指標與長度出自同一個 `outbox`，`write` 只讀它；`fd` 由 `self.write` 持有。
            let n = unsafe { libc::write(fd, self.outbox.as_ptr().cast(), self.outbox.len()) };
            if n > 0 {
                self.outbox.drain(..n as usize);
                continue;
            }
            if n < 0 && errno() == libc::EINTR {
                continue;
            }
            if n < 0 && errno() == libc::EAGAIN {
                return;
            }
            self.close_write();
            return;
        }
        if self.finishing {
            self.close_write();
        }
    }

    /// 一直寫到排著的全部寫出去，最多等到 `deadline`；寫完回 `true`。只給「這一框必須在下一步之前進 pipe」的地方用，會擋住整個事件迴圈。
    pub fn flush_until(&mut self, deadline: Instant) -> bool {
        loop {
            self.flush();
            let Some(fd) = self.write.as_ref().map(AsRawFd::as_raw_fd) else {
                return false;
            };
            if self.outbox.is_empty() {
                return true;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            let mut pfd = pollfd(fd, libc::POLLOUT);
            let ms = libc::c_int::try_from(left.as_millis().max(1)).unwrap_or(libc::c_int::MAX);
            // SAFETY: `pfd` 是這個 frame 上的一個 `pollfd`，個數是 1。
            unsafe { libc::poll(&mut pfd, 1, ms) };
        }
    }

    /// 排著的寫完再關寫端：對方先讀完已經送出的框，再讀到 EOF。
    pub fn finish(&mut self) {
        self.finishing = true;
        self.flush();
    }

    /// 當場關寫端（對方的 stdin 讀到 EOF），排著沒寫完的一併丟掉。
    pub fn close_write(&mut self) {
        self.write = None;
        self.outbox.clear();
    }

    /// 讀到 EAGAIN 或讀滿 `READ_BUDGET` 為止，邊讀邊切出完整的框；沒讀完的留給下一次 poll。讀到 EOF 或讀錯就關讀端，已經讀到的照樣切。
    /// 框太大回錯（之後的位元組都對不上了），讀端也關掉；長度欄位一到就判，不等內容。
    pub fn receive(&mut self) -> Result<Vec<Vec<u8>>, DecodeError> {
        match self.receive_up_to(READ_BUDGET) {
            (frames, None) => Ok(frames),
            (_, Some(err)) => Err(err),
        }
    }

    /// 一直讀到 EAGAIN（或 EOF）為止：要確定「到這一刻為止對方送出的都讀進來了」時用。跟 [`Chan::receive`] 不同，出錯時連同錯誤
    /// 一起回出錯之前已經切出來的框：它們是對方在壞掉的那一框之前好好送出的，呼叫的一方可以先套用。
    pub fn receive_all(&mut self) -> (Vec<Vec<u8>>, Option<DecodeError>) {
        self.receive_up_to(usize::MAX)
    }

    fn receive_up_to(&mut self, mut budget: usize) -> (Vec<Vec<u8>>, Option<DecodeError>) {
        let mut frames = Vec::new();
        let cap = INBOX_FRAMES.saturating_mul(self.max_frame.saturating_add(4));
        loop {
            loop {
                match take_frame_within(&mut self.inbox, self.max_frame) {
                    Ok(Some(payload)) => frames.push(payload),
                    Ok(None) => break,
                    Err(err) => {
                        self.close_read();
                        self.inbox.clear();
                        return (frames, Some(err));
                    }
                }
            }
            let Some(fd) = self.read.as_ref().map(AsRawFd::as_raw_fd) else {
                return (frames, None);
            };
            // 切完之後 inbox 不到一框（< cap 的一半），room 是 0 只會是 budget 用完。
            let room = cap.saturating_sub(self.inbox.len()).min(4096).min(budget);
            if room == 0 {
                return (frames, None);
            }
            let mut buf = [0u8; 4096];
            // SAFETY: `room` 不超過 4096，就是 `buf` 的大小；`fd` 由 `self.read` 持有。
            let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), room) };
            if n > 0 {
                let n = n as usize;
                self.inbox.extend_from_slice(&buf[..n]);
                budget = budget.saturating_sub(n);
                continue;
            }
            if n < 0 && errno() == libc::EINTR {
                continue;
            }
            if n < 0 && errno() == libc::EAGAIN {
                return (frames, None);
            }
            self.close_read();
        }
    }

    /// 只關 fd：EOF 之前讀到的還留在 inbox 裡切框。
    fn close_read(&mut self) {
        self.read = None;
    }
}

/// 子行程的 stderr：讀到的原樣寫到監督行程自己的 stderr，順便逐行找 V8 的 heap 訊息（一行跨兩次讀也找得到）。
pub struct StderrTap {
    read: Option<OwnedFd>,
    /// 還沒讀到換行的這一行，最多留 [`LINE_CAP`] 個位元組；超過的那一行不可能是 heap 訊息。
    line: Vec<u8>,
    line_overflow: bool,
    /// 到目前為止讀到的位元組數。
    total: u64,
    /// 最後一則 heap 訊息那一行結尾時的 `total`。
    heap_line_end: Option<u64>,
}

/// heap 訊息一行最長約 104 位元組（`Ineffective mark-compacts …` 那種）；512 留了餘量。
const LINE_CAP: usize = 512;

impl StderrTap {
    pub fn new(read: OwnedFd) -> StderrTap {
        StderrTap {
            read: Some(read),
            line: Vec::new(),
            line_overflow: false,
            total: 0,
            heap_line_end: None,
        }
    }

    pub fn poll_fd(&self) -> Option<libc::c_int> {
        self.read.as_ref().map(AsRawFd::as_raw_fd)
    }

    /// 最後一則以 [`HEAP_LINE_PREFIX`] 開頭、含 [`HEAP_MARKER`]、不超過 [`LINE_CAP`] 的行，結尾是否落在 stderr 最後 [`HEAP_TAIL`]
    /// 位元組內。還沒換行的那一行會被當成結束：只在讀完之後（收屍時）呼叫。
    pub fn heap_message_near_end(&mut self) -> bool {
        self.end_line();
        self.heap_line_end
            .is_some_and(|end| self.total - end <= HEAP_TAIL)
    }

    /// 讀到 EAGAIN 或讀滿 `budget` 為止，轉出去；讀到 EOF 或讀錯就關掉。
    pub fn pump(&mut self, budget: usize) {
        let Some(fd) = self.read.as_ref().map(AsRawFd::as_raw_fd) else {
            return;
        };
        let mut buf = [0u8; 4096];
        let mut left = budget;
        while left > 0 {
            // SAFETY: 指標與長度出自本地的 `buf`；`fd` 由 `self.read` 持有。
            let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n > 0 {
                let chunk = &buf[..n as usize];
                write_stderr(chunk);
                self.scan(chunk);
                left = left.saturating_sub(chunk.len());
                continue;
            }
            if n < 0 && errno() == libc::EINTR {
                continue;
            }
            if n < 0 && errno() == libc::EAGAIN {
                return;
            }
            self.read = None;
            return;
        }
    }

    fn scan(&mut self, mut chunk: &[u8]) {
        while !chunk.is_empty() {
            let (part, newline) = match chunk.iter().position(|&b| b == b'\n') {
                Some(i) => (&chunk[..i], true),
                None => (chunk, false),
            };
            let room = LINE_CAP - self.line.len();
            self.line.extend_from_slice(&part[..part.len().min(room)]);
            self.line_overflow |= part.len() > room;
            self.total += part.len() as u64;
            chunk = &chunk[part.len()..];
            if newline {
                self.end_line();
                self.total += 1;
                chunk = &chunk[1..];
            }
        }
    }

    fn end_line(&mut self) {
        let line = std::mem::take(&mut self.line);
        if !std::mem::take(&mut self.line_overflow)
            && line.starts_with(HEAP_LINE_PREFIX)
            && line
                .windows(HEAP_MARKER.len())
                .any(|window| window == HEAP_MARKER)
        {
            self.heap_line_end = Some(self.total);
        }
    }
}

/// 寫不出去而丟掉的位元組，還沒報過的。
static DROPPED: AtomicU64 = AtomicU64::new(0);

/// 寫到監督行程自己的 fd 2。fd 2 是阻塞的而讀者不讀時，整個監督行程停在這裡。寫不出去（fd 2 非阻塞而滿了、或壞了）就丟掉剩下的、
/// 記下丟了多少，等下一次寫得出去時先講一句。
pub(super) fn write_stderr(bytes: &[u8]) {
    let dropped = DROPPED.load(Ordering::Relaxed);
    if dropped > 0 {
        let note = format!("[nexus-supervisor] stderr 寫不出去，丟掉了 {dropped} 位元組\n");
        if write_all(2, note.as_bytes()).is_ok() {
            DROPPED.fetch_sub(dropped, Ordering::Relaxed);
        }
    }
    if let Err(left) = write_all(2, bytes) {
        DROPPED.fetch_add(left as u64, Ordering::Relaxed);
    }
}

/// 寫完回 `Ok`；EINTR 以外的錯（含 EAGAIN）停下，回還沒寫出去的位元組數。
fn write_all(fd: libc::c_int, mut bytes: &[u8]) -> Result<(), usize> {
    while !bytes.is_empty() {
        // SAFETY: 指標與長度出自同一個借著的切片，`write` 只讀它。
        let n = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        if n > 0 {
            bytes = &bytes[n as usize..];
        } else if !(n < 0 && errno() == libc::EINTR) {
            return Err(bytes.len());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::os::fd::FromRawFd;

    #[test]
    fn the_written_bytes_are_the_constant() {
        assert_eq!(
            KILL_FIRST_OOM_SCORE_ADJ_BYTES,
            KILL_FIRST_OOM_SCORE_ADJ.to_string().as_bytes(),
            "改常數要連同寫進檔的位元組一起改"
        );
    }

    #[test]
    fn oom_score_adj_parses_what_proc_gives() {
        assert_eq!(parse_oom_score_adj(b"0\n"), Some(0));
        assert_eq!(parse_oom_score_adj(b"900\n"), Some(900));
        assert_eq!(parse_oom_score_adj(b"-1000\n"), Some(-1000));
        assert_eq!(parse_oom_score_adj(b"1000"), Some(1000));
        assert_eq!(parse_oom_score_adj(b""), None);
        assert_eq!(parse_oom_score_adj(b"-\n"), None);
        assert_eq!(parse_oom_score_adj(b"8x0\n"), None);
        assert_eq!(parse_oom_score_adj(b"99999\n"), None);
    }

    #[test]
    fn finish_writes_what_is_queued_before_eof() {
        let mut fds = [0; 2];
        // SAFETY: `fds` 正好是 `pipe` 要寫的兩個 `c_int`。
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        // SAFETY: 兩個 fd 都是 `pipe` 剛開的，沒有別人持有，各交給一個 `OwnedFd`。
        let (read, write) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
        set_nonblocking(&write);
        let mut chan = Chan {
            write: Some(write),
            read: None,
            inbox: Vec::new(),
            outbox: Vec::new(),
            finishing: false,
            max_frame: MAX_FRAME,
        };
        let big = vec![7u8; 256 * 1024];
        chan.send(&big);
        chan.finish();
        assert!(chan.write.is_some(), "pipe 滿了，排著的還沒寫完就關了");

        let mut reader = std::fs::File::from(read);
        let mut got = Vec::new();
        let mut buf = [0u8; 65536];
        loop {
            chan.flush();
            let n = reader.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            got.extend_from_slice(&buf[..n]);
        }
        assert_eq!(got, frame(&big));
        assert!(chan.write.is_none());
    }

    #[test]
    fn stderr_tap_finds_the_heap_line_split_across_reads() {
        let (r, _w) = pipe();
        let mut tap = StderrTap::new(r);
        tap.scan(b"<--- Last few GCs --->\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript he");
        tap.scan(b"ap out of memory\n----- Native stack trace -----\n");
        assert!(tap.heap_message_near_end());

        // 一個位元組一個位元組來，最後一行沒換行也算。
        let (r, _w) = pipe();
        let mut tap = StderrTap::new(r);
        for byte in
            b"FATAL ERROR: CALL_AND_RETRY_LAST Allocation failed - JavaScript heap out of memory"
        {
            tap.scan(&[*byte]);
        }
        assert!(tap.heap_message_near_end());
    }

    #[test]
    fn heap_words_in_the_middle_of_a_line_or_long_ago_do_not_count() {
        // 工具輸出被轉印出來，那句話夾在行中間。
        let (r, _w) = pipe();
        let mut tap = StderrTap::new(r);
        tap.scan(b"tool said: FATAL ERROR: x - JavaScript heap out of memory\n");
        assert!(!tap.heap_message_near_end());

        // 真的印過，但之後又寫了超過 HEAP_TAIL 才死。
        let (r, _w) = pipe();
        let mut tap = StderrTap::new(r);
        tap.scan(
            b"FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n",
        );
        // 那一行的換行加上之後的填充，剛好 HEAP_TAIL 還算。
        tap.scan(&vec![b'x'; HEAP_TAIL as usize - 1]);
        assert!(tap.heap_message_near_end());
        tap.scan(b"y");
        assert!(!tap.heap_message_near_end());

        // 超長的一行就算開頭對也不算。
        let (r, _w) = pipe();
        let mut tap = StderrTap::new(r);
        let mut long = b"FATAL ERROR: ".to_vec();
        long.extend(vec![b'z'; LINE_CAP]);
        long.extend_from_slice(b" JavaScript heap out of memory\n");
        tap.scan(&long);
        assert!(!tap.heap_message_near_end());

        // 標記落在前 LINE_CAP 之內，但整行超長，也不算。
        let (r, _w) = pipe();
        let mut tap = StderrTap::new(r);
        let mut long = b"FATAL ERROR: x - JavaScript heap out of memory ".to_vec();
        long.extend(vec![b'z'; LINE_CAP]);
        long.push(b'\n');
        tap.scan(&long);
        assert!(!tap.heap_message_near_end());
    }

    #[test]
    fn receive_all_returns_the_frames_cut_before_an_oversized_one() {
        let (read, write) = pipe();
        set_nonblocking(&read);
        let mut chan = Chan {
            write: None,
            read: Some(read),
            inbox: Vec::new(),
            outbox: Vec::new(),
            finishing: false,
            max_frame: 16,
        };
        let mut bytes = frame(b"one");
        bytes.extend(frame(b"two"));
        bytes.extend(((chan.max_frame + 1) as u32).to_le_bytes());
        std::fs::File::from(write).write_all(&bytes).unwrap();
        let (frames, err) = chan.receive_all();
        assert_eq!(frames, vec![b"one".to_vec(), b"two".to_vec()]);
        assert!(err.is_some());
        assert!(chan.read_closed());
    }

    #[test]
    fn receive_reports_an_oversized_frame_as_an_error() {
        let (read, write) = pipe();
        set_nonblocking(&read);
        let mut chan = Chan {
            write: None,
            read: Some(read),
            inbox: Vec::new(),
            outbox: Vec::new(),
            finishing: false,
            max_frame: 16,
        };
        let mut bytes = frame(b"one");
        bytes.extend(((chan.max_frame + 1) as u32).to_le_bytes());
        std::fs::File::from(write).write_all(&bytes).unwrap();
        assert!(chan.receive().is_err());
        assert!(chan.read_closed());
    }

    fn pipe() -> (OwnedFd, OwnedFd) {
        let mut fds = [0; 2];
        // SAFETY: `fds` 正好是 `pipe` 要寫的兩個 `c_int`。
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        // SAFETY: 兩個 fd 都是 `pipe` 剛開的，沒有別人持有，各交給一個 `OwnedFd`。
        unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) }
    }
}
