//! 組合行程連宿主的那一條：帶 `--host-socket` 才有。連上之後送 `hello`（版本與監督行程交的 token），宿主回 `hello` 才算連上；
//! 之後這一條上沒有呼叫（`mcp.*` 的 handle 歸 #2699 的後續 PR）。
//!
//! 宿主不在、拒絕這條連線（`rejected`）、送來解不開的框、斷線，都只記一行，然後退避重連，**不結束行程**：宿主不在模型請求的資料路徑上，
//! 組合行程照常服務前台與葉子。退避同對話行程：第一次等 [`BACKOFF_START`]，之後每次加倍，最長 [`BACKOFF_MAX`]；收到宿主的 `hello` 之後回到起點。
//! 單執行緒，跟組合行程的 poll 迴圈同一條：fd 與下一次重連的時刻由 [`HostLink::poll_fds`]、[`HostLink::deadline`] 交出去。

use std::os::fd::{FromRawFd, OwnedFd};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use crate::host_protocol::{
    decode_host_message, encode_client_message, hello, HostMessage, HOST_PROTOCOL_VERSION,
    MAX_FRAME,
};
use nexus_sandbox_spawner::supervisor::process::Chan;
use nexus_sandbox_spawner::sys::pollfd;

/// 第一次重連前等多久。
pub const BACKOFF_START: Duration = Duration::from_millis(200);
/// 重連前最長等多久。
pub const BACKOFF_MAX: Duration = Duration::from_secs(5);
/// 送了 `hello` 之後等宿主回 `hello` 最久多久；過了當作這條連線壞了，斷掉重連。
pub const HELLO_WAIT: Duration = Duration::from_secs(5);

enum State {
    /// 沒有連線：`at` 之後再連。
    Idle { at: Instant },
    /// 送了 `hello`，等宿主回。
    Greeting { chan: Chan, since: Instant },
    /// 宿主回過 `hello`。
    Up { chan: Chan },
}

pub struct HostLink {
    socket: PathBuf,
    /// 監督行程在 `hello` 交的 token；還沒收到就不連。
    token: Option<String>,
    state: State,
    backoff: Duration,
    /// 連上過幾次（含重連）：測試與日誌看得到。
    ups: u32,
}

impl HostLink {
    pub fn new(socket: PathBuf) -> Self {
        Self {
            socket,
            token: None,
            state: State::Idle { at: Instant::now() },
            backoff: BACKOFF_START,
            ups: 0,
        }
    }

    /// 收到監督行程的 token：從這一刻起連宿主。token 是十六進位的 ASCII；不是 UTF-8 的不連，記一行。
    pub fn set_token(&mut self, token: &[u8], now: Instant) {
        match std::str::from_utf8(token) {
            Ok(text) if !text.is_empty() => {
                self.token = Some(text.to_string());
                self.state = State::Idle { at: now };
            }
            _ => say!("監督行程給的 token 是空的或不是 UTF-8，不連宿主"),
        }
    }

    /// 宿主回過 `hello`、現在連著。
    pub fn is_up(&self) -> bool {
        matches!(self.state, State::Up { .. })
    }

    /// 到現在連上過幾次（含重連）。
    pub fn ups(&self) -> u32 {
        self.ups
    }

    /// 下一個要醒來的時刻：該重連了，或等 `hello` 等過頭了。
    pub fn deadline(&self) -> Option<Instant> {
        match &self.state {
            State::Idle { at } => self.token.as_ref().map(|_| *at),
            State::Greeting { since, .. } => Some(*since + HELLO_WAIT),
            State::Up { .. } => None,
        }
    }

    pub fn poll_fds(&self, fds: &mut Vec<libc::pollfd>) {
        let chan = match &self.state {
            State::Greeting { chan, .. } | State::Up { chan } => chan,
            State::Idle { .. } => return,
        };
        let (read, write) = chan.poll_fds();
        if let Some(fd) = read {
            fds.push(pollfd(fd, libc::POLLIN));
        }
        if let Some(fd) = write {
            fds.push(pollfd(fd, libc::POLLOUT));
        }
    }

    pub fn step(&mut self, now: Instant) {
        let next = match &mut self.state {
            State::Idle { at } => {
                if self.token.is_some() && *at <= now {
                    Next::Connect
                } else {
                    Next::Nothing
                }
            }
            State::Greeting { chan, since } => {
                chan.flush();
                let timed_out = now.saturating_duration_since(*since) >= HELLO_WAIT;
                match Self::read(chan) {
                    Read::Frames(frames) => Next::Greeting(frames),
                    Read::Broken(why) => Next::Drop(why),
                    Read::Quiet if timed_out => Next::Drop("宿主沒在時限內回 hello".to_string()),
                    Read::Quiet => Next::Nothing,
                }
            }
            State::Up { chan } => {
                chan.flush();
                match Self::read(chan) {
                    Read::Frames(frames) => Next::Up(frames),
                    Read::Broken(why) => Next::Drop(why),
                    Read::Quiet => Next::Nothing,
                }
            }
        };
        match next {
            Next::Nothing => {}
            Next::Connect => self.connect(now),
            Next::Greeting(frames) => self.on_greeting(frames, now),
            Next::Up(frames) => self.on_up(frames, now),
            Next::Drop(why) => self.drop_link(why, now),
        }
    }

    fn connect(&mut self, now: Instant) {
        let Some(token) = self.token.clone() else {
            return;
        };
        let read = match connect_nonblocking(&self.socket) {
            Ok(fd) => fd,
            Err(err) => {
                self.retry_later(format!("連不上宿主：{err}"), now);
                return;
            }
        };
        let Ok(write) = read.try_clone() else {
            self.retry_later("開不了 fd".to_string(), now);
            return;
        };
        let mut chan = Chan::from_fds(read, write, MAX_FRAME);
        chan.send(&encode_client_message(&hello(&token)));
        self.state = State::Greeting { chan, since: now };
    }

    fn read(chan: &mut Chan) -> Read {
        let (frames, err) = chan.receive_all();
        if let Some(err) = err {
            return Read::Broken(format!("宿主送來解不開的框：{}", err.0));
        }
        if !frames.is_empty() {
            return Read::Frames(frames);
        }
        if chan.read_closed() {
            return Read::Broken("宿主斷線".to_string());
        }
        Read::Quiet
    }

    fn on_greeting(&mut self, frames: Vec<Vec<u8>>, now: Instant) {
        let mut frames = frames.into_iter();
        let Some(first) = frames.next() else {
            return;
        };
        match decode_host_message(&first) {
            Ok(HostMessage::Hello {
                version: HOST_PROTOCOL_VERSION,
            }) => {
                if let State::Greeting { chan, .. } =
                    std::mem::replace(&mut self.state, State::Idle { at: now })
                {
                    self.state = State::Up { chan };
                }
                self.backoff = BACKOFF_START;
                self.ups = self.ups.saturating_add(1);
                say!("連上宿主（第 {} 次）", self.ups);
                self.on_up(frames.collect(), now);
            }
            Ok(HostMessage::Hello { version }) => {
                self.drop_link(format!("宿主的 hello 是第 {version} 版"), now)
            }
            Ok(HostMessage::Rejected { reason }) => {
                self.drop_link(format!("宿主拒絕這條連線：{reason}"), now)
            }
            Ok(_) => self.drop_link("宿主的第一框不是 hello".to_string(), now),
            Err(err) => self.drop_link(format!("宿主送來解不開的訊息：{}", err.0), now),
        }
    }

    fn on_up(&mut self, frames: Vec<Vec<u8>>, now: Instant) {
        for frame in frames {
            match decode_host_message(&frame) {
                Ok(HostMessage::Rejected { reason }) => {
                    self.drop_link(format!("宿主拒絕這條連線：{reason}"), now);
                    return;
                }
                Ok(_) => {}
                Err(err) => {
                    self.drop_link(format!("宿主送來解不開的訊息：{}", err.0), now);
                    return;
                }
            }
        }
    }

    /// 斷掉現在這條、排下一次重連。連上過的那一條斷掉，退避從起點算。
    fn drop_link(&mut self, why: String, now: Instant) {
        if self.is_up() {
            self.backoff = BACKOFF_START;
        }
        self.retry_later(why, now);
    }

    fn retry_later(&mut self, why: String, now: Instant) {
        say!("{why}；{} ms 後重連", self.backoff.as_millis());
        self.state = State::Idle {
            at: now + self.backoff,
        };
        self.backoff = (self.backoff * 2).min(BACKOFF_MAX);
    }
}

/// 非阻塞地連一條 Unix socket：宿主的 listen backlog 滿了、或不在，馬上回錯（`EAGAIN`、`ECONNREFUSED`、`ENOENT`），不擋住組合行程的單執行緒迴圈
/// （擋住它，前台轉送與心跳都會跟著停）。Unix socket 的 `connect` 不會回 `EINPROGRESS`：成功就是連上了。
fn connect_nonblocking(path: &std::path::Path) -> std::io::Result<OwnedFd> {
    use std::os::unix::ffi::OsStrExt;
    // SAFETY：sockaddr_un 是純資料，全零合法。
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    let bytes = path.as_os_str().as_bytes();
    if bytes.len() >= addr.sun_path.len() || bytes.contains(&0) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "socket 路徑太長或含 NUL",
        ));
    }
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (slot, byte) in addr.sun_path.iter_mut().zip(bytes) {
        *slot = *byte as libc::c_char;
    }
    // SAFETY：開一條新的 socket，成功就由 OwnedFd 擁有。
    let raw = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if raw < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY：raw 是剛開的、只有這裡擁有的 fd。
    let fd = unsafe { OwnedFd::from_raw_fd(raw) };
    // SAFETY：只改這個 fd 的旗標。
    let flagged = unsafe {
        let flags = libc::fcntl(raw, libc::F_GETFL);
        libc::fcntl(raw, libc::F_SETFD, libc::FD_CLOEXEC) == 0
            && flags >= 0
            && libc::fcntl(raw, libc::F_SETFL, flags | libc::O_NONBLOCK) == 0
    };
    if !flagged {
        return Err(std::io::Error::last_os_error());
    }
    let len = libc::socklen_t::try_from(std::mem::size_of::<libc::sockaddr_un>())
        .map_err(|_| std::io::Error::other("sockaddr_un 太大"))?;
    // SAFETY：addr 是一份填好的 sockaddr_un，len 是它的大小。
    let rc = unsafe { libc::connect(raw, (&addr as *const libc::sockaddr_un).cast(), len) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(fd)
}

enum Next {
    Nothing,
    Connect,
    Greeting(Vec<Vec<u8>>),
    Up(Vec<Vec<u8>>),
    Drop(String),
}

enum Read {
    Frames(Vec<Vec<u8>>),
    Broken(String),
    Quiet,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_protocol::{encode_host_message, ClientMessage};
    use nexus_sandbox_spawner::protocol::take_frame_within;
    use std::io::{Read as _, Write as _};
    use std::os::unix::net::{UnixListener, UnixStream};

    fn dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("nxl-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn frame_of(payload: &[u8]) -> Vec<u8> {
        let mut out = (payload.len() as u32).to_le_bytes().to_vec();
        out.extend_from_slice(payload);
        out
    }

    fn read_hello(stream: &mut UnixStream) -> ClientMessage {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 256];
        loop {
            if let Some(frame) = take_frame_within(&mut buf, MAX_FRAME).unwrap() {
                return crate::host_protocol::decode_client_message(&frame).unwrap();
            }
            let n = stream.read(&mut chunk).unwrap();
            assert!(n > 0, "客戶端沒送 hello 就斷了");
            buf.extend_from_slice(&chunk[..n]);
        }
    }

    fn pump(link: &mut HostLink, until: impl Fn(&HostLink) -> bool) {
        let end = Instant::now() + Duration::from_secs(10);
        while !until(link) {
            assert!(Instant::now() < end, "等不到");
            link.step(Instant::now());
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// 連上的 fd 是非阻塞、close-on-exec：不靠 backlog 滿的時機，在每個平台都鎖得住「不阻塞」。拿掉 `O_NONBLOCK` 這一條會紅。
    #[test]
    fn the_connected_fd_is_nonblocking_and_close_on_exec() {
        use std::os::fd::AsRawFd;
        let dir = dir("flags");
        let _listener = UnixListener::bind(dir.join("h.sock")).unwrap();
        let fd = connect_nonblocking(&dir.join("h.sock")).expect("連得上");
        // SAFETY：只讀這個 fd 的旗標。
        let (status, descriptor) = unsafe {
            (
                libc::fcntl(fd.as_raw_fd(), libc::F_GETFL),
                libc::fcntl(fd.as_raw_fd(), libc::F_GETFD),
            )
        };
        assert!(
            status >= 0 && status & libc::O_NONBLOCK != 0,
            "沒有 O_NONBLOCK"
        );
        assert!(
            descriptor >= 0 && descriptor & libc::FD_CLOEXEC != 0,
            "沒有 FD_CLOEXEC"
        );
    }

    /// backlog 滿了不擋：連線在另一條執行緒裡跑，逾時就斷言失敗，不讓整個 job 掛到逾時。Linux 上 backlog 滿的阻塞 `connect` 會一直等
    /// （macOS 直接回 `ECONNREFUSED`，所以這一條在 macOS 紅不起來，旗標那一條才是跨平台的鎖）。
    #[test]
    fn connect_never_blocks_even_when_the_listener_backlog_is_full() {
        let dir = dir("backlog");
        let listener = UnixListener::bind(dir.join("h.sock")).unwrap();
        let path = dir.join("h.sock");
        let (done, finished) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut held = Vec::new();
            let mut refused = false;
            for _ in 0..5000 {
                match connect_nonblocking(&path) {
                    Ok(fd) => held.push(fd),
                    Err(_) => {
                        refused = true;
                        break;
                    }
                }
            }
            let _ = done.send((held.len(), refused));
        });
        let (connected, refused) = finished
            .recv_timeout(Duration::from_secs(10))
            .expect("connect 擋住了：backlog 滿了應該馬上回錯，不是等");
        assert!(connected > 0, "一條都沒連上");
        assert!(
            refused || connected == 5000,
            "backlog 滿了要馬上回錯，或一直連得上"
        );
        drop(listener);
        assert!(connect_nonblocking(&dir.join("absent.sock")).is_err());
    }

    #[test]
    fn does_not_connect_before_the_token_arrives() {
        let dir = dir("notoken");
        let listener = UnixListener::bind(dir.join("h.sock")).unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut link = HostLink::new(dir.join("h.sock"));
        assert_eq!(link.deadline(), None);
        link.step(Instant::now());
        assert!(listener.accept().is_err());
    }

    #[test]
    fn says_hello_with_the_token_and_is_up_after_the_host_answers() {
        let dir = dir("up");
        let listener = UnixListener::bind(dir.join("h.sock")).unwrap();
        let mut link = HostLink::new(dir.join("h.sock"));
        link.set_token(b"abc123", Instant::now());
        link.step(Instant::now());
        let (mut host, _) = listener.accept().unwrap();
        assert_eq!(
            read_hello(&mut host),
            ClientMessage::Hello {
                version: HOST_PROTOCOL_VERSION,
                token: "abc123".to_string()
            }
        );
        assert!(!link.is_up());
        host.write_all(&frame_of(&encode_host_message(&HostMessage::Hello {
            version: HOST_PROTOCOL_VERSION,
        })))
        .unwrap();
        pump(&mut link, HostLink::is_up);
        assert_eq!(link.ups(), 1);
    }

    #[test]
    fn retries_with_backoff_when_the_host_is_absent_and_connects_when_it_appears() {
        let dir = dir("absent");
        let mut link = HostLink::new(dir.join("h.sock"));
        let start = Instant::now();
        link.set_token(b"t", start);
        link.step(start);
        assert_eq!(link.deadline(), Some(start + BACKOFF_START));
        link.step(start + BACKOFF_START);
        assert_eq!(
            link.deadline(),
            Some(start + BACKOFF_START + BACKOFF_START * 2)
        );
        let listener = UnixListener::bind(dir.join("h.sock")).unwrap();
        pump(&mut link, |l| matches!(l.state, State::Greeting { .. }));
        let (_host, _) = listener.accept().unwrap();
    }

    #[test]
    fn a_rejection_or_a_hangup_schedules_another_try_and_a_later_hello_resets_the_backoff() {
        let dir = dir("redo");
        let listener = UnixListener::bind(dir.join("h.sock")).unwrap();
        let mut link = HostLink::new(dir.join("h.sock"));
        link.set_token(b"t", Instant::now());
        link.step(Instant::now());
        let (mut host, _) = listener.accept().unwrap();
        read_hello(&mut host);
        host.write_all(&frame_of(&encode_host_message(&HostMessage::Rejected {
            reason: "token 不對".to_string(),
        })))
        .unwrap();
        drop(host);
        pump(&mut link, |l| matches!(l.state, State::Idle { .. }));
        assert_eq!(link.backoff, BACKOFF_START * 2, "拒絕之後退避加倍");

        pump(&mut link, |l| matches!(l.state, State::Greeting { .. }));
        let (mut host, _) = listener.accept().unwrap();
        read_hello(&mut host);
        host.write_all(&frame_of(&encode_host_message(&HostMessage::Hello {
            version: HOST_PROTOCOL_VERSION,
        })))
        .unwrap();
        pump(&mut link, HostLink::is_up);
        assert_eq!(link.backoff, BACKOFF_START);
        drop(host);
        pump(&mut link, |l| !l.is_up());
        pump(&mut link, |l| matches!(l.state, State::Greeting { .. }));
        assert_eq!(link.ups(), 1, "斷線之後重連，還沒回 hello 不算連上");
    }
}
