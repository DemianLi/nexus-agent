//! 組合行程：一對裡 Rust 的那一個，每條對話一個：
//! 跟監督行程握手、在橋上等葉子（[`crate::pair`]）、把 `bind` 經橋轉成 `attach`、把前台的連線原樣轉給葉子（[`forward`]），
//! 帶 `--tree` 時另外在行程裡跑內核（[`kernel_host`]）。
//! 監督行程帶 `--composition` 時起它（harness 的 process-model 開了 `composition` 才會帶）。監督行程帶 `--host` 時（見 `--host-socket`）連宿主。
//!
//! ```text
//! nexus-composition --socket <路徑> --pair-socket <路徑> --leaf-socket <路徑> [--tree <路徑>] [--session-log-root <目錄>] [--host-socket <路徑>] [--approval-ledger] [--mcp-approval <路徑>]
//! ```
//!
//! `--socket` 是前台連的（這裡 listen），`--pair-socket` 是橋（這裡 listen、葉子連進來），`--leaf-socket` 是葉子自己 listen 的資料 socket。
//! `--tree` 選填：給了就在這個行程裡跑內核，照那份期望樹對葉子發 `begin`、`apply`、`dispose`（[`kernel_host`]）；
//! 沒給就沒有內核。`--host-socket` 選填：給了就連宿主（[`host_link`]），宿主不在只記一行、退避重連。`--session-log-root` 選填：給了橋上才收會話日誌的四個 method（`log_port.rs`），葉子只能寫在它底下。
//! `--mcp-approval` 選填：每台 MCP server 的核准設定檔（[`mcp_approval`]），起動時讀一次；加上 `--session-log-root` 時 `mcp_call` 先查核准（[`mcp_check`]），再等它的 `tool/call` 落盤才轉。
//! 橋上一直收核准的兩個 method（`approval_port.rs`）。`--approval-ledger`（不收值）加上 `--session-log-root` 時，
//! 另外拿日誌裡的核准事件對判過的紀錄；監督行程只在葉子的判斷走橋時帶它。
//!
//! 帶 `--host-socket` 時橋上另外收 `mcp_open`／`mcp_call`／`mcp_watch`／`mcp_release`（`mcp_port.rs`）：葉子沒有 MCP 連線，由這裡用自己在宿主上的連線代發。
//!
//! 控制通道是 stdin／stdout，走對話行程那一組訊息（[`nexus_sandbox_spawner::supervisor_protocol`]）。單執行緒、一個 poll 迴圈。
//!
//! - 一起來先綁兩個 socket（舊的先刪掉）再送 `hello`（不宣告 loop 在自己這裡）：監督行程讀到 `hello` 時兩個 socket 都已經在聽。
//!   監督行程的第一框要是同一版的 `hello`；它帶的 token 是連宿主用的（[`host_link`]），沒帶 `--host-socket` 就用不到。
//! - `leaf{pid}`：交給橋，橋只認這個 pid 的連線；已經連著的葉子斷掉。
//! - `ready` 每個葉子送一次：葉子在橋上驗過、而且送了第一則 `register`（清單可以是空的）之後。第一則 `ready` 之前不收前台的連線。
//! - `bind`（第一則 `ready` 之後才合法）：thread 記第一次的，之後每一則都要相同。
//!   - 現在的葉子驗過並 `register` 了、還沒綁過：馬上在橋上 `attach`，葉子回成功才送 `bound`。
//!   - 沒有這樣的葉子（斷了、換了還沒到）：留著，等葉子 `register` 那一刻再 `attach`；帶 `--tree` 時還要等期望樹 settled（[`kernel_host::KernelHost::settled`]）。
//!   - 葉子回 `attach` 錯、或 `attach` 送不出去（橋上排著的到了暫停線、編出來超過一框）：記一行，以 4 結束（[`EXIT_ATTACH`]）。監督行程不會再送 `bind`，留著只會讓這一對
//!     停在等 `bound`；結束了監督行程才收得到、才回 `down`。
//!   - 葉子回之前斷線（或要送時已經不在橋上）：記一行，不送 `bound`，照活；那則 `bind` 不替下一個葉子重試。
//! - 心跳：收到第一則 `bind` 起每 [`HEARTBEAT`] 送一次，之後不停。
//! - `drain`：不該送到這裡（只有宣告 loop 的行程回答），記一行、不理。
//! - `approve`：一般核准開了核准帳本或 MCP 核准檢查才記下；「結果不明」的回答只對問題簿（[`questions`]），不算一張核准。都回 `approved`。
//! - 葉子斷線：照活，等下一則 `leaf{pid}`；問題簿清空。
//! - 協定錯誤（回 3）：第一框不是同一版的 `hello`；解不開的框或訊息；第一則 `ready` 之前的 `bind`；thread 不同或不是 UTF-8 的 `bind`；
//!   現在的葉子已經綁了、`attach` 還沒回、或已經有一則留著時又來的 `bind`。
//! - stdin 讀到 EOF 或收到 SIGTERM：帶 `--tree` 且葉子還連著時，先對葉子發 `dispose` 卸掉整棵樹、等回報，最多 [`kernel_host::WIND_DOWN`]
//!   （等的時候再收到 SIGTERM 就不等了）；然後刪掉兩個 socket、回 0。

#![forbid(unsafe_code)]

macro_rules! say {
    ($($arg:tt)*) => { errln!("nexus-composition: {}", format_args!($($arg)*)) };
}

mod approval_gate;
mod approval_port;
pub mod forward;
pub mod host_link;
pub mod kernel_host;
pub mod leaf_exec;
mod log_port;
mod mcp_approval;
mod mcp_check;
mod mcp_port;
mod outcome_choice;
pub mod questions;
mod unknown_calls;

use crate::pair::{Failure, Pair, PairEvent, SendError};
use crate::sys;
use approval_port::ApprovalPort;
use forward::Forward;
use host_link::HostLink;
use kernel_host::KernelHost;
use leaf_exec::LEAF_METHODS;
use log_port::LogPort;
use mcp_port::McpPort;
use nexus_sandbox_spawner::supervisor::process::Chan;
use nexus_sandbox_spawner::supervisor_protocol::{
    decode_conversation_command, encode_conversation_report, Answer, ConversationCommand,
    ConversationReport, Receipt, PROTOCOL_VERSION,
};
use nexus_sandbox_spawner::sys::pollfd;
use questions::Questions;
use rustix::fs::{fcntl_getfl, fcntl_setfl, OFlags};
use rustix::io::{fcntl_setfd, FdFlags};
use rustix::net::{AddressFamily, SocketAddrUnix, SocketType};
use std::ffi::OsString;
use std::io::{PipeReader, Read};
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// 綁定之後多久送一次心跳；跟對話行程相同。
pub const HEARTBEAT: Duration = Duration::from_secs(1);

pub const EXIT_PROTOCOL: i32 = 3;

/// `attach` 明確失敗（葉子回錯、或送不出去；葉子已經不在橋上的不算）的結束碼。
pub const EXIT_ATTACH: i32 = 4;

const USAGE: &str =
    "nexus-composition --socket <路徑> --pair-socket <路徑> --leaf-socket <路徑> [--tree <路徑>] [--session-log-root <目錄>] [--host-socket <路徑>] [--approval-ledger] [--mcp-approval <路徑>]";

/// 開一條非阻塞的管線，收到 SIGTERM 就寫一個 byte 進去叫醒迴圈；回讀端。
fn watch_sigterm() -> std::io::Result<PipeReader> {
    let (read, write) = std::io::pipe()?;
    set_nonblocking(&read)?;
    set_nonblocking(&write)?;
    sys::write_on_sigterm(write.into())?;
    Ok(read)
}

fn set_nonblocking(fd: impl AsFd) -> std::io::Result<()> {
    let flags = fcntl_getfl(&fd)?;
    Ok(fcntl_setfl(&fd, flags | OFlags::NONBLOCK)?)
}

/// 非阻塞、close-on-exec 地連一個 Unix socket：對方的 backlog 滿了、或不在，馬上回錯（`EAGAIN`、`ECONNREFUSED`、`ENOENT`），不擋住迴圈。
/// Unix socket 的 `connect` 不會回 `EINPROGRESS`：成功就是連上了。行程是單執行緒、不 fork，`socket()` 之後才設 `FD_CLOEXEC` 沒有空窗。
/// 路徑放不進位址或含 NUL 時回 `InvalidInput`，文字是 `too_long`。
fn connect_unix(path: &Path, too_long: &'static str) -> std::io::Result<OwnedFd> {
    // rustix 收得下剛好填滿、沒留 NUL 的路徑，標準函式庫不收：長度照標準函式庫的。
    if std::os::unix::net::SocketAddr::from_pathname(path).is_err() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            too_long,
        ));
    }
    let addr = SocketAddrUnix::new(path)?;
    let fd = rustix::net::socket(AddressFamily::UNIX, SocketType::STREAM, None)?;
    fcntl_setfd(&fd, FdFlags::CLOEXEC)?;
    set_nonblocking(&fd)?;
    rustix::net::connect(&fd, &addr)?;
    Ok(fd)
}

/// 監督行程接在 stdin、stdout 上的控制通道。用的是 dup 出來的 fd（close-on-exec）；原來的兩個開著到行程結束。
fn control_channel() -> std::io::Result<Chan> {
    Ok(Chan::from_fds(
        std::io::stdin().as_fd().try_clone_to_owned()?,
        std::io::stdout().as_fd().try_clone_to_owned()?,
        nexus_sandbox_spawner::protocol::MAX_FRAME,
    ))
}

struct Args {
    socket: PathBuf,
    pair_socket: PathBuf,
    leaf_socket: PathBuf,
    tree: Option<PathBuf>,
    session_log_root: Option<PathBuf>,
    host_socket: Option<PathBuf>,
    approval_ledger: bool,
    mcp: McpPort,
}

fn parse(args: Vec<OsString>) -> Result<Args, String> {
    let mut args = args.into_iter();
    let (mut socket, mut pair_socket, mut leaf_socket, mut tree) = (None, None, None, None);
    let mut session_log_root = None;
    let mut host_socket = None;
    let mut approval_ledger = false;
    let mut approvals = mcp_approval::Approvals::default();
    let mut checked = false;
    while let Some(arg) = args.next() {
        if arg == "--approval-ledger" {
            approval_ledger = true;
            continue;
        }
        if arg == "--mcp-approval" {
            checked = true;
            let path = PathBuf::from(args.next().ok_or("--mcp-approval 要一個路徑")?);
            approvals = mcp_approval::load(&path)?;
            continue;
        }
        let slot = match arg.to_str() {
            Some("--socket") => &mut socket,
            Some("--pair-socket") => &mut pair_socket,
            Some("--leaf-socket") => &mut leaf_socket,
            Some("--tree") => &mut tree,
            Some("--session-log-root") => &mut session_log_root,
            Some("--host-socket") => &mut host_socket,
            _ => return Err(format!("不認得的參數 {}", arg.to_string_lossy())),
        };
        let path = args
            .next()
            .ok_or_else(|| format!("{} 要一個路徑", arg.to_string_lossy()))?;
        *slot = Some(PathBuf::from(path));
    }
    let mut mcp = McpPort::with_approvals(approvals);
    if checked && session_log_root.is_some() {
        mcp.enable_check();
    }
    Ok(Args {
        socket: socket.ok_or("少了 --socket")?,
        pair_socket: pair_socket.ok_or("少了 --pair-socket")?,
        leaf_socket: leaf_socket.ok_or("少了 --leaf-socket")?,
        tree,
        session_log_root,
        host_socket,
        approval_ledger,
        mcp,
    })
}

fn bind(path: &Path) -> std::io::Result<UnixListener> {
    let _ = std::fs::remove_file(path);
    UnixListener::bind(path)
}

struct Composition {
    control: Chan,
    pair: Pair,
    forward: Forward,
    kernel: Option<KernelHost>,
    log: Option<LogPort>,
    approvals: ApprovalPort,
    /// 連宿主的那一條：帶 `--host-socket` 才有。
    host: Option<HostLink>,
    /// 葉子經橋叫 `mcp_*`、這裡代發宿主的 `mcp/client`：帶 `--host-socket` 才收這幾個 method。
    mcp: McpPort,
    /// 「結果不明」的問題與人的回答。
    questions: Questions,
    term: PipeReader,
    /// 收到監督行程的 `hello` 了。
    hello: bool,
    /// 送過第一則 `ready`。
    ready: bool,
    /// 現在的葉子驗過、而且送過 `register`。
    registered: bool,
    /// 第一則 `bind` 的 thread。
    thread: Option<String>,
    /// 留著的 `bind`：等葉子 `register`。
    held: bool,
    /// 還沒回的 `attach`。
    attaching: Option<u64>,
    /// 現在的葉子回過 `attach` 成功。
    bound: bool,
    /// 下一次心跳的時刻；還沒收過 `bind` 是 `None`。
    heartbeat: Option<Instant>,
}

/// 這個平台上沒有核心級檔案限制時的事件文字；有就回 `None`。Linux 的限制由 spawner 上的 Landlock 提供，其他平台沒有，要明說，不靜默略過。
pub fn confinement_notice() -> Option<&'static str> {
    if cfg!(target_os = "linux") {
        None
    } else {
        Some("沒有核心級檔案限制：這個平台沒有 Landlock，組合行程不受檔案限制")
    }
}

/// 跑組合行程，回結束碼：0 是 stdin 讀到 EOF 或收到 SIGTERM；1 是綁不了 socket；2 是參數不對；3 是協定錯誤（[`EXIT_PROTOCOL`]）；4 是 `attach` 明確失敗（[`EXIT_ATTACH`]）。
pub fn run(args: Vec<OsString>) -> i32 {
    let args = match parse(args) {
        Ok(args) => args,
        Err(err) => {
            say!("{err}\n用法：{USAGE}");
            return 2;
        }
    };
    if let Some(notice) = confinement_notice() {
        say!("{notice}");
    }
    if let Some(notice) = mcp_approval::repeatable_notice(args.mcp.approvals()) {
        say!("{notice}");
    }
    let mut control = match control_channel() {
        Ok(control) => control,
        Err(err) => {
            say!("起不來：{err}");
            return 1;
        }
    };
    let kernel = match args
        .tree
        .as_deref()
        .map(|path| KernelHost::open(path, Instant::now()))
    {
        None => None,
        Some(Ok(kernel)) => Some(kernel),
        Some(Err(err)) => {
            say!("--tree 不合：{err}\n用法：{USAGE}");
            return 2;
        }
    };
    let opened = watch_sigterm().and_then(|term| {
        let log = args
            .session_log_root
            .clone()
            .map(|root| LogPort::start(root, args.approval_ledger, args.mcp.checks()))
            .transpose()?;
        let mut methods: Vec<&str> = approval_port::METHODS.to_vec();
        if kernel.is_some() {
            methods.extend(LEAF_METHODS);
        }
        if log.is_some() {
            methods.extend(log_port::METHODS);
        }
        if args.host_socket.is_some() {
            methods.extend(mcp_port::METHODS);
        }
        let pair = Pair::new(bind(&args.pair_socket)?, &methods)?;
        // 橋的 socket 是這個行程剛建的檔：前台的那一個起不來就一起刪掉。
        let forward = bind(&args.socket)
            .and_then(|front| Forward::new(front, args.leaf_socket.clone()))
            .inspect_err(|_| {
                let _ = std::fs::remove_file(&args.pair_socket);
            })?;
        Ok((term, pair, forward, log))
    });
    let (term, pair, forward, log) = match opened {
        Ok(opened) => opened,
        Err(err) => {
            say!("起不來：{err}");
            return 1;
        }
    };
    control.send(&encode_conversation_report(&ConversationReport::Hello {
        version: PROTOCOL_VERSION,
        runs_loop: false,
    }));
    let mut composition = Composition {
        control,
        pair,
        forward,
        kernel,
        log,
        approvals: if args.approval_ledger {
            ApprovalPort::with_ledger()
        } else {
            ApprovalPort::default()
        },
        host: args.host_socket.clone().map(HostLink::new),
        mcp: args.mcp,
        questions: Questions::default(),
        term,
        hello: false,
        ready: false,
        registered: false,
        thread: None,
        held: false,
        attaching: None,
        bound: false,
        heartbeat: None,
    };
    let code = composition.serve();
    if let Some(log) = composition.log.take() {
        log.stop();
    }
    let _ = std::fs::remove_file(&args.socket);
    let _ = std::fs::remove_file(&args.pair_socket);
    code
}

impl Composition {
    fn report(&mut self, report: &ConversationReport) {
        self.control.send(&encode_conversation_report(report));
    }

    fn serve(&mut self) -> i32 {
        loop {
            if self.control.read_closed() {
                self.wind_down(false);
                return 0;
            }
            let now = Instant::now();
            let deadline = self
                .pair
                .deadline(now)
                .into_iter()
                .chain(self.forward.deadline())
                .chain(self.kernel.as_ref().and_then(KernelHost::deadline))
                .chain(self.heartbeat)
                .chain(self.host.as_ref().and_then(HostLink::deadline))
                .min();
            let (read, write) = self.control.poll_fds();
            let mut fds = vec![
                pollfd(read.unwrap_or(-1), libc::POLLIN),
                pollfd(write.unwrap_or(-1), libc::POLLOUT),
                pollfd(self.term.as_raw_fd(), libc::POLLIN),
            ];
            self.pair.poll_fds(&mut fds);
            self.forward.poll_fds(&mut fds, self.ready, now);
            if let Some(log) = &self.log {
                fds.push(pollfd(log.fd(), libc::POLLIN));
            }
            if let Some(host) = &self.host {
                host.poll_fds(&mut fds);
            }
            let ms = deadline.map_or(-1, |at| {
                let left = at.saturating_duration_since(now);
                if left.is_zero() {
                    0
                } else {
                    libc::c_int::try_from(left.as_millis().max(1)).unwrap_or(libc::c_int::MAX)
                }
            });
            let _ = sys::poll(&mut fds, ms);
            if fds[2].revents != 0 {
                say!("收到 SIGTERM");
                self.wind_down(true);
                return 0;
            }

            self.control.flush();
            let (frames, err) = self.control.receive_all();
            for frame in frames {
                if let Err(code) = self.on_command(&frame) {
                    return code;
                }
            }
            if let Some(err) = err {
                say!("監督行程送來解不開的框：{}", err.0);
                return EXIT_PROTOCOL;
            }
            let now = Instant::now();
            if let Err(code) = self.step_pair(now) {
                return code;
            }
            self.forward.step(&fds, now);
            if let Some(host) = self.host.as_mut() {
                host.step(now);
                self.mcp.on_host(host.take_events());
                self.mcp.pump(&mut self.pair, host);
            }
            if self.heartbeat.is_some_and(|at| at <= now) {
                self.report(&ConversationReport::Heartbeat);
                self.heartbeat = Some(now + HEARTBEAT);
            }
        }
    }

    fn wind_down(&mut self, term_seen: bool) {
        if term_seen {
            let mut sink = [0u8; 16];
            let _ = self.term.read(&mut sink);
        }
        let Some(kernel) = self.kernel.as_mut() else {
            return;
        };
        if !kernel.start_shutdown() {
            return;
        }
        let until = Instant::now() + kernel_host::WIND_DOWN;
        loop {
            let now = Instant::now();
            kernel.run(&mut self.pair, now);
            if kernel.quiet() || now >= until {
                return;
            }
            let mut fds = vec![pollfd(self.term.as_raw_fd(), libc::POLLIN)];
            self.pair.poll_fds(&mut fds);
            let wake = [self.pair.deadline(now), kernel.deadline(), Some(until)]
                .into_iter()
                .flatten()
                .min();
            let ms = wake.map_or(50, |at| {
                libc::c_int::try_from(at.saturating_duration_since(now).as_millis().clamp(1, 50))
                    .unwrap_or(50)
            });
            let _ = sys::poll(&mut fds, ms);
            if fds[0].revents != 0 {
                say!("收尾期間又收到 SIGTERM，不等了");
                return;
            }
            let now = Instant::now();
            for event in self.pair.step(now) {
                kernel.on_event(&mut self.pair, &event, now);
            }
        }
    }

    fn on_command(&mut self, frame: &[u8]) -> Result<(), i32> {
        let command = decode_conversation_command(frame).map_err(|err| {
            say!("監督行程送來解不開的訊息：{}", err.0);
            EXIT_PROTOCOL
        })?;
        if !self.hello {
            return match command {
                ConversationCommand::Hello {
                    version: PROTOCOL_VERSION,
                    token,
                    ..
                } => {
                    self.hello = true;
                    if let Some(host) = self.host.as_mut() {
                        host.set_token(&token, Instant::now());
                    }
                    Ok(())
                }
                ConversationCommand::Hello { version, .. } => {
                    say!("監督行程的 hello 是第 {version} 版，這裡是第 {PROTOCOL_VERSION} 版");
                    Err(EXIT_PROTOCOL)
                }
                _ => {
                    say!("監督行程的第一框不是 hello");
                    Err(EXIT_PROTOCOL)
                }
            };
        }
        match command {
            ConversationCommand::Hello { .. } => say!("監督行程又送了一次 hello，不理"),
            ConversationCommand::Leaf { pid } => {
                self.pair.set_leaf(pid);
                // 同一批裡跟在後面的 `bind` 要看到舊葉子已經斷了。
                self.step_pair(Instant::now())?;
            }
            ConversationCommand::Bind { thread_id } => return self.on_bind(thread_id),
            ConversationCommand::Approve {
                request,
                interrupt_id,
                answer,
            } => {
                let receipt = match answer {
                    Answer::Approval => {
                        if let Some(log) = self.log.as_mut() {
                            log.approved(&interrupt_id);
                        }
                        self.mcp.approved(&interrupt_id);
                        Receipt::Approval
                    }
                    // 不經過上面兩處：那兩處記下的是一張一般核准。
                    Answer::UnknownOutcome { question, answers } => {
                        self.questions.answer(&question, &interrupt_id, &answers)
                    }
                };
                self.report(&ConversationReport::Approved { request, receipt });
            }
            ConversationCommand::Drain => say!("收到 drain：loop 不在這裡，不理"),
            ConversationCommand::Granted { .. } | ConversationCommand::TimedOut { .. } => {
                say!("收到模型請求名額的回答：模型請求不在這裡送，不理")
            }
        }
        Ok(())
    }

    fn on_bind(&mut self, thread_id: Vec<u8>) -> Result<(), i32> {
        if !self.ready {
            say!("ready 之前就收到 bind");
            return Err(EXIT_PROTOCOL);
        }
        let Ok(thread) = String::from_utf8(thread_id) else {
            say!("bind 的 thread 不是 UTF-8");
            return Err(EXIT_PROTOCOL);
        };
        if self.thread.as_ref().is_some_and(|first| *first != thread) {
            say!("bind 的 thread 跟第一次的不同");
            return Err(EXIT_PROTOCOL);
        }
        if self.bound || self.attaching.is_some() || self.held {
            say!("現在的葉子已經綁了（或正在綁）又收到 bind");
            return Err(EXIT_PROTOCOL);
        }
        self.thread = Some(thread);
        if self.heartbeat.is_none() {
            self.heartbeat = Some(Instant::now() + HEARTBEAT);
        }
        if self.registered && self.kernel_settled() {
            self.attach()
        } else {
            self.held = true;
            Ok(())
        }
    }

    fn kernel_settled(&self) -> bool {
        self.kernel.as_ref().is_none_or(KernelHost::settled)
    }

    fn attach(&mut self) -> Result<(), i32> {
        let Some(thread) = self.thread.as_deref() else {
            return Ok(());
        };
        match self.pair.attach(thread) {
            Ok(id) => self.attaching = Some(id),
            // 斷線的事件還排在後面：當成回之前斷線。
            Err(SendError::NotConnected) => say!("attach 要送時葉子已經不在橋上，不送 bound"),
            Err(err) => {
                say!("attach 送不出去（{err:?}）");
                return Err(EXIT_ATTACH);
            }
        }
        Ok(())
    }

    fn step_pair(&mut self, now: Instant) -> Result<(), i32> {
        let events = self.pair.step(now);
        if let Some(kernel) = self.kernel.as_mut() {
            for event in &events {
                kernel.on_event(&mut self.pair, event, now);
            }
            kernel.run(&mut self.pair, now);
        }
        for event in events {
            match event {
                PairEvent::Connected { pid } => say!("葉子 {pid} 連上橋"),
                PairEvent::Registered { tools, hooks } => {
                    say!("葉子登記了 {} 個工具、{} 個 hook", tools.len(), hooks.len());
                    if std::mem::replace(&mut self.registered, true) {
                        continue;
                    }
                    self.ready = true;
                    self.report(&ConversationReport::Ready);
                }
                PairEvent::Finished { id, outcome } if self.attaching == Some(id) => {
                    self.attaching = None;
                    match (outcome, self.thread.clone()) {
                        (Ok(_), Some(thread)) => {
                            self.bound = true;
                            self.report(&ConversationReport::Bound {
                                thread_id: thread.into_bytes(),
                            });
                        }
                        (Err(Failure::Error(err)), _) => {
                            say!("葉子回 attach 錯（{err:?}）");
                            return Err(EXIT_ATTACH);
                        }
                        (outcome, _) => say!("attach 沒成功（{outcome:?}），不送 bound"),
                    }
                }
                PairEvent::Disconnected { reason } => {
                    say!("葉子斷線：{reason:?}");
                    if let Some(log) = self.log.as_mut() {
                        log.disconnected();
                    }
                    self.approvals.disconnected();
                    self.questions.clear();
                    if let Some(host) = self.host.as_mut() {
                        self.mcp.disconnected(host);
                    }
                    self.registered = false;
                    self.bound = false;
                    self.attaching = None;
                }
                PairEvent::Refused { pid, reason } => {
                    say!("橋上不收一條連線（pid {pid:?}）：{reason}")
                }
                PairEvent::Call {
                    id,
                    method,
                    payload,
                    ..
                } => {
                    if approval_port::METHODS.contains(&method.as_str()) {
                        self.approvals.call(id, &method, &payload);
                    } else if let (true, Some(host)) = (
                        mcp_port::METHODS.contains(&method.as_str()),
                        self.host.as_mut(),
                    ) {
                        self.mcp.call(id, &method, &payload, host);
                    } else if let Some(log) = self.log.as_mut() {
                        if log_port::METHODS.contains(&method.as_str()) {
                            log.call(id, &method, &payload);
                        }
                    }
                }
                PairEvent::Cancelled { id } => {
                    if let Some(host) = self.host.as_mut() {
                        self.mcp.cancelled(id, host);
                    }
                }
                PairEvent::Chunk { .. } | PairEvent::Finished { .. } | PairEvent::Resumed => {}
            }
        }
        if let Some(log) = self.log.as_mut() {
            log.pump(&mut self.pair);
            for line in log.audit_lines() {
                self.mcp.record_audit_line(&line);
                self.approvals.record(&line);
            }
            if let Some(host) = self.host.as_mut() {
                for ask in self.mcp.take_asks() {
                    if let Err(why) = log.confirm(ask.id, ask.log, ask.tool_call) {
                        self.mcp.confirmed(ask.id, Err(why), host);
                    }
                }
                for (id, outcome) in log.confirmed() {
                    self.mcp.confirmed(id, outcome, host);
                }
            }
        }
        self.approvals.pump(&mut self.pair);
        if let Some(host) = self.host.as_mut() {
            self.mcp.pump(&mut self.pair, host);
        }
        if self.held && self.registered && self.kernel_settled() {
            self.held = false;
            self.attach()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pair_protocol::{encode, PairMessage, PAIR_PROTOCOL_VERSION};
    use nexus_sandbox_spawner::protocol::{frame, take_frame, MAX_FRAME};
    use nexus_sandbox_spawner::supervisor_protocol::{
        decode_conversation_report, encode_conversation_command, Answered, Choice, UnknownOutcome,
    };
    use std::io::Write;
    use std::os::unix::net::UnixStream;

    fn args(extra: &[&str]) -> Vec<OsString> {
        let base = ["--socket", "a", "--pair-socket", "b", "--leaf-socket", "c"];
        base.iter()
            .chain(extra)
            .map(|arg| OsString::from(*arg))
            .collect()
    }

    #[test]
    fn the_mcp_approval_file_is_read_whole_into_the_mcp_port_or_the_process_does_not_start() {
        let dir = std::env::temp_dir().join(format!("nx-mcp-approval-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let with = |name: &str, content: &[u8]| {
            let path = dir.join(name);
            std::fs::write(&path, content).unwrap();
            parse(args(&["--mcp-approval", path.to_str().unwrap()]))
        };
        // 雜湊跟 `process-launcher.test.ts` 的同一份內容一樣。
        let name =
            "mcp-approval-b1fd2633512ffa37b9046fb2a9b82b07308b5dd5335038315f21d1f6cda2c25b.json";
        let text = "{\"a\":{\"default\":\"allow\",\"exempt\":[]}}\n";
        let given = with(name, text.as_bytes()).unwrap();
        assert_eq!(given.mcp.approvals(), &mcp_approval::parse(text).unwrap());
        assert!(parse(args(&[])).unwrap().mcp.approvals().is_empty());
        assert!(with(name, b"{}").is_err(), "內容改過，檔名沒變");
        assert!(with(
            "mcp-approval-021fb596db81e6d02bf3d2586ee3981fe519f275c0ac9ca76bbcf2ebb4097d96.json",
            b"{"
        )
        .is_err());
        assert!(with(
            "mcp-approval-523bd773be6cf7d993ec162864e9cf1b3218442f6ed35ed83a3e449e4e787531.json",
            b"{\"a\xff\":{}}"
        )
        .is_err());
        assert!(parse(args(&[
            "--mcp-approval",
            dir.join("absent").to_str().unwrap()
        ]))
        .is_err());
        // 檔不在：檔名對得上空設定的雜湊也不能當成空設定。
        let gone = dir.join(
            "mcp-approval-44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a.json",
        );
        assert!(parse(args(&["--mcp-approval", gone.to_str().unwrap()])).is_err());
        assert!(parse(args(&["--mcp-approval"])).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 監督行程送過 `hello` 的組合行程，沒有日誌也沒有宿主；另一端是監督行程那一側的控制通道。
    fn greeted(dir: &Path) -> (Composition, UnixStream) {
        let _ = std::fs::remove_dir_all(dir);
        std::fs::create_dir_all(dir).unwrap();
        let (ours, supervisor) = UnixStream::pair().unwrap();
        supervisor
            .set_read_timeout(Some(Duration::from_secs(30)))
            .unwrap();
        let front = bind(&dir.join("front.sock")).unwrap();
        let composition = Composition {
            control: Chan::from_fds(ours.try_clone().unwrap().into(), ours.into(), MAX_FRAME),
            pair: Pair::new(bind(&dir.join("pair.sock")).unwrap(), &[]).unwrap(),
            forward: Forward::new(front, dir.join("leaf.sock")).unwrap(),
            kernel: None,
            log: None,
            approvals: ApprovalPort::default(),
            host: None,
            mcp: McpPort::with_approvals(mcp_approval::Approvals::default()),
            questions: Questions::default(),
            term: std::io::pipe().unwrap().0,
            hello: true,
            ready: false,
            registered: false,
            thread: None,
            held: false,
            attaching: None,
            bound: false,
            heartbeat: None,
        };
        (composition, supervisor)
    }

    #[test]
    fn an_answer_settles_the_open_question_and_a_lost_leaf_forgets_it() {
        let dir = std::env::temp_dir().join(format!("nx-questions-{}", std::process::id()));
        let (mut composition, mut supervisor) = greeted(&dir);
        let item = || questions::Call {
            log: b"t".to_vec(),
            seq: 3,
            call_id: b"old".to_vec(),
            tool: b"w".to_vec(),
        };
        let open = |composition: &mut Composition, random| {
            let items = vec![questions::Item::Call(item())];
            composition.questions.open(items, item(), random).unwrap()
        };
        let mut answer = |composition: &mut Composition, question: &str| {
            let question = question.as_bytes().to_vec();
            let command = ConversationCommand::Approve {
                request: 7,
                interrupt_id: b"i-1".to_vec(),
                answer: Answer::UnknownOutcome {
                    question: question.clone(),
                    answers: vec![Answered {
                        log: b"t".to_vec(),
                        seq: 3,
                        choice: Choice::Redo,
                    }],
                },
            };
            let sent = composition.on_command(&encode_conversation_command(&command));
            assert_eq!(sent, Ok(()));
            let mut buf = Vec::new();
            let payload = loop {
                if let Some(payload) = take_frame(&mut buf).unwrap() {
                    break payload;
                }
                let mut chunk = [0; 256];
                let n = supervisor.read(&mut chunk).unwrap();
                buf.extend_from_slice(&chunk[..n]);
            };
            match decode_conversation_report(&payload).unwrap() {
                ConversationReport::Approved {
                    request: 7,
                    receipt:
                        Receipt::UnknownOutcome {
                            question: got,
                            result,
                        },
                } if got == question => result,
                other => panic!("{other:?}"),
            }
        };
        let first = open(&mut composition, [1; 16]);
        assert_eq!(answer(&mut composition, &first), UnknownOutcome::Recorded);
        let second = open(&mut composition, [2; 16]);

        composition.pair.set_leaf(std::process::id());
        let mut leaf = UnixStream::connect(dir.join("pair.sock")).unwrap();
        let hello = PairMessage::Hello {
            version: PAIR_PROTOCOL_VERSION,
        };
        leaf.write_all(&frame(&encode(&hello))).unwrap();
        let until = Instant::now() + Duration::from_secs(30);
        let wait = |composition: &mut Composition, connected: bool| {
            while composition.pair.connected() != connected {
                assert!(Instant::now() < until, "橋的狀態一直沒變");
                composition.step_pair(Instant::now()).unwrap();
                std::thread::sleep(Duration::from_millis(1));
            }
        };
        wait(&mut composition, true);
        assert_eq!(answer(&mut composition, &first), UnknownOutcome::Repeated);
        drop(leaf);
        wait(&mut composition, false);
        for question in [first, second] {
            assert_eq!(answer(&mut composition, &question), UnknownOutcome::Stale);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn linux_has_no_unconfined_notice() {
        assert_eq!(confinement_notice(), None);
    }

    #[test]
    #[cfg(not(target_os = "linux"))]
    fn other_platforms_say_there_is_no_kernel_file_confinement() {
        assert!(confinement_notice().is_some_and(|text| text.contains("沒有核心級檔案限制")));
    }
}
