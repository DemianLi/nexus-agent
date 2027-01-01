//! 組合行程連宿主的那一條：帶 `--host-socket` 才有。連上之後送 `hello`（版本與監督行程交的 token），宿主回 `hello` 才算連上；
//! 連上之後這一條上可以發呼叫（[`HostLink::call`]、[`HostLink::cancel`]），宿主的塊與結果由 [`HostLink::take_events`] 交出去（`mcp_port.rs` 用它代葉子發 `mcp/client`）。
//! 連線斷了，還在跑的呼叫一併作廢，交一筆 [`HostEvent::Down`]；重連之後不自動重發，由擁有的一方決定。
//!
//! 宿主不在、拒絕這條連線（`rejected`）、送來解不開的框、斷線，都只記一行，然後退避重連，**不結束行程**：宿主不在模型請求的資料路徑上，
//! 組合行程照常服務前台與葉子。退避同對話行程：第一次等 [`BACKOFF_START`]，之後每次加倍，最長 [`BACKOFF_MAX`]；收到宿主的 `hello` 之後回到起點。
//! 例外是帶 `quarantined` 的 `rejected`（連上之前或之後收到都算）：這個行程不會再被收，記一行、不再連，呼叫照沒連上回。
//! 單執行緒，跟組合行程的 poll 迴圈同一條：fd 與下一次重連的時刻由 [`HostLink::poll_fds`]、[`HostLink::deadline`] 交出去。

use std::os::fd::{FromRawFd, OwnedFd};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use std::collections::HashSet;

use crate::host_protocol::{
    decode_host_message, encode_client_message, hello, CallError, ClientMessage, HostMessage,
    RejectCode, Side, HOST_PROTOCOL_VERSION, MAX_FRAME,
};
use crate::json::Value;
use nexus_sandbox_spawner::supervisor::process::Chan;
use nexus_sandbox_spawner::sys::pollfd;

/// 第一次重連前等多久。
pub const BACKOFF_START: Duration = Duration::from_millis(200);
/// 重連前最長等多久。
pub const BACKOFF_MAX: Duration = Duration::from_secs(5);
/// 送了 `hello` 之後等宿主回 `hello` 最久多久；過了當作這條連線壞了，斷掉重連。
pub const HELLO_WAIT: Duration = Duration::from_secs(5);

/// 同時最多幾個還沒收到 `result` 的呼叫：宿主一條連線最多 64 個，再多它回 `busy`。
pub const MAX_IN_FLIGHT: usize = 64;
/// 排著沒寫出去的到了這麼多位元組，[`HostLink::call`] 回 [`HostSendError::Paused`]。
pub const SEND_PAUSE: usize = 256 * 1024;

/// 連宿主這條線上發生的事，由 [`HostLink::take_events`] 交出去。
#[derive(Debug, Clone, PartialEq)]
pub enum HostEvent {
    /// 自己發的那一次，串流來的一塊。
    Chunk { id: u64, payload: Value },
    /// 自己發的那一次結束了。
    Result {
        id: u64,
        outcome: Result<Value, CallError>,
    },
    /// 連上過的線斷了：在這之前沒收到 `result` 的呼叫全部作廢，不會再有它們的塊或結果。
    Down,
}

/// 現在發不出去的原因；都不動連線。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostSendError {
    /// 現在沒有連著宿主。
    Down,
    /// 已經有 [`MAX_IN_FLIGHT`] 個呼叫在跑。
    Busy,
    /// 排著沒寫出去的到了 [`SEND_PAUSE`]：等一下再試。
    Paused,
    /// 編出來超過一框。
    TooLarge,
}

enum State {
    /// 沒有連線：`at` 之後再連。
    Idle { at: Instant },
    /// 送了 `hello`，等宿主回。
    Greeting { chan: Chan, since: Instant },
    /// 宿主回過 `hello`。
    Up { chan: Chan },
    /// 宿主說這個行程被隔離了：不再連。
    Quarantined,
}

pub struct HostLink {
    socket: PathBuf,
    /// 監督行程在 `hello` 交的 token；還沒收到就不連。
    token: Option<String>,
    state: State,
    backoff: Duration,
    /// 連上過幾次（含重連）：測試與日誌看得到。
    ups: u32,
    next_id: u64,
    /// 發出去、還沒收到 `result` 的呼叫。
    in_flight: HashSet<u64>,
    events: Vec<HostEvent>,
    /// 擁有的一方消化不了了：先不讀宿主送來的，宿主那邊的寫入會被核心擋住，一路擋回 server。
    read_paused: bool,
}

impl HostLink {
    pub fn new(socket: PathBuf) -> Self {
        Self {
            socket,
            token: None,
            state: State::Idle { at: Instant::now() },
            backoff: BACKOFF_START,
            ups: 0,
            next_id: 1,
            in_flight: HashSet::new(),
            events: Vec::new(),
            read_paused: false,
        }
    }

    /// 在連著的宿主上發一個呼叫，回這一次的 `id`。結果之後由 [`HostLink::take_events`] 交出去。
    pub fn call(
        &mut self,
        service: &str,
        method: &str,
        payload: Value,
    ) -> Result<u64, HostSendError> {
        let State::Up { chan } = &mut self.state else {
            return Err(HostSendError::Down);
        };
        if self.in_flight.len() >= MAX_IN_FLIGHT {
            return Err(HostSendError::Busy);
        }
        if chan.queued() >= SEND_PAUSE {
            return Err(HostSendError::Paused);
        }
        let id = self.next_id;
        let bytes = encode_client_message(&ClientMessage::Call {
            side: Side::Client,
            id,
            service: service.to_string(),
            method: method.to_string(),
            payload,
        });
        if bytes.len() > MAX_FRAME {
            return Err(HostSendError::TooLarge);
        }
        self.next_id += 1;
        chan.send(&bytes);
        self.in_flight.insert(id);
        Ok(id)
    }

    /// 自己發的那一次不要了。宿主照樣回它的 `result`（`cancelled` 或已經做完的結果）；已經結束或斷線作廢的不送。
    pub fn cancel(&mut self, id: u64) {
        if !self.in_flight.contains(&id) {
            return;
        }
        if let State::Up { chan } = &mut self.state {
            chan.send(&encode_client_message(&ClientMessage::Cancel {
                side: Side::Client,
                id,
            }));
        }
    }

    /// 上一次叫之後累積的事。
    pub fn take_events(&mut self) -> Vec<HostEvent> {
        std::mem::take(&mut self.events)
    }

    /// 擁有的一方消化不了時設 `true`：不讀宿主送來的，也不 poll 讀端；消化得了再設回 `false`。
    pub fn set_read_paused(&mut self, paused: bool) {
        self.read_paused = paused;
    }

    /// 還在跑的呼叫數。
    pub fn in_flight(&self) -> usize {
        self.in_flight.len()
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
            State::Up { .. } | State::Quarantined => None,
        }
    }

    pub fn poll_fds(&self, fds: &mut Vec<libc::pollfd>) {
        let chan = match &self.state {
            State::Greeting { chan, .. } | State::Up { chan } => chan,
            State::Idle { .. } | State::Quarantined => return,
        };
        let (read, write) = chan.poll_fds();
        if let Some(fd) = read.filter(|_| !(self.read_paused && self.is_up())) {
            fds.push(pollfd(fd, libc::POLLIN));
        }
        if let Some(fd) = write {
            fds.push(pollfd(fd, libc::POLLOUT));
        }
    }

    pub fn step(&mut self, now: Instant) {
        let next = match &mut self.state {
            State::Quarantined => Next::Nothing,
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
                if self.read_paused {
                    Next::Nothing
                } else {
                    match Self::read(chan) {
                        Read::Frames(frames) => Next::Up(frames),
                        Read::Broken(why) => Next::Drop(why),
                        Read::Quiet => Next::Nothing,
                    }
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
            Ok(HostMessage::Rejected { code, reason }) => self.on_rejected(code, &reason, now),
            Ok(_) => self.drop_link("宿主的第一框不是 hello".to_string(), now),
            Err(err) => self.drop_link(format!("宿主送來解不開的訊息：{}", err.0), now),
        }
    }

    fn on_up(&mut self, frames: Vec<Vec<u8>>, now: Instant) {
        for frame in frames {
            match decode_host_message(&frame) {
                Ok(HostMessage::Rejected { code, reason }) => {
                    self.on_rejected(code, &reason, now);
                    return;
                }
                Ok(HostMessage::Chunk {
                    side: Side::Client,
                    id,
                    payload,
                    ..
                }) if self.in_flight.contains(&id) => {
                    self.events.push(HostEvent::Chunk { id, payload });
                }
                Ok(HostMessage::Result {
                    side: Side::Client,
                    id,
                    outcome,
                }) if self.in_flight.remove(&id) => {
                    self.events.push(HostEvent::Result { id, outcome });
                }
                Ok(_) => {}
                Err(err) => {
                    self.drop_link(format!("宿主送來解不開的訊息：{}", err.0), now);
                    return;
                }
            }
        }
    }

    fn on_rejected(&mut self, code: RejectCode, reason: &str, now: Instant) {
        match code {
            RejectCode::RetryLater => self.drop_link(format!("宿主拒絕這條連線：{reason}"), now),
            RejectCode::Quarantined => {
                if self.is_up() {
                    self.in_flight.clear();
                    self.events.push(HostEvent::Down);
                }
                say!("這個行程被隔離，不再連宿主（{reason}）");
                self.state = State::Quarantined;
            }
        }
    }

    /// 斷掉現在這條、排下一次重連。連上過的那一條斷掉，退避從起點算。
    fn drop_link(&mut self, why: String, now: Instant) {
        if self.is_up() {
            self.backoff = BACKOFF_START;
            self.in_flight.clear();
            self.events.push(HostEvent::Down);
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
    // SAFETY: `sockaddr_un` 只有整數欄位，全零是合法的值。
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
    // SAFETY: `socket` 只收整數，不碰記憶體。
    let raw = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if raw < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `raw` 是 `socket` 剛開成功的，沒有別人持有，交給 `OwnedFd`。
    let fd = unsafe { OwnedFd::from_raw_fd(raw) };
    // SAFETY: 這幾個 `fcntl` 只收整數；`raw` 由 `fd` 持有，還開著。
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
    // SAFETY: `addr` 是填好的 `sockaddr_un`，路徑比 `sun_path` 短、後面留著 NUL；`len` 是它的大小，`connect` 只讀它。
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
pub(crate) mod tests {
    use super::*;
    use crate::host_protocol::{encode_host_message, ClientMessage};
    use nexus_sandbox_spawner::protocol::take_frame_within;
    use std::io::{Read as _, Write as _};
    use std::os::unix::net::{UnixListener, UnixStream};

    pub(crate) fn dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("nxl-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    pub(crate) fn frame_of(payload: &[u8]) -> Vec<u8> {
        let mut out = (payload.len() as u32).to_le_bytes().to_vec();
        out.extend_from_slice(payload);
        out
    }

    pub(crate) fn read_hello(stream: &mut UnixStream) -> ClientMessage {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1]; // 一次一個位元組，不多讀下一框
        loop {
            if let Some(frame) = take_frame_within(&mut buf, MAX_FRAME).unwrap() {
                return crate::host_protocol::decode_client_message(&frame).unwrap();
            }
            let n = stream.read(&mut chunk).unwrap();
            assert!(n > 0, "客戶端沒送 hello 就斷了");
            buf.extend_from_slice(&chunk[..n]);
        }
    }

    pub(crate) fn pump(link: &mut HostLink, until: impl Fn(&HostLink) -> bool) {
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
        // SAFETY: `F_GETFL`、`F_GETFD` 沒有指標參數；`fd` 是活著的 `OwnedFd`。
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

    #[test]
    fn a_path_that_does_not_fit_a_socket_address_is_invalid_input() {
        use std::io::ErrorKind;
        // `sun_path` 在 Linux 是 108 個位元組、macOS 是 104 個，最後一個留給 NUL。
        let room = if cfg!(target_os = "linux") { 108 } else { 104 };
        for (path, kind) in [
            (format!("/{}", "a".repeat(room - 2)), ErrorKind::NotFound),
            (
                format!("/{}", "a".repeat(room - 1)),
                ErrorKind::InvalidInput,
            ),
            ("/a\0b".to_string(), ErrorKind::InvalidInput),
        ] {
            let err = connect_nonblocking(std::path::Path::new(&path)).unwrap_err();
            assert_eq!(err.kind(), kind, "{} 個位元組", path.len());
        }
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

    pub(crate) fn up(tag: &str) -> (HostLink, UnixStream) {
        let dir = dir(tag);
        let listener = UnixListener::bind(dir.join("h.sock")).unwrap();
        let mut link = HostLink::new(dir.join("h.sock"));
        link.set_token(b"abc123", Instant::now());
        link.step(Instant::now());
        let (mut host, _) = listener.accept().unwrap();
        read_hello(&mut host);
        host.write_all(&frame_of(&encode_host_message(&HostMessage::Hello {
            version: HOST_PROTOCOL_VERSION,
        })))
        .unwrap();
        pump(&mut link, HostLink::is_up);
        // 該到的框沒到時兩秒就失敗，不無限卡住。
        host.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        (link, host)
    }

    #[test]
    fn a_call_needs_the_link_up_and_its_chunks_and_result_come_back_as_events() {
        let dir = dir("call-before");
        let mut link = HostLink::new(dir.join("h.sock"));
        assert_eq!(
            link.call("mcp/client", "open", serde_json::json!({})),
            Err(HostSendError::Down)
        );
        let (mut link, mut host) = up("call");
        let id = link
            .call("mcp/client", "open", serde_json::json!({ "name": "a" }))
            .unwrap();
        assert!(matches!(
            read_hello(&mut host),
            ClientMessage::Call { id: got, .. } if got == id
        ));
        for message in [
            HostMessage::Chunk {
                side: Side::Client,
                id,
                seq: 0,
                payload: serde_json::json!("piece"),
            },
            HostMessage::Result {
                side: Side::Client,
                id,
                outcome: Ok(serde_json::json!(null)),
            },
        ] {
            host.write_all(&frame_of(&encode_host_message(&message)))
                .unwrap();
        }
        let mut events = Vec::new();
        let end = Instant::now() + Duration::from_secs(10);
        while events.len() < 2 {
            assert!(Instant::now() < end, "等不到");
            link.step(Instant::now());
            events.extend(link.take_events());
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            events[0],
            HostEvent::Chunk {
                id,
                payload: serde_json::json!("piece")
            }
        );
        assert!(matches!(&events[1], HostEvent::Result { id: got, outcome: Ok(_) } if *got == id));
        assert_eq!(link.in_flight(), 0);
    }

    #[test]
    fn a_dropped_link_loses_the_calls_in_flight_and_says_so_once() {
        let (mut link, host) = up("down");
        link.call("mcp/client", "open", serde_json::json!({}))
            .unwrap();
        assert_eq!(link.in_flight(), 1);
        drop(host);
        let mut events = Vec::new();
        let end = Instant::now() + Duration::from_secs(10);
        while !events.contains(&HostEvent::Down) {
            assert!(Instant::now() < end, "等不到");
            link.step(Instant::now());
            events.extend(link.take_events());
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(link.in_flight(), 0);
        assert_eq!(events.iter().filter(|e| **e == HostEvent::Down).count(), 1);
        assert_eq!(
            link.call("mcp/client", "open", serde_json::json!({})),
            Err(HostSendError::Down)
        );
    }

    #[test]
    fn a_call_too_big_for_one_frame_is_refused_and_a_host_that_stops_reading_pauses_the_sender() {
        let (mut link, _host) = up("limits");
        let huge = "z".repeat(MAX_FRAME + 1);
        assert_eq!(
            link.call("mcp/client", "call", serde_json::json!({ "params": huge })),
            Err(HostSendError::TooLarge)
        );
        assert_eq!(link.in_flight(), 0, "送不出去的不佔編號");
        let body = "q".repeat(100 * 1024);
        let mut sent = 0;
        let refusal = loop {
            match link.call("mcp/client", "call", serde_json::json!({ "params": body })) {
                Ok(_) => sent += 1,
                Err(err) => break err,
            }
            assert!(sent < MAX_IN_FLIGHT, "到上限都沒被擋住");
        };
        assert_eq!(refusal, HostSendError::Paused);
    }

    #[test]
    fn the_sixty_fifth_call_in_flight_is_refused_as_busy() {
        let (mut link, _host) = up("busy");
        for _ in 0..MAX_IN_FLIGHT {
            link.call("mcp/client", "call", serde_json::json!({}))
                .unwrap();
        }
        assert_eq!(
            link.call("mcp/client", "call", serde_json::json!({})),
            Err(HostSendError::Busy)
        );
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
            code: RejectCode::RetryLater,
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

    /// 宿主回的 `rejected` 原文：寫字面值，不經這一版的編碼器。
    const QUARANTINED: &[u8] =
        r#"{"type":"rejected","code":"quarantined","reason":"x"}"#.as_bytes();

    /// 照事件迴圈的樣子一直 step 過好幾次退避的時間，數這段期間新連進來幾條。
    fn reconnects(link: &mut HostLink, listener: &UnixListener) -> usize {
        listener.set_nonblocking(true).unwrap();
        let end = Instant::now() + BACKOFF_START * 8;
        let mut held = Vec::new();
        while Instant::now() < end {
            link.step(Instant::now());
            if let Ok((stream, _)) = listener.accept() {
                held.push(stream);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        held.len()
    }

    /// 收到 `quarantined` 的那一條連線之前發生過什麼。
    #[derive(Debug, Clone, Copy)]
    enum Earlier {
        Nothing,
        /// 被 `retry_later` 拒過一次。
        Rejected,
        /// 連上過，斷線了。
        HungUp,
    }

    fn quarantine_stops(earlier: Earlier, greeted: bool) {
        let case = format!("{earlier:?}-{greeted}");
        let dir = dir(&format!("q-{case}"));
        let listener = UnixListener::bind(dir.join("h.sock")).unwrap();
        let mut link = HostLink::new(dir.join("h.sock"));
        link.set_token(b"t", Instant::now());
        let accept = |link: &mut HostLink| {
            pump(link, |l| matches!(l.state, State::Greeting { .. }));
            let (mut host, _) = listener.accept().unwrap();
            read_hello(&mut host);
            host
        };
        let hello = HostMessage::Hello {
            version: HOST_PROTOCOL_VERSION,
        };
        match earlier {
            Earlier::Nothing => {}
            Earlier::Rejected => {
                let mut host = accept(&mut link);
                send_host(
                    &mut host,
                    &HostMessage::Rejected {
                        code: RejectCode::RetryLater,
                        reason: "沒有登記".into(),
                    },
                );
                pump(&mut link, |l| matches!(l.state, State::Idle { .. }));
            }
            Earlier::HungUp => {
                let mut host = accept(&mut link);
                send_host(&mut host, &hello);
                pump(&mut link, HostLink::is_up);
                drop(host);
                pump(&mut link, |l| !l.is_up());
                assert_eq!(link.take_events(), [HostEvent::Down], "{case}");
            }
        }
        let mut host = accept(&mut link);
        if greeted {
            send_host(&mut host, &hello);
            pump(&mut link, HostLink::is_up);
            link.call("mcp/client", "open", serde_json::json!({}))
                .unwrap();
        }
        host.write_all(&frame_of(QUARANTINED)).unwrap();
        let events = drain(&mut link);
        let expected: &[HostEvent] = if greeted { &[HostEvent::Down] } else { &[] };
        assert_eq!(events, expected, "{case}");
        assert_eq!(reconnects(&mut link, &listener), 0, "{case}");
        assert_eq!(link.deadline(), None, "{case}: 沒有要醒來的時刻");
        let mut fds = Vec::new();
        link.poll_fds(&mut fds);
        assert!(fds.is_empty(), "{case}");
        assert_eq!(link.in_flight(), 0, "{case}");
        assert_eq!(
            link.call("mcp/client", "open", serde_json::json!({})),
            Err(HostSendError::Down),
            "{case}"
        );
    }

    /// 第一條連線就收到、先失敗過、先連上又斷線過（宿主重起走的路），每一種都在 `hello` 之前與之後各收一次。
    #[test]
    fn a_quarantine_before_or_after_the_hello_stops_the_link_for_good() {
        std::thread::scope(|scope| {
            for earlier in [Earlier::Nothing, Earlier::Rejected, Earlier::HungUp] {
                for greeted in [false, true] {
                    scope.spawn(move || quarantine_stops(earlier, greeted));
                }
            }
        });
    }

    /// `quarantined` 後面同一批還有解不開的框：不當成斷線，照樣不再連。
    #[test]
    fn frames_after_a_quarantine_in_the_same_batch_do_not_bring_the_link_back() {
        for greeted in [false, true] {
            let mut link = HostLink::new(dir("q-batch").join("h.sock"));
            link.set_token(b"t", Instant::now());
            let (near, _far) = UnixStream::pair().unwrap();
            let chan = Chan::from_fds(near.try_clone().unwrap().into(), near.into(), MAX_FRAME);
            let frames = vec![QUARANTINED.to_vec(), b"[".to_vec()];
            if greeted {
                link.state = State::Up { chan };
                link.on_up(frames, Instant::now());
            } else {
                link.state = State::Greeting {
                    chan,
                    since: Instant::now(),
                };
                link.on_greeting(frames, Instant::now());
            }
            assert_eq!(link.deadline(), None, "連上之後：{greeted}");
            let expected: &[HostEvent] = if greeted { &[HostEvent::Down] } else { &[] };
            assert_eq!(link.take_events(), expected, "連上之後：{greeted}");
        }
    }

    #[test]
    fn a_retry_later_keeps_reconnecting_until_the_identity_arrives() {
        let retry_later =
            r#"{"type":"rejected","code":"retry_later","reason":"沒有登記"}"#.as_bytes();
        let dir = dir("retry-later");
        let listener = UnixListener::bind(dir.join("h.sock")).unwrap();
        let mut link = HostLink::new(dir.join("h.sock"));
        link.set_token(b"t", Instant::now());
        for _ in 0..3 {
            pump(&mut link, |l| matches!(l.state, State::Greeting { .. }));
            let (mut host, _) = listener.accept().unwrap();
            read_hello(&mut host);
            host.write_all(&frame_of(retry_later)).unwrap();
            pump(&mut link, |l| matches!(l.state, State::Idle { .. }));
        }
        // 身分到了就連上；連上之後才收到的、連上過再連還沒回 `hello` 就收到的，也都重連。
        for greeted in [true, false, true, false] {
            pump(&mut link, |l| matches!(l.state, State::Greeting { .. }));
            let (mut host, _) = listener.accept().unwrap();
            read_hello(&mut host);
            if greeted {
                send_host(
                    &mut host,
                    &HostMessage::Hello {
                        version: HOST_PROTOCOL_VERSION,
                    },
                );
                pump(&mut link, HostLink::is_up);
            }
            host.write_all(&frame_of(retry_later)).unwrap();
            pump(&mut link, |l| matches!(l.state, State::Idle { .. }));
        }
        pump(&mut link, |l| matches!(l.state, State::Greeting { .. }));
        assert_eq!(link.ups(), 2);
    }

    pub(crate) fn host_quiet(host: &mut UnixStream) -> bool {
        host.set_nonblocking(true).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        let mut byte = [0u8; 1];
        let quiet = matches!(host.read(&mut byte), Err(err) if err.kind() == std::io::ErrorKind::WouldBlock);
        host.set_nonblocking(false).unwrap();
        quiet
    }

    fn send_host(host: &mut UnixStream, message: &HostMessage) {
        host.write_all(&frame_of(&encode_host_message(message)))
            .unwrap();
    }

    fn drain(link: &mut HostLink) -> Vec<HostEvent> {
        for _ in 0..20 {
            link.step(Instant::now());
            std::thread::sleep(Duration::from_millis(5));
        }
        link.take_events()
    }

    fn chunk_msg(side: Side, id: u64) -> HostMessage {
        HostMessage::Chunk {
            side,
            id,
            seq: 0,
            payload: serde_json::json!("p"),
        }
    }

    fn result_msg(side: Side, id: u64) -> HostMessage {
        HostMessage::Result {
            side,
            id,
            outcome: Ok(serde_json::json!(null)),
        }
    }

    #[test]
    fn cancel_reaches_the_host_only_for_a_call_still_in_flight() {
        let (mut link, mut host) = up("cancel-gate");
        let id = link
            .call("mcp/client", "open", serde_json::json!({}))
            .unwrap();
        read_hello(&mut host);
        link.cancel(id + 100);
        link.step(Instant::now());
        assert!(host_quiet(&mut host), "不認得的編號不送");
        link.cancel(id);
        link.step(Instant::now());
        assert!(
            matches!(read_hello(&mut host), ClientMessage::Cancel { id: got, .. } if got == id)
        );
        send_host(&mut host, &result_msg(Side::Client, id));
        drain(&mut link);
        link.cancel(id);
        link.step(Instant::now());
        assert!(host_quiet(&mut host), "已結束的不送");
        let mut down = HostLink::new(dir("cancel-down").join("h.sock"));
        down.cancel(1);
        assert!(!down.is_up(), "沒連上時取消不出事");
    }

    #[test]
    fn host_frames_only_count_for_the_clients_own_calls_in_flight_and_a_result_counts_once() {
        let (mut link, mut host) = up("filter");
        let id = link
            .call("mcp/client", "open", serde_json::json!({}))
            .unwrap();
        read_hello(&mut host);
        send_host(&mut host, &chunk_msg(Side::Host, id));
        send_host(&mut host, &result_msg(Side::Host, id));
        send_host(&mut host, &chunk_msg(Side::Client, id + 50));
        send_host(&mut host, &result_msg(Side::Client, id + 50));
        send_host(
            &mut host,
            &HostMessage::Hello {
                version: HOST_PROTOCOL_VERSION,
            },
        );
        assert!(
            drain(&mut link).is_empty(),
            "別的邊、不認得的編號、多餘的 hello 都不成事件"
        );
        assert_eq!(link.in_flight(), 1);
        send_host(&mut host, &chunk_msg(Side::Client, id));
        send_host(&mut host, &result_msg(Side::Client, id));
        send_host(&mut host, &result_msg(Side::Client, id));
        send_host(&mut host, &chunk_msg(Side::Client, id));
        let events = drain(&mut link);
        assert_eq!(events.len(), 2, "{events:?}");
        assert!(matches!(events[0], HostEvent::Chunk { .. }));
        assert!(matches!(events[1], HostEvent::Result { .. }));
        assert_eq!(link.in_flight(), 0);
    }

    #[test]
    fn a_rejection_or_garbage_while_up_drops_the_link_once_with_down() {
        for (tag, bytes) in [
            (
                "up-rej",
                frame_of(&encode_host_message(&HostMessage::Rejected {
                    code: RejectCode::RetryLater,
                    reason: "x".into(),
                })),
            ),
            ("up-bad", frame_of(b"not a message")),
        ] {
            let (mut link, mut host) = up(tag);
            link.call("mcp/client", "open", serde_json::json!({}))
                .unwrap();
            host.write_all(&bytes).unwrap();
            let events = drain(&mut link);
            assert_eq!(events, vec![HostEvent::Down], "{tag}");
            assert!(!link.is_up(), "{tag}");
            assert_eq!(link.in_flight(), 0, "{tag}");
        }
    }

    #[test]
    fn a_failed_greeting_drops_without_down_and_a_pause_only_stops_reading_while_up() {
        for (tag, message) in [
            (
                "greet-ver",
                HostMessage::Hello {
                    version: HOST_PROTOCOL_VERSION + 1,
                },
            ),
            ("greet-other", chunk_msg(Side::Client, 1)),
        ] {
            let dir = dir(tag);
            let listener = UnixListener::bind(dir.join("h.sock")).unwrap();
            let mut link = HostLink::new(dir.join("h.sock"));
            link.set_token(b"t", Instant::now());
            link.step(Instant::now());
            let (mut host, _) = listener.accept().unwrap();
            read_hello(&mut host);
            let mut fds = Vec::new();
            link.set_read_paused(true);
            link.poll_fds(&mut fds);
            assert_eq!(
                fds.len(),
                1,
                "{tag}: 還在問候時暫停不影響讀端（只有讀端，寫端沒東西要送）"
            );
            send_host(&mut host, &message);
            assert!(drain(&mut link).is_empty(), "{tag}");
            assert!(matches!(link.state, State::Idle { .. }), "{tag}");
        }
        let (mut link, mut host) = up("pause");
        let id = link
            .call("mcp/client", "open", serde_json::json!({}))
            .unwrap();
        read_hello(&mut host);
        let mut open = Vec::new();
        link.poll_fds(&mut open);
        link.set_read_paused(true);
        let mut paused = Vec::new();
        link.poll_fds(&mut paused);
        assert_eq!(paused.len() + 1, open.len(), "暫停時 poll 少一個讀端");
        send_host(&mut host, &result_msg(Side::Client, id));
        assert!(drain(&mut link).is_empty(), "暫停時不讀");
        link.set_read_paused(false);
        let events = drain(&mut link);
        assert!(
            matches!(events.as_slice(), [HostEvent::Result { .. }]),
            "放開之後照收：{events:?}"
        );
    }
}
