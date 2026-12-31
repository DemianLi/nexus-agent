//! 沙箱 spawner：常駐模式，加上給 MCP 用的單次模式 `--exec` 與 `--guard`，以及給 harness 拿鎖、放鎖用的單次模式 `--flock`、`--funlock`。常駐模式由 Node 用 stdio pipe 起：stdin 收要求、stdout 送事件（格式見 `protocol.rs`），stderr 只給人看。
//!
//! ```text
//! nexus-sandbox-spawner --listen <socket 路徑>
//! nexus-sandbox-spawner --exec [--read <路徑>]... [--write <路徑>]... -- <程式> [參數]...
//! nexus-sandbox-spawner --guard -- <程式> [參數]...
//! nexus-sandbox-spawner --flock
//! nexus-sandbox-spawner --funlock
//! ```
//!
//! `--exec`、`--guard`、`--flock`、`--funlock` 是單次模式（見 `exec_confined`、`exec_guarded`、`flock_inherited`），不常駐，下面的啟動順序只管 `--listen`。
//!
//! **嚴格單執行緒**：子行程在 fork 之後才配置記憶體（`child.rs`），只有單執行緒才安全。不要在這裡起任何 thread。
//!
//! 啟動順序（順序本身是安全性的一部分）：
//!
//! 1. 查 Landlock 的 ABI。none 不擋啟動：之後只有全權模式的要求起得來，其餘回 `Failed`（`SandboxUnavailable`）。
//! 2. 擋下 SIGINT／SIGTERM／SIGHUP，改由 signalfd 收。
//! 3. 建監聽用的 `AF_UNIX` socket、chmod 0600。一定要在裝過濾器之前：過濾器擋 `socket(AF_UNIX)`，裝完之後只用 `accept4`。
//! 4. `NO_NEW_PRIVS`＋seccomp，只裝這一次，之後 fork 的子行程都繼承。
//! 5. 自我檢查：`socket(AF_INET)` 要拿到 EACCES、`socket(AF_UNIX)` 要拿到 EPERM；核心要有 `pidfd_open`。
//! 6. 送 `Ready`。
//!
//! socket 路徑含 NUL，或 2 到 5 任何一步失敗，都送 `Unavailable` 後結束。
//!
//! stdio：Node 對監聽 socket 每接一條 fd 就 connect 一次，先寫 8 bytes 標頭（id `u32 LE`、fd `u32 LE`，fd ∈ {0,1,2}），之後就是資料。
//! 連進來的對方要是起這個 spawner 的那個行程（`SO_PEERCRED` 的 pid 等於 `getppid()`，uid 相同），否則直接關掉。
//! 要求與它要的連線都到齊才 fork；等太久（[`STDIO_WAIT`]）回 `Protocol`。
//!
//! 每個 `Spawn` 要求恰好得到一個結局：`Failed`，或 `Started` 之後一個 `Exited`。例外只有 id 重複：那是 Node 的錯，回一個帶同一個 id
//! 的 `Failed`（`Protocol`），原本那筆照常進行。關機時，還在跑的收到 `Exited`（被 SIGKILL），還在等 stdio 連線的收到
//! `Failed`（`Resource`）；因為事件寫不出去而關機時，這些都送不出去。
//! 工具結束時（leader 結束），整個行程群組一起 SIGKILL，不留背景成員抓著 stdout。
//!
//! 結束：stdin 收到 EOF 或讀錯、收到 SIGINT／SIGTERM／SIGHUP、事件寫不出去（Node 不在了）、控制通道上的框太大或解不開
//! （兩邊對協定的認知不一致，不能猜那筆要求的 id）、poll 出錯：殺掉所有群組、收完、結束。

#[path = "child.rs"]
mod child;

use nexus_sandbox_spawner::landlock;
use nexus_sandbox_spawner::protocol::{self, Event, FailKind, Mode, Request, Spawn};
use nexus_sandbox_spawner::seccomp;
use nexus_sandbox_spawner::sys::{errno, pollfd};
use std::collections::HashMap;
use std::ffi::{CString, OsString};
use std::os::unix::ffi::OsStrExt;
use std::time::{Duration, Instant};

/// 要求到了之後，最多等多久它要的 stdio 連線到齊；連線的標頭也是這個期限。
const STDIO_WAIT: Duration = Duration::from_secs(5);

fn write_all(fd: libc::c_int, mut bytes: &[u8]) -> bool {
    while !bytes.is_empty() {
        // SAFETY: 指標與長度出自同一個借著的切片，`write` 只讀它。
        let n = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        if n < 0 {
            if errno() == libc::EINTR {
                continue;
            }
            return false;
        }
        bytes = &bytes[n as usize..];
    }
    true
}

/// 送一筆事件；回 false 代表控制通道寫不出去。Rust 執行期預設忽略 SIGPIPE，寫斷掉的 pipe 回 EPIPE，不會被殺。
fn emit(event: &Event) -> bool {
    write_all(1, &protocol::frame(&protocol::encode_event(event)))
}

/// `--exec` 與 `--guard` 的 stderr 是呼叫端的，別的行程也在寫；`eprintln!` 把字面片段與每個引數各寫一次，別人的整行會插在中間。
fn say(line: std::fmt::Arguments) {
    write_all(2, format!("{line}\n").as_bytes());
}

fn unavailable(err: i32, detail: &str) -> ! {
    eprintln!("nexus-sandbox-spawner: {detail}");
    emit(&Event::Unavailable {
        errno: err,
        detail: detail.as_bytes().to_vec(),
    });
    std::process::exit(125);
}

#[cfg(feature = "test-hooks")]
fn test_child_delay_us() -> u32 {
    std::env::var("NEXUS_SPAWNER_TEST_CHILD_DELAY_US")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

#[cfg(not(feature = "test-hooks"))]
fn test_child_delay_us() -> u32 {
    0
}

/// 只有測試建置會是 1 或 2：子行程在 `run` 的早（`setsid` 之前）或晚（狀態 fd 搬到 fd 3 之後）故意 panic，測 panic 有沒有被報成 `Failed`。
#[cfg(feature = "test-hooks")]
fn test_child_panic() -> u8 {
    match std::env::var("NEXUS_SPAWNER_TEST_CHILD_PANIC").as_deref() {
        Ok("early") => child::PANIC_EARLY,
        Ok("late") => child::PANIC_LATE,
        _ => 0,
    }
}

#[cfg(not(feature = "test-hooks"))]
fn test_child_panic() -> u8 {
    0
}

fn listen(path: &str) -> Result<libc::c_int, String> {
    let cpath = CString::new(path).map_err(|_| "socket 路徑含 NUL".to_string())?;
    // SAFETY: `sockaddr_un` 是純資料，全零合法；`bytes` 比 `sun_path` 短，寫不出界而且留著結尾的 NUL；`cpath` 以 NUL 結尾；`bind` 的 `len` 是 `addr` 的大小。
    unsafe {
        let fd = libc::socket(libc::AF_UNIX, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
        if fd < 0 {
            return Err(format!("socket: {}", std::io::Error::last_os_error()));
        }
        let mut addr: libc::sockaddr_un = std::mem::zeroed();
        addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
        let bytes = path.as_bytes();
        if bytes.len() >= addr.sun_path.len() {
            return Err("socket 路徑太長".to_string());
        }
        for (i, b) in bytes.iter().enumerate() {
            addr.sun_path[i] = *b as libc::c_char;
        }
        libc::unlink(cpath.as_ptr());
        let len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
        if libc::bind(fd, (&addr as *const libc::sockaddr_un).cast(), len) != 0 {
            return Err(format!("bind: {}", std::io::Error::last_os_error()));
        }
        if libc::chmod(cpath.as_ptr(), 0o600) != 0 {
            return Err(format!("chmod: {}", std::io::Error::last_os_error()));
        }
        if libc::listen(fd, 128) != 0 {
            return Err(format!("listen: {}", std::io::Error::last_os_error()));
        }
        Ok(fd)
    }
}

/// 裝好過濾器之後，確認網路與 `AF_UNIX` 真的被擋。
fn self_check() -> Result<(), String> {
    for (family, want) in [(libc::AF_INET, libc::EACCES), (libc::AF_UNIX, libc::EPERM)] {
        // SAFETY: `socket` 只收整數，不碰記憶體。
        let fd = unsafe { libc::socket(family, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0) };
        if fd >= 0 {
            // SAFETY: `fd` 是上一行剛開的，只有這裡持有，關了就不再用。
            unsafe { libc::close(fd) };
            return Err(format!("自我檢查：socket({family}) 在過濾器之下建得起來"));
        }
        let got = errno();
        if got != want {
            return Err(format!(
                "自我檢查：socket({family}) 拿到 errno {got}，應該是 {want}"
            ));
        }
    }
    Ok(())
}

/// 核心有沒有 `pidfd_open`（5.3 起）。沒有它等不了工具，連全權模式都起不來，所以在啟動時就講，不等到每一筆工具才失敗。
/// 只認 ENOSYS：其他錯（fd 用盡、外層 seccomp 擋下）不判定主機不支援，留給每一筆工具的 `Resource` 失敗去講。
fn kernel_lacks_pidfd() -> bool {
    // SAFETY: `pidfd_open` 與 `getpid` 只收整數，不碰記憶體。
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, libc::getpid(), 0) } as libc::c_int;
    if fd < 0 {
        return errno() == libc::ENOSYS;
    }
    close(fd);
    false
}

/// 擋掉要改由 signalfd 收的訊號，回 signalfd。
fn signal_fd() -> Result<libc::c_int, String> {
    // SAFETY: `sigset_t` 是純資料，全零合法，之後只交給 libc 讀寫；`set` 活過每個呼叫，`sigprocmask` 的舊遮罩給空指標表示不要。
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for sig in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
            libc::sigaddset(&mut set, sig);
        }
        if libc::sigprocmask(libc::SIG_BLOCK, &set, std::ptr::null_mut()) != 0 {
            return Err(format!("sigprocmask: {}", std::io::Error::last_os_error()));
        }
        let fd = libc::signalfd(-1, &set, libc::SFD_CLOEXEC | libc::SFD_NONBLOCK);
        if fd < 0 {
            return Err(format!("signalfd: {}", std::io::Error::last_os_error()));
        }
        Ok(fd)
    }
}

fn close(fd: libc::c_int) {
    if fd >= 0 {
        // SAFETY: 呼叫端把自己持有的 `fd` 交進來關，之後不再用它。
        unsafe { libc::close(fd) };
    }
}

/// 一條還沒讀完標頭的連線。
struct Conn {
    fd: libc::c_int,
    header: Vec<u8>,
    deadline: Instant,
}

/// 等連線到齊的要求（或還沒等到要求、先到的連線）。
struct Pending {
    request: Option<Spawn>,
    fds: [libc::c_int; 3],
    deadline: Instant,
    /// 要求到了、還沒 fork 時收到的訊號，fork 之後轉給 `Child::queued`。
    queued: Vec<i32>,
}

impl Pending {
    fn new(deadline: Instant) -> Pending {
        Pending {
            request: None,
            fds: [-1; 3],
            deadline,
            queued: Vec::new(),
        }
    }

    fn close_all(&mut self) {
        for fd in &mut self.fds {
            close(*fd);
            *fd = -1;
        }
    }
}

#[derive(PartialEq, Eq)]
enum Phase {
    /// 已 fork、還沒讀到狀態 pipe 的結果。
    Launching,
    /// 已 exec，送過 `Started`。
    Running,
    /// 沒 exec 成，送過 `Failed`；結束時只收屍，不送 `Exited`。
    Failed,
}

struct Child {
    pid: libc::pid_t,
    pidfd: libc::c_int,
    status: libc::c_int,
    partial: bool,
    phase: Phase,
    /// 還沒讀到 exec 結果時收到的訊號：子行程 `setsid` 之前 `kill(-pid)` 打不到，exec 之前殺掉又會被看成起來了，
    /// 所以讀到 exec 成功之後才送。
    queued: Vec<i32>,
}

struct Spawner {
    abi: i32,
    listen: libc::c_int,
    conns: Vec<Conn>,
    pending: HashMap<u32, Pending>,
    children: HashMap<u32, Child>,
    me: libc::pid_t,
    parent: libc::pid_t,
    uid: libc::uid_t,
    /// 事件寫不出去過：主迴圈看到就收尾。
    lost: bool,
    test_delay_us: u32,
    /// 只有測試建置會不是 0，用掉一次就歸零：下一個子行程在 `run` 的哪一點 panic。
    test_panic: u8,
}

/// argv[0] 沒有 `/` 時，照 request 帶來的 PATH 列出候選：有好幾個 `PATH=` 時取第一個，跟工具自己 getenv 看到的一樣；
/// 沒給就用 glibc execvp 的預設（`_CS_PATH`）。
fn candidates(argv0: &[u8], env: &[Vec<u8>]) -> Vec<Vec<u8>> {
    if argv0.contains(&b'/') {
        return vec![argv0.to_vec()];
    }
    let path = env
        .iter()
        .find_map(|entry| entry.strip_prefix(b"PATH=").map(<[u8]>::to_vec))
        .unwrap_or_else(|| b"/bin:/usr/bin".to_vec());
    path.split(|&b| b == b':')
        .map(|dir| {
            let dir: &[u8] = if dir.is_empty() { b"." } else { dir };
            [dir, b"/", argv0].concat()
        })
        .collect()
}

fn cstrings(items: &[Vec<u8>]) -> Option<Vec<CString>> {
    items
        .iter()
        .map(|item| CString::new(item.clone()).ok())
        .collect()
}

fn null_terminated(items: &[CString]) -> Vec<*const libc::c_char> {
    items
        .iter()
        .map(|c| c.as_ptr())
        .chain(std::iter::once(std::ptr::null()))
        .collect()
}

impl Spawner {
    fn emit(&mut self, event: &Event) {
        if !emit(event) {
            self.lost = true;
        }
    }

    fn fail(&mut self, id: u32, kind: FailKind, err: i32, detail: &str) {
        self.emit(&Event::Failed {
            id,
            kind,
            errno: err,
            detail: detail.as_bytes().to_vec(),
        });
    }

    fn on_request(&mut self, request: Request) {
        match request {
            Request::Spawn(spawn) => {
                let id = spawn.id;
                if self.children.contains_key(&id)
                    || self.pending.get(&id).is_some_and(|p| p.request.is_some())
                {
                    self.fail(id, FailKind::Protocol, 0, "id 重複");
                    return;
                }
                let entry = self
                    .pending
                    .entry(id)
                    .or_insert_with(|| Pending::new(Instant::now() + STDIO_WAIT));
                entry.deadline = Instant::now() + STDIO_WAIT;
                // 先到的連線裡，有要求沒要的 fd：整筆不成立。
                let unwanted = (0..3).any(|i| entry.fds[i] >= 0 && spawn.pipes & (1 << i) == 0);
                entry.request = Some(spawn);
                if unwanted {
                    let mut p = self.pending.remove(&id).unwrap();
                    p.close_all();
                    self.fail(id, FailKind::Protocol, 0, "連進來的 stdio 不在要求裡");
                    return;
                }
                self.try_spawn(id);
            }
            Request::Signal { id, signo } => {
                if let Some(p) = self.pending.get_mut(&id).filter(|p| p.request.is_some()) {
                    p.queued.push(signo);
                } else if let Some(child) = self.children.get_mut(&id) {
                    match child.phase {
                        Phase::Launching => child.queued.push(signo),
                        // leader 還沒被收屍，pgid 不會被重用。
                        // SAFETY: `kill` 只收整數。leader 還沒收屍，`child.pid` 不會被重用，`-child.pid` 只會是自己起的那一組。
                        Phase::Running => unsafe {
                            libc::kill(-child.pid, signo);
                        },
                        Phase::Failed => {}
                    }
                }
            }
        }
    }

    fn on_accept(&mut self) {
        // SAFETY: 位址與長度都給空指標，`accept4` 不寫回對端位址。
        let fd = unsafe {
            libc::accept4(
                self.listen,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
            )
        };
        if fd < 0 {
            return;
        }
        // SAFETY: `ucred` 只有整數欄位，全零是合法的值。
        let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        // SAFETY: `cred` 可寫，`len` 是它的大小，核心最多寫這麼多。
        let ok = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&mut cred as *mut libc::ucred).cast(),
                &mut len,
            )
        } == 0;
        if !ok || cred.pid != self.parent || cred.uid != self.uid {
            eprintln!(
                "nexus-sandbox-spawner: 拒絕連線：pid {} uid {}",
                cred.pid, cred.uid
            );
            close(fd);
            return;
        }
        self.conns.push(Conn {
            fd,
            header: Vec::new(),
            deadline: Instant::now() + STDIO_WAIT,
        });
    }

    /// 讀連線的標頭；讀齊了就交給那個 id。用 fd 找連線：同一輪前面的呼叫會 swap_remove，index 不穩。
    fn on_conn(&mut self, fd: libc::c_int) {
        let Some(index) = self.conns.iter().position(|c| c.fd == fd) else {
            return;
        };
        let conn = &mut self.conns[index];
        let mut buf = [0u8; 8];
        let want = 8 - conn.header.len();
        // SAFETY: `want` 是 8 減掉已收的，不超過 `buf` 的 8 個位元組。
        let n = unsafe { libc::read(conn.fd, buf.as_mut_ptr().cast(), want) };
        if n < 0 && matches!(errno(), libc::EAGAIN | libc::EINTR) {
            return;
        }
        if n <= 0 {
            let conn = self.conns.swap_remove(index);
            close(conn.fd);
            return;
        }
        conn.header.extend_from_slice(&buf[..n as usize]);
        if conn.header.len() < 8 {
            return;
        }
        let conn = self.conns.swap_remove(index);
        let h = &conn.header;
        let id = u32::from_le_bytes([h[0], h[1], h[2], h[3]]);
        let which = u32::from_le_bytes([h[4], h[5], h[6], h[7]]) as usize;
        // 交給子行程的是阻塞的 fd。
        // SAFETY: `F_GETFL`、`F_SETFL` 只收整數；`conn.fd` 還由這條連線持有，沒有關。
        unsafe {
            let flags = libc::fcntl(conn.fd, libc::F_GETFL);
            libc::fcntl(conn.fd, libc::F_SETFL, flags & !libc::O_NONBLOCK);
        }
        if which > 2 || self.children.contains_key(&id) {
            close(conn.fd);
            return;
        }
        let entry = self
            .pending
            .entry(id)
            .or_insert_with(|| Pending::new(Instant::now() + STDIO_WAIT));
        let unwanted = entry
            .request
            .as_ref()
            .is_some_and(|r| r.pipes & (1 << which) == 0);
        if entry.fds[which] >= 0 || unwanted {
            close(conn.fd);
            return;
        }
        entry.fds[which] = conn.fd;
        self.try_spawn(id);
    }

    fn try_spawn(&mut self, id: u32) {
        let ready = match self.pending.get(&id) {
            Some(Pending {
                request: Some(r),
                fds,
                ..
            }) => (0..3).all(|i| r.pipes & (1 << i) == 0 || fds[i] >= 0),
            _ => false,
        };
        if !ready {
            return;
        }
        let mut p = self.pending.remove(&id).unwrap();
        let request = p.request.take().unwrap();
        let spawned = self.spawn(&request, &mut p.fds);
        // 先關再送事件：對方收到 `Failed` 時，這筆的 fd 已經還了。
        p.close_all();
        match spawned {
            Ok(mut child) => {
                child.queued = std::mem::take(&mut p.queued);
                self.children.insert(id, child);
            }
            Err((kind, err, detail)) => self.fail(id, kind, err, &detail),
        }
    }

    fn spawn(
        &mut self,
        r: &Spawn,
        fds: &mut [libc::c_int; 3],
    ) -> Result<Child, (FailKind, i32, String)> {
        let protocol_error = |detail: &str| (FailKind::Protocol, 0, detail.to_string());
        if r.argv.first().is_none_or(Vec::is_empty) {
            return Err(protocol_error("argv 或 argv[0] 是空的"));
        }
        if r.env.iter().any(|e| !e.contains(&b'=')) {
            return Err(protocol_error("環境變數不是 NAME=value"));
        }
        let argv = cstrings(&r.argv).ok_or_else(|| protocol_error("argv 含 NUL"))?;
        let env = cstrings(&r.env).ok_or_else(|| protocol_error("環境變數含 NUL"))?;
        // 候選由 argv[0] 與 env 裡的 PATH 拼成，兩者上面都已確定不含 NUL。
        let candidates = cstrings(&candidates(&r.argv[0], &r.env)).expect("候選路徑不含 NUL");
        let cwd = CString::new(r.cwd.clone()).map_err(|_| protocol_error("cwd 含 NUL"))?;
        if r.mode != Mode::FullAccess && self.abi < 1 {
            return Err((
                FailKind::SandboxUnavailable,
                libc::ENOSYS,
                "Landlock 不能用（核心不支援或沒開）".to_string(),
            ));
        }
        let devnull = c"/dev/null";
        for slot in fds.iter_mut() {
            if *slot < 0 {
                // SAFETY: `devnull` 是以 NUL 結尾的字面值。開出來的 fd 放進 `fds`，不論成敗都由呼叫端的 `close_all` 關掉。
                let fd = unsafe { libc::open(devnull.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC) };
                if fd < 0 {
                    return Err((FailKind::Resource, errno(), "open /dev/null".to_string()));
                }
                *slot = fd;
            }
        }
        let mut status = [-1; 2];
        // SAFETY: `status` 正好是 `pipe2` 要寫的兩個 `c_int`。
        if unsafe { libc::pipe2(status.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
            return Err((FailKind::Resource, errno(), "pipe2".to_string()));
        }
        let prepared = child::Prepared {
            stdio: *fds,
            status: status[1],
            spawner: self.me,
            cwd,
            landlock: (r.mode != Mode::FullAccess).then_some(self.abi),
            readable: r.readable.clone(),
            writable: if r.mode == Mode::WorkspaceWrite {
                r.writable.clone()
            } else {
                Vec::new()
            },
            candidates,
            argv: null_terminated(&argv),
            envp: null_terminated(&env),
            test_delay_us: self.test_delay_us,
            // 只對第一個子行程 panic：之後同一個 spawner 還要能起正常的工具。
            test_panic: std::mem::take(&mut self.test_panic),
        };
        // SAFETY: spawner 是單執行緒，fork 的當下沒有別的執行緒握著鎖，所以子行程可以配置記憶體；子行程只走 `child::run`，不會回到這裡。
        let pid = unsafe { libc::fork() };
        if pid == 0 {
            // SAFETY: 這裡是剛 fork 出來的子行程，正是 `child::run` 要求的呼叫位置。
            unsafe { child::run(&prepared) }
        }
        close(status[1]);
        if pid < 0 {
            close(status[0]);
            return Err((FailKind::Resource, errno(), "fork".to_string()));
        }
        // SAFETY: `pidfd_open` 只收整數。`pid` 是剛 fork 的子行程，還沒收屍，不會被重用。
        let pidfd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) } as libc::c_int;
        if pidfd < 0 {
            let err = errno();
            // 沒有 pidfd 就等不了它：殺掉、收屍。核心沒有 pidfd_open 的情形啟動時就擋了，這裡是別的錯。
            // SAFETY: `pid` 是自己 fork 的子行程，還沒收屍，不會打到別的行程；`waitpid` 的狀態指標給空的表示不要。
            unsafe {
                libc::kill(pid, libc::SIGKILL);
                libc::waitpid(pid, std::ptr::null_mut(), 0);
            }
            close(status[0]);
            return Err((FailKind::Resource, err, "pidfd_open".to_string()));
        }
        Ok(Child {
            pid,
            pidfd,
            status: status[0],
            partial: r.mode != Mode::FullAccess && self.abi < landlock::WANTED_ABI,
            phase: Phase::Launching,
            queued: Vec::new(),
        })
    }

    /// 狀態 pipe 有結果：EOF 是 exec 成功，有字是失敗紀錄（子行程每條失敗路徑都會寫）。
    /// 例外：exec 之前被外部殺掉（例如 OOM killer），或配置失敗而 abort，也是 EOF，會被看成 `Started`，接著的 `Exited` 帶那個訊號。
    /// 子行程裡的 panic 不在例外裡：它設了 panic hook，會寫失敗紀錄（見 `child::on_panic`）。
    fn on_status(&mut self, id: u32) {
        let Some(child) = self.children.get_mut(&id) else {
            return;
        };
        let mut record = Vec::new();
        let mut buf = [0u8; 512];
        loop {
            // SAFETY: 指標與長度出自本地的 `buf`，`child.status` 由這一筆持有。
            let n = unsafe { libc::read(child.status, buf.as_mut_ptr().cast(), buf.len()) };
            if n < 0 && errno() == libc::EINTR {
                continue;
            }
            if n <= 0 {
                break;
            }
            record.extend_from_slice(&buf[..n as usize]);
        }
        close(child.status);
        child.status = -1;
        if record.is_empty() {
            child.phase = Phase::Running;
            let event = Event::Started {
                id,
                pid: child.pid as u32,
                partial: child.partial,
            };
            for signo in std::mem::take(&mut child.queued) {
                // SAFETY: `kill` 只收整數。leader 還沒收屍，`child.pid` 不會被重用，`-child.pid` 只會是自己起的那一組。
                unsafe { libc::kill(-child.pid, signo) };
            }
            self.emit(&event);
            return;
        }
        child.phase = Phase::Failed;
        let (kind, err, detail) = match record.as_slice() {
            [kind, a, b, c, d, detail @ ..] => (
                FailKind::from_u8(*kind).unwrap_or(FailKind::Resource),
                i32::from_le_bytes([*a, *b, *c, *d]),
                detail.to_vec(),
            ),
            _ => (FailKind::Resource, 0, record.clone()),
        };
        self.emit(&Event::Failed {
            id,
            kind,
            errno: err,
            detail,
        });
    }

    /// leader 結束了：先把狀態讀完（它可能 exec 完馬上結束），群組整個 SIGKILL，再收屍。
    fn on_exit(&mut self, id: u32) {
        if self.children.get(&id).is_some_and(|c| c.status >= 0) {
            self.on_status(id);
        }
        let Some(child) = self.children.remove(&id) else {
            return;
        };
        let mut st = 0;
        // SAFETY: leader 還沒收屍，它的 pid 與 pgid 不會被重用，所以先對群組送、再收；`st` 是這個 frame 上可寫的 `c_int`。
        unsafe {
            libc::kill(-child.pid, libc::SIGKILL);
            libc::waitpid(child.pid, &mut st, 0);
        }
        close(child.pidfd);
        if child.phase == Phase::Running {
            let (code, signal) = if libc::WIFEXITED(st) {
                (libc::WEXITSTATUS(st), 0)
            } else if libc::WIFSIGNALED(st) {
                (-1, libc::WTERMSIG(st))
            } else {
                (-2, 0)
            };
            self.emit(&Event::Exited { id, code, signal });
        }
    }

    fn expire(&mut self, now: Instant) {
        let expired: Vec<u32> = self
            .pending
            .iter()
            .filter(|(_, p)| p.deadline <= now)
            .map(|(&id, _)| id)
            .collect();
        for id in expired {
            let mut p = self.pending.remove(&id).unwrap();
            p.close_all();
            if p.request.is_some() {
                self.fail(id, FailKind::Protocol, 0, "等不到 stdio 連線");
            }
        }
        self.conns.retain(|c| {
            let keep = c.deadline > now;
            if !keep {
                close(c.fd);
            }
            keep
        });
    }

    fn next_deadline(&self) -> Option<Instant> {
        self.pending
            .values()
            .map(|p| p.deadline)
            .chain(self.conns.iter().map(|c| c.deadline))
            .min()
    }

    /// 殺掉所有群組、收完、結束。先殺再收：還沒 exec 的子行程可能卡在 chdir 之類的地方，`on_exit` 讀它的狀態 pipe 會等到它死。
    /// leader 另外單獨殺一次，因為 `setsid` 之前 `kill(-pid)` 打不到它。
    fn shutdown(&mut self, path: &CString) -> ! {
        let ids: Vec<u32> = self.children.keys().copied().collect();
        for id in &ids {
            let pid = self.children[id].pid;
            // SAFETY: `kill` 只收整數。`children` 裡的都還沒收屍，pid 與 pgid 不會被重用，只會是自己起的。
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
                libc::kill(pid, libc::SIGKILL);
            }
        }
        for id in ids {
            self.on_exit(id);
        }
        let waiting: Vec<u32> = self
            .pending
            .iter()
            .filter(|(_, p)| p.request.is_some())
            .map(|(&id, _)| id)
            .collect();
        for id in waiting {
            self.fail(id, FailKind::Resource, 0, "spawner 結束");
        }
        // SAFETY: `path` 是以 NUL 結尾的 `CString`，`unlink` 只讀它。
        unsafe { libc::unlink(path.as_ptr()) };
        std::process::exit(0);
    }
}

struct ExecRequest {
    readable: Vec<Vec<u8>>,
    writable: Vec<Vec<u8>>,
    argv: Vec<CString>,
}

/// `--exec [--read <路徑>]... [--write <路徑>]... -- <程式> [參數]...`。
fn parse_exec(args: &[OsString]) -> Result<ExecRequest, String> {
    let (mut readable, mut writable) = (Vec::new(), Vec::new());
    let mut rest = args.iter();
    loop {
        let flag = rest.next().ok_or("少了 --")?;
        let target = match flag.to_str() {
            Some("--") => break,
            Some("--read") => &mut readable,
            Some("--write") => &mut writable,
            _ => return Err(format!("不認得 {}", flag.to_string_lossy())),
        };
        target.push(rest.next().ok_or("旗標後面少了路徑")?.as_bytes().to_vec());
    }
    let argv = rest
        .map(|arg| CString::new(arg.as_bytes()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "參數含 NUL")?;
    if argv.is_empty() {
        return Err("少了程式".to_string());
    }
    Ok(ExecRequest {
        readable,
        writable,
        argv,
    })
}

/// `/proc/self/stat` 的 `tty_nr`（控制終端的裝置號，0 是沒有）：行程名之後第 5 個欄位（state、ppid、pgrp、session、tty_nr）。
/// 行程名在括號裡、可以有空白與 `)`，所以從最後一個 `)` 切。缺欄位或不是數字是 `None`。
fn tty_nr_of(stat: &str) -> Option<i64> {
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(4)?
        .parse()
        .ok()
}

/// 單次模式：替這個行程自己上沙箱再 exec，給一條連線只起一次、stdio 由呼叫端接好的行程用。
/// 過濾器與 Landlock 跟常駐模式走同一份程式；裝不上就結束，不跑。
/// `<程式>` 是路徑，不找 PATH，呼叫端解好。exec 失敗照 shell 慣例回 127／126，其他失敗回 125。
/// 讀根寫根要是 realpath：呼叫端檢查過路徑，重起時路徑若被換成連結，這裡拒絕，不跟過去。
fn exec_confined(args: &[OsString]) -> ! {
    let die = |detail: String| -> ! {
        say(format_args!("nexus-sandbox-spawner: {detail}"));
        std::process::exit(125);
    };
    let request = parse_exec(args).unwrap_or_else(|e| die(e));
    for root in request.readable.iter().chain(&request.writable) {
        let path = std::path::Path::new(std::ffi::OsStr::from_bytes(root));
        if std::fs::canonicalize(path).ok().as_deref() != Some(path) {
            die(format!("{} 不是 realpath", path.display()));
        }
    }
    let abi = landlock::effective_abi(landlock::kernel_abi(), landlock::test_abi_cap());
    if abi < 1 {
        die("這台主機沒有 Landlock".to_string());
    }
    if abi < landlock::WANTED_ABI {
        say(format_args!(
            "nexus-sandbox-spawner: Landlock ABI {abi}，只有部分強制（完整強制要 ABI {}）",
            landlock::WANTED_ABI
        ));
    }
    // SAFETY: `getppid` 沒有參數，也不會失敗。
    let caller = unsafe { libc::getppid() };
    // 脫離呼叫端的控制終端與行程群組、呼叫端死了跟著走、fd 3 以上不留給它。
    // 設好 PDEATHSIG 之後再核一次父行程，避開「設好之前呼叫端就死了」。
    // SAFETY: 這些呼叫只收整數，改的都是這個行程自己；Rust 執行期把 SIGPIPE 設成忽略，exec 會帶過去，所以還原成 `SIG_DFL`，不裝 handler。`close_range` 關掉 3 以上時，這裡沒有持有任何 fd 的值，之後不會有人用到或再關一次。
    unsafe {
        // 呼叫端已經替它開了 session 時 setsid 回 EPERM，目的已達成。
        // 呼叫端把它放成組長、但 session 還是呼叫端的（宿主起 MCP server 就是這樣）：留在那個 session 裡，宿主死了監督行程才掃得到；
        // 條件是這個 session 沒有控制終端，否則 server 與它的子孫可以讀寫使用者的終端。問的是「有沒有控制終端」，所以直接讀 `/proc/self/stat` 的 `tty_nr`
        // （0 是沒有），不開 `/dev/tty`（那會受 `/dev` 有沒有掛、權限影響，開不了就放行等於不知道也放行）。讀不到、解不開也拒絕，訊息另寫。
        if libc::setsid() < 0 && libc::getsid(0) != libc::getpid() {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EPERM) {
                die(format!("setsid：{err}"));
            }
            match std::fs::read_to_string("/proc/self/stat")
                .map_err(|e| e.to_string())
                .and_then(|text| tty_nr_of(&text).ok_or_else(|| "解不開".to_string()))
            {
                Ok(0) => {}
                Ok(_) => die("呼叫端的 session 有控制終端，不能留在裡面跑：從終端機直接起宿主、再包 --exec 會走到這裡；\
                     經監督行程起的宿主沒有控制終端。要手動起請用 setsid 起宿主".to_string()),
                Err(why) => die(format!(
                    "讀不到 /proc/self/stat 的 tty_nr（{why}），不知道呼叫端的 session 有沒有控制終端，不放行"
                )),
            }
        }
        libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
        if libc::getppid() != caller {
            die("呼叫端已經不在".to_string());
        }
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
        if libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) != 0 {
            die(format!("close_range：{}", std::io::Error::last_os_error()));
        }
    }
    if let Err(e) = seccomp::install() {
        die(format!("seccomp：{e}"));
    }
    if let Err(e) = self_check() {
        die(e);
    }
    if let Err(e) = landlock::restrict_self(abi, &request.readable, &request.writable) {
        die(format!("landlock：{e}"));
    }
    let mut argv: Vec<*const libc::c_char> = request.argv.iter().map(|arg| arg.as_ptr()).collect();
    argv.push(std::ptr::null());
    // SAFETY: `argv` 至少有程式名一項、以 NULL 結尾，指到的 `CString` 都由 `request` 持有，活到 exec。
    unsafe { libc::execv(argv[0], argv.as_ptr()) };
    let err = std::io::Error::last_os_error();
    say(format_args!("nexus-sandbox-spawner: exec：{err}"));
    std::process::exit(if err.raw_os_error() == Some(libc::ENOENT) {
        127
    } else {
        126
    });
}

/// 單次模式：不上沙箱，只讓這個行程跟著呼叫端走，再 exec。給沒宣告沙箱的 MCP：呼叫端被 SIGKILL 時沒有人收它，
/// 不理 stdin EOF 的 server 會留成孤兒。pid 不變，呼叫端照舊用同一個 pid 送訊號。
/// `<程式>` 走 `execvp`，PATH 與 argv[0] 跟呼叫端直接起一樣。不做 `setsid`、不關 fd：除了 PDEATHSIG、SIGPIPE 還原與 ENOEXEC 不退回 `/bin/sh`（呼叫端只包 ELF 與 `#!`），行為跟直接起一樣。
/// exec 失敗照 shell 慣例回 127／126，其他失敗回 125。
fn exec_guarded(args: &[OsString]) -> ! {
    let die = |detail: &str| -> ! {
        say(format_args!("nexus-sandbox-spawner: {detail}"));
        std::process::exit(125);
    };
    if args.first().is_none_or(|arg| arg != "--") || args.len() < 2 {
        die("--guard 的用法是 --guard -- <程式> [參數]...");
    }
    let Ok(argv) = args[1..]
        .iter()
        .map(|arg| CString::new(arg.as_bytes()))
        .collect::<Result<Vec<_>, _>>()
    else {
        die("參數含 NUL");
    };
    // SAFETY: `getppid` 沒有參數，也不會失敗。
    let caller = unsafe { libc::getppid() };
    // 設好 PDEATHSIG 之後再核一次父行程，避開「設好之前呼叫端就死了」。
    // SAFETY: 這些呼叫只收整數，改的都是這個行程自己；Rust 執行期把 SIGPIPE 設成忽略，exec 會帶過去，所以還原成 `SIG_DFL`，不裝 handler。
    unsafe {
        libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
        if libc::getppid() != caller {
            die("呼叫端已經不在");
        }
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
    let mut pointers: Vec<*const libc::c_char> = argv.iter().map(|arg| arg.as_ptr()).collect();
    pointers.push(std::ptr::null());
    // SAFETY: `pointers` 以 NULL 結尾，指到的 `CString` 都由 `argv` 持有，活到 exec。
    unsafe { libc::execvp(pointers[0], pointers.as_ptr()) };
    let err = std::io::Error::last_os_error();
    say(format_args!("nexus-sandbox-spawner: exec：{err}"));
    std::process::exit(if err.raw_os_error() == Some(libc::ENOENT) {
        127
    } else {
        126
    });
}

/// `--flock` 的結束碼：別的 open file description 握著這把鎖。
const FLOCK_CONTENDED: i32 = 10;
/// `--flock` 與 `--funlock` 的結束碼：其他失敗，errno 的數字印在 stdout。
const FLOCK_FAILED: i32 = 11;

/// 單次模式：對繼承來的 fd 3 做 `flock(2)` 就結束，不上沙箱。
/// 鎖屬於 open file description，由開檔的呼叫端與這個行程共用：拿了之後這個行程結束鎖還在；放的時候
/// 別的行程握著的副本也一起放，只關 fd 的話要等最後一個副本關掉。
fn flock_inherited(operation: libc::c_int) -> ! {
    // SAFETY: `flock` 只收整數，不碰記憶體；fd 3 沒開就回 `EBADF`。
    if unsafe { libc::flock(3, operation) } == 0 {
        std::process::exit(0);
    }
    let code = errno();
    if code == libc::EWOULDBLOCK {
        std::process::exit(FLOCK_CONTENDED);
    }
    println!("{code}");
    std::process::exit(FLOCK_FAILED);
}

pub fn main() {
    let raw: Vec<OsString> = std::env::args_os().collect();
    if raw.get(1).is_some_and(|arg| arg == "--flock") {
        flock_inherited(libc::LOCK_EX | libc::LOCK_NB);
    }
    if raw.get(1).is_some_and(|arg| arg == "--funlock") {
        flock_inherited(libc::LOCK_UN);
    }
    if raw.get(1).is_some_and(|arg| arg == "--exec") {
        exec_confined(&raw[2..]);
    }
    if raw.get(1).is_some_and(|arg| arg == "--guard") {
        exec_guarded(&raw[2..]);
    }
    let args: Vec<String> = std::env::args().collect();
    let Some(path) = args
        .iter()
        .position(|a| a == "--listen")
        .and_then(|i| args.get(i + 1))
        .cloned()
    else {
        eprintln!("usage: nexus-sandbox-spawner --listen <socket path> | --guard -- <program> [args]... | --flock | --funlock | --exec [--read <path>]... [--write <path>]... -- <program> [args]...");
        std::process::exit(2);
    };
    let cpath =
        CString::new(path.as_bytes()).unwrap_or_else(|_| unavailable(0, "socket 路徑含 NUL"));

    let abi = landlock::effective_abi(landlock::kernel_abi(), landlock::test_abi_cap());
    let sigfd = signal_fd().unwrap_or_else(|e| unavailable(errno(), &e));
    let lfd = listen(&path).unwrap_or_else(|e| unavailable(errno(), &e));
    let insns = seccomp::install()
        .unwrap_or_else(|e| unavailable(e.raw_os_error().unwrap_or(0), &format!("seccomp: {e}")));
    if let Err(e) = self_check() {
        unavailable(0, &e);
    }
    if kernel_lacks_pidfd() {
        unavailable(libc::ENOSYS, "pidfd_open：核心要 5.3 以上");
    }
    if !emit(&Event::Ready {
        filter_insns: insns as u32,
        landlock_abi: abi as u32,
    }) {
        std::process::exit(3);
    }

    let mut s = Spawner {
        abi,
        listen: lfd,
        conns: Vec::new(),
        pending: HashMap::new(),
        children: HashMap::new(),
        // SAFETY: `getpid` 沒有參數，也不會失敗。
        me: unsafe { libc::getpid() },
        // SAFETY: `getppid` 沒有參數，也不會失敗。
        parent: unsafe { libc::getppid() },
        // SAFETY: `getuid` 沒有參數，也不會失敗。
        uid: unsafe { libc::getuid() },
        lost: false,
        test_delay_us: test_child_delay_us(),
        test_panic: test_child_panic(),
    };
    let mut input: Vec<u8> = Vec::new();

    loop {
        if s.lost {
            s.shutdown(&cpath);
        }
        // 前兩格固定是 stdin 與 signalfd，第三格是監聽 socket；之後依序是連線、狀態 pipe、pidfd。
        let mut fds = vec![
            pollfd(0, libc::POLLIN),
            pollfd(sigfd, libc::POLLIN),
            pollfd(lfd, libc::POLLIN),
        ];
        let conns: Vec<libc::c_int> = s.conns.iter().map(|c| c.fd).collect();
        fds.extend(conns.iter().map(|&fd| pollfd(fd, libc::POLLIN)));
        let mut owners: Vec<(u32, bool)> = Vec::new();
        for (&id, child) in &s.children {
            if child.status >= 0 {
                fds.push(pollfd(child.status, libc::POLLIN));
                owners.push((id, true));
            }
            fds.push(pollfd(child.pidfd, libc::POLLIN));
            owners.push((id, false));
        }
        let timeout = s
            .next_deadline()
            .map(|d| {
                d.saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(i32::MAX as u128) as i32
                    + 1
            })
            .unwrap_or(-1);
        // SAFETY: 指標與長度出自同一個 `fds`，呼叫期間沒有別人借它。
        let n = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) };
        if n < 0 {
            if errno() == libc::EINTR {
                continue;
            }
            eprintln!(
                "nexus-sandbox-spawner: poll: {}",
                std::io::Error::last_os_error()
            );
            s.shutdown(&cpath);
        }
        s.expire(Instant::now());

        if fds[1].revents != 0 {
            s.shutdown(&cpath);
        }
        if fds[0].revents != 0 {
            let mut buf = [0u8; 65536];
            // SAFETY: 指標與長度出自本地的 `buf`。
            let r = unsafe { libc::read(0, buf.as_mut_ptr().cast(), buf.len()) };
            if r == 0 || (r < 0 && errno() != libc::EINTR) {
                s.shutdown(&cpath);
            }
            if r > 0 {
                input.extend_from_slice(&buf[..r as usize]);
                loop {
                    match protocol::take_frame(&mut input) {
                        Ok(Some(payload)) => match protocol::decode_request(&payload) {
                            Ok(request) => s.on_request(request),
                            Err(e) => {
                                eprintln!("nexus-sandbox-spawner: 看不懂的要求：{}", e.0);
                                s.shutdown(&cpath);
                            }
                        },
                        Ok(None) => break,
                        Err(e) => {
                            eprintln!("nexus-sandbox-spawner: 控制通道壞了：{}", e.0);
                            s.shutdown(&cpath);
                        }
                    }
                }
            }
        }
        if fds[2].revents != 0 {
            s.on_accept();
        }
        for (i, &fd) in conns.iter().enumerate() {
            if fds[3 + i].revents != 0 {
                s.on_conn(fd);
            }
        }
        let base = 3 + conns.len();
        for (k, &(id, is_status)) in owners.iter().enumerate() {
            if fds[base + k].revents == 0 {
                continue;
            }
            if is_status {
                if s.children.get(&id).is_some_and(|c| c.status >= 0) {
                    s.on_status(id);
                }
            } else {
                s.on_exit(id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{candidates, tty_nr_of};

    #[test]
    fn tty_nr_comes_from_the_fifth_field_after_the_name() {
        assert_eq!(tty_nr_of("42 (a b) c) S 1 2 3 0 -1 4"), Some(0));
        assert_eq!(tty_nr_of("42 (x) S 1 2 3 34816 -1 4"), Some(34816));
        // 釘欄位位置：session（前一個）、tpgid（後一個）都帶不同的非零值，行程名帶 `)` 與空白；差一格就讀成別的欄位。
        assert_eq!(
            tty_nr_of("42 (we) ird )) S 100 200 300 34817 400 4"),
            Some(34817)
        );
        assert_eq!(tty_nr_of("42 (x) S 1 2 3"), None);
        assert_eq!(tty_nr_of("42 (x) S 1 2 3 x"), None);
        assert_eq!(tty_nr_of("garbage"), None);
    }

    #[test]
    fn a_slash_in_argv0_skips_the_path_search() {
        assert_eq!(
            candidates(b"./rg", &[b"PATH=/usr/bin".to_vec()]),
            vec![b"./rg".to_vec()]
        );
    }

    #[test]
    fn path_comes_from_the_request_and_empty_entries_mean_cwd() {
        let env = vec![b"PATH=/c::/d".to_vec(), b"PATH=/a:/b".to_vec()];
        assert_eq!(
            candidates(b"git", &env),
            vec![b"/c/git".to_vec(), b"./git".to_vec(), b"/d/git".to_vec()]
        );
        assert_eq!(
            candidates(b"git", &[]),
            vec![b"/bin/git".to_vec(), b"/usr/bin/git".to_vec()]
        );
    }
}
