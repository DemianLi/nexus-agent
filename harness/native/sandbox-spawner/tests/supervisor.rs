//! 真的監督行程、真的子行程。只在 Linux 跑。
//!
//! 前台與對話行程是兩支假程式：`fake_front`（`examples/`）把監督行程的前台通道轉到這裡聽著的 Unix socket，測試就站在前台的位置；
//! `fake_conversation`（`host/examples/`，要用宿主的協定）照協定回 `ready`／`bound`，之後照 thread id 做事、把收到的 EOF 與 SIGTERM 記進 `<socket>.log`。
//! 等待一律寫成「最多等多久、條件成立就過」，不拿牆鐘時間當斷言。空轉測試例外：固定量兩秒的 CPU tick。

#![cfg(target_os = "linux")]

mod common;

use common::temp_dir;
use nexus_sandbox_spawner::protocol::{frame, take_frame};
use nexus_sandbox_spawner::supervisor::sweep;
use nexus_sandbox_spawner::supervisor_protocol::{
    decode_front_event, encode_front_request, Answer, Answered, Choice, DeathCause, FrontEvent,
    FrontRequest, OpenMode, Receipt, UnknownOutcome, FRONT_EXIT_START, PROTOCOL_VERSION,
};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

const SUPERVISOR: &str = env!("CARGO_BIN_EXE_nexus-supervisor");
const WAIT: Duration = Duration::from_secs(20);

const FRONT_EXIT_FILE: &str = "front-exit";

fn example(name: &str) -> PathBuf {
    Path::new(SUPERVISOR)
        .parent()
        .unwrap()
        .join("examples")
        .join(name)
}

fn wait_until(mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    done()
}

/// 行程不在了，或已經死了、只剩還沒被收的 zombie。
/// 「死了」寫在這裡、不叫 `Member::dead()`：測試的判斷要獨立於被測的判斷。`Z` 而且還有執行緒的行程沒死（主執行緒結束、其他執行緒在跑）。
/// 讀不了不是「不在」：`read_member` 回錯就 panic。
fn gone(pid: i32) -> bool {
    match sweep::read_member(pid).unwrap() {
        None => true,
        Some(member) => member.exited && member.threads <= 1,
    }
}

/// 這個行程累計用掉的 CPU（clock tick）。
fn cpu_ticks(pid: u32) -> u64 {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    let fields: Vec<&str> = stat.rsplit_once(") ").unwrap().1.split(' ').collect();
    // 括號後第 12、13 欄是 utime、stime（stat 的第 14、15 欄）。
    fields[11].parse::<u64>().unwrap() + fields[12].parse::<u64>().unwrap()
}

fn kill(pid: u32, signal: i32) {
    // SAFETY: `kill` 只收整數，不碰記憶體；送給誰由呼叫端負責，都是測試自己起的行程。
    unsafe { libc::kill(pid as i32, signal) };
}

struct Options {
    conversation: PathBuf,
    conversation_args: Vec<String>,
    eof_grace_ms: u64,
    term_grace_ms: u64,
    /// 多給監督行程的參數。
    extra: Vec<&'static str>,
    /// 監督行程的 stderr 丟掉，不寫進 `supervisor.err`。
    discard_stderr: bool,
    /// 監督行程的 stderr 接一條讀端已經關掉的管線：每次寫都是 EPIPE。
    broken_stderr: bool,
    /// 監督行程的 stderr 接一條管線，讀端留在 `Harness::stderr`，測試不讀它就會滿。
    piped_stderr: bool,
    /// 前台連上之後送的 `hello` 版本；`None` 是不送（測試自己送）。
    front_hello: Option<u32>,
    front_ready: bool,
    /// 讀到 `stop-admission` 時回 `admission-stopped`（並略過它，不交給測試）。
    answer_stop_admission: bool,
    /// `--host` 與它的 `--host-arg`；`None` 是不起宿主。
    host: Option<(PathBuf, Vec<String>)>,
    /// 多給監督行程的環境變數。
    env: Vec<(&'static str, PathBuf)>,
    /// `--composition`；`None` 是一條對話一個行程。
    composition: Option<PathBuf>,
    /// 最先起的幾個前台不連進來，依序直接以這些碼結束（[`Harness::front_exits_next_with`]）；不是空的，`Harness::start` 就不等前台連進來。
    front_exits: Vec<i32>,
    front: Option<PathBuf>,
    write_roots: Vec<&'static str>,
    shared_write: Option<&'static str>,
    /// 假對話行程的 `--log-dir`：測試目錄底下的名字。它在規則底下跑，要寫得進去就得是 `write_roots` 之一。
    log_dir: Option<&'static str>,
    oom_score_adj: Option<i32>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            conversation: example("fake_conversation"),
            conversation_args: Vec::new(),
            eof_grace_ms: 300,
            term_grace_ms: 300,
            extra: Vec::new(),
            discard_stderr: false,
            broken_stderr: false,
            piped_stderr: false,
            front_hello: Some(PROTOCOL_VERSION),
            front_ready: true,
            answer_stop_admission: true,
            host: None,
            env: Vec::new(),
            composition: None,
            front_exits: Vec::new(),
            front: None,
            write_roots: Vec::new(),
            shared_write: None,
            log_dir: None,
            oom_score_adj: None,
        }
    }
}

fn harness_with(extra: Vec<&'static str>) -> Harness {
    Harness::start(Options {
        extra,
        ..Options::default()
    })
}

struct Harness {
    child: Child,
    listener: UnixListener,
    front: Option<UnixStream>,
    inbox: Vec<u8>,
    dir: PathBuf,
    stderr: Option<std::fs::File>,
    front_hello: Option<u32>,
    front_ready: bool,
    answer_stop_admission: bool,
    /// 前台最近一次收到的 `hello` 帶的 token。
    front_token: Vec<u8>,
}

impl Harness {
    fn start(options: Options) -> Harness {
        let dir = temp_dir("nsup", "h");
        let listener = UnixListener::bind(dir.join("front.sock")).unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut cmd = Command::new(SUPERVISOR);
        cmd.arg("--run-dir").arg(dir.join("run"));
        cmd.arg("--audit").arg(dir.join("audit.jsonl"));
        cmd.arg("--front")
            .arg(
                options
                    .front
                    .clone()
                    .unwrap_or_else(|| example("fake_front")),
            )
            .arg("--front-arg")
            .arg(dir.join("front.sock"))
            .arg("--front-arg")
            .arg(dir.join(FRONT_EXIT_FILE));
        if !options.front_exits.is_empty() {
            let codes: Vec<String> = options.front_exits.iter().map(i32::to_string).collect();
            std::fs::write(dir.join(FRONT_EXIT_FILE), codes.join("\n")).unwrap();
        }
        cmd.arg("--conversation").arg(&options.conversation);
        for arg in &options.conversation_args {
            cmd.arg("--conversation-arg").arg(arg);
        }
        for name in &options.write_roots {
            let root = dir.join(name);
            std::fs::create_dir_all(&root).unwrap();
            cmd.arg("--conversation-write").arg(&root);
        }
        if let Some(name) = options.shared_write {
            let root = dir.join(name);
            std::fs::create_dir_all(&root).unwrap();
            cmd.arg("--shared-write").arg(&root);
        }
        if let Some(name) = options.log_dir {
            cmd.arg("--conversation-arg").arg("--log-dir");
            cmd.arg("--conversation-arg").arg(dir.join(name));
        }
        cmd.args(["--eof-grace-ms", &options.eof_grace_ms.to_string()]);
        cmd.args([
            "--term-grace-ms",
            &options.term_grace_ms.to_string(),
            "--front-restart-ms",
            "100",
        ]);
        // 預熱池與定時的 `stats` 預設關掉，免得每條測試多一個行程、多出沒預期的訊息；容量固定，不跟著跑測試那台的記憶體變。要測它們的測試從 `extra` 蓋過去。
        cmd.args(["--warm", "0", "--capacity", "64", "--stats-ms", "0"]);
        // 停機時不等前台回答 `stop-admission`：多數測試不讀前台的訊息，等了只會慢；要測它的從 `extra` 蓋過去。
        cmd.args(["--admission-timeout-ms", "0"]);
        if let Some((host, args)) = &options.host {
            cmd.arg("--host").arg(host);
            for arg in args {
                cmd.arg("--host-arg").arg(arg);
            }
            // 退避縮短，免得要測重起的測試等滿一秒。
            cmd.args(["--host-backoff-ms", "50", "--host-backoff-max-ms", "200"]);
        }
        if let Some(composition) = &options.composition {
            cmd.arg("--composition").arg(composition);
        }
        cmd.args(&options.extra);
        cmd.envs(options.env.iter().map(|(name, value)| (name, value)));
        if let Some(value) = options.oom_score_adj {
            let bytes = value.to_string().into_bytes();
            // SAFETY: 閉包在 fork 之後只做 `open`、`write`、`close`，不配置記憶體；路徑是以 NUL 結尾的字面值，`bytes` 在 fork 之前就配置好、由閉包持有。
            unsafe {
                cmd.pre_exec(move || {
                    let fd = libc::open(c"/proc/self/oom_score_adj".as_ptr(), libc::O_WRONLY);
                    if fd < 0
                        || libc::write(fd, bytes.as_ptr().cast(), bytes.len())
                            != bytes.len() as isize
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                    libc::close(fd);
                    Ok(())
                });
            }
        }
        let mut stderr_read = None;
        let stderr = if options.piped_stderr {
            let mut fds = [0; 2];
            // SAFETY: `fds` 正好是 `pipe2` 要寫的兩個 `c_int`。
            assert_eq!(unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) }, 0);
            // SAFETY: `fds[0]` 是 `pipe2` 剛開的讀端，沒有別人持有，交給 `File`。
            stderr_read =
                Some(unsafe { <std::fs::File as std::os::fd::FromRawFd>::from_raw_fd(fds[0]) });
            // SAFETY: `fds[1]` 是 `pipe2` 剛開的寫端，沒有別人持有，交給 `Stdio`。
            Stdio::from(unsafe {
                <std::os::fd::OwnedFd as std::os::fd::FromRawFd>::from_raw_fd(fds[1])
            })
        } else if options.broken_stderr {
            let mut fds = [0; 2];
            // SAFETY: `fds` 正好是 `pipe2` 要寫的兩個 `c_int`。
            assert_eq!(unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) }, 0);
            // SAFETY: `fds[0]` 是 `pipe2` 剛開的讀端，沒有別人持有，關了就不再用。
            unsafe { libc::close(fds[0]) };
            // SAFETY: `fds[1]` 是 `pipe2` 剛開的寫端，沒有別人持有，交給 `Stdio`。
            Stdio::from(unsafe {
                <std::os::fd::OwnedFd as std::os::fd::FromRawFd>::from_raw_fd(fds[1])
            })
        } else if options.discard_stderr {
            Stdio::null()
        } else {
            Stdio::from(std::fs::File::create(dir.join("supervisor.err")).unwrap())
        };
        let child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(stderr)
            .spawn()
            .unwrap();
        let mut harness = Harness {
            child,
            listener,
            front: None,
            inbox: Vec::new(),
            dir,
            stderr: stderr_read,
            front_hello: options.front_hello,
            front_ready: options.front_ready,
            answer_stop_admission: options.answer_stop_admission,
            front_token: Vec::new(),
        };
        if options.front_exits.is_empty() && options.front.is_none() {
            harness.accept_front();
        }
        harness
    }

    fn front_exits_next_with(&self, code: i32) {
        std::fs::write(self.dir.join(FRONT_EXIT_FILE), code.to_string()).unwrap();
    }

    fn pid(&self) -> u32 {
        self.child.id()
    }

    /// 等前台（`fake_front`）連進來；照 `front_hello` 送 `hello`，並收下監督行程的 `hello`。
    fn accept_front(&mut self) {
        self.accept_front_raw();
        if let Some(version) = self.front_hello {
            self.request(&FrontRequest::Hello { version });
            match self.event() {
                FrontEvent::Hello {
                    version: PROTOCOL_VERSION,
                    token,
                } => self.front_token = token,
                other => panic!("前台的第一框要是 hello，拿到 {other:?}"),
            }
            if self.front_ready {
                self.request(&FrontRequest::Ready);
            }
        }
    }

    fn accept_front_raw(&mut self) {
        let deadline = Instant::now() + WAIT;
        loop {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_millis(100)))
                        .unwrap();
                    self.front = Some(stream);
                    self.inbox.clear();
                    return;
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(err) => panic!("前台沒連進來：{err}"),
            }
        }
    }

    fn ensure(&mut self, thread: &str) {
        self.ensure_open(thread, OpenMode::Run);
    }

    fn ensure_open(&mut self, thread: &str, open: OpenMode) {
        self.request(&FrontRequest::Ensure {
            thread_id: thread.as_bytes().to_vec(),
            open,
            shared_root: false,
        });
    }

    fn up_shared(&mut self, thread: &str) -> PathBuf {
        self.request(&FrontRequest::Ensure {
            thread_id: thread.as_bytes().to_vec(),
            open: OpenMode::Run,
            shared_root: true,
        });
        self.up_of(thread)
    }

    fn release(&mut self, thread: &str) {
        self.request(&FrontRequest::Release {
            thread_id: thread.as_bytes().to_vec(),
        });
    }

    fn approve(&mut self, request: u32, thread: &str) {
        self.request(&FrontRequest::Approve {
            request,
            thread_id: thread.as_bytes().to_vec(),
            interrupt_id: b"i-1".to_vec(),
            answer: Answer::Approval,
        });
    }

    fn answer(&mut self, request: u32, thread: &str, interrupt: &str, answer: &Answer) {
        self.request(&FrontRequest::Approve {
            request,
            thread_id: thread.as_bytes().to_vec(),
            interrupt_id: interrupt.as_bytes().to_vec(),
            answer: answer.clone(),
        });
    }

    fn request(&mut self, request: &FrontRequest) {
        self.front
            .as_mut()
            .unwrap()
            .write_all(&frame(&encode_front_request(request)))
            .unwrap();
    }

    /// 只讀開啟，等到 `up`。
    fn up_read_only(&mut self, thread: &str) -> PathBuf {
        self.ensure_open(thread, OpenMode::ReadOnly);
        self.up_of(thread)
    }

    /// 下一則給前台的訊息；前台的連線斷了（監督行程收掉了前台）回 `None`。
    fn next_event(&mut self) -> Option<FrontEvent> {
        let deadline = Instant::now() + WAIT;
        let front = self.front.as_mut().unwrap();
        loop {
            if let Some(payload) = take_frame(&mut self.inbox).unwrap() {
                let event = decode_front_event(&payload).unwrap();
                if event == FrontEvent::StopAdmission && self.answer_stop_admission {
                    let _ = front.write_all(&frame(&encode_front_request(
                        &FrontRequest::AdmissionStopped,
                    )));
                    continue;
                }
                return Some(event);
            }
            let mut buf = [0u8; 4096];
            match front.read(&mut buf) {
                Ok(0) => return None,
                Ok(n) => self.inbox.extend_from_slice(&buf[..n]),
                Err(err) if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    assert!(Instant::now() < deadline, "等不到給前台的訊息");
                }
                Err(_) => return None,
            }
        }
    }

    fn event(&mut self) -> FrontEvent {
        self.next_event().expect("前台的連線斷了")
    }

    /// 要一條 thread、等到 `up`，回 socket 路徑。
    fn up(&mut self, thread: &str) -> PathBuf {
        self.ensure(thread);
        self.up_of(thread)
    }

    /// 等到 `thread` 的 `up`，回 socket 路徑。別的 thread 的 `up` 收下略過：逐出之後替等待的 thread 起的行程，`up` 在它綁好時才送，
    /// 可能排在測試後來要的那條 thread 的 `up` 前面，先後取決於測試多快送出下一個請求。
    fn up_of(&mut self, thread: &str) -> PathBuf {
        loop {
            match self.event() {
                FrontEvent::Up { thread_id, socket } if thread_id == thread.as_bytes() => {
                    return PathBuf::from(String::from_utf8(socket).unwrap());
                }
                FrontEvent::Up { .. } => {}
                other => panic!("要 {thread} 的 up，拿到 {other:?}"),
            }
        }
    }

    /// 要一條 thread、等到 `down`（中間可以先有 `up`），回死因。
    fn down(&mut self, thread: &str) -> DeathCause {
        self.ensure(thread);
        self.down_of(thread)
    }

    fn down_of(&mut self, thread: &str) -> DeathCause {
        loop {
            match self.event() {
                FrontEvent::Down { thread_id, cause } if thread_id == thread.as_bytes() => {
                    return cause
                }
                FrontEvent::Up { thread_id, .. } if thread_id == thread.as_bytes() => {}
                other => panic!("要 {thread} 的 down，拿到 {other:?}"),
            }
        }
    }

    fn audit(&self) -> Vec<String> {
        std::fs::read_to_string(self.dir.join("audit.jsonl"))
            .unwrap_or_default()
            .lines()
            .map(String::from)
            .collect()
    }

    /// 等到稽核裡有一行含 `needle`，回那一行。
    fn audit_line(&self, needle: &str) -> String {
        let mut found = None;
        assert!(
            wait_until(|| {
                found = self.audit().into_iter().find(|line| line.contains(needle));
                found.is_some()
            }),
            "稽核裡沒有含 {needle} 的行：{:?}",
            self.audit()
        );
        found.unwrap()
    }

    fn wait_exit(&mut self) -> ExitStatus {
        let mut status = None;
        assert!(wait_until(|| {
            status = self.child.try_wait().unwrap();
            status.is_some()
        }));
        status.unwrap()
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// 假對話行程的紀錄，濾掉 `hello` 那一行，其他測試照行號比對；要看它用 [`raw_log`]。
fn log(socket: &Path) -> Vec<String> {
    raw_log(socket)
        .into_iter()
        .filter(|line| !line.starts_with("hello "))
        .collect()
}

#[track_caller]
fn wait_host_hello(socket: &Path) {
    assert!(
        wait_until(|| log(socket).contains(&"host hello".to_string())),
        "{:?}",
        raw_log(socket)
    );
}

fn raw_log(socket: &Path) -> Vec<String> {
    std::fs::read_to_string(format!("{}.log", socket.display()))
        .unwrap_or_default()
        .lines()
        .map(String::from)
        .collect()
}

fn logged_pid(socket: &Path, key: &str) -> i32 {
    let mut pid = None;
    assert!(wait_until(|| {
        pid = log(socket).iter().find_map(|line| {
            line.strip_prefix(&format!("{key} "))
                .map(|p| p.parse().unwrap())
        });
        pid.is_some()
    }));
    pid.unwrap()
}

#[test]
fn ensure_binds_and_reports_the_socket_in_a_private_run_dir() {
    let mut h = Harness::start(Options::default());
    let socket = h.up("a");
    assert_eq!(socket.parent().unwrap(), h.dir.join("run"));
    assert_eq!(
        std::fs::metadata(h.dir.join("run")).unwrap().mode() & 0o777,
        0o700
    );
    assert_eq!(log(&socket)[1], "bind a");
    // 已經 up 的再要一次：同一個行程、同一個 socket。
    assert_eq!(h.up("a"), socket);
    assert_eq!(
        log(&socket)
            .iter()
            .filter(|l| l.starts_with("pid "))
            .count(),
        1
    );
    assert!(h.audit().is_empty());
    // 監督行程只有一條執行緒：PDEATHSIG 跟著起子行程的那條執行緒走。
    assert_eq!(
        std::fs::read_dir(format!("/proc/{}/task", h.pid()))
            .unwrap()
            .count(),
        1
    );
}

#[test]
fn nonzero_exit_is_crash_and_audited_with_turns() {
    let mut h = Harness::start(Options::default());
    assert_eq!(h.down("x,turn,turn,exit:3"), DeathCause::Crash);
    let line = h.audit_line("\"thread\":\"x,turn,turn,exit:3\"");
    assert!(line.contains("\"role\":\"conversation\""), "{line}");
    assert!(line.contains("\"cause\":\"crash\""), "{line}");
    assert!(line.contains("\"turns\":2"), "{line}");
    assert!(line.contains("\"exit_code\":3,\"signal\":null"), "{line}");
}

#[test]
fn unasked_clean_exit_is_crash() {
    let mut h = Harness::start(Options::default());
    assert_eq!(h.down("x,exit:0"), DeathCause::Crash);
    assert!(h.audit_line("x,exit:0").contains("\"exit_code\":0"));
}

#[test]
fn killed_by_signal_is_crash() {
    let mut h = Harness::start(Options::default());
    assert_eq!(h.down("x,signal:9"), DeathCause::Crash);
    assert!(h
        .audit_line("x,signal:9")
        .contains("\"exit_code\":null,\"signal\":9"));
}

#[test]
fn dying_before_ready_is_crash_without_up() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--die-before-ready".into()],
        ..Options::default()
    });
    h.ensure("early");
    assert_eq!(h.event(), down(b"early", DeathCause::Crash));
    assert!(h.audit_line("early").contains("\"exit_code\":7"));
}

#[test]
fn failing_to_spawn_is_crash_with_the_error_audited() {
    let mut h = Harness::start(Options {
        conversation: PathBuf::from("/nonexistent/conversation"),
        ..Options::default()
    });
    h.ensure("nope");
    assert_eq!(h.event(), down(b"nope", DeathCause::Crash));
    let line = h.audit_line("nope");
    assert!(
        line.contains("\"pid\":0") && line.contains("\"error\":"),
        "{line}"
    );
}

#[test]
fn undecodable_frame_gets_killed_as_crash() {
    let mut h = Harness::start(Options::default());
    h.ensure("g,garbage");
    assert_eq!(h.event(), down(b"g,garbage", DeathCause::Crash));
    assert!(h.audit_line("g,garbage").contains("\"signal\":9"));
}

#[test]
fn binding_the_wrong_thread_gets_killed_as_crash() {
    let mut h = Harness::start(Options::default());
    h.ensure("w,wrong-bound");
    assert_eq!(h.event(), down(b"w,wrong-bound", DeathCause::Crash));
}

#[test]
fn leader_exit_takes_its_process_group_with_it() {
    let mut h = Harness::start(Options::default());
    let socket = h.up("p,grandchild");
    let grandchild = logged_pid(&socket, "grandchild");
    assert!(!gone(grandchild));
    h.ensure("q,exit:5");
    assert_eq!(h.down_of("q,exit:5"), DeathCause::Crash);
    assert!(!gone(grandchild), "別條對話的群組不受影響");
    // 讓 p 自己結束：它的孫行程跟著群組一起被殺。
    kill(logged_pid(&socket, "pid") as u32, libc::SIGKILL);
    assert_eq!(h.down_of("p,grandchild"), DeathCause::Crash);
    assert!(wait_until(|| gone(grandchild)), "孫行程 {grandchild} 還在");
}

#[test]
fn shutdown_walks_the_teardown_ladder() {
    let mut h = Harness::start(Options::default());
    let plain = h.up("plain");
    let eof = h.up("e,ignore-eof");
    let term = h.up("t,ignore-term,grandchild");
    let grandchild = logged_pid(&term, "grandchild");
    kill(h.pid(), libc::SIGTERM);
    let mut downs = Vec::new();
    for _ in 0..3 {
        match h.event() {
            FrontEvent::Down { thread_id, cause } => {
                downs.push((String::from_utf8(thread_id).unwrap(), cause))
            }
            other => panic!("要 down，拿到 {other:?}"),
        }
    }
    downs.sort_by(|a, b| a.0.cmp(&b.0));
    let names: Vec<&str> = downs.iter().map(|(t, _)| t.as_str()).collect();
    assert_eq!(names, ["e,ignore-eof", "plain", "t,ignore-term,grandchild"]);
    assert!(
        downs
            .iter()
            .all(|(_, cause)| *cause == DeathCause::Shutdown),
        "{downs:?}"
    );
    // 對話行程都收完才收前台：前台讀到 EOF、結束，連線斷掉。
    assert_eq!(h.next_event(), None);
    assert!(h.wait_exit().success());

    // plain 讀到 EOF 就結束；寬限只有幾百毫秒，忙的機器上它可能先收到 SIGTERM，所以只驗第一件事。
    assert_eq!(log(&plain)[2], "eof");
    assert_eq!(log(&eof)[2..], ["eof", "sigterm"]);
    assert_eq!(
        log(&term)[2..],
        [
            "grandchild ".to_string() + &grandchild.to_string(),
            "eof".to_string()
        ]
    );
    assert!(wait_until(|| gone(grandchild)));
    assert!(h
        .audit_line("\"thread\":\"plain\"")
        .contains("\"cause\":\"shutdown\""));
    assert!(h.audit_line("e,ignore-eof").contains("\"exit_code\":0"));
    assert!(h.audit_line("t,ignore-term").contains("\"signal\":9"));
    assert!(h
        .audit_line("\"role\":\"front\"")
        .contains("\"exit_code\":0"));
}

#[test]
fn shutdown_does_not_wait_for_a_conversation_still_starting() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-after-ms".into(), "60000".into()],
        eof_grace_ms: 60_000,
        extra: vec!["--warm", "1"],
        ..Options::default()
    });
    let run = h.dir.join("run");
    let mut socket = None;
    assert!(wait_until(|| {
        socket = std::fs::read_dir(&run)
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                let path = entry.ok()?.path();
                let name = path.to_str()?.strip_suffix(".log")?;
                Some(PathBuf::from(name))
            })
            .find(|socket| log(socket).iter().any(|l| l.starts_with("pid ")));
        socket.is_some()
    }));
    kill(h.pid(), libc::SIGTERM);
    assert!(h.wait_exit().success());
    assert_eq!(log(&socket.unwrap())[1..], ["sigterm"]);
    assert!(h
        .audit_line("\"role\":\"conversation\"")
        .contains("\"cause\":\"shutdown\""));
}

#[test]
fn second_stop_signal_kills_at_once() {
    let mut h = Harness::start(Options {
        eof_grace_ms: 600_000,
        term_grace_ms: 600_000,
        ..Options::default()
    });
    let socket = h.up("t,ignore-term");
    kill(h.pid(), libc::SIGTERM);
    assert!(wait_until(|| log(&socket).contains(&"eof".to_string())));
    kill(h.pid(), libc::SIGINT);
    assert_eq!(h.down_of("t,ignore-term"), DeathCause::Shutdown);
    assert!(h.wait_exit().success());
    assert!(h.audit_line("t,ignore-term").contains("\"signal\":9"));
}

/// 內部觸發的停機（宿主在 `ready` 之前連續失敗到上限）：起一個對話行程，等到 stderr 出現「整台停機」。
/// 前台不回 `admission-stopped`、等前台的期限很長，所以停機卡在等前台那一段，對話行程還活著，也還沒有人送過停止訊號。
fn start_an_internal_shutdown(thread: &str) -> (Harness, PathBuf) {
    let mut h = Harness::start(Options {
        host: fake_host(&["--exit-before-ready", "1"]),
        answer_stop_admission: false,
        eof_grace_ms: 600_000,
        term_grace_ms: 600_000,
        extra: vec![
            "--host-start-failures",
            "2",
            "--host-backoff-ms",
            "1500",
            "--host-backoff-max-ms",
            "1500",
            "--admission-timeout-ms",
            "20000",
        ],
        ..Options::default()
    });
    let a = h.up(thread);
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("整台停機")),
        "{}",
        supervisor_stderr(&h)
    );
    assert_eq!(h.event(), FrontEvent::StopAdmission);
    (h, a)
}

/// 內部觸發的停機之後，操作的人第一次送停止訊號：不當場 SIGKILL，照梯度走，對話行程在 EOF 時自己結束；結束碼還是內部記的 4。
#[test]
fn the_first_stop_signal_after_an_internal_shutdown_runs_the_ladder() {
    let (mut h, a) = start_an_internal_shutdown("a");
    kill(h.pid(), libc::SIGTERM);
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("再收到一次停止訊號才強制")),
        "{}",
        supervisor_stderr(&h)
    );
    assert!(!supervisor_stderr(&h).contains("當場 SIGKILL"));
    assert!(!log(&a).contains(&"eof".to_string()));
    h.request(&FrontRequest::AdmissionStopped);
    assert_eq!(h.down_of("a"), DeathCause::Shutdown);
    assert_eq!(h.wait_exit().code(), Some(4));
    let line = h.audit_line("\"thread\":\"a\"");
    assert!(
        line.contains("\"exit_code\":0") && !line.contains("\"signal\":9"),
        "{line}"
    );
}

/// 內部觸發的停機之後的第二次停止訊號才當場 SIGKILL（對話行程不理 EOF 與 SIGTERM，不靠它自己結束）；結束碼還是 4。
#[test]
fn the_second_stop_signal_after_an_internal_shutdown_kills_everything() {
    let (mut h, _a) = start_an_internal_shutdown("a,ignore-term");
    kill(h.pid(), libc::SIGTERM);
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("再收到一次停止訊號才強制")),
        "{}",
        supervisor_stderr(&h)
    );
    assert!(!supervisor_stderr(&h).contains("當場 SIGKILL"));
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.down_of("a,ignore-term"), DeathCause::Shutdown);
    h.request(&FrontRequest::AdmissionStopped);
    assert_eq!(h.wait_exit().code(), Some(4));
    let line = h.audit_line("\"thread\":\"a,ignore-term\"");
    assert!(line.contains("\"signal\":9"), "{line}");
    assert!(supervisor_stderr(&h).contains("當場 SIGKILL"));
}

/// 另一個內部觸發點：宿主的 `hello` 版本對不上（回 3）。同樣，之後第一次停止訊號不當場 SIGKILL，結束碼還是 3。
#[test]
fn the_first_stop_signal_after_a_host_version_mismatch_does_not_kill() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--version", "99"]),
        answer_stop_admission: false,
        eof_grace_ms: 600_000,
        term_grace_ms: 600_000,
        extra: vec!["--warm", "1", "--admission-timeout-ms", "20000"],
        ..Options::default()
    });
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("整台停機")),
        "{}",
        supervisor_stderr(&h)
    );
    assert_eq!(h.event(), FrontEvent::StopAdmission);
    kill(h.pid(), libc::SIGTERM);
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("再收到一次停止訊號才強制")),
        "{}",
        supervisor_stderr(&h)
    );
    assert!(!supervisor_stderr(&h).contains("當場 SIGKILL"));
    h.request(&FrontRequest::AdmissionStopped);
    assert_eq!(h.wait_exit().code(), Some(3));
}

/// 等前台回 `admission-stopped` 的那一段再收到停止訊號：這時停機還沒開始收對話行程，被當場殺掉的照樣是停機收的，
/// 回 `down(shutdown)`、稽核記 `shutdown`，不算成 `crash`。
#[test]
fn a_second_stop_signal_before_the_front_answers_is_down_shutdown() {
    let mut h = Harness::start(Options {
        answer_stop_admission: false,
        extra: vec!["--admission-timeout-ms", "20000"],
        ..Options::default()
    });
    h.up("a");
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.event(), FrontEvent::StopAdmission);
    kill(h.pid(), libc::SIGINT);
    assert_eq!(h.down_of("a"), DeathCause::Shutdown);
    h.request(&FrontRequest::AdmissionStopped);
    assert!(h.wait_exit().success());
    let line = h.audit_line("\"thread\":\"a\"");
    assert!(
        line.contains("\"cause\":\"shutdown\"") && line.contains("\"signal\":9"),
        "{line}"
    );
}

/// 等前台回答的那一段自己結束的對話行程不是停機收的：照樣是 `crash`。死因在決定收的那一刻才記，不是停機一開始就全部記成 `shutdown`。
/// `--admission-timeout-ms` 拉長：等前台的那一段要蓋住它結束的時刻，不然停機已經開始收它、先記了 `shutdown`。
#[test]
fn a_conversation_that_dies_by_itself_before_the_front_answers_is_a_crash() {
    let mut h = Harness::start(Options {
        answer_stop_admission: false,
        extra: vec!["--admission-timeout-ms", "20000"],
        ..Options::default()
    });
    let thread = "a,wait-go,exit:3";
    let a = h.up(thread);
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.event(), FrontEvent::StopAdmission);
    std::fs::write(format!("{}.go", a.display()), b"").unwrap();
    assert_eq!(h.down_of(thread), DeathCause::Crash);
    h.request(&FrontRequest::AdmissionStopped);
    assert!(h.wait_exit().success());
}

/// 已經被逐出、還在收的對話行程（不理 EOF 與 SIGTERM），停機中再收到停止訊號時被當場殺掉：死因還是原來的 `evicted`，不被蓋成 `shutdown`。
#[test]
fn a_second_stop_signal_keeps_the_cause_of_a_conversation_already_being_collected() {
    let mut h = Harness::start(Options {
        answer_stop_admission: false,
        eof_grace_ms: 600_000,
        term_grace_ms: 600_000,
        extra: vec!["--capacity", "1", "--admission-timeout-ms", "20000"],
        ..Options::default()
    });
    let thread = "a,idle:1000,ignore-term";
    let a = h.up(thread);
    h.ensure("b");
    // 先等到 `eof` 才送停止訊號：`drained` 在停機開始之後才讀到的不記 `evicted`。
    assert!(wait_until(|| log(&a).contains(&"eof".to_string())));
    kill(h.pid(), libc::SIGTERM);
    let mut events = Vec::new();
    loop {
        let event = h.event();
        let last = event == FrontEvent::StopAdmission;
        events.push(event);
        if last {
            break;
        }
    }
    kill(h.pid(), libc::SIGINT);
    loop {
        let event = h.event();
        let last =
            matches!(&event, FrontEvent::Down { thread_id, .. } if thread_id == thread.as_bytes());
        events.push(event);
        if last {
            break;
        }
    }
    assert_eq!(
        events.last(),
        Some(&FrontEvent::Down {
            thread_id: thread.as_bytes().to_vec(),
            cause: DeathCause::Evicted
        }),
        "{events:?}"
    );
    h.request(&FrontRequest::AdmissionStopped);
    assert!(h.wait_exit().success());
    let line = h.audit_line("\"thread\":\"a,idle:1000,ignore-term\"");
    assert!(
        line.contains("\"cause\":\"evicted\"") && line.contains("\"signal\":9"),
        "{line}"
    );
}

#[test]
fn ensure_during_shutdown_is_answered_with_shutdown() {
    let mut h = Harness::start(Options {
        eof_grace_ms: 600_000,
        term_grace_ms: 600_000,
        ..Options::default()
    });
    let socket = h.up("t,ignore-term");
    kill(h.pid(), libc::SIGTERM);
    assert!(wait_until(|| log(&socket).contains(&"eof".to_string())));
    h.ensure("late");
    assert_eq!(h.event(), down(b"late", DeathCause::Shutdown));
}

#[test]
fn sigkilled_supervisor_leaves_no_orphan_conversations() {
    let mut h = Harness::start(Options::default());
    let a = logged_pid(&h.up("a"), "pid");
    let b = logged_pid(&h.up("b,ignore-term"), "pid");
    kill(h.pid(), libc::SIGKILL);
    h.wait_exit();
    assert!(
        wait_until(|| gone(a) && gone(b)),
        "對話行程 {a} 或 {b} 還在"
    );
    // 前台也一樣：它的連線斷了。
    assert_eq!(h.next_event(), None);
}

#[test]
fn restarted_front_hears_up_for_every_live_conversation() {
    let mut h = Harness::start(Options::default());
    let a = h.up("a");
    let b = h.up("b");
    // 關掉這一側，假前台讀到 EOF 就結束；監督行程重起一個，新的前台再連進來。
    h.front = None;
    h.accept_front();
    let mut ups = vec![h.event(), h.event()];
    ups.sort_by_key(|e| format!("{e:?}"));
    let socket = |p: &PathBuf| p.as_os_str().as_encoded_bytes().to_vec();
    assert_eq!(
        ups,
        [
            FrontEvent::Up {
                thread_id: b"a".to_vec(),
                socket: socket(&a)
            },
            FrontEvent::Up {
                thread_id: b"b".to_vec(),
                socket: socket(&b)
            },
        ]
    );
    assert!(h
        .audit_line("\"role\":\"front\"")
        .contains("\"exit_code\":0"));
    // 對話行程沒受影響：還是同一個。
    assert_eq!(h.up("a"), a);
}

fn front_lines(h: &Harness) -> Vec<String> {
    h.audit()
        .into_iter()
        .filter(|line| line.contains("\"role\":\"front\""))
        .collect()
}

#[test]
fn a_front_that_fails_to_start_stops_everything_with_6_without_restarting_it() {
    let mut h = Harness::start(Options {
        front_exits: vec![FRONT_EXIT_START],
        extra: vec!["--warm", "1"],
        ..Options::default()
    });
    assert_eq!(h.wait_exit().code(), Some(6));
    let fronts = front_lines(&h);
    assert_eq!(fronts.len(), 1, "只起過一次：{fronts:?}");
    assert!(
        fronts[0].contains(&format!("\"exit_code\":{FRONT_EXIT_START}"))
            && fronts[0].contains("起動失敗"),
        "{fronts:?}"
    );
    assert!(
        supervisor_stderr(&h).contains("前台起動就失敗了，整台停機"),
        "{}",
        supervisor_stderr(&h)
    );
}

#[test]
fn a_front_start_failure_after_another_exit_restarts_it() {
    let mut h = Harness::start(Options {
        front_exits: vec![1, FRONT_EXIT_START],
        ..Options::default()
    });
    h.accept_front();
    assert!(h.child.try_wait().unwrap().is_none(), "監督行程不該停");
    let fronts = front_lines(&h);
    assert_eq!(fronts.len(), 2, "{fronts:?}");
    assert!(fronts[0].contains("\"exit_code\":1"), "{fronts:?}");
    assert!(
        fronts[1].contains(&format!("\"exit_code\":{FRONT_EXIT_START}")),
        "{fronts:?}"
    );
}

#[test]
fn a_front_start_failure_after_the_front_was_up_restarts_it() {
    let mut h = Harness::start(Options::default());
    let a = h.up("a");
    h.front_exits_next_with(FRONT_EXIT_START);
    h.front = None;
    h.accept_front();
    assert_eq!(
        h.event(),
        FrontEvent::Up {
            thread_id: b"a".to_vec(),
            socket: a.as_os_str().as_encoded_bytes().to_vec(),
        }
    );
    let fronts = front_lines(&h);
    assert_eq!(fronts.len(), 2, "{fronts:?}");
    assert!(
        fronts[1].contains(&format!("\"exit_code\":{FRONT_EXIT_START}")),
        "{fronts:?}"
    );
}

fn assert_gave_up_starting_the_front(h: &mut Harness) {
    assert_eq!(h.wait_exit().code(), Some(6));
    assert_eq!(front_lines(h).len(), 5, "{:?}", front_lines(h));
    assert!(
        supervisor_stderr(h).contains("前台起好之前連續失敗 5 次，整台停機"),
        "{}",
        supervisor_stderr(h)
    );
}

#[test]
fn a_front_that_keeps_crashing_before_it_is_ready_stops_everything() {
    let mut h = Harness::start(Options {
        front_exits: vec![1; 5],
        ..Options::default()
    });
    assert_gave_up_starting_the_front(&mut h);
}

#[test]
fn a_front_that_cannot_start_after_one_crash_stops_everything() {
    let mut h = Harness::start(Options {
        front_exits: vec![
            1,
            FRONT_EXIT_START,
            FRONT_EXIT_START,
            FRONT_EXIT_START,
            FRONT_EXIT_START,
        ],
        ..Options::default()
    });
    assert_gave_up_starting_the_front(&mut h);
}

#[test]
fn a_front_that_cannot_be_spawned_stops_everything() {
    let mut h = Harness::start(Options {
        front: Some(PathBuf::from("/nonexistent/front")),
        ..Options::default()
    });
    assert_gave_up_starting_the_front(&mut h);
}

#[test]
fn a_front_that_dies_after_hello_but_before_ready_leaves_no_orphan() {
    let mut h = Harness::start(Options {
        front_ready: false,
        ..Options::default()
    });
    let socket = h.up("a");
    let conversation = logged_pid(&socket, "pid");
    for _ in 0..4 {
        h.front = None;
        h.accept_front();
    }
    h.front = None;
    assert_gave_up_starting_the_front(&mut h);
    assert!(gone(conversation), "對話行程 {conversation} 還活著");
}

#[test]
fn a_front_that_has_been_ready_keeps_restarting_past_the_limit() {
    let mut h = Harness::start(Options::default());
    for _ in 0..6 {
        h.front = None;
        h.accept_front();
    }
    assert!(h.child.try_wait().unwrap().is_none(), "監督行程不該停");
}

#[test]
fn a_stop_during_startup_exits_0_even_at_the_failure_limit() {
    let mut h = Harness::start(Options {
        front_exits: vec![1; 4],
        front_ready: false,
        ..Options::default()
    });
    h.accept_front();
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.wait_exit().code(), Some(0));
}

#[test]
fn closed_conversation_stdout_does_not_spin() {
    let mut h = Harness::start(Options::default());
    let socket = h.up("c,close-stdout");
    assert!(!gone(logged_pid(&socket, "pid")));
    std::thread::sleep(Duration::from_millis(200));
    let before = cpu_ticks(h.pid());
    std::thread::sleep(Duration::from_secs(2));
    let used = cpu_ticks(h.pid()) - before;
    // 空轉兩秒大約是 200 tick（USER_HZ 100）；正常是 0。
    assert!(used < 20, "監督行程兩秒內用了 {used} tick");
}

#[test]
fn unusable_audit_path_refuses_to_start() {
    let dir = temp_dir("nsup", "bad");
    let status = Command::new(SUPERVISOR)
        .args([
            "--run-dir",
            dir.join("run").to_str().unwrap(),
            "--audit",
            "/nonexistent/dir/audit.jsonl",
        ])
        .args(["--front", "/bin/true", "--conversation", "/bin/true"])
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(1));
}

#[test]
fn bad_arguments_exit_2() {
    let status = Command::new(SUPERVISOR)
        .arg("--nope")
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(2));
}

#[test]
fn flooding_conversation_does_not_starve_the_others() {
    let mut h = Harness::start(Options::default());
    h.up("f,flood");
    // 狂寫的那條還在寫，別的照樣起、照樣收。
    h.up("b");
    h.ensure("x,exit:3");
    assert_eq!(h.down_of("x,exit:3"), DeathCause::Crash);
    kill(h.pid(), libc::SIGTERM);
    let mut downs = vec![h.event(), h.event()];
    downs.sort_by_key(|event| match event {
        FrontEvent::Down { thread_id, .. } => thread_id.clone(),
        other => panic!("要 down，拿到 {other:?}"),
    });
    assert_eq!(
        downs,
        [
            FrontEvent::Down {
                thread_id: b"b".to_vec(),
                cause: DeathCause::Shutdown
            },
            FrontEvent::Down {
                thread_id: b"f,flood".to_vec(),
                cause: DeathCause::Shutdown
            },
        ]
    );
    assert!(h.wait_exit().success());
}

/// 等它結束（最多 `WAIT`），回結束碼；到時還在跑就殺掉、回 `None`。
fn exit_code(mut child: Child) -> Option<i32> {
    let mut code = None;
    if wait_until(|| {
        child
            .try_wait()
            .unwrap()
            .map(|status| code = status.code())
            .is_some()
    }) {
        return code;
    }
    kill(child.id(), libc::SIGKILL);
    child.wait().unwrap();
    None
}

fn supervisor_with_audit(dir: &Path, audit: &Path) -> Child {
    Command::new(SUPERVISOR)
        .args([
            "--run-dir",
            dir.join("run").to_str().unwrap(),
            "--audit",
            audit.to_str().unwrap(),
        ])
        .args(["--front", "/bin/true", "--conversation", "/bin/true"])
        .stderr(Stdio::null())
        .spawn()
        .unwrap()
}

#[test]
fn audit_file_must_be_own_private_regular_file() {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp_dir("nsup", "audit");
    let readable = dir.join("readable.jsonl");
    std::fs::write(&readable, "").unwrap();
    std::fs::set_permissions(&readable, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(exit_code(supervisor_with_audit(&dir, &readable)), Some(1));

    let target = dir.join("target.jsonl");
    std::fs::write(&target, "").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
    let link = dir.join("link.jsonl");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    assert_eq!(exit_code(supervisor_with_audit(&dir, &link)), Some(1));
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "");

    // 自己的、0600 的照常用：前台（/bin/true）一結束就寫進去。
    let mut child = supervisor_with_audit(&dir, &target);
    assert!(wait_until(|| std::fs::read_to_string(&target)
        .unwrap()
        .contains("\"role\":\"front\"")));
    kill(child.id(), libc::SIGKILL);
    child.wait().unwrap();
}

fn supervisor_stderr(h: &Harness) -> String {
    String::from_utf8_lossy(&std::fs::read(h.dir.join("supervisor.err")).unwrap()).into_owned()
}

/// 邊界：4000 警告、4001 與預設不警告；警告的那個照常起得來。
#[test]
fn a_small_stall_ms_warns_at_startup_and_still_starts() {
    let mut small = harness_with(vec!["--stall-ms", "4000"]);
    assert!(
        supervisor_stderr(&small).contains("--stall-ms 4000 "),
        "{}",
        supervisor_stderr(&small)
    );
    small.up("w,small-stall");
    kill(small.pid(), libc::SIGTERM);
    let mut plain = Harness::start(Options::default());
    plain.up("w,default-stall");
    assert!(
        !supervisor_stderr(&plain).contains("--stall-ms"),
        "{}",
        supervisor_stderr(&plain)
    );
    let mut large = harness_with(vec!["--stall-ms", "4001"]);
    large.up("w,large-stall");
    assert!(!supervisor_stderr(&large).contains("--stall-ms"));
    kill(plain.pid(), libc::SIGTERM);
    kill(large.pid(), libc::SIGTERM);
}

#[test]
fn abort_with_the_v8_heap_message_is_heap() {
    let mut h = Harness::start(Options::default());
    assert_eq!(h.down("h,heap"), DeathCause::Heap);
    let line = h.audit_line("\"thread\":\"h,heap\"");
    assert!(
        line.contains("\"cause\":\"heap\"") && line.contains("\"signal\":6"),
        "{line}"
    );
    // stderr 原樣轉到監督行程的 stderr。
    assert!(wait_until(
        || supervisor_stderr(&h).contains("Reached heap limit")
    ));
    // 沒有那段訊息的 SIGABRT 是 crash。
    assert_eq!(h.down("a,signal:6"), DeathCause::Crash);
}

#[test]
fn heap_message_still_in_the_pipe_at_exit_is_read() {
    let mut h = Harness::start(Options {
        discard_stderr: true,
        ..Options::default()
    });
    // 監督行程停著的時候，對話行程把超過一次讀取上限的填充與 heap 訊息寫進管線、死掉；收屍時要把管線讀完才分類。
    let thread = "late,wait-go,stderr-junk:512,heap";
    let socket = h.up(thread);
    let pid = logged_pid(&socket, "pid");
    kill(h.pid(), libc::SIGSTOP);
    std::fs::write(format!("{}.go", socket.display()), "").unwrap();
    let died = wait_until(|| gone(pid));
    kill(h.pid(), libc::SIGCONT);
    assert!(died);
    assert_eq!(h.down_of(thread), DeathCause::Heap);
}

#[test]
fn rss_over_the_limit_is_memory_and_spares_the_others() {
    let mut h = harness_with(vec!["--rss-limit-mb", "64", "--rss-poll-ms", "50"]);
    let small = h.up("small");
    assert_eq!(h.down("big,alloc:200"), DeathCause::Memory);
    let line = h.audit_line("\"thread\":\"big,alloc:200\"");
    assert!(
        line.contains("\"cause\":\"memory\"") && line.contains("\"signal\":9"),
        "{line}"
    );
    let rss: u64 = line
        .split("\"rss_kb\":")
        .nth(1)
        .unwrap()
        .split(',')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    assert!(rss > 64 * 1024, "{line}");
    // 沒超過的那條還是同一個行程。
    assert_eq!(h.up("small"), small);
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.down_of("small"), DeathCause::Shutdown);
    assert!(!h
        .audit_line("\"thread\":\"small\"")
        .contains("\"rss_kb\":0,"));
}

#[test]
fn flooding_stderr_does_not_starve_the_others() {
    let mut h = Harness::start(Options {
        discard_stderr: true,
        ..Options::default()
    });
    h.up("s,stderr-flood");
    h.up("b");
    h.ensure("x,exit:3");
    assert_eq!(h.down_of("x,exit:3"), DeathCause::Crash);
    kill(h.pid(), libc::SIGTERM);
    let mut downs = vec![h.event(), h.event()];
    downs.sort_by_key(|event| match event {
        FrontEvent::Down { thread_id, .. } => thread_id.clone(),
        other => panic!("要 down，拿到 {other:?}"),
    });
    assert_eq!(
        downs,
        [
            FrontEvent::Down {
                thread_id: b"b".to_vec(),
                cause: DeathCause::Shutdown
            },
            FrontEvent::Down {
                thread_id: b"s,stderr-flood".to_vec(),
                cause: DeathCause::Shutdown
            },
        ]
    );
    assert!(h.wait_exit().success());
}

#[test]
fn stderr_that_cannot_be_written_does_not_take_the_supervisor_down() {
    let mut h = Harness::start(Options {
        broken_stderr: true,
        ..Options::default()
    });
    // 綁錯 thread：監督行程自己印一行再殺掉它，那一行寫到 EPIPE。
    assert_eq!(h.down("a,wrong-bound"), DeathCause::Crash);
    h.up("b");
    assert!(h.child.try_wait().unwrap().is_none(), "監督行程不該結束");
}

fn audit_number(line: &str, key: &str) -> u64 {
    line.split(&format!("\"{key}\":"))
        .nth(1)
        .unwrap()
        .split([',', '}'])
        .next()
        .unwrap()
        .parse()
        .unwrap()
}

#[test]
fn reports_stopping_after_bind_is_stalled() {
    // RSS 輪詢放到一分鐘：只有 stall 的期限會叫醒 poll。兩段寬限各 5 s：走拆除梯度的話 down 要 10 s 後才到。
    let mut h = harness_with(vec![
        "--stall-ms",
        "300",
        "--rss-poll-ms",
        "60000",
        "--eof-grace-ms",
        "5000",
        "--term-grace-ms",
        "5000",
    ]);
    h.up("x,ignore-term,hang");
    let silent_since = Instant::now();
    assert_eq!(h.down_of("x,ignore-term,hang"), DeathCause::Stalled);
    assert!(
        silent_since.elapsed() < Duration::from_millis(2_000),
        "{:?}",
        silent_since.elapsed()
    );
    let line = h.audit_line("\"thread\":\"x,ignore-term,hang\"");
    assert!(line.contains("\"cause\":\"stalled\""), "{line}");
    assert!(audit_number(&line, "max_silence_ms") < 300, "{line}");
}

#[test]
fn a_silence_shorter_than_the_limit_is_not_stalled() {
    let mut h = harness_with(vec!["--stall-ms", "1500"]);
    let socket = h.up("q,silent:600");
    // 沉默過去之後還是同一個行程。
    assert!(wait_until(|| log(&socket).len() >= 2));
    std::thread::sleep(Duration::from_millis(1_200));
    assert_eq!(h.up("q,silent:600"), socket);
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.down_of("q,silent:600"), DeathCause::Shutdown);
    let silence = audit_number(
        &h.audit_line("\"thread\":\"q,silent:600\""),
        "max_silence_ms",
    );
    assert!((600..1500).contains(&silence), "{silence}");
}

/// 行程狀態那一欄（`R`、`S`、`T`、`Z`…）；行程不在了回 `None`。
fn state(pid: i32) -> Option<char> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(") ")?.1.chars().next()
}

/// 壓制的參數：沉默 300 ms 起判，每一輪跑 25 ms、停 `stop_ms`；schedstat 每 50 ms 取樣。
fn throttle(stop_ms: &'static str) -> Vec<&'static str> {
    vec![
        "--throttle-ms",
        "300",
        "--throttle-run-ms",
        "25",
        "--throttle-stop-ms",
        stop_ms,
        "--rss-poll-ms",
        "50",
    ]
}

#[test]
fn a_silent_spinning_leader_is_held_until_it_speaks_again() {
    let mut h = harness_with(throttle("75"));
    let socket = h.up("s,spin:2000");
    let pid = logged_pid(&socket, "pid");
    assert!(
        wait_until(|| state(pid) == Some('T')),
        "空轉的 {pid} 一直沒被停住"
    );
    // 轉完、心跳回來就放開：之後不再停住，也還是同一個行程。
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("不再壓它")),
        "{}",
        supervisor_stderr(&h)
    );
    std::thread::sleep(Duration::from_millis(300));
    assert_ne!(state(pid), Some('T'));
    assert_eq!(h.up("s,spin:2000"), socket);
}

#[test]
fn a_silent_sleeping_leader_is_not_held() {
    // execSync 那類：事件迴圈睡著等，不吃 CPU。
    let mut h = harness_with(throttle("75"));
    let socket = h.up("q,silent:1500");
    let pid = logged_pid(&socket, "pid");
    let until = Instant::now() + Duration::from_millis(1_500);
    while Instant::now() < until {
        assert_ne!(state(pid), Some('T'));
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        !supervisor_stderr(&h).contains("開始壓住"),
        "{}",
        supervisor_stderr(&h)
    );
}

#[test]
fn while_held_stalled_only_counts_the_time_it_was_let_run() {
    // 沉默 300 ms 起壓、只放四分之一：要放它跑滿 1 s 才判 stalled，牆鐘約 300 + 700 × 4 ≈ 3.1 s。不壓的話 1 s 就殺。
    let mut extra = throttle("75");
    extra.extend(["--stall-ms", "1000"]);
    let mut h = harness_with(extra);
    h.up("x,spin:0");
    let silent_since = Instant::now();
    assert_eq!(h.down_of("x,spin:0"), DeathCause::Stalled);
    assert!(
        silent_since.elapsed() >= Duration::from_millis(2_000),
        "{:?}",
        silent_since.elapsed()
    );
}

#[test]
fn sigkilled_supervisor_while_holding_leaves_nothing_stopped() {
    // 停的那段拉到一分鐘：送 SIGKILL 時 leader 一定是停住的。
    let mut h = harness_with(throttle("60000"));
    let socket = h.up("o,grandchild,spin:0");
    let (pid, grandchild) = (
        logged_pid(&socket, "pid"),
        logged_pid(&socket, "grandchild"),
    );
    assert!(wait_until(|| state(pid) == Some('T')));
    kill(h.pid(), libc::SIGKILL);
    h.wait_exit();
    assert!(wait_until(|| gone(pid)), "leader {pid} 還在");
    // 同群組的子行程不歸壓制管：沒被停住，留下來也是醒著的。
    let left = state(grandchild);
    kill(grandchild as u32, libc::SIGKILL);
    assert_ne!(left, Some('T'), "子行程 {grandchild} 停在 T");
}

#[test]
fn teardown_lets_a_held_leader_run_first() {
    // 停的那段一分鐘、SIGTERM 之後的寬限十分鐘：沒先 SIGCONT 的話，它收不到 SIGTERM，要等很久才被 SIGKILL。
    let mut h = Harness::start(Options {
        term_grace_ms: 600_000,
        extra: throttle("60000"),
        ..Options::default()
    });
    let socket = h.up("t,spin:0");
    let pid = logged_pid(&socket, "pid");
    assert!(wait_until(|| state(pid) == Some('T')));
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.down_of("t,spin:0"), DeathCause::Shutdown);
    assert!(
        log(&socket).contains(&"sigterm".to_string()),
        "{:?}",
        log(&socket)
    );
}

#[test]
fn drain_lets_a_held_leader_run_first() {
    // 開頭的 `idle:0` 讓 release 當場送 `drain`；空轉的它不會回答，但不能停在那裡。
    let mut h = harness_with(throttle("60000"));
    let socket = h.up_read_only("d,idle:0,spin:0");
    let pid = logged_pid(&socket, "pid");
    assert!(wait_until(|| state(pid) == Some('T')));
    h.release("d,idle:0,spin:0");
    assert!(
        wait_until(|| state(pid) != Some('T')),
        "送了 drain，{pid} 還停著"
    );
}

#[test]
fn supervisor_blocked_on_its_own_stderr_does_not_stall_the_healthy_ones() {
    let mut h = Harness::start(Options {
        extra: vec!["--stall-ms", "300"],
        piped_stderr: true,
        ..Options::default()
    });
    let socket = h.up("a");
    // j 往 stderr 倒 1000 KiB，監督行程轉送時把測試沒在讀的那條管線寫滿，卡在寫上遠超過 300 ms。
    h.ensure("j,stderr-junk:1000");
    std::thread::sleep(Duration::from_millis(1_500));
    let mut stderr = h.stderr.take().unwrap();
    std::thread::spawn(move || std::io::copy(&mut stderr, &mut std::io::sink()));
    // a 的回報這段時間都在管線裡：醒來之後不能被判 stalled。
    h.ensure("a");
    loop {
        match h.event() {
            FrontEvent::Up {
                thread_id,
                socket: up,
            } if thread_id == b"a" => {
                assert_eq!(PathBuf::from(String::from_utf8(up).unwrap()), socket);
                break;
            }
            FrontEvent::Up { .. } => {}
            other => panic!("要 a 的 up，拿到 {other:?}"),
        }
    }
}

#[test]
fn a_whole_tree_frozen_past_the_limit_is_not_stalled() {
    // RSS 輪詢放到一分鐘：計時器只剩 stall 的期限與它的四分之一。
    // stall 取 2 秒：監督行程醒來把沉默歸零之後，到 a 恢復並送出第一次心跳之前，這段延遲要短於 stall。
    // 它含測試執行緒送出 SIGCONT 與 a 被排到的時間，忙的機器上可以到幾百毫秒。
    let mut h = harness_with(vec!["--stall-ms", "2000", "--rss-poll-ms", "60000"]);
    let socket = h.up("a");
    let a = logged_pid(&socket, "pid");
    kill(h.pid(), libc::SIGSTOP);
    // SAFETY: `kill` 只收整數。`a` 是監督行程起的對話行程，還活著，組號就是它的 pid。
    unsafe { libc::kill(-a, libc::SIGSTOP) };
    // 只比 N 多一點：監督行程的 poll 不是最多等 N 的四分之一的話，准許等的時間會蓋掉大半的停頓，比准許的晚不到 N 的一半，認不出自己被停住過。
    std::thread::sleep(Duration::from_millis(2_300));
    // 監督行程先醒；等到它判定自己被停住過才放 a，醒來那一刻一定還沒有 a 的心跳，不靠固定的睡眠湊先後。
    // 這裡依賴監督行程 `check_resumed` 寫到 stderr 的那句「判定自己被停住過」（README 與 `src/supervisor/mod.rs` 的文件也用這個詞）；改了那句話，這裡的字串要一起改。
    kill(h.pid(), libc::SIGCONT);
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("判定自己被停住過")),
        "{}",
        supervisor_stderr(&h)
    );
    // SAFETY: `kill` 只收整數。`a` 停著，監督行程還沒收屍，組號不會被重用。
    unsafe { libc::kill(-a, libc::SIGCONT) };
    // 超過 stall：歸零沒做、或 a 的沉默沒有重新起算的話，這段時間裡就會被判 stalled。
    std::thread::sleep(Duration::from_millis(2_100));
    assert_eq!(h.up("a"), socket);
}

/// 監督行程沒停住過時，卡死的照樣在 stall 到期後不久被殺，而且不會把自己判成停住過（判了就會把沉默歸零，卡死的要多等）。
#[test]
fn a_stalled_one_is_killed_on_time_without_the_supervisor_judging_itself_stopped() {
    let mut h = harness_with(vec!["--stall-ms", "2000", "--rss-poll-ms", "60000"]);
    h.up("x,hang");
    let silent_since = Instant::now();
    assert_eq!(h.down_of("x,hang"), DeathCause::Stalled);
    // 上界留給忙的機器；有沒有把沉默歸零過，靠下一條斷言分辨。stall 取 2 秒：門檻是它的一半，忙的機器上一輪的處理不會花到 1 秒。
    assert!(
        silent_since.elapsed() < Duration::from_millis(3_500),
        "{:?}",
        silent_since.elapsed()
    );
    assert!(
        !supervisor_stderr(&h).contains("判定自己被停住過"),
        "{}",
        supervisor_stderr(&h)
    );
}

/// 整棵樹凍過上限，而監督行程停下來的那一刻不在 poll 裡：停在 `hook` 指的位置（`test-hooks`，見 `src/supervisor/mod.rs` 的 `test_stop`）。
fn freeze_with_the_supervisor_stopped_at(hook: &'static str) {
    let marker = temp_dir("nsup", "stop").join("now");
    let mut h = Harness::start(Options {
        extra: vec!["--stall-ms", "2000", "--rss-poll-ms", "60000"],
        env: vec![(hook, marker.clone())],
        ..Options::default()
    });
    let socket = h.up("a");
    let a = logged_pid(&socket, "pid");
    // 先停 a：監督行程停下來時，管線裡幾乎不會留著它還沒讀的心跳（只剩寫 marker 時它正好在處理事件的那個窗口）。a 不出聲之後監督行程最晚 stall 的四分之一醒一次，那一輪走到 hook 就停。
    // SAFETY: `kill` 只收整數。`a` 是監督行程起的對話行程，還活著，組號就是它的 pid。
    unsafe { libc::kill(-a, libc::SIGSTOP) };
    std::fs::write(&marker, b"").unwrap();
    assert!(
        wait_until(|| state(h.pid() as i32) == Some('T')),
        "{}",
        supervisor_stderr(&h)
    );
    std::thread::sleep(Duration::from_millis(2_300));
    kill(h.pid(), libc::SIGCONT);
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("判定自己被停住過")),
        "{}",
        supervisor_stderr(&h)
    );
    // SAFETY: `kill` 只收整數。`a` 停著，監督行程還沒收屍，組號不會被重用。
    unsafe { libc::kill(-a, libc::SIGCONT) };
    // 超過 stall：a 的沉默沒有重新起算的話，這段時間裡就會被判 stalled。
    std::thread::sleep(Duration::from_millis(2_100));
    assert_eq!(h.up("a"), socket);
}

#[test]
fn a_freeze_that_starts_while_handling_events_is_not_stalled() {
    freeze_with_the_supervisor_stopped_at("NEXUS_SUPERVISOR_TEST_STOP_AFTER_EVENTS");
}

#[test]
fn a_freeze_that_starts_before_the_poll_is_not_stalled() {
    freeze_with_the_supervisor_stopped_at("NEXUS_SUPERVISOR_TEST_STOP_BEFORE_POLL");
}

#[test]
fn stalled_counts_from_ready_not_from_spawn() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-after-ms".into(), "800".into()],
        extra: vec!["--stall-ms", "300"],
        ..Options::default()
    });
    let socket = h.up("r");
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(h.up("r"), socket);
}

#[test]
fn silence_during_the_teardown_ladder_is_not_cut_short_as_stalled() {
    let mut h = Harness::start(Options {
        eof_grace_ms: 1_000,
        term_grace_ms: 1_000,
        extra: vec!["--stall-ms", "300"],
        ..Options::default()
    });
    // 收到 EOF 之後心跳就停，要等到 SIGTERM 那一步才結束。
    let socket = h.up("e,ignore-eof");
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.down_of("e,ignore-eof"), DeathCause::Shutdown);
    assert!(
        log(&socket).iter().any(|line| line == "sigterm"),
        "{:?}",
        log(&socket)
    );
}

fn capacity(thread: &str, current: u32, limit: u32) -> FrontEvent {
    FrontEvent::Capacity {
        thread_id: thread.as_bytes().to_vec(),
        current,
        limit,
    }
}

/// `drain` 記在 `eof` 之前。只驗順序：寬限只有幾百毫秒，忙的機器上 `eof` 之後還可能多一行 `sigterm`。
fn drain_then_eof(socket: &Path) -> bool {
    let lines = log(socket);
    let at = |name: &str| lines.iter().position(|line| line == name);
    matches!((at("drain"), at("eof")), (Some(drain), Some(eof)) if drain < eof)
}

/// 等到 `socket` 的假對話行程記下 `drain`。
fn saw_drain(socket: &Path) -> bool {
    wait_until(|| log(socket).iter().any(|line| line == "drain"))
}

#[test]
fn full_with_nothing_idle_answers_capacity() {
    let mut h = harness_with(vec!["--capacity", "1"]);
    let a = h.up("a");
    h.ensure("b");
    assert_eq!(h.event(), capacity("b", 1, 1));
    assert_eq!(h.up("a"), a);
    assert!(
        !log(&a).contains(&"drain".to_string()),
        "不閒置的不送 drain"
    );
}

#[test]
fn full_evicts_the_longest_idle_and_then_starts_the_waiting_thread() {
    let mut h = harness_with(vec!["--capacity", "2"]);
    let old = h.up("old,idle:5000");
    let new = h.up("new,idle:1000");
    h.ensure("c");
    assert_eq!(h.event(), down(b"old,idle:5000", DeathCause::Evicted));
    match h.event() {
        FrontEvent::Up { thread_id, .. } => assert_eq!(thread_id, b"c"),
        other => panic!("要 c 的 up，拿到 {other:?}"),
    }
    assert!(drain_then_eof(&old), "{:?}", log(&old));
    assert_eq!(h.up("new,idle:1000"), new);
    assert!(h
        .audit_line("old,idle:5000")
        .contains("\"cause\":\"evicted\""));
}

#[test]
fn the_one_idle_longest_goes_first_not_the_one_started_first() {
    let mut h = harness_with(vec!["--capacity", "2"]);
    let early = h.up("early,wait-go,idle:0");
    let late = h.up("late,idle:0");
    assert!(wait_until(|| log(&late).contains(&"idle".to_string())));
    // 先起的那條比較晚才變閒置。
    std::thread::sleep(Duration::from_millis(200));
    std::fs::write(format!("{}.go", early.display()), b"").unwrap();
    assert!(wait_until(|| log(&early).contains(&"idle".to_string())));
    h.ensure("c");
    assert_eq!(h.down_of("late,idle:0"), DeathCause::Evicted);
    assert_eq!(h.up("early,wait-go,idle:0"), early);
}

#[test]
fn read_only_is_evicted_before_a_longer_idle_run() {
    let mut h = harness_with(vec!["--capacity", "2"]);
    let run = h.up("run,idle:60000");
    h.up_read_only("ro,idle:10");
    h.ensure("c");
    assert_eq!(h.down_of("ro,idle:10"), DeathCause::Evicted);
    assert_eq!(h.up("run,idle:60000"), run);
}

#[test]
fn ensure_hitting_an_idle_conversation_moves_it_to_the_back_of_the_queue() {
    let mut h = harness_with(vec!["--capacity", "2"]);
    h.up("a,idle:5000");
    h.up("b,idle:1000");
    // 剛被要過的 a 不再是閒置最久的。
    h.up("a,idle:5000");
    h.ensure("c");
    assert_eq!(h.down_of("b,idle:1000"), DeathCause::Evicted);
}

#[test]
fn busy_answer_to_drain_keeps_it_and_answers_capacity() {
    let mut h = harness_with(vec!["--capacity", "1"]);
    let a = h.up("a,idle:1000,busy-on-drain");
    h.ensure("b");
    assert_eq!(h.event(), capacity("b", 1, 1));
    assert!(log(&a).contains(&"drain".to_string()));
    assert_eq!(h.up("a,idle:1000,busy-on-drain"), a);
}

#[test]
fn unanswered_drain_times_out_as_not_idle() {
    let mut h = harness_with(vec!["--capacity", "1", "--drain-timeout-ms", "300"]);
    let a = h.up("a,idle:1000,ignore-drain");
    h.ensure("b");
    assert_eq!(h.event(), capacity("b", 1, 1));
    assert!(saw_drain(&a));
    assert_eq!(h.up("a,idle:1000,ignore-drain"), a);
    assert!(
        supervisor_stderr(&h).contains("沒回答 drain"),
        "{}",
        supervisor_stderr(&h)
    );
}

#[test]
fn ensure_while_waiting_for_the_drain_answer_gets_up_when_it_stays() {
    let mut h = harness_with(vec!["--capacity", "1", "--drain-timeout-ms", "500"]);
    let a = h.up("a,idle:1000,ignore-drain");
    h.ensure("b");
    assert!(saw_drain(&a));
    h.ensure("a,idle:1000,ignore-drain");
    let mut events = [h.event(), h.event()];
    events.sort_by_key(|e| matches!(e, FrontEvent::Capacity { .. }));
    assert_eq!(
        events[0],
        FrontEvent::Up {
            thread_id: b"a,idle:1000,ignore-drain".to_vec(),
            socket: a.to_str().unwrap().as_bytes().to_vec()
        }
    );
    assert_eq!(events[1], capacity("b", 1, 1));
}

#[test]
fn idle_past_the_limit_is_evicted() {
    let mut h = harness_with(vec!["--idle-ms", "300"]);
    let socket = h.up("a,idle:0");
    assert_eq!(h.down_of("a,idle:0"), DeathCause::Evicted);
    assert!(drain_then_eof(&socket), "{:?}", log(&socket));
}

#[test]
fn read_only_uses_the_short_idle_limit_until_it_runs_a_turn() {
    let mut h = harness_with(vec!["--idle-ms", "0", "--read-only-idle-ms", "400"]);
    let run = h.up("run,idle:0");
    let turned = h.up_read_only("turned,turn,idle:0");
    let asked = h.up_read_only("asked,idle:0");
    h.up("asked,idle:0");
    // 最後開的只讀那條先被逐出，比它早開的兩條就都已經不照只讀算了。
    h.up_read_only("ro,idle:0");
    assert_eq!(h.down_of("ro,idle:0"), DeathCause::Evicted);
    assert_eq!(h.up("run,idle:0"), run);
    assert_eq!(h.up("turned,turn,idle:0"), turned);
    assert_eq!(h.up("asked,idle:0"), asked);
}

#[test]
fn release_drains_now_if_idle_or_once_it_becomes_idle() {
    let mut h = Harness::start(Options::default());
    h.up_read_only("a,idle:0");
    h.release("a,idle:0");
    assert_eq!(h.down_of("a,idle:0"), DeathCause::Evicted);
    let b = h.up_read_only("b,wait-go,idle:0");
    h.release("b,wait-go,idle:0");
    std::thread::sleep(Duration::from_millis(200));
    assert!(
        !log(&b).contains(&"drain".to_string()),
        "還沒閒置不送 drain"
    );
    std::fs::write(format!("{}.go", b.display()), b"").unwrap();
    assert_eq!(h.down_of("b,wait-go,idle:0"), DeathCause::Evicted);
}

#[test]
fn release_leaves_one_turned_into_a_run_to_the_idle_limit() {
    let mut h = harness_with(vec!["--idle-ms", "1500"]);
    let turned = h.up_read_only("turned,turn,idle:0");
    // release 走前台的 fd、`turn(begin)` 走對話行程的管線，兩邊沒有先後保證：等它送完後面的 `idle`，再留一點時間讓監督行程讀到。沒讀到就送 release，走的是記著再作廢那條，
    // 這支就不再釘住「轉成一般的不理」。
    assert!(wait_until(|| log(&turned).contains(&"idle".to_string())));
    std::thread::sleep(Duration::from_millis(200));
    h.release("turned,turn,idle:0");
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        !log(&turned).contains(&"drain".to_string()),
        "轉成一般的，release 不收"
    );
    assert_eq!(h.down_of("turned,turn,idle:0"), DeathCause::Evicted);
}

#[test]
fn release_before_a_turn_is_dropped_once_it_turns_into_a_run() {
    let mut h = Harness::start(Options::default());
    let socket = h.up_read_only("late,wait-go,turn,idle:0");
    h.release("late,wait-go,turn,idle:0");
    // 等監督行程讀到 release 才放它跑：release 要早於 `turn(begin)`，否則走的是不理那條，這支就不再釘住 `turn(begin)` 清掉記著的 release。
    std::thread::sleep(Duration::from_millis(200));
    std::fs::write(format!("{}.go", socket.display()), b"").unwrap();
    assert!(wait_until(|| log(&socket).contains(&"idle".to_string())));
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        !log(&socket).contains(&"drain".to_string()),
        "只讀時記著的 release，轉成一般之後作廢"
    );
}

#[test]
fn warm_pool_is_ready_before_ensure_and_refilled() {
    let mut h = harness_with(vec!["--warm", "1", "--stall-ms", "300"]);
    let first = h.dir.join("run/c1.sock");
    assert!(wait_until(|| log(&first).len() == 1), "預熱的行程沒起來");
    // 預熱池裡的還沒綁、不送心跳，超過 stall 也不能被殺。
    std::thread::sleep(Duration::from_millis(900));
    assert_eq!(h.up("a"), first);
    assert_eq!(log(&first)[1], "bind a");
    let second = h.dir.join("run/c2.sock");
    assert!(wait_until(|| log(&second).len() == 1), "預熱池沒補");
    assert!(h.audit().is_empty(), "{:?}", h.audit());
}

#[test]
fn warm_pool_counts_against_capacity() {
    let mut h = harness_with(vec!["--warm", "1", "--capacity", "2"]);
    assert!(wait_until(|| log(&h.dir.join("run/c1.sock")).len() == 1));
    h.up("a");
    assert!(wait_until(|| log(&h.dir.join("run/c2.sock")).len() == 1));
    h.up("b");
    h.ensure("c");
    assert_eq!(h.event(), capacity("c", 2, 2));
    assert!(!h.dir.join("run/c3.sock.log").exists(), "滿了不補預熱池");
}

#[test]
fn a_crashing_warm_pool_backs_off() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--die-before-ready".into()],
        extra: vec!["--warm", "1"],
        ..Options::default()
    });
    std::thread::sleep(Duration::from_millis(1_000));
    let audited = h.audit().len();
    // `--front-restart-ms 100`、每次失敗加倍：一秒內約 0、100、300、700 毫秒各一次，四行。沒有退避的話是十行上下，上界 6 要每輪多花 65 毫秒以上才漏得掉；
    // 機器慢只會讓行數變少，下界不動。
    eprintln!("[預熱池退避] 一秒內稽核 {audited} 行");
    assert!((2..=6).contains(&audited), "{audited} 行");
    assert!(h.audit()[0].contains("\"thread\":\"\""), "{:?}", h.audit());
    h.ensure("x");
    assert_eq!(h.down_of("x"), DeathCause::Crash);
}

/// 量測：一條 thread 的行程每次都在 `ready` 之前死，前台緊密地要、等 `down`、再要，跑 2 秒；只印、斷言只放很鬆的下界。
/// 印的是 2 秒內收到幾則 `down`、稽核多幾行；通過時 stderr 被收走，要看數字加 `-- --nocapture`。
fn measure_a_tight_loop(label: &str, options: Options) {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--die-before-ready".into()],
        ..options
    });
    let until = Instant::now() + Duration::from_secs(2);
    let mut downs = 0;
    while Instant::now() < until {
        h.ensure("a");
        assert_eq!(h.down_of("a"), DeathCause::Crash);
        downs += 1;
    }
    eprintln!(
        "[量測 M-緊 {label}] 2 秒內收到 {downs} 則 down，稽核 {} 行",
        h.audit().len()
    );
    assert!(downs >= 1);
}

#[test]
fn measure_a_tight_loop_on_a_crashing_thread() {
    measure_a_tight_loop("不成對", Options::default());
}

#[test]
fn measure_a_tight_loop_on_a_crashing_pair() {
    measure_a_tight_loop("成對", paired());
}

/// 量測：一條 thread 的行程 `bound` 之後馬上結束（等於 `up` 之後立刻死），前台照估計的節奏（250–500 毫秒，取中間 375，沒有量過真的前台）
/// 要、等 `down`、睡、再要，跑 10 秒；只印、斷言只放很鬆的下界。印的是起了幾次 `up`、收到幾則 `down`、稽核幾行
/// （`down` 次數減 `up` 次數，是被閘回掉的加上起不來的）。
fn measure_a_web_paced_retry_loop(label: &str, options: Options) {
    let mut h = Harness::start(options);
    let until = Instant::now() + Duration::from_secs(10);
    let (mut ups, mut downs) = (0, 0);
    while Instant::now() < until {
        h.ensure("w,exit:7");
        loop {
            match h.event() {
                FrontEvent::Up { thread_id, .. } if thread_id == b"w,exit:7" => ups += 1,
                FrontEvent::Down { thread_id, .. } if thread_id == b"w,exit:7" => {
                    downs += 1;
                    break;
                }
                other => panic!("要 w,exit:7 的 up 或 down，拿到 {other:?}"),
            }
        }
        std::thread::sleep(Duration::from_millis(375));
    }
    eprintln!(
        "[量測 M-web {label}] 10 秒內 up {ups} 次、down {downs} 則，稽核 {} 行",
        h.audit().len()
    );
    assert!(downs >= 1);
}

#[test]
fn measure_a_web_paced_retry_loop_on_a_thread_that_dies_right_after_up() {
    measure_a_web_paced_retry_loop("100 毫秒", Options::default());
}

/// 同上，用出廠的 `--front-restart-ms 1000`（harness 預設 100 是為了讓要測重起的測試不用等）。
#[test]
fn measure_a_web_paced_retry_loop_with_the_shipped_restart_interval() {
    measure_a_web_paced_retry_loop(
        "1000 毫秒",
        Options {
            extra: vec!["--front-restart-ms", "1000"],
            ..Options::default()
        },
    );
}

/// 稽核裡不是 `backoff` 的行數：起行程、死亡的紀錄，被閘擋下的請求不會讓它增加。
fn audit_without_backoff(h: &Harness) -> usize {
    h.audit()
        .iter()
        .filter(|line| !line.contains("\"event\":\"backoff\""))
        .count()
}

/// 成對時 `down` 比組合行程的死亡紀錄早到：等行數兩次讀都一樣（隔 200 毫秒）才算數。
fn settled_audit_lines(h: &Harness) -> usize {
    let mut last = audit_without_backoff(h);
    loop {
        std::thread::sleep(Duration::from_millis(200));
        let now = audit_without_backoff(h);
        if now == last {
            return now;
        }
        last = now;
    }
}

fn backoff_lines(h: &Harness) -> Vec<String> {
    h.audit()
        .into_iter()
        .filter(|line| line.contains("\"event\":\"backoff\""))
        .collect()
}

/// 一條 thread 的行程每次都在 `ready` 之前死：第一次失敗不等，第二次起連續失敗開窗；窗內的 `ensure` 當場回 `down`、
/// 不起行程（稽核沒有新的行程紀錄、只有一行 `backoff`）；窗過了才又起。
fn assert_a_failing_thread_is_turned_away_within_the_window(options: Options) {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--die-before-ready".into()],
        extra: vec!["--front-restart-ms", "1500"],
        ..options
    });
    h.ensure("a");
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    h.ensure("a");
    assert_eq!(h.down_of("a"), DeathCause::Crash, "第二次照樣去起");
    let started = settled_audit_lines(&h);
    assert!(backoff_lines(&h).is_empty());

    for _ in 0..3 {
        h.ensure("a");
        assert_eq!(h.down_of("a"), DeathCause::Crash);
    }
    assert_eq!(settled_audit_lines(&h), started, "窗內沒有起行程");
    let lines = backoff_lines(&h);
    assert_eq!(lines.len(), 1, "每個窗一行：{lines:?}");
    assert!(
        lines[0].contains("\"thread\":\"a\"")
            && lines[0].contains("\"cause\":\"crash\"")
            && lines[0].contains("\"failures\":2")
            && lines[0].contains("\"wait_ms\":1500"),
        "{lines:?}"
    );

    std::thread::sleep(Duration::from_millis(1_600));
    h.ensure("a");
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    assert!(settled_audit_lines(&h) > started, "窗過了又起了行程");
}

#[test]
fn a_failing_thread_is_turned_away_within_the_window() {
    assert_a_failing_thread_is_turned_away_within_the_window(Options::default());
}

#[test]
fn a_failing_pair_is_turned_away_within_the_window() {
    assert_a_failing_thread_is_turned_away_within_the_window(paired());
}

/// 一條 thread 在窗裡，別條 thread 照常起、照常 `up`。
#[test]
fn a_thread_in_the_window_does_not_hold_back_the_others() {
    let mut h = harness_with(vec!["--front-restart-ms", "1500"]);
    for _ in 0..2 {
        h.ensure("x,exit:3");
        assert_eq!(h.down_of("x,exit:3"), DeathCause::Crash);
    }
    h.ensure("x,exit:3");
    assert_eq!(h.down_of("x,exit:3"), DeathCause::Crash);
    assert_eq!(backoff_lines(&h).len(), 1);

    h.up("ok");
    let started = settled_audit_lines(&h);
    h.ensure("x,exit:3");
    assert_eq!(h.down_of("x,exit:3"), DeathCause::Crash);
    assert_eq!(backoff_lines(&h).len(), 1, "同一個窗不再寫");
    assert_eq!(settled_audit_lines(&h), started, "被擋的沒有起行程");
}

#[test]
fn stats_counts_live_warm_rss_and_deaths() {
    let mut h = harness_with(vec!["--warm", "1", "--stats-ms", "200"]);
    h.ensure("a");
    h.ensure("x,exit:3");
    let deadline = Instant::now() + WAIT;
    loop {
        assert!(Instant::now() < deadline, "等不到預期的 stats");
        if let FrontEvent::Stats {
            live,
            warm,
            rss_kib,
            deaths,
        } = h.event()
        {
            if deaths[DeathCause::Crash as usize - 1] == 1 && live == 2 && warm == 1 && rss_kib > 0
            {
                return;
            }
        }
    }
}

#[test]
fn pending_threads_are_answered_with_shutdown() {
    let mut h = harness_with(vec!["--capacity", "1", "--drain-timeout-ms", "60000"]);
    let a = h.up("a,idle:1000,ignore-drain");
    h.ensure("b");
    assert!(saw_drain(&a));
    kill(h.pid(), libc::SIGTERM);
    let mut downs = vec![h.event(), h.event()];
    downs.sort_by_key(|e| format!("{e:?}"));
    assert_eq!(
        downs,
        [
            FrontEvent::Down {
                thread_id: b"a,idle:1000,ignore-drain".to_vec(),
                cause: DeathCause::Shutdown
            },
            FrontEvent::Down {
                thread_id: b"b".to_vec(),
                cause: DeathCause::Shutdown
            },
        ]
    );
}

#[test]
fn ensure_while_waiting_for_the_drain_answer_is_answered_when_it_drains() {
    let mut h = harness_with(vec!["--capacity", "1"]);
    let a = h.up("a,idle:1000,slow-drain:300");
    h.ensure("b");
    assert!(saw_drain(&a), "{:?} {}", log(&a), supervisor_stderr(&h));
    h.ensure("a,idle:1000,slow-drain:300");
    let mut events: Vec<String> = (0..3).map(|_| format!("{:?}", h.event())).collect();
    events.sort();
    let a_bytes = format!("{:?}", b"a,idle:1000,slow-drain:300".to_vec());
    // 名額給先排的 b；a 收掉之後要的新行程沒有名額，回 `capacity`，不會一直懸著。
    assert!(
        events[0].starts_with("Capacity") && events[0].contains(&a_bytes),
        "{events:?}"
    );
    assert!(
        events[1].starts_with("Down")
            && events[1].contains(&a_bytes)
            && events[1].contains("Evicted"),
        "{events:?}"
    );
    assert!(
        events[2].starts_with("Up") && events[2].contains(&format!("{:?}", b"b".to_vec())),
        "{events:?}"
    );
}

/// 名額 2：a 閒置、`release` 之後慢慢回答 `drain`；這段期間又要 a，然後另一條 b 結束了。
/// b 讓出的名額不能拿去給 a 起第二個行程：a 回答之前，a 要的仍是它自己那個。
fn ensure_while_waiting_for_the_drain_answer_and_another_ends(
    answer: &str,
) -> (Harness, PathBuf, String) {
    let thread = format!("a,idle:1000,slow-drain:800{answer}");
    let mut h = harness_with(vec!["--capacity", "2"]);
    let a = h.up_read_only(&thread);
    let b = h.up("b,wait-go,exit:3");
    h.release(&thread);
    assert!(saw_drain(&a));
    h.ensure(&thread);
    std::fs::write(format!("{}.go", b.display()), b"").unwrap();
    assert_eq!(h.event(), down(b"b,wait-go,exit:3", DeathCause::Crash));
    (h, a, thread)
}

#[test]
fn a_thread_waiting_for_its_drain_answer_is_not_started_twice_when_it_stays() {
    let (mut h, a, thread) =
        ensure_while_waiting_for_the_drain_answer_and_another_ends(",busy-on-drain");
    assert_eq!(
        h.event(),
        FrontEvent::Up {
            thread_id: thread.as_bytes().to_vec(),
            socket: a.to_str().unwrap().as_bytes().to_vec()
        }
    );
    std::thread::sleep(Duration::from_millis(300));
    assert!(!h.dir.join("run/c3.sock.log").exists(), "a 起了第二個行程");
}

#[test]
fn a_thread_waiting_for_its_drain_answer_gets_a_new_one_only_after_it_is_down() {
    let (mut h, a, thread) = ensure_while_waiting_for_the_drain_answer_and_another_ends("");
    assert_eq!(h.event(), down(thread.as_bytes(), DeathCause::Evicted));
    match h.event() {
        FrontEvent::Up { thread_id, socket } => {
            assert_eq!(thread_id, thread.as_bytes());
            assert_ne!(socket, a.to_str().unwrap().as_bytes());
        }
        other => panic!("要 a 的新 up，拿到 {other:?}"),
    }
}

#[test]
fn ensure_run_while_waiting_for_the_drain_answer_opens_the_new_one_as_a_run() {
    // 只讀的照時限送 `drain`，一般的不照時間送：新行程有沒有被送 `drain`，就看出它是哪種開啟。
    let mut h = harness_with(vec!["--idle-ms", "0", "--read-only-idle-ms", "300"]);
    let thread = "a,idle:0,slow-drain:800";
    let old = h.up_read_only(thread);
    assert!(saw_drain(&old));
    h.ensure_open(thread, OpenMode::ReadOnly);
    h.ensure(thread);
    assert_eq!(h.event(), down(thread.as_bytes(), DeathCause::Evicted));
    let new = match h.event() {
        FrontEvent::Up { thread_id, socket } if thread_id == thread.as_bytes() => {
            PathBuf::from(String::from_utf8(socket).unwrap())
        }
        other => panic!("要 a 的新 up，拿到 {other:?}"),
    };
    assert_ne!(new, old);
    std::thread::sleep(Duration::from_millis(1_000));
    assert!(
        !log(&new).contains(&"drain".to_string()),
        "排著時要過 run，新行程照只讀收了"
    );
}

#[test]
fn ensure_run_while_the_drained_one_is_stopping_opens_the_new_one_as_a_run() {
    // `ignore-eof` 加長的 `--eof-grace-ms` 撐開「回了 `drained`、還在收」那段，`ensure(run)` 落在這段裡。
    let mut h = Harness::start(Options {
        eof_grace_ms: 1_500,
        extra: vec!["--idle-ms", "0", "--read-only-idle-ms", "300"],
        ..Options::default()
    });
    let thread = "a,idle:0,slow-drain:300,ignore-eof";
    let old = h.up_read_only(thread);
    assert!(saw_drain(&old));
    h.ensure_open(thread, OpenMode::ReadOnly);
    assert!(wait_until(|| log(&old).contains(&"eof".to_string())));
    h.ensure(thread);
    assert_eq!(h.event(), down(thread.as_bytes(), DeathCause::Evicted));
    let new = match h.event() {
        FrontEvent::Up { thread_id, socket } if thread_id == thread.as_bytes() => {
            PathBuf::from(String::from_utf8(socket).unwrap())
        }
        other => panic!("要 a 的新 up，拿到 {other:?}"),
    };
    assert_ne!(new, old);
    std::thread::sleep(Duration::from_millis(1_000));
    assert!(
        !log(&new).contains(&"drain".to_string()),
        "收的期間要過 run，新行程照只讀收了"
    );
}

#[test]
fn ensure_while_it_is_stopping_is_answered_by_a_single_new_one() {
    // `ignore-eof` 加長的 `--eof-grace-ms` 撐開「回了 `drained`、還在收」那段。這條沒在排，`ensure` 落在這段裡也要等到 `up`。
    let mut h = Harness::start(Options {
        eof_grace_ms: 1_500,
        extra: vec!["--idle-ms", "300"],
        ..Options::default()
    });
    let thread = "a,idle:0,ignore-eof";
    let old = h.up(thread);
    assert!(wait_until(|| log(&old).contains(&"eof".to_string())));
    h.ensure(thread);
    assert_eq!(h.event(), down(thread.as_bytes(), DeathCause::Evicted));
    match h.event() {
        FrontEvent::Up { thread_id, socket } if thread_id == thread.as_bytes() => {
            assert_ne!(socket, old.to_str().unwrap().as_bytes())
        }
        other => panic!("要 a 的新 up，拿到 {other:?}"),
    }
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        !h.dir.join("run/c3.sock.log").exists(),
        "起了不只一個新行程"
    );
}

#[test]
fn ensure_while_it_is_stopping_is_answered_capacity_when_the_slot_went_to_another() {
    // 名額 2：a 一直不閒置；c 排著，x 被逐出讓名額給它。x 還在收時又要 x，讓出的名額只有一個，x 要回 `capacity`，不能一直懸著。
    let mut h = Harness::start(Options {
        eof_grace_ms: 1_500,
        extra: vec!["--capacity", "2"],
        ..Options::default()
    });
    h.up("a,wait-go");
    let x = h.up_read_only("x,idle:0,ignore-eof");
    h.ensure("c");
    assert!(wait_until(|| log(&x).contains(&"eof".to_string())));
    h.ensure("x,idle:0,ignore-eof");
    assert_eq!(h.event(), capacity("x,idle:0,ignore-eof", 2, 2));
}

#[test]
fn release_while_waiting_for_the_drain_answer_is_kept_after_busy() {
    let mut h = harness_with(vec!["--capacity", "1"]);
    let thread = "a,idle:1000,slow-drain:500,busy-then-idle";
    let a = h.up_read_only(thread);
    h.ensure("b");
    assert!(saw_drain(&a));
    h.release(thread);
    // 回 `busy`：b 沒有名額；接著回報閒置，記著的 `release` 這時送 `drain`，回 `drained` 收掉。
    assert_eq!(h.event(), capacity("b", 1, 1));
    assert_eq!(h.down_of(thread), DeathCause::Evicted);
}

#[test]
fn a_thread_waiting_for_its_drain_answer_is_not_answered_capacity() {
    let mut h = harness_with(vec!["--capacity", "2"]);
    let thread = "a,idle:1000,slow-drain:800,busy-on-drain";
    let a = h.up(thread);
    h.up("x");
    h.ensure("u");
    assert!(saw_drain(&a));
    h.ensure(thread);
    h.ensure("w");
    let mut events: Vec<FrontEvent> = (0..3).map(|_| h.event()).collect();
    events.sort_by_key(|e| format!("{e:?}"));
    // a 在等自己的回答，跟自己的行程互抵；名額只能讓排著的 u、w 回 `capacity`，回 `busy` 之後 a 回 `up`。
    assert_eq!(
        events,
        vec![
            capacity("u", 2, 2),
            capacity("w", 2, 2),
            FrontEvent::Up {
                thread_id: thread.as_bytes().to_vec(),
                socket: a.to_str().unwrap().as_bytes().to_vec()
            },
        ]
    );
}

#[test]
fn shutdown_answers_a_thread_waiting_for_its_drain_answer_once() {
    let mut h = harness_with(vec!["--capacity", "2", "--drain-timeout-ms", "60000"]);
    let thread = "a,idle:1000,ignore-drain";
    let a = h.up(thread);
    let x = h.up("x");
    h.ensure("b");
    assert!(saw_drain(&a));
    h.ensure(thread);
    // 前台的要求照順序處理：x 回了 `up`，前一個 `ensure` 就已經排進去了。
    assert_eq!(h.up("x"), x);
    kill(h.pid(), libc::SIGTERM);
    let mut events = Vec::new();
    while let Some(event) = h.next_event() {
        events.push(event);
    }
    events.sort_by_key(|e| format!("{e:?}"));
    assert_eq!(
        events,
        [
            FrontEvent::Down {
                thread_id: b"x".to_vec(),
                cause: DeathCause::Shutdown
            },
            FrontEvent::Down {
                thread_id: thread.as_bytes().to_vec(),
                cause: DeathCause::Shutdown
            },
            FrontEvent::Down {
                thread_id: b"b".to_vec(),
                cause: DeathCause::Shutdown
            },
        ]
    );
}

/// 停機時排著的那條 thread，自己原來的行程被逐出、還在收：它收完回的 `down(evicted)` 前台不當回答，所以停機當場回 `down(shutdown)`。
/// `ignore-eof` 加長的 `--eof-grace-ms` 撐開「回了 `drained`、還在收」那段；`b` 的 `capacity` 回來就表示前面那則 `ensure(a)` 已經排進去了。
#[test]
fn shutdown_answers_a_thread_queued_behind_its_own_evicted_one() {
    let mut h = Harness::start(Options {
        eof_grace_ms: 2_000,
        extra: vec!["--idle-ms", "300", "--capacity", "1"],
        ..Options::default()
    });
    let thread = "a,idle:0,ignore-eof";
    let old = h.up(thread);
    assert!(wait_until(|| log(&old).contains(&"eof".to_string())));
    h.ensure(thread);
    h.ensure("b");
    assert_eq!(h.next_event(), Some(capacity("b", 1, 1)));
    kill(h.pid(), libc::SIGTERM);
    let mut events = Vec::new();
    while let Some(event) = h.next_event() {
        events.push(event);
    }
    // 先回答排著的，被逐出的那個收完才回它自己的 `down`。
    assert_eq!(
        events,
        [
            FrontEvent::Down {
                thread_id: thread.as_bytes().to_vec(),
                cause: DeathCause::Shutdown
            },
            FrontEvent::Down {
                thread_id: thread.as_bytes().to_vec(),
                cause: DeathCause::Evicted
            },
        ]
    );
}

/// 停機時排著的那條 thread，自己原來的行程還沒回答 `drain`；前台還沒回 `admission-stopped` 的這段它才回 `drained`。
/// 這時不算逐出：照停機的順序收，回的是 `down(shutdown)`，排著的那則 `ensure` 才有回答。
/// 前台不回 `admission-stopped`，`--admission-timeout-ms` 把那段撐到 2.5 秒；`slow-drain:1000` 讓 `drained` 落在裡面；
/// `--drain-timeout-ms` 拉長，免得 `drain` 先逾時。
#[test]
fn a_drain_answered_during_shutdown_is_down_shutdown_not_evicted() {
    let mut h = Harness::start(Options {
        answer_stop_admission: false,
        extra: vec![
            "--capacity",
            "2",
            "--admission-timeout-ms",
            "2500",
            "--drain-timeout-ms",
            "60000",
        ],
        ..Options::default()
    });
    let thread = "a,idle:1000,slow-drain:1000";
    let a = h.up(thread);
    let x = h.up("x");
    h.ensure("b");
    assert!(saw_drain(&a));
    h.ensure(thread);
    // 前台的要求照順序處理：x 回了 `up`，前一個 `ensure` 就已經排進去了。
    assert_eq!(h.up("x"), x);
    kill(h.pid(), libc::SIGTERM);
    let mut events = Vec::new();
    while let Some(event) = h.next_event() {
        events.push(event);
    }
    let downs_of_a: Vec<_> = events
        .iter()
        .filter(
            |e| matches!(e, FrontEvent::Down { thread_id, .. } if thread_id == thread.as_bytes()),
        )
        .collect();
    assert_eq!(
        downs_of_a,
        [&FrontEvent::Down {
            thread_id: thread.as_bytes().to_vec(),
            cause: DeathCause::Shutdown
        }],
        "{events:?}"
    );
}

/// 過了閒置上限被送 `drain`、停機中才回 `drained`：不收，它還閒置著也不再送 `drain`（停機不送）；照停機收，回 `down(shutdown)`。
/// `slow-drain:800` 讓回答落在前台還沒回 `admission-stopped` 的那段；再被送 `drain` 的話，它的紀錄會多一行。
#[test]
fn a_drain_answered_during_shutdown_is_not_sent_again() {
    let mut h = Harness::start(Options {
        answer_stop_admission: false,
        extra: vec!["--idle-ms", "300", "--admission-timeout-ms", "2500"],
        ..Options::default()
    });
    let thread = "a,idle:0,slow-drain:800";
    let a = h.up(thread);
    assert!(saw_drain(&a));
    kill(h.pid(), libc::SIGTERM);
    let mut events = Vec::new();
    while let Some(event) = h.next_event() {
        events.push(event);
    }
    assert_eq!(
        events,
        [
            FrontEvent::StopAdmission,
            FrontEvent::Down {
                thread_id: thread.as_bytes().to_vec(),
                cause: DeathCause::Shutdown
            },
        ]
    );
    let drains = log(&a).iter().filter(|line| *line == "drain").count();
    assert_eq!(drains, 1, "{:?}", log(&a));
}

/// 停機不送 `drain`：前台還沒回 `admission-stopped` 的那段，`release` 一條閒置的、或先前 `release` 過的這時才回報閒置，都不送；
/// 兩條都照停機收。
#[test]
fn release_during_shutdown_sends_no_drain() {
    let mut h = Harness::start(Options {
        answer_stop_admission: false,
        extra: vec!["--admission-timeout-ms", "1500"],
        ..Options::default()
    });
    let late = "late,wait-go,idle:0";
    let b = h.up_read_only(late);
    h.release(late);
    let c = h.up_read_only("c,idle:0");
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.event(), FrontEvent::StopAdmission);
    h.release("c,idle:0");
    std::fs::write(format!("{}.go", b.display()), b"").unwrap();
    assert!(wait_until(|| log(&b).contains(&"idle".to_string())));
    let mut downs = Vec::new();
    while let Some(event) = h.next_event() {
        downs.push(event);
    }
    downs.sort_by_key(|e| format!("{e:?}"));
    assert_eq!(
        downs,
        [
            FrontEvent::Down {
                thread_id: late.as_bytes().to_vec(),
                cause: DeathCause::Shutdown
            },
            FrontEvent::Down {
                thread_id: b"c,idle:0".to_vec(),
                cause: DeathCause::Shutdown
            },
        ]
    );
    for socket in [&b, &c] {
        assert!(
            !log(socket).contains(&"drain".to_string()),
            "{:?}",
            log(socket)
        );
    }
}

/// 宿主在另一個 package，跟監督行程編進同一個 target 目錄。
fn host_bin() -> PathBuf {
    Path::new(SUPERVISOR).parent().unwrap().join("nexus-host")
}

/// 這個行程的子行程，含還沒收的殭屍，不分哪條執行緒起的。
fn children(pid: u32) -> Vec<u32> {
    processes(Path::new("/proc"))
        .into_iter()
        .filter(|process| process.parent == pid)
        .map(|process| process.pid)
        .collect()
}

/// `/proc/<pid>/stat` 的一部分。
struct Process {
    pid: u32,
    parent: u32,
    /// 開機以來的啟動時間。
    start: u64,
}

/// 掃一次 `proc`（平常是 `/proc`），讀每個行程的 `stat`；讀的當下不在了的略過。
/// 誰是誰的子行程看這裡的 `parent`，不讀 `/proc/<pid>/task/<tid>/children`：讀那個檔的當下有子行程被收屍，核心會跳過排在它後面、還活著的那一個。
fn processes(proc: &Path) -> Vec<Process> {
    std::fs::read_dir(proc)
        .unwrap()
        .filter_map(|entry| {
            let dir = entry.unwrap();
            let pid = dir.file_name().to_str()?.parse().ok()?;
            let stat = unless_gone(std::fs::read(dir.path().join("stat")))?;
            // 行程名可以是任何位元組，所以不當 UTF-8 讀。
            let stat = String::from_utf8_lossy(&stat);
            let fields: Vec<&str> = stat.rsplit_once(") ").unwrap().1.split(' ').collect();
            // 括號後第 2、20 欄（stat 的第 4、22 欄）。
            Some(Process {
                pid,
                parent: fields[1].parse().unwrap(),
                start: fields[19].parse().unwrap(),
            })
        })
        .collect()
}

/// 行程不在了（`ENOENT`、`ESRCH`）是 `None`；其他讀錯就 panic，不當成不在。
fn unless_gone(stat: std::io::Result<Vec<u8>>) -> Option<Vec<u8>> {
    match stat {
        Ok(stat) => Some(stat),
        Err(err) if matches!(err.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => None,
        Err(err) => panic!("讀 stat：{err}"),
    }
}

#[test]
fn only_a_process_that_is_gone_is_skipped() {
    for gone in [libc::ENOENT, libc::ESRCH] {
        let read = Err(std::io::Error::from_raw_os_error(gone));
        assert_eq!(unless_gone(read), None, "errno {gone}");
    }
}

/// 假的 `/proc`：`stat` 是資料夾，讀它是 `EISDIR`。
#[test]
#[should_panic(expected = "讀 stat")]
fn a_stat_that_cannot_be_read_is_not_a_process_that_is_gone() {
    let proc = temp_dir("nsup", "proc");
    std::fs::create_dir_all(proc.join("7/stat")).unwrap();
    processes(&proc);
}

/// 假的 `/proc`：1 起 2、3，3 起 4；5 是別人的。`children` 檔漏了 3，照它找就少了 3 與 4。
#[test]
fn descendants_follow_the_parent_in_stat_not_the_children_file() {
    let proc = temp_dir("nsup", "proc");
    for (pid, parent) in [(1, 0), (2, 1), (3, 1), (4, 3), (5, 0)] {
        let task = proc.join(format!("{pid}/task/{pid}"));
        std::fs::create_dir_all(&task).unwrap();
        std::fs::write(task.join("children"), if pid == 1 { "2 " } else { "" }).unwrap();
        let stat =
            format!("{pid} (x) S {parent} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 {pid}00 0 0\n");
        std::fs::write(proc.join(format!("{pid}/stat")), stat).unwrap();
    }
    let found: Vec<ProcessId> = descendants(&proc, 1).into_keys().collect();
    assert_eq!(found, [(2, 200), (3, 300), (4, 400)]);
}

/// 還沒收的殭屍，與名字長得像 `stat` 後面幾欄、又不是 UTF-8 的行程，都列得到。
#[test]
fn children_lists_zombies_and_processes_with_any_name() {
    let me = std::process::id();
    let mut zombie = Command::new("/bin/sh").args(["-c", ":"]).spawn().unwrap();
    assert!(wait_until(|| gone(zombie.id() as i32)));

    let program = temp_dir("nsup", "name").join(OsStr::from_bytes(b"a) S 1 \xff"));
    std::os::unix::fs::symlink("/bin/sh", &program).unwrap();
    let mut named = Command::new(&program)
        .args(["-c", "read x"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    // `spawn` 回來時核心可能還沒換上新的行程名。
    assert!(wait_until(
        || proc_file(named.id(), "comm") == b"a) S 1 \xff\n"
    ));

    let seen = children(me);
    drop(named.stdin.take());
    named.wait().unwrap();
    assert!(seen.contains(&zombie.id()), "少了殭屍：{seen:?}");
    assert!(seen.contains(&named.id()), "少了怪名字的：{seen:?}");
    zombie.wait().unwrap();
}

/// 一邊收短命的、一邊反覆讀：長命的每次都要在。短命與長命交錯著起，每個長命的前面都有一個會被收屍的。
#[test]
fn children_never_misses_a_live_child_while_its_siblings_are_reaped() {
    const PAIRS: usize = 100;
    // 短命的等 stdin 關掉才結束。
    let script = format!(
        "exec 3<&0; i=0; while [ $i -lt {PAIRS} ]; do read x <&3 & sleep 600 & echo $!; i=$((i+1)); done; wait"
    );
    let mut parent = SessionLeader(
        Command::new("/bin/sh")
            .args(["-c", &script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap(),
    );
    let pid = parent.0.id();
    let lived: BTreeSet<u32> = BufReader::new(parent.0.stdout.take().unwrap())
        .lines()
        .take(PAIRS)
        .map(|line| line.unwrap().parse().unwrap())
        .collect();
    assert_eq!(children(pid).len(), 2 * PAIRS, "收屍之前兩種都在");

    drop(parent.0.stdin.take());
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                assert!(
                    wait_for_reaping(pid, &lived),
                    "短命的沒收完：{:?}",
                    children(pid)
                )
            });
        }
    });
}

/// 不停地讀到只剩 `lived`，中間每次讀都要有全部的 `lived`。過了 `WAIT` 還沒收完回 `false`。
fn wait_for_reaping(pid: u32, lived: &BTreeSet<u32>) -> bool {
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        let seen: BTreeSet<u32> = children(pid).into_iter().collect();
        let missed: Vec<_> = lived.difference(&seen).collect();
        assert!(missed.is_empty(), "漏了還活著的 {missed:?}");
        if seen == *lived {
            return true;
        }
    }
    false
}

fn proc_file(pid: u32, name: &str) -> Vec<u8> {
    std::fs::read(format!("/proc/{pid}/{name}")).unwrap_or_default()
}

fn fake_host(args: &[&str]) -> Option<(PathBuf, Vec<String>)> {
    Some((
        example("fake_host"),
        args.iter().map(|a| a.to_string()).collect(),
    ))
}

/// 真宿主：對話行程不等宿主 `ready` 就起，第一次連線可能早於宿主 bind，拿到 `host error 2`（ENOENT）；用它起宿主的測試，
/// 第一個連線都走 `host-retry`，不是在斷言第一次就連得上。
/// 重試的 15 秒要比 `WAIT`（20 秒）短：重試先放棄、把最後一次的回答寫進紀錄，`wait_until` 才看得到失敗的理由；改其中一個要看另一個。
fn real_host() -> Option<(PathBuf, Vec<String>)> {
    Some((host_bin(), Vec::new()))
}

/// 假宿主的紀錄（`examples/fake_host.rs`）。
fn host_log(h: &Harness) -> Vec<String> {
    raw_log(&h.dir.join("run/host.sock"))
}

fn host_lines(h: &Harness) -> Vec<String> {
    h.audit()
        .into_iter()
        .filter(|line| line.contains("\"role\":\"host\""))
        .collect()
}

fn running_fake_host(h: &Harness) -> Option<u32> {
    children(h.pid())
        .into_iter()
        .find(|&pid| String::from_utf8_lossy(&proc_file(pid, "cmdline")).contains("fake_host"))
}

fn running_host(h: &Harness) -> Option<u32> {
    children(h.pid())
        .into_iter()
        .find(|&pid| String::from_utf8_lossy(&proc_file(pid, "cmdline")).contains("nexus-host"))
}

/// 版本不符含上一版（`PROTOCOL_VERSION - 1`）：上一版的子行程照樣被擋下。版本對、沒宣告 loop 在自己這裡的也擋。
#[test]
fn a_conversation_whose_first_frame_is_not_a_matching_hello_is_down_protocol() {
    let previous = (PROTOCOL_VERSION - 1).to_string();
    for args in [
        ["--hello-version", "99"].as_slice(),
        ["--hello-version", &previous].as_slice(),
        ["--no-loop"].as_slice(),
        ["--skip-hello"].as_slice(),
    ] {
        let mut h = Harness::start(Options {
            conversation_args: args.iter().map(|a| a.to_string()).collect(),
            ..Options::default()
        });
        assert_eq!(h.down("a"), DeathCause::Protocol, "{args:?}");
        let line = h.audit_line("\"cause\":\"protocol\"");
        assert!(line.contains("\"thread\":\"a\""), "{line}");
    }
}

#[test]
fn a_front_whose_first_frame_is_not_a_matching_hello_stops_everything_with_3() {
    let wrong = [
        FrontRequest::Hello {
            version: PROTOCOL_VERSION + 1,
        },
        FrontRequest::Hello {
            version: PROTOCOL_VERSION - 1,
        },
        FrontRequest::Ensure {
            thread_id: b"a".to_vec(),
            open: OpenMode::Run,
            shared_root: false,
        },
    ];
    for first in wrong {
        let mut h = Harness::start(Options {
            front_hello: None,
            ..Options::default()
        });
        h.request(&first);
        assert_eq!(h.wait_exit().code(), Some(3), "{first:?}");
    }
}

/// 假對話行程只照 `--host-socket` 連宿主，連得上就表示傳下去的路徑是宿主 bind 的那一個；沒給 `--host` 就不帶這個參數。
#[test]
fn conversations_get_the_socket_the_host_binds_only_when_there_is_a_host() {
    let mut h = Harness::start(Options {
        host: real_host(),
        ..Options::default()
    });
    let socket = h.up("a,host-retry:15000");
    wait_host_hello(&socket);
    let mut h = Harness::start(Options::default());
    let socket = h.up("b,host-hello");
    assert!(
        wait_until(|| log(&socket).contains(&"host no-socket".to_string())),
        "{:?}",
        raw_log(&socket)
    );
}

/// token 只走控制通道：不在任何子行程的 argv 與環境變數，也不在稽核與監督行程的 stderr。
#[test]
fn the_token_travels_only_on_the_control_channel() {
    let mut h = Harness::start(Options {
        host: real_host(),
        ..Options::default()
    });
    let socket = h.up("a,host-retry:15000");
    wait_host_hello(&socket);
    assert!(
        raw_log(&socket).contains(&"hello 32".to_string()),
        "對話行程收到的 token 要是 32 個字元"
    );
    let token = h.front_token.clone();
    assert_eq!(token.len(), 32);
    assert!(token.iter().all(u8::is_ascii_hexdigit));
    let contains = |haystack: &[u8]| haystack.windows(token.len()).any(|w| w == token.as_slice());
    let mut pids = vec![h.pid()];
    pids.extend(children(h.pid()));
    assert!(pids.len() >= 4, "監督行程、前台、宿主、對話行程：{pids:?}");
    for pid in pids {
        assert!(
            !contains(&proc_file(pid, "cmdline")),
            "pid {pid} 的 argv 有 token"
        );
        assert!(
            !contains(&proc_file(pid, "environ")),
            "pid {pid} 的環境變數有 token"
        );
    }
    assert!(!contains(
        &std::fs::read(h.dir.join("audit.jsonl")).unwrap_or_default()
    ));
    assert!(!contains(
        &std::fs::read(h.dir.join("supervisor.err")).unwrap_or_default()
    ));
}

/// 真的宿主：對話行程用監督行程給的 token 連得上；token 不對、框太大的被斷線、寫稽核、隔離到它結束，那個對話行程照跑。
#[test]
fn conversations_reach_the_host_and_violations_are_audited_and_quarantined() {
    let mut h = Harness::start(Options {
        host: real_host(),
        ..Options::default()
    });
    let a = h.up("a,host-retry:15000");
    wait_host_hello(&a);

    let b = h.up("b,host-bad-token,wait-go,host-hello");
    // 稽核那一行寫完，監督行程接著就送 `quarantine`；在那之前再連的回 `retry_later`。
    let line = h.audit_line("token 不對");
    std::fs::write(format!("{}.go", b.display()), b"").unwrap();
    assert!(wait_until(|| log(&b).len() >= 4), "{:?}", log(&b));
    assert_eq!(
        log(&b)[2..],
        [
            "host rejected token 不對（quarantined）",
            "host rejected 沒有登記（quarantined）"
        ]
    );
    assert!(
        line.contains("\"event\":\"protocol\"") && line.contains("\"role\":\"conversation\""),
        "{line}"
    );
    assert!(
        line.contains("\"thread\":\"b,host-bad-token,wait-go,host-hello\""),
        "{line}"
    );

    let g = h.up("g,host-garbage");
    assert!(
        wait_until(|| log(&g).contains(&"host rejected 框太大（quarantined）".to_string())),
        "{:?}",
        log(&g)
    );
    h.audit_line("框太大");

    assert!(!gone(logged_pid(&b, "pid")), "被隔離的對話行程照跑");
    assert!(
        host_lines(&h).is_empty(),
        "宿主不因為任何一條連線結束：{:?}",
        h.audit()
    );
    assert!(
        !supervisor_stderr(&h).contains("警告：宿主拒了"),
        "違規不記那行警告：{}",
        supervisor_stderr(&h)
    );
}

/// 被隔離的對話行程之後不管再連幾次、送對的還是壞的框，稽核裡都只有剛隔離的那一行。它照樣一直連（假客戶端不看 `code`），
/// 所以一行不是靠客戶端停手。宿主把每一次都回成 `quarantined`，重起之後也是。它已經被隔離，所以不算「表還在路上」，不記那行警告。
#[test]
fn a_quarantined_conversation_is_audited_once_however_often_it_comes_back() {
    let mut h = Harness::start(Options {
        host: real_host(),
        ..Options::default()
    });
    // b 的第一個動作就是被拒的連線，不能前面加重試；先起 a 連到宿主收下，再起 b，那時宿主一定 bind 了。
    let a = h.up("a,host-retry:15000");
    wait_host_hello(&a);
    let b = h.up(
        "b,host-bad-token,wait-go:1,host-garbage,host-hello,host-garbage,wait-go,host-retry:1500,host-garbage",
    );
    // 稽核那一行寫完，監督行程接著就送 `quarantine`；在那之前再連的回 `retry_later`。
    h.audit_line("token 不對");
    std::fs::write(format!("{}.go1", b.display()), b"").unwrap();
    assert!(wait_until(|| log(&b).len() >= 6), "{:?}", log(&b));
    let go = format!("{}.go", b.display());
    let first = [
        "host rejected token 不對（quarantined）",
        "host rejected 框太大（quarantined）",
        "host rejected 沒有登記（quarantined）",
        "host rejected 框太大（quarantined）",
    ];
    assert_eq!(log(&b)[2..], first);

    let old = running_host(&h).expect("宿主");
    kill(old, libc::SIGKILL);
    assert!(
        wait_until(|| running_host(&h).is_some_and(|pid| pid != old)),
        "宿主沒重起"
    );
    // 新宿主 bind 了才讓 b 繼續：另起一條對話連到收下為止。
    let c = h.up("c,host-retry:15000");
    wait_host_hello(&c);
    std::fs::write(&go, b"").unwrap();
    let tail = [
        "host rejected 沒有登記（quarantined）",
        "host rejected 框太大（quarantined）",
    ];
    // 重起前的最後兩行跟 `tail` 一樣，所以先等 b 真的再連過，只比重起後那兩行。
    assert!(wait_until(|| log(&b).len() >= 8), "{:?}", log(&b));
    assert_eq!(log(&b)[6..], tail);

    // 讓監督行程讀完宿主的回報再數：另一個不是我們的壞框排在 b 的後面進稽核。
    let mut stranger = UnixStream::connect(h.dir.join("run/host.sock")).expect("連得上");
    stranger.write_all(&u32::MAX.to_le_bytes()).unwrap();
    h.audit_line("\"role\":\"unknown\"");
    let pid = format!("\"pid\":{},", logged_pid(&b, "pid"));
    let lines: Vec<String> = h
        .audit()
        .into_iter()
        .filter(|l| l.contains("\"event\":\"protocol\"") && l.contains(&pid))
        .collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(
        lines[0].contains("\"role\":\"conversation\"") && lines[0].contains("token 不對"),
        "{lines:?}"
    );
    assert!(
        !supervisor_stderr(&h).contains("警告：宿主拒了"),
        "{}",
        supervisor_stderr(&h)
    );
}

/// 不是我們起的行程連真的宿主：送 `hello` 報 `unregistered`（`host/examples/host_client.rs`：這支測試連不到 `nexus_host` 的編碼器）、
/// 送壞框報 `violation`（測試行程自己），監督行程兩種都寫稽核、`role` 記 `unknown`，不隔離任何人，也不記那行警告。
#[test]
fn a_connection_from_a_pid_that_is_not_ours_is_audited_as_unknown() {
    let mut h = Harness::start(Options {
        host: real_host(),
        ..Options::default()
    });
    let a = h.up("a,host-retry:15000,wait-go,host-hello");
    wait_host_hello(&a);
    let socket = h.dir.join("run/host.sock");
    let client = Command::new(example("host_client"))
        .arg(&socket)
        .arg("0".repeat(32))
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let client_pid = client.id();
    let out = client.wait_with_output().unwrap();
    assert!(out.status.success(), "{out:?}");
    let mut stream = UnixStream::connect(&socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream.write_all(&frame(&[0xff])).unwrap();
    let mut rest = Vec::new();
    let _ = stream.read_to_end(&mut rest);
    let pids = [
        format!("\"pid\":{client_pid},"),
        format!("\"pid\":{},", std::process::id()),
    ];
    let lines = || {
        h.audit()
            .into_iter()
            .filter(|l| l.contains("\"event\":\"protocol\"") && pids.iter().any(|p| l.contains(p)))
            .collect::<Vec<_>>()
    };
    assert!(wait_until(|| lines().len() == 2), "{:?}", h.audit());
    assert!(
        lines().iter().all(|l| l.contains("\"role\":\"unknown\"")),
        "{:?}",
        lines()
    );
    assert!(lines()[0].contains("沒有登記"), "{:?}", lines());
    assert!(
        !supervisor_stderr(&h).contains("警告：宿主拒了"),
        "{}",
        supervisor_stderr(&h)
    );
    std::fs::write(format!("{}.go", a.display()), b"").unwrap();
    assert!(
        wait_until(|| log(&a).iter().filter(|l| *l == "host hello").count() == 2),
        "a 沒被波及，之後照樣連得上：{:?}",
        log(&a)
    );
    assert!(
        log(&a).iter().all(|l| !l.contains("rejected")),
        "{:?}",
        log(&a)
    );
}

/// 停機順序：前台停准入（等它回答）→ 對話行程 → 宿主 → 前台。
#[test]
fn shutdown_stops_admission_first_then_conversations_then_the_host_then_the_front() {
    let mut h = Harness::start(Options {
        answer_stop_admission: false,
        extra: vec!["--admission-timeout-ms", "20000"],
        host: fake_host(&[]),
        ..Options::default()
    });
    let a = h.up("a");
    assert!(
        wait_until(|| host_log(&h).iter().any(|l| l.ends_with(" conversation a"))),
        "{:?}",
        host_log(&h)
    );
    let a_pid = logged_pid(&a, "pid");
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.event(), FrontEvent::StopAdmission);
    // 前台還沒回答：對話行程與宿主都還不能收。
    std::thread::sleep(Duration::from_millis(500));
    assert!(!log(&a).contains(&"eof".to_string()), "{:?}", log(&a));
    assert!(!host_log(&h).contains(&"eof".to_string()));
    h.request(&FrontRequest::AdmissionStopped);
    assert_eq!(h.down_of("a"), DeathCause::Shutdown);
    assert_eq!(h.next_event(), None);
    assert!(h.wait_exit().success());

    let audit = h.audit();
    let at = |needle: &str| {
        audit
            .iter()
            .position(|line| line.contains(needle))
            .unwrap_or_else(|| panic!("{needle}：{audit:?}"))
    };
    assert!(at("\"cause\":\"shutdown\"") < at("\"role\":\"host\""));
    assert!(at("\"role\":\"host\"") < at("\"role\":\"front\""));
    let log = host_log(&h);
    let revoke = log
        .iter()
        .position(|l| *l == format!("revoke {a_pid}"))
        .unwrap_or_else(|| panic!("{log:?}"));
    assert!(
        revoke < log.iter().position(|l| l == "eof").unwrap(),
        "收對話行程時撤掉它，之後宿主才收：{log:?}"
    );
}

#[test]
fn the_admission_wait_is_bounded() {
    let mut h = Harness::start(Options {
        answer_stop_admission: false,
        extra: vec!["--admission-timeout-ms", "300"],
        ..Options::default()
    });
    h.up("a");
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.event(), FrontEvent::StopAdmission);
    assert_eq!(h.down_of("a"), DeathCause::Shutdown);
    assert!(h.wait_exit().success());
}

#[test]
fn a_host_that_keeps_failing_before_ready_stops_everything_with_4() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--exit-before-ready", "1"]),
        extra: vec!["--host-start-failures", "3"],
        // 整台很快就停：不寫前台，免得撞上已經關掉的連線。
        front_hello: None,
        ..Options::default()
    });
    assert_eq!(h.wait_exit().code(), Some(4));
    let hosts = host_lines(&h);
    assert_eq!(hosts.len(), 3, "{hosts:?}");
    assert!(
        hosts
            .iter()
            .all(|line| line.contains("\"ready\":false") && line.contains("\"exit_code\":1")),
        "{hosts:?}"
    );
}

#[test]
fn a_host_that_never_gets_ready_is_killed_and_counts_as_a_failure() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--no-ready"]),
        extra: vec![
            "--host-ready-timeout-ms",
            "200",
            "--host-start-failures",
            "2",
        ],
        front_hello: None,
        ..Options::default()
    });
    assert_eq!(h.wait_exit().code(), Some(4));
    let hosts = host_lines(&h);
    assert_eq!(hosts.len(), 2, "{hosts:?}");
    assert!(
        hosts.iter().all(|line| line.contains("ready 之前逾時")),
        "{hosts:?}"
    );
}

/// 停機輪到宿主：監督行程關它的 stdin，宿主關掉 stdout 再自己收尾 1 秒。監督行程讀到那頭的 EOF 不動作：不起第二個宿主、不殺它，
/// 等它自己以 0 結束，稽核裡宿主那一行排在前台那一行前面。寬限用預設的 6000：預設的 300 ms 比宿主收尾的 1 秒短，測到的會是 SIGTERM 那一步。
#[test]
fn a_host_that_closes_its_stdout_while_winding_down_is_waited_for_not_killed() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--close-stdout-on-eof"]),
        eof_grace_ms: 6000,
        ..Options::default()
    });
    h.up("a");
    assert!(
        wait_until(|| host_log(&h)
            .iter()
            .any(|line| line.starts_with("grant ") && line.ends_with(" conversation a"))),
        "{:?}",
        host_log(&h)
    );
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.down_of("a"), DeathCause::Shutdown);
    assert_eq!(h.next_event(), None);
    assert!(h.wait_exit().success());

    let log = host_log(&h);
    assert!(log.contains(&"eof".to_string()), "{log:?}");
    assert_eq!(
        log.iter().filter(|line| line.starts_with("start ")).count(),
        1,
        "{log:?}"
    );
    let stderr = supervisor_stderr(&h);
    assert!(!stderr.contains("殺掉宿主"), "{stderr}");
    let hosts = host_lines(&h);
    assert_eq!(hosts.len(), 1, "{hosts:?}");
    assert!(
        hosts[0].contains("\"exit_code\":0") && hosts[0].contains("\"signal\":null"),
        "{hosts:?}"
    );
    let audit = h.audit();
    let index = |needle: &str| audit.iter().position(|line| line.contains(needle));
    let (host, front) = (index("\"role\":\"host\""), index("\"role\":\"front\""));
    assert!(
        host.is_some() && front.is_some() && host < front,
        "{audit:?}"
    );
}

#[test]
fn a_host_with_the_wrong_version_stops_everything_with_3() {
    for version in ["99".to_string(), (PROTOCOL_VERSION - 1).to_string()] {
        let mut h = Harness::start(Options {
            host: fake_host(&["--version", &version]),
            front_hello: None,
            ..Options::default()
        });
        assert_eq!(h.wait_exit().code(), Some(3), "{version}");
        assert_eq!(host_lines(&h).len(), 1, "{version}：{:?}", h.audit());
    }
}

/// 設定錯每次重起都一樣：真的宿主讀到壞掉的 `--plugins` 回 4，監督行程不重起、不算失敗，整台以 5 停機。
#[test]
fn a_host_with_a_broken_plugin_list_stops_everything_with_5_without_restarting_it() {
    let list = temp_dir("nsup", "plugins").join("host-plugins.json");
    std::fs::write(&list, r#"[{"name":"沒有這支"}]"#).unwrap();
    let mut h = Harness::start(Options {
        host: Some((
            host_bin(),
            vec!["--plugins".to_string(), list.display().to_string()],
        )),
        extra: vec!["--host-start-failures", "3"],
        front_hello: None,
        ..Options::default()
    });
    assert_eq!(h.wait_exit().code(), Some(5));
    let hosts = host_lines(&h);
    assert_eq!(hosts.len(), 1, "只起過一次：{hosts:?}");
    assert!(
        hosts[0].contains("\"exit_code\":4")
            && hosts[0].contains("宿主設定壞了：")
            && hosts[0].contains("沒有叫 沒有這支 的插件"),
        "{hosts:?}"
    );
    let stderr = supervisor_stderr(&h);
    assert!(
        stderr.contains("宿主設定壞了") && stderr.contains("沒有叫 沒有這支 的插件"),
        "{stderr}"
    );
}

/// 起一台帶 `--plugins` 的真宿主，先用好的清單讓它 `ready`、起一條對話連上它，再把清單換成壞的、殺掉宿主。
fn break_the_list_after_ready(start_failures: &'static str) -> (Harness, PathBuf, PathBuf, i32) {
    let list = temp_dir("nsup", "plugins").join("host-plugins.json");
    std::fs::write(&list, r#"[{"name":"test-echo"}]"#).unwrap();
    let mut h = Harness::start(Options {
        host: Some((
            host_bin(),
            vec!["--plugins".to_string(), list.display().to_string()],
        )),
        extra: vec!["--host-start-failures", start_failures],
        ..Options::default()
    });
    // 第一個連線可能早於宿主 bind，見 `real_host`。
    let a = h.up("a,host-retry:15000");
    wait_host_hello(&a);
    let a_pid = logged_pid(&a, "pid");
    let host = running_host(&h).expect("宿主在跑");
    std::fs::write(&list, r#"[{"name":"沒有這支"}]"#).unwrap();
    kill(host, libc::SIGKILL);
    (h, list, a, a_pid)
}

/// 宿主 `ready` 過之後清單才壞：照退避重起，每次失敗稽核都寫設定壞了與原文，對話行程照跑、整台不停；改好清單，下一次重起就接上。
#[test]
fn a_list_that_breaks_after_ready_restarts_the_host_and_conversations_keep_running() {
    let (mut h, list, _a, a_pid) = break_the_list_after_ready("100");
    let broken = |h: &Harness| {
        host_lines(h)
            .into_iter()
            .filter(|l| l.contains("宿主設定壞了：") && l.contains("沒有叫 沒有這支 的插件"))
            .count()
    };
    assert!(wait_until(|| broken(&h) >= 2), "{:?}", host_lines(&h));
    let hosts = host_lines(&h);
    assert!(
        hosts[0].contains("\"ready\":true") && !hosts[0].contains("宿主設定壞了"),
        "被殺的那一個：{hosts:?}"
    );
    assert!(
        hosts[1..]
            .iter()
            .all(|l| l.contains("\"exit_code\":4") && l.contains("\"ready\":false")),
        "{hosts:?}"
    );
    assert!(
        h.child.try_wait().unwrap().is_none(),
        "ready 過之後設定壞了不停機"
    );
    assert!(!gone(a_pid), "宿主不在時對話行程照跑");
    assert!(
        supervisor_stderr(&h).contains("照退避重起"),
        "{}",
        supervisor_stderr(&h)
    );

    std::fs::write(&list, r#"[{"name":"test-echo"}]"#).unwrap();
    let b = h.up("b,host-retry:15000");
    wait_host_hello(&b);
    assert!(h.child.try_wait().unwrap().is_none());
}

/// ready 過之後重起時一直設定壞了：不算進連續失敗的次數，超過 `--host-start-failures` 也不停機，對話照常跑；改好清單，宿主又 ready。
#[test]
fn a_list_that_stays_broken_after_ready_never_counts_toward_the_failure_limit() {
    let (mut h, list, _a, a_pid) = break_the_list_after_ready("2");
    let broken = |h: &Harness| {
        host_lines(h)
            .into_iter()
            .filter(|l| l.contains("宿主設定壞了："))
            .count()
    };
    assert!(wait_until(|| broken(&h) >= 3), "{:?}", host_lines(&h));
    assert!(
        h.child.try_wait().unwrap().is_none(),
        "設定壞了不算失敗，到不了上限：{}",
        supervisor_stderr(&h)
    );
    assert!(!gone(a_pid), "宿主不在時對話行程照跑");
    std::fs::write(&list, r#"[{"name":"test-echo"}]"#).unwrap();
    let b = h.up("b,host-retry:15000");
    wait_host_hello(&b);
    assert!(h.child.try_wait().unwrap().is_none());
}

/// 假宿主的紀錄切成一段一段：每個 `start <pid>` 開一段，裡面是那個宿主行程收到的身分表指令（`grant …`、`synced`、`revoke …`）。
fn host_segments(h: &Harness) -> Vec<Vec<String>> {
    let mut segments: Vec<Vec<String>> = Vec::new();
    for line in host_log(h) {
        if line.starts_with("start ") {
            segments.push(Vec::new());
        } else if let Some(segment) = segments.last_mut() {
            segment.push(line);
        }
    }
    segments
}

/// 身分表送完要有記號：表（前台的 `grant`）在 `synced` 前面，之後才登記的對話行程在後面，整段只有一筆 `synced`。
#[test]
fn the_table_is_followed_by_exactly_one_synced_and_later_grants_come_after_it() {
    let mut h = Harness::start(Options {
        host: fake_host(&[]),
        ..Options::default()
    });
    assert!(
        wait_until(|| host_log(&h).iter().any(|l| l == "synced")),
        "{:?}",
        host_log(&h)
    );
    h.up("a");
    assert!(
        wait_until(|| host_log(&h).iter().any(|l| l.ends_with(" conversation a"))),
        "{:?}",
        host_log(&h)
    );
    let segments = host_segments(&h);
    assert_eq!(segments.len(), 1, "{segments:?}");
    let segment = &segments[0];
    let synced: Vec<usize> = (0..segment.len())
        .filter(|&i| segment[i] == "synced")
        .collect();
    assert_eq!(synced.len(), 1, "{segment:?}");
    let at = synced[0];
    assert!(
        segment[..at]
            .iter()
            .any(|l| l.starts_with("grant ") && l.contains(" front")),
        "前台的 grant 在表裡，要在 synced 前面：{segment:?}"
    );
    let conversation = segment
        .iter()
        .position(|l| l.ends_with(" conversation a"))
        .unwrap();
    assert!(
        conversation > at,
        "ready 之後才起的對話行程在 synced 後面：{segment:?}"
    );
}

/// 宿主重起、而且表是空的（前台不在、沒有對話行程）：`synced` 照樣送，前面沒有任何 `grant`；不送的話宿主永遠不讀連線。
#[test]
fn a_restarted_host_with_an_empty_table_is_still_synced() {
    let mut h = Harness::start(Options {
        host: fake_host(&[]),
        extra: vec!["--front-restart-ms", "600000"],
        ..Options::default()
    });
    assert!(
        wait_until(|| host_log(&h).iter().any(|l| l == "synced")),
        "{:?}",
        host_log(&h)
    );
    h.front = None;
    h.audit_line("\"role\":\"front\"");
    let first = nth_logged(&h, "start", 0);
    kill(first as u32, libc::SIGKILL);
    assert!(
        wait_until(
            || host_segments(&h).len() == 2 && host_segments(&h)[1].iter().any(|l| l == "synced")
        ),
        "{:?}",
        host_log(&h)
    );
    assert_eq!(host_segments(&h)[1], vec!["synced"], "{:?}", host_log(&h));
}

/// `ready` 之後死了只退避重起，不算進整台退出的計數（上限 1 也不會停機）；新的宿主拿到整張表，之後的身分照常增減。
#[test]
fn a_host_that_dies_after_ready_restarts_with_the_whole_table_and_never_stops_everything() {
    let marker = temp_dir("nsup", "marker").join("crashed");
    let mut h = Harness::start(Options {
        host: fake_host(&["--crash-once", marker.to_str().unwrap()]),
        extra: vec!["--host-start-failures", "1"],
        ..Options::default()
    });
    let front_grant = |l: &String| l.starts_with("grant ") && l.contains(" front");
    assert!(
        wait_until(|| {
            let log = host_log(&h);
            let second = log
                .iter()
                .enumerate()
                .filter(|(_, l)| l.starts_with("start "))
                .nth(1)
                .map(|(i, _)| i);
            second.is_some_and(|i| log[i..].iter().any(front_grant))
        }),
        "{:?}",
        host_log(&h)
    );
    let a = h.up("a");
    assert!(
        wait_until(|| host_log(&h).iter().any(|l| l.ends_with(" conversation a"))),
        "{:?}",
        host_log(&h)
    );
    let b = h.up("b,exit:3");
    let b_pid = logged_pid(&b, "pid");
    assert_eq!(h.down_of("b,exit:3"), DeathCause::Crash);
    assert!(
        wait_until(|| host_log(&h).contains(&format!("revoke {b_pid}"))),
        "{:?}",
        host_log(&h)
    );
    assert!(
        h.child.try_wait().unwrap().is_none(),
        "ready 之後的失敗不讓整台結束"
    );
    let hosts = host_lines(&h);
    assert_eq!(hosts.len(), 1, "{hosts:?}");
    assert!(
        hosts[0].contains("\"ready\":true") && hosts[0].contains("\"exit_code\":9"),
        "{hosts:?}"
    );
    assert!(!gone(logged_pid(&a, "pid")));
}

#[test]
fn a_host_that_dies_after_ready_leaves_a_bound_pair_alone() {
    let mut h = Harness::start(Options {
        host: fake_host(&[]),
        ..paired()
    });
    let socket = h.up("a");
    let leaf = leaf_socket(&socket);
    assert!(wait_until(|| log(&leaf)
        .get(1)
        .is_some_and(|line| line == "bind a")));
    let composition = composition_pid(&h, &socket);
    let leaf_pid = last_leaf_pid(&leaf);
    let both_granted = |segment: &[String]| {
        segment
            .iter()
            .any(|l| *l == format!("grant {composition} composition a"))
            && segment
                .iter()
                .any(|l| *l == format!("grant {leaf_pid} conversation a"))
    };
    assert!(
        wait_until(|| host_segments(&h)
            .first()
            .is_some_and(|s| both_granted(&s[..]))),
        "{:?}",
        host_log(&h)
    );

    let host = running_fake_host(&h).expect("宿主在跑");
    kill(host, libc::SIGKILL);
    assert!(
        wait_until(|| host_segments(&h)
            .get(1)
            .is_some_and(|s| both_granted(&s[..]))),
        "宿主重起後要整張表重送：{:?}",
        host_log(&h)
    );

    // 前台的訊息照順序來：宿主死掉之後若送過這條的 `down`，這裡會先拿到它而失敗。
    assert_eq!(h.up("a"), socket);
    assert_eq!(leaf_behind(&socket), leaf_pid);
    assert_eq!(composition_pid(&h, &socket), composition);
    assert!(!gone(composition as i32));
    assert!(!gone(leaf_pid as i32));
    assert!(pair_audit(&h).is_empty(), "{:?}", pair_audit(&h));
}

/// 停機中再收到停止訊號：宿主與對話行程一起被 SIGKILL，之後收對話行程時不把寫端已關的宿主當成「收不下撤銷」而再殺一次。
#[test]
fn a_second_stop_signal_sends_no_revoke_to_the_host_it_just_killed() {
    let mut h = Harness::start(Options {
        eof_grace_ms: 600_000,
        term_grace_ms: 600_000,
        host: fake_host(&[]),
        ..Options::default()
    });
    let socket = h.up("t,ignore-term");
    let granted = |h: &Harness| {
        let log = host_log(h);
        let grants = log
            .iter()
            .filter(|l| l.ends_with(" conversation t,ignore-term"));
        grants.count()
    };
    assert!(wait_until(|| granted(&h) == 1), "{:?}", host_log(&h));
    kill(h.pid(), libc::SIGTERM);
    assert!(wait_until(|| log(&socket).contains(&"eof".to_string())));
    kill(h.pid(), libc::SIGINT);
    assert_eq!(h.down_of("t,ignore-term"), DeathCause::Shutdown);
    assert!(h.wait_exit().success());
    let err = std::fs::read(h.dir.join("supervisor.err")).unwrap();
    let err = String::from_utf8_lossy(&err);
    assert!(!err.contains("收不下撤銷"), "{err}");
}

/// 宿主收不下撤銷時殺掉它，同一輪收屍裡後面的身分不再往它送：只印一次「收不下撤銷」，之後宿主照退避重起。
#[test]
fn a_host_that_cannot_take_a_revoke_is_killed_once_per_reap_and_restarts() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--deaf-on", "b"]),
        extra: vec!["--host-backoff-ms", "100"],
        ..Options::default()
    });
    let a = logged_pid(&h.up("a"), "pid");
    let b = logged_pid(&h.up("b"), "pid");
    assert!(wait_until(|| host_log(&h).contains(&"deaf".to_string())));
    // 監督行程停著的時候讓兩個對話行程都成了殭屍，醒來之後同一輪收屍收到兩個身分。
    kill(h.pid(), libc::SIGSTOP);
    kill(a as u32, libc::SIGKILL);
    kill(b as u32, libc::SIGKILL);
    let died = wait_until(|| gone(a) && gone(b));
    kill(h.pid(), libc::SIGCONT);
    assert!(died);
    let mut downs = Vec::new();
    while downs.len() < 2 {
        if let FrontEvent::Down { thread_id, .. } = h.event() {
            downs.push(thread_id);
        }
    }
    downs.sort();
    assert_eq!(downs, [b"a".to_vec(), b"b".to_vec()]);
    let started = |h: &Harness| {
        host_log(h)
            .iter()
            .filter(|l| l.starts_with("start "))
            .count()
    };
    assert!(wait_until(|| started(&h) == 2), "{:?}", host_log(&h));
    let err = std::fs::read(h.dir.join("supervisor.err")).unwrap();
    let err = String::from_utf8_lossy(&err);
    assert_eq!(err.matches("收不下撤銷").count(), 1, "{err}");
    assert!(
        err.lines()
            .any(|l| l.starts_with("[nexus-supervisor] 宿主 ") && l.ends_with("收不下撤銷，殺掉它")),
        "{err}"
    );
}

/// 宿主對活著的對話行程回報 `unregistered`：那是它那一筆還沒寫進宿主的 pipe（宿主剛起來或剛重起、或還排在監督行程這邊），
/// 或撤銷之前就連上的連線（pid 被重用、上一個行程留下的，或重用得比宿主讀 pipe 快、新行程先連上的）。不隔離、不寫稽核，下一個宿主照樣拿到它；運作 log 記一行警告，只帶 pid 與宿主的連線編號。
#[test]
fn an_unregistered_report_for_a_live_conversation_neither_quarantines_nor_audits() {
    let marker = temp_dir("nsup", "marker").join("unregistered");
    let mut h = Harness::start(Options {
        host: fake_host(&["--unregistered-once", marker.to_str().unwrap()]),
        ..Options::default()
    });
    let a = h.up("a");
    let a_pid = logged_pid(&a, "pid");
    assert!(
        wait_until(|| {
            let log = host_log(&h);
            let second = log
                .iter()
                .enumerate()
                .filter(|(_, l)| l.starts_with("start "))
                .nth(1)
                .map(|(i, _)| i);
            second.is_some_and(|i| log[i..].iter().any(|l| l.ends_with(" conversation a")))
        }),
        "{:?}",
        host_log(&h)
    );
    let expected = format!("[nexus-supervisor] 警告：宿主拒了 pid {a_pid} 的連線 #7：表還在路上，或是撤銷之前就連上的連線；不隔離、不寫稽核");
    assert!(
        wait_until(|| supervisor_stderr(&h).lines().any(|l| l == expected)),
        "{}",
        supervisor_stderr(&h)
    );
    assert_eq!(
        h.audit()
            .iter()
            .filter(|l| l.contains("\"event\":\"protocol\""))
            .count(),
        0,
        "{:?}",
        h.audit()
    );
}

/// 宿主對活著的對話行程回報 `violation`：監督行程寫稽核（`role` 是 `conversation`）、不殺它，並經控制通道對那個 pid 送 `quarantine`。
/// 它排在還沒寫出去的 `grant` 後面，靠的是同一條通道先進先出，這裡沒有造出 `grant` 還排著的情況。
#[test]
fn a_violation_quarantines_the_live_identity_on_the_host() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--violate-conversations"]),
        ..Options::default()
    });
    let a = h.up("a");
    let a_pid = logged_pid(&a, "pid");
    assert!(
        wait_until(|| host_log(&h).contains(&format!("quarantine {a_pid}"))),
        "{:?}",
        host_log(&h)
    );
    let line = h.audit_line("測試違規");
    assert!(line.contains("\"role\":\"conversation\""), "{line}");
    assert!(!gone(a_pid), "被隔離的對話行程照跑");
}

/// 收掉對話行程 a，再起一條 b、等 b 那一筆 `grant` 進宿主：pipe 照順序，這時 a 的 `quarantine` 與 `revoke` 都已經進宿主的 log。回這兩種各幾筆。
fn quarantines_and_revokes_after_reaping(h: &mut Harness, a_pid: i32) -> (usize, usize) {
    kill(a_pid as u32, libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    let b = h.up("b");
    let b_grant = format!("grant {} conversation b", logged_pid(&b, "pid"));
    assert!(
        wait_until(|| host_log(h).contains(&b_grant)),
        "{:?}",
        host_log(h)
    );
    let count = |line: String| host_log(h).iter().filter(|l| **l == line).count();
    (
        count(format!("quarantine {a_pid}")),
        count(format!("revoke {a_pid}")),
    )
}

/// 已經隔離的對話行程又被報違規：稽核不再寫，也不補送第二次 `quarantine`。
#[test]
fn a_second_violation_for_a_quarantined_conversation_is_neither_audited_nor_resent() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--violate-twice"]),
        ..Options::default()
    });
    let a = h.up("a");
    let a_pid = logged_pid(&a, "pid");
    let pid = format!("\"pid\":{a_pid},");
    let lines = || {
        h.audit()
            .into_iter()
            .filter(|l| l.contains("測試違規") && l.contains(&pid))
            .collect::<Vec<_>>()
    };
    // 監督行程的 stderr 每次都記：等到第二則回報也讀到了，才數稽核與送出去的。
    assert!(
        wait_until(|| supervisor_stderr(&h).matches("測試違規").count() == 2),
        "{}",
        supervisor_stderr(&h)
    );
    assert!(
        lines()
            .iter()
            .all(|l| l.contains("\"role\":\"conversation\"")),
        "{:?}",
        lines()
    );
    assert!(!gone(a_pid));
    assert_eq!(
        quarantines_and_revokes_after_reaping(&mut h, a_pid),
        (1, 1),
        "{:?}",
        host_log(&h)
    );
    let count = h
        .audit()
        .into_iter()
        .filter(|l| l.contains("測試違規") && l.contains(&pid))
        .count();
    assert_eq!(count, 1, "{:?}", h.audit());
}

/// 違規帶的序號不是現在那個行程的（同一個 pid 號碼上一個行程的回報，在號碼被重用之後才讀到）：只寫稽核、`role` 記 `unknown`，
/// 不隔離、不補送 `revoke`：`revoke` 只有收屍那一次。
#[test]
fn a_violation_with_a_stale_generation_neither_quarantines_nor_revokes() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--stale-generation"]),
        ..Options::default()
    });
    let a = h.up("a");
    let a_pid = logged_pid(&a, "pid");
    let pid = format!("\"pid\":{a_pid},");
    let lines = || {
        h.audit()
            .into_iter()
            .filter(|l| l.contains("舊序號的違規") && l.contains(&pid))
            .collect::<Vec<_>>()
    };
    assert!(wait_until(|| !lines().is_empty()), "{:?}", h.audit());
    assert!(
        lines().iter().all(|l| l.contains("\"role\":\"unknown\"")),
        "{:?}",
        lines()
    );
    assert_eq!(
        quarantines_and_revokes_after_reaping(&mut h, a_pid),
        (0, 1),
        "{:?}",
        host_log(&h)
    );
}

/// 沒被隔離的對話行程被報序號 0 的違規：只寫稽核、`role` 記 `unknown`，不隔離、不補送 `revoke`。宿主在上一個行程收屍之前回報的 0，
/// 讀到時重用同一個 pid 的新行程正是這個狀態；那一筆還沒寫進宿主 pipe 的活行程，報的也是 0，同樣不隔離。
#[test]
fn a_zero_generation_violation_for_a_conversation_that_is_not_quarantined_is_only_audited() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--zero-generation"]),
        ..Options::default()
    });
    let a = h.up("a");
    let a_pid = logged_pid(&a, "pid");
    let pid = format!("\"pid\":{a_pid},");
    let lines = || {
        h.audit()
            .into_iter()
            .filter(|l| l.contains("\"event\":\"protocol\"") && l.contains(&pid))
            .collect::<Vec<_>>()
    };
    assert!(wait_until(|| !lines().is_empty()), "{:?}", h.audit());
    assert!(
        lines().iter().all(|l| l.contains("\"role\":\"unknown\"")),
        "{:?}",
        lines()
    );
    assert_eq!(
        quarantines_and_revokes_after_reaping(&mut h, a_pid),
        (0, 1),
        "只有收屍那一次：{:?}",
        host_log(&h)
    );
}

/// 已經隔離的對話行程被報序號 0 的違規（隔離之後宿主表上沒有它，還沒送 `hello` 的連線出事時就報 0）：認得是它，稽核不再寫、不補送。
#[test]
fn a_zero_generation_violation_for_a_quarantined_conversation_is_recognised() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--then-zero-generation"]),
        ..Options::default()
    });
    let a = h.up("a");
    let a_pid = logged_pid(&a, "pid");
    let pid = format!("\"pid\":{a_pid},");
    let lines = || {
        h.audit()
            .into_iter()
            .filter(|l| l.contains("\"event\":\"protocol\"") && l.contains(&pid))
            .collect::<Vec<_>>()
    };
    // 監督行程的 stderr 照舊每次都記：第二則回報讀到了。
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("表上沒有了")),
        "{}",
        supervisor_stderr(&h)
    );
    assert_eq!(lines().len(), 1, "{:?}", lines());
    assert!(
        lines()[0].contains("\"role\":\"conversation\"") && lines()[0].contains("測試違規"),
        "{:?}",
        lines()
    );
    assert_eq!(
        quarantines_and_revokes_after_reaping(&mut h, a_pid),
        (1, 1),
        "隔離一次、收屍一次：{:?}",
        host_log(&h)
    );
}

/// 已經隔離的對話行程被報 `unregistered`：認得是它，稽核不再寫，也不記那行警告。
#[test]
fn an_unregistered_report_for_a_quarantined_conversation_is_not_audited_again() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--then-unregistered", "框太大"]),
        ..Options::default()
    });
    let a = h.up("a");
    let a_pid = logged_pid(&a, "pid");
    let pid = format!("\"pid\":{a_pid},");
    let lines = || {
        h.audit()
            .into_iter()
            .filter(|l| l.contains("\"event\":\"protocol\"") && l.contains(&pid))
            .collect::<Vec<_>>()
    };
    // 監督行程的 stderr 照舊每次都記：第二則回報讀到了。
    assert!(
        wait_until(|| supervisor_stderr(&h).contains("框太大")),
        "{}",
        supervisor_stderr(&h)
    );
    assert_eq!(lines().len(), 1, "{:?}", lines());
    assert!(
        lines()[0].contains("\"role\":\"conversation\"") && lines()[0].contains("測試違規"),
        "{:?}",
        lines()
    );
    assert!(
        !supervisor_stderr(&h).contains("警告：宿主拒了"),
        "{}",
        supervisor_stderr(&h)
    );
    assert_eq!(
        quarantines_and_revokes_after_reaping(&mut h, a_pid),
        (1, 1),
        "隔離一次、收屍一次：{:?}",
        host_log(&h)
    );
}

/// 不是我們的 pid（這裡是 0：宿主讀不到連線的 pid，或對方 uid 跟它不同時報的）被報 `violation` 與 `unregistered`：兩筆都寫稽核、`role` 是 `unknown`，
/// 不送 `quarantine`、不記那行警告。假宿主接著對 a 報違規，a 的 `quarantine` 出現時，排在它前面的 pid 0 那兩筆早就處理完了。
#[test]
fn reports_for_a_pid_that_is_not_ours_send_no_quarantine() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--report-strangers"]),
        ..Options::default()
    });
    let a = h.up("a");
    let quarantine = format!("quarantine {}", logged_pid(&a, "pid"));
    assert!(
        wait_until(|| host_log(&h).contains(&quarantine)),
        "{:?}",
        host_log(&h)
    );
    assert!(
        !host_log(&h).contains(&"quarantine 0".to_string()),
        "{:?}",
        host_log(&h)
    );
    let lines: Vec<String> = h
        .audit()
        .into_iter()
        .filter(|l| l.contains("\"event\":\"protocol\"") && l.contains("\"pid\":0,"))
        .collect();
    assert_eq!(lines.len(), 2, "{:?}", h.audit());
    assert!(
        lines.iter().all(|l| l.contains("\"role\":\"unknown\"")),
        "{lines:?}"
    );
    assert!(
        lines[0].contains("測試違規") && lines[1].contains("沒有登記"),
        "{lines:?}"
    );
    assert!(
        !supervisor_stderr(&h).contains("警告：宿主拒了"),
        "{}",
        supervisor_stderr(&h)
    );
}

/// 隔離到行程結束：宿主重起之後重送的表裡沒有它的 `grant`，有它的 `quarantine`。之後才起的對話行程 c 那一筆排在整張表後面，它出現時表已經送完了。
#[test]
fn a_quarantined_conversation_is_left_out_of_the_table_sent_to_a_restarted_host() {
    let mut h = Harness::start(Options {
        host: fake_host(&["--violate-conversations"]),
        ..Options::default()
    });
    let a = h.up("a");
    let a_pid = logged_pid(&a, "pid");
    assert!(
        wait_until(|| host_log(&h).contains(&format!("quarantine {a_pid}"))),
        "{:?}",
        host_log(&h)
    );
    let fake = children(h.pid())
        .into_iter()
        .find(|&pid| String::from_utf8_lossy(&proc_file(pid, "cmdline")).contains("fake_host"))
        .expect("假宿主");
    kill(fake, libc::SIGKILL);
    let after_restart = |h: &Harness| {
        let log = host_log(h);
        let second = log
            .iter()
            .enumerate()
            .filter(|(_, l)| l.starts_with("start "))
            .nth(1)
            .map(|(i, _)| i);
        second.map(|i| log[i..].to_vec()).unwrap_or_default()
    };
    assert!(
        wait_until(|| after_restart(&h)
            .iter()
            .any(|l| l.starts_with("grant ") && l.contains(" front"))),
        "{:?}",
        host_log(&h)
    );
    h.up("c");
    assert!(
        wait_until(|| after_restart(&h)
            .iter()
            .any(|l| l.ends_with(" conversation c"))),
        "{:?}",
        host_log(&h)
    );
    assert!(
        after_restart(&h).contains(&format!("quarantine {a_pid}")),
        "{:?}",
        after_restart(&h)
    );
    let regranted = format!("grant {a_pid} ");
    assert!(
        after_restart(&h).iter().all(|l| !l.starts_with(&regranted)),
        "{:?}",
        after_restart(&h)
    );
    assert!(!gone(a_pid), "被隔離的對話行程照跑");
}

/// `pid` 已經被假宿主報過違規：等它隔離，殺掉宿主，回重起的宿主在 `synced` 之前收到的整張表。
fn table_resent_after_quarantining(h: &Harness, pid: u32) -> Vec<String> {
    let quarantine = format!("quarantine {pid}");
    assert!(
        wait_until(|| host_log(h).contains(&quarantine)),
        "{:?}",
        host_log(h)
    );
    kill(running_fake_host(h).expect("宿主在跑"), libc::SIGKILL);
    let resent = || {
        let segments = host_segments(h);
        let second = segments.get(1)?;
        let end = second.iter().position(|l| l == "synced")?;
        Some(second[..end].to_vec())
    };
    assert!(wait_until(|| resent().is_some()), "{:?}", host_log(h));
    resent().unwrap()
}

/// 前台加兩對（a、b），只有 `role` 的第一個（前台，或 a 那一對的）違規：宿主重起之後重送的整張表裡，它只有 `quarantine`、沒有 `grant`，
/// 其他每一個都只有自己的 `grant`。它結束時宿主收到它的 `revoke`。
fn only_the_violator_is_quarantined_on_a_restarted_host(role: &str) {
    let mut h = Harness::start(Options {
        host: fake_host(&["--violate-role", role]),
        ..paired()
    });
    let front = children(h.pid())
        .into_iter()
        .find(|&pid| String::from_utf8_lossy(&proc_file(pid, "cmdline")).contains("fake_front"))
        .expect("假前台");
    let mut identities = vec![(front, "front", "")];
    for thread in ["a", "b"] {
        let socket = h.up(thread);
        identities.push((last_leaf_pid(&leaf_socket(&socket)), "conversation", thread));
        identities.push((composition_pid(&h, &socket), "composition", thread));
    }
    let violator = identities
        .iter()
        .find(|(_, own, _)| *own == role)
        .expect("沒有這個角色")
        .0;
    let mut expected: Vec<String> = identities
        .iter()
        .map(|&(pid, own, thread)| {
            if pid == violator {
                format!("quarantine {pid}")
            } else {
                format!("grant {pid} {own} {thread}")
            }
        })
        .collect();
    expected.sort();
    let mut table = table_resent_after_quarantining(&h, violator);
    table.retain(|line| line != "mcp-composition-only");
    table.sort();
    assert_eq!(table, expected);
    assert!(!gone(violator as i32), "被隔離的行程照跑");

    // 收屍前照樣撤銷，宿主才會忘掉它的隔離。
    kill(violator, libc::SIGKILL);
    assert!(
        wait_until(|| host_log(&h).contains(&format!("revoke {violator}"))),
        "{:?}",
        host_log(&h)
    );
}

#[test]
fn a_quarantined_front_is_still_quarantined_on_a_restarted_host() {
    only_the_violator_is_quarantined_on_a_restarted_host("front");
}

#[test]
fn a_quarantined_composition_is_still_quarantined_on_a_restarted_host() {
    only_the_violator_is_quarantined_on_a_restarted_host("composition");
}

#[test]
fn a_quarantined_conversation_is_the_only_one_quarantined_on_a_restarted_host() {
    only_the_violator_is_quarantined_on_a_restarted_host("conversation");
}

/// 真的宿主被殺掉重起：對話行程用原本的 token 重連得上，因為監督行程把整張表重送給新的宿主。
#[test]
fn after_a_host_restart_conversations_reconnect_with_the_same_token() {
    let mut h = Harness::start(Options {
        host: real_host(),
        ..Options::default()
    });
    let a = h.up("a,wait-go,host-retry:15000");
    let mut old = None;
    assert!(wait_until(|| {
        old = running_host(&h);
        old.is_some()
    }));
    let old = old.unwrap();
    kill(old, libc::SIGKILL);
    h.audit_line("\"role\":\"host\"");
    std::fs::write(format!("{}.go", a.display()), b"").unwrap();
    wait_host_hello(&a);
    assert!(running_host(&h).is_some_and(|pid| pid != old));
}

/// 稽核裡帶 `pair` 的行（一對裡每個行程結束各一行），照寫入的順序。
fn pair_audit(h: &Harness) -> Vec<String> {
    h.audit()
        .into_iter()
        .filter(|line| line.contains("\"pair\":"))
        .collect()
}

/// 一對：真的 `nexus-composition`，葉子是 `fake_conversation --pair-socket`。
fn paired() -> Options {
    Options {
        composition: Some(
            Path::new(SUPERVISOR)
                .parent()
                .unwrap()
                .join("nexus-composition"),
        ),
        ..Options::default()
    }
}

/// 從 `up` 給的 socket（組合行程的）推出葉子自己的 socket；假葉子的紀錄在它旁邊。
fn leaf_socket(up: &Path) -> PathBuf {
    let name = up.to_str().unwrap().strip_suffix(".sock").unwrap();
    PathBuf::from(format!("{name}.l.sock"))
}

/// 假葉子的紀錄裡最後一個 `pid`：補起的葉子接著同一個檔寫。
fn last_leaf_pid(leaf: &Path) -> u32 {
    log(leaf)
        .iter()
        .rev()
        .find_map(|line| line.strip_prefix("pid "))
        .unwrap()
        .parse()
        .unwrap()
}

/// 收前台在這個 socket 上的組合行程。
fn composition_pid(h: &Harness, up: &Path) -> u32 {
    let wanted = up.to_str().unwrap().to_string();
    let seen = children(h.pid());
    seen.iter()
        .copied()
        .find(|&pid| {
            let cmdline = proc_file(pid, "cmdline");
            let mut args = cmdline.split(|b| *b == 0).map(String::from_utf8_lossy);
            args.next()
                .is_some_and(|program| program.ends_with("nexus-composition"))
                && args.any(|arg| arg == wanted)
        })
        .unwrap_or_else(|| {
            let seen: Vec<_> = seen.iter().map(|&pid| (pid, command_line(pid))).collect();
            panic!("找不到 {wanted} 的組合行程，監督行程的子行程：{seen:?}")
        })
}

/// 經前台連的 socket 連進去，回葉子在那條連線上報的 pid；順便送一段，要原樣回來。
fn leaf_behind(up: &Path) -> u32 {
    let mut stream = UnixStream::connect(up).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    stream.write_all(b"ping").unwrap();
    let mut got = Vec::new();
    let mut buf = [0u8; 256];
    while !got.ends_with(b"ping") {
        let n = stream.read(&mut buf).unwrap();
        assert!(n > 0, "連線先關了：{:?}", String::from_utf8_lossy(&got));
        got.extend_from_slice(&buf[..n]);
    }
    let text = String::from_utf8(got).unwrap();
    let (pid, echoed) = text
        .strip_prefix("leaf ")
        .unwrap()
        .split_once('\n')
        .unwrap();
    assert_eq!(echoed, "ping");
    pid.parse().unwrap()
}

/// 停機，回這之後前台收到的每一則。
fn shut_down(h: &mut Harness) -> Vec<FrontEvent> {
    kill(h.pid(), libc::SIGTERM);
    let mut events = Vec::new();
    while let Some(event) = h.next_event() {
        events.push(event);
    }
    assert!(h.wait_exit().success());
    events
}

/// 組合行程在宿主的身分表上：`grant … composition <thread>`（跟葉子各一筆），收屍之前撤掉；宿主重起之後整張表重送，組合行程那一筆在裡面。
#[test]
fn a_composition_is_on_the_host_identity_table_and_revoked_before_it_is_reaped() {
    let mut h = Harness::start(Options {
        host: fake_host(&[]),
        ..paired()
    });
    let socket = h.up("a");
    let pid = composition_pid(&h, &socket);
    let granted = |h: &Harness| {
        host_log(h)
            .iter()
            .any(|l| *l == format!("grant {pid} composition a"))
    };
    assert!(wait_until(|| granted(&h)), "{:?}", host_log(&h));
    let host = running_fake_host(&h).expect("宿主在跑");
    kill(host, libc::SIGKILL);
    assert!(
        wait_until(|| host_segments(&h).len() == 2
            && host_segments(&h)[1]
                .iter()
                .any(|l| *l == format!("grant {pid} composition a"))),
        "宿主重起後要整張表重送：{:?}",
        host_log(&h)
    );
    kill(pid, libc::SIGKILL);
    assert!(
        wait_until(|| host_log(&h).contains(&format!("revoke {pid}"))),
        "{:?}",
        host_log(&h)
    );
}

#[test]
fn the_host_is_told_mcp_is_composition_only_exactly_when_the_supervisor_runs_pairs() {
    let mut h = Harness::start(Options {
        host: fake_host(&[]),
        ..paired()
    });
    h.up("a");
    assert!(
        wait_until(|| host_log(&h).iter().any(|l| l == "mcp-composition-only")),
        "{:?}",
        host_log(&h)
    );
    let mut plain = Harness::start(Options {
        host: fake_host(&[]),
        ..Options::default()
    });
    plain.up("a");
    assert!(
        wait_until(|| host_log(&plain).iter().any(|l| l.starts_with("grant "))),
        "{:?}",
        host_log(&plain)
    );
    assert!(
        !host_log(&plain).iter().any(|l| l == "mcp-composition-only"),
        "{:?}",
        host_log(&plain)
    );
}

#[test]
fn the_supervisor_never_passes_the_macos_mcp_stop_flags_to_the_host() {
    for options in [paired(), Options::default()] {
        let mut h = Harness::start(Options {
            host: fake_host(&[]),
            ..options
        });
        h.up("a");
        assert!(
            wait_until(|| host_log(&h).iter().any(|l| l.starts_with("grant "))),
            "{:?}",
            host_log(&h)
        );
        let log = host_log(&h);
        assert!(log.iter().any(|l| l.starts_with("start ")), "{log:?}");
        assert!(
            !log.iter()
                .any(|l| l == "mcp-groups-file" || l == "mcp-stop-grace-ms"),
            "{log:?}"
        );
    }
}

/// 起一對：`up` 的 socket 是組合行程的，經它連得到葉子、回得來；`bind` 是經橋到葉子的。
#[test]
fn a_pair_is_up_on_the_composition_socket_and_reaches_the_leaf() {
    let mut h = Harness::start(paired());
    let socket = h.up("a");
    assert_eq!(socket, h.dir.join("run/c1.sock"));
    let leaf = leaf_socket(&socket);
    // 葉子把 `bind` 排給主迴圈就回 `attach`，記那一行可能晚於 `up`。
    assert!(wait_until(|| log(&leaf)
        .get(1)
        .is_some_and(|line| line == "bind a")));
    assert_eq!(leaf_behind(&socket), last_leaf_pid(&leaf));
    // 已經 up 的再要一次：同一對。
    assert_eq!(h.up("a"), socket);
    assert!(pair_audit(&h).is_empty());
}

fn down(thread: &[u8], cause: DeathCause) -> FrontEvent {
    FrontEvent::Down {
        thread_id: thread.to_vec(),
        cause,
    }
}

fn approved(request: u32, recorded: bool) -> FrontEvent {
    let receipt = if recorded {
        Receipt::Approval
    } else {
        Receipt::None
    };
    FrontEvent::Approved { request, receipt }
}

fn answers() -> Vec<Answered> {
    let answered = |log: &[u8], seq, choice| Answered {
        log: log.to_vec(),
        seq,
        choice,
    };
    vec![
        answered(b"log-\xff", u64::MAX, Choice::Stop),
        answered(b"", 0, Choice::Redo),
        answered(b"b", 1 << 40, Choice::Done),
    ]
}

fn unknown_outcome(question: &[u8]) -> Answer {
    Answer::UnknownOutcome {
        question: question.to_vec(),
        answers: answers(),
    }
}

fn receipt(request: u32, question: &[u8], result: UnknownOutcome) -> FrontEvent {
    FrontEvent::Approved {
        request,
        receipt: Receipt::UnknownOutcome {
            question: question.to_vec(),
            result,
        },
    }
}

/// 假組合行程記下收到的內容，照中斷 id 回四種結果。
#[test]
fn an_unknown_outcome_answer_and_its_receipt_pass_through_unchanged() {
    let mut h = Harness::start(Options {
        composition: Some(example("fake_conversation")),
        extra: vec![
            "--composition-arg",
            "--no-loop",
            "--composition-arg",
            "--no-register",
        ],
        ..Options::default()
    });
    h.ensure("a");
    // 組合行程的 `hello` 到之前監督行程自己回 `none`；等到有人收為止。
    let until = Instant::now() + WAIT;
    while {
        h.answer(0, "a", "stale", &unknown_outcome(b"q"));
        h.event() != receipt(0, b"q", UnknownOutcome::Stale)
    } {
        assert!(Instant::now() < until, "組合行程一直沒收");
        std::thread::sleep(Duration::from_millis(5));
    }
    let results = [
        ("recorded", UnknownOutcome::Recorded),
        ("repeated", UnknownOutcome::Repeated),
        (
            "answered",
            UnknownOutcome::Answered {
                choices: vec![Choice::Stop, Choice::Redo, Choice::Done],
            },
        ),
        ("stale", UnknownOutcome::Stale),
    ];
    for (request, (interrupt, result)) in (1..).zip(results) {
        let question = format!("q-{interrupt}");
        h.answer(
            request,
            "a",
            interrupt,
            &unknown_outcome(question.as_bytes()),
        );
        assert_eq!(h.event(), receipt(request, question.as_bytes(), result));
    }
    let seen = log(&h.dir.join("run/c1.sock"));
    let expected = format!("answers {:?}", answers());
    let got: Vec<&String> = seen.iter().filter(|l| l.starts_with("answers ")).collect();
    assert!(
        got.len() >= 5 && got.iter().all(|l| **l == expected),
        "{seen:?}"
    );
}

/// 真的組合行程沒開過題，一律 `stale`；沒有那條對話的組合行程，監督行程回 `none`。
#[test]
fn an_unknown_outcome_answer_nobody_asked_for_is_stale_or_none() {
    let mut h = Harness::start(paired());
    h.up("a");
    let question = b"00112233445566778899aabbccddeeff";
    h.answer(1, "a", "i-1", &unknown_outcome(question));
    assert_eq!(h.event(), receipt(1, question, UnknownOutcome::Stale));
    h.answer(2, "b", "i-1", &unknown_outcome(question));
    assert_eq!(h.event(), approved(2, false));
}

#[test]
fn an_approval_is_acknowledged_by_the_composition_of_that_thread() {
    let mut h = Harness::start(paired());
    let socket = h.up("a");
    let pid = composition_pid(&h, &socket);
    kill(pid, libc::SIGSTOP);
    h.approve(1, "a");
    h.approve(2, "b");
    assert_eq!(h.event(), approved(2, false));
    kill(pid, libc::SIGCONT);
    assert_eq!(h.event(), approved(1, true));
}

#[test]
fn an_approval_for_a_composition_that_has_not_said_hello_is_answered_at_once() {
    let mut h = Harness::start(Options {
        composition: Some(example("fake_conversation")),
        extra: vec![
            "--composition-arg",
            "--skip-hello",
            "--composition-arg",
            "--no-register",
        ],
        ..Options::default()
    });
    h.ensure("a");
    h.approve(1, "a");
    assert_eq!(h.event(), approved(1, false));
}

#[test]
fn an_approval_for_a_composition_that_is_stopping_is_answered_at_once() {
    let mut h = Harness::start(Options {
        eof_grace_ms: 60_000,
        ..paired()
    });
    let thread = "a,idle:0";
    let socket = h.up_read_only(thread);
    let pid = composition_pid(&h, &socket);
    kill(pid, libc::SIGSTOP);
    h.release(thread);
    h.audit_line("\"cause\":\"evicted\"");
    h.approve(1, thread);
    loop {
        match h.event() {
            event if event == approved(1, false) => break,
            FrontEvent::Down { .. } => {}
            other => panic!("要 approved，拿到 {other:?}"),
        }
    }
    kill(pid, libc::SIGKILL);
}

/// 組合行程的 `hello` 宣告 loop 在自己這裡（拿假對話行程當組合行程）：`protocol`，葉子不起。
#[test]
fn a_composition_that_claims_the_loop_is_down_protocol() {
    let mut h = Harness::start(Options {
        composition: Some(example("fake_conversation")),
        ..Options::default()
    });
    assert_eq!(h.down("a"), DeathCause::Protocol);
    let line = h.audit_line("\"role\":\"composition\"");
    assert!(
        line.contains("\"cause\":\"protocol\"") && line.contains("\"pair\":1"),
        "{line}"
    );
    assert_eq!(shut_down(&mut h), []);
    assert_eq!(pair_audit(&h).len(), 1, "{:?}", pair_audit(&h));
}

/// 葉子的 `hello` 沒宣告 loop：`protocol`，葉子先收、組合行程連帶收，`down` 只一次。
#[test]
fn a_leaf_that_does_not_claim_the_loop_takes_the_pair_down_protocol() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--no-loop".into()],
        ..paired()
    });
    assert_eq!(h.down("a"), DeathCause::Protocol);
    h.audit_line("\"role\":\"composition\"");
    assert_eq!(shut_down(&mut h), []);
    let audit = pair_audit(&h);
    assert_eq!(audit.len(), 2, "{audit:?}");
    assert!(
        audit[0].contains("\"role\":\"conversation\"")
            && audit[0].contains("\"cause\":\"protocol\"")
            && audit[0].contains("\"pair\":1"),
        "{audit:?}"
    );
    assert!(
        audit[1].contains("\"role\":\"composition\"")
            && audit[1].contains("\"cause\":\"peer\"")
            && audit[1].contains("\"pair\":1"),
        "{audit:?}"
    );
}

/// 成對時 `ready` 看組合行程的：葉子自己在控制通道送的 `ready` 不觸發 `bind`。葉子送完 `ready`、等測試放行才去橋上登記，
/// 所以它的 `ready` 寫在組合行程的之前；到收完為止葉子只收過一次 `bind`（經橋來的那一次）。
#[test]
fn a_leaf_ready_on_the_control_channel_does_not_bind() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-before-register".into()],
        ..paired()
    });
    h.ensure("a");
    let leaf = h.dir.join("run/c1.l.sock");
    assert!(wait_until(|| log(&leaf).contains(&"ready".to_string())));
    std::fs::write(format!("{}.go", leaf.display()), b"").unwrap();
    assert_eq!(h.up_of("a"), h.dir.join("run/c1.sock"));
    // 葉子把 `bind` 排給主迴圈就回 `attach`，記那一行可能晚於 `up`：等它收完再數。
    shut_down(&mut h);
    let binds = log(&leaf).iter().filter(|line| *line == "bind a").count();
    assert_eq!(binds, 1, "{:?}", log(&leaf));
}

#[test]
fn a_second_stop_signal_before_the_front_answers_collects_a_pair_as_shutdown() {
    let mut h = Harness::start(Options {
        answer_stop_admission: false,
        extra: vec!["--admission-timeout-ms", "20000"],
        ..paired()
    });
    h.up("a");
    kill(h.pid(), libc::SIGTERM);
    assert_eq!(h.event(), FrontEvent::StopAdmission);
    kill(h.pid(), libc::SIGINT);
    assert_eq!(h.down_of("a"), DeathCause::Shutdown);
    h.request(&FrontRequest::AdmissionStopped);
    assert_eq!(h.next_event(), None);
    assert!(h.wait_exit().success());
    let pair: Vec<String> = h
        .audit()
        .into_iter()
        .filter(|line| line.contains("\"pair\":1,"))
        .collect();
    assert_eq!(pair.len(), 2, "{pair:?}");
    assert!(
        pair.iter()
            .all(|line| line.contains("\"cause\":\"shutdown\"")),
        "{pair:?}"
    );
}

/// 不成對的對話行程一直不送 `ready`（假對話行程在 `hello` 之前睡著）：過了 `--start-timeout-ms` 被殺，前台拿到 `down(stalled)`，
/// 稽核是 `stalled` 加逾時的 `error`、沒有 `pair`；名額讓出來，第二條 thread 也是同樣的結局，不是 `capacity`。
#[test]
fn an_unpaired_conversation_that_never_says_ready_is_killed_at_the_start_deadline() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-after-ms".into(), "600000".into()],
        extra: vec!["--start-timeout-ms", "1000", "--capacity", "1"],
        ..Options::default()
    });
    h.ensure("a");
    let first = logged_pid(&h.dir.join("run/c1.sock"), "pid");
    assert_eq!(h.down_of("a"), DeathCause::Stalled);
    assert!(wait_until(|| gone(first)));
    let line = h.audit_line("\"error\":\"ready 之前逾時\"");
    assert!(
        line.contains("\"role\":\"conversation\"")
            && line.contains("\"cause\":\"stalled\"")
            && !line.contains("\"pair\""),
        "{line}"
    );
    // 名額只有一個：沒讓出來的話這裡回的是 `capacity`。
    assert_eq!(h.down("b"), DeathCause::Stalled);
    assert_eq!(shut_down(&mut h), []);
}

/// `--start-timeout-ms 0` 不是「馬上逾時」：不送 `ready` 的行程留著，停機時回一次 `down(shutdown)`。
#[test]
fn an_unpaired_conversation_that_never_says_ready_stays_when_the_start_deadline_is_off() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-after-ms".into(), "600000".into()],
        extra: vec!["--start-timeout-ms", "0"],
        ..Options::default()
    });
    h.ensure("a");
    let pid = logged_pid(&h.dir.join("run/c1.sock"), "pid");
    std::thread::sleep(Duration::from_millis(1_500));
    assert!(!gone(pid));
    assert!(
        h.audit()
            .iter()
            .all(|line| !line.contains("ready 之前逾時")),
        "{:?}",
        h.audit()
    );
    assert_eq!(shut_down(&mut h), [down(b"a", DeathCause::Shutdown)]);
}

/// 期限內 `ready` 的不受影響：過了 `--start-timeout-ms` 還是同一個行程，沒有人被判 `stalled`。
#[test]
fn an_unpaired_conversation_that_is_ready_in_time_outlives_the_start_deadline() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-after-ms".into(), "300".into()],
        extra: vec!["--start-timeout-ms", "1500"],
        ..Options::default()
    });
    let socket = h.up("a");
    std::thread::sleep(Duration::from_millis(2_000));
    assert_eq!(h.up("a"), socket);
    assert_eq!(shut_down(&mut h), [down(b"a", DeathCause::Shutdown)]);
    assert!(
        h.audit()
            .iter()
            .all(|line| !line.contains("ready 之前逾時")),
        "{:?}",
        h.audit()
    );
}

/// 預熱池裡不成對的行程逾時：沒有 thread，不回 `down`、稽核有逾時那一行，之後補一個新的（換了 pid）。
#[test]
fn a_warm_unpaired_conversation_past_the_start_deadline_is_collected_and_refilled() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-after-ms".into(), "600000".into()],
        extra: vec!["--warm", "1", "--start-timeout-ms", "1000"],
        ..Options::default()
    });
    let first = logged_pid(&h.dir.join("run/c1.sock"), "pid");
    assert!(wait_until(|| gone(first)));
    let line = h.audit_line("\"error\":\"ready 之前逾時\"");
    assert!(
        line.contains("\"cause\":\"stalled\"") && !line.contains("\"pair\""),
        "{line}"
    );
    let second = logged_pid(&h.dir.join("run/c2.sock"), "pid");
    assert_ne!(first, second);
    assert_eq!(shut_down(&mut h), []);
}

/// 等到稽核裡有第 `serial` 對起動逾時的樣子：組合行程那一行是 `stalled`、帶逾時的 `error`；`with_leaf` 時它後面是葉子連帶收的那一行，
/// 沒有葉子的就不該再有別行。
fn assert_start_timed_out(h: &Harness, serial: u32, with_leaf: bool) {
    let pair = format!("\"pair\":{serial},");
    let mut lines = Vec::new();
    wait_until(|| {
        lines = h
            .audit()
            .into_iter()
            .filter(|line| line.contains(&pair))
            .skip_while(|line| !line.contains("\"role\":\"composition\""))
            .collect();
        lines.len() > usize::from(with_leaf)
    });
    assert_eq!(lines.len(), 1 + usize::from(with_leaf), "{:?}", h.audit());
    assert!(
        lines[0].contains("\"cause\":\"stalled\"")
            && lines[0].contains("\"error\":\"ready 之前逾時\""),
        "{lines:?}"
    );
    if with_leaf {
        assert!(
            lines[1].contains("\"role\":\"conversation\"")
                && lines[1].contains("\"cause\":\"peer\""),
            "{lines:?}"
        );
    }
}

#[test]
fn a_leaf_that_never_registers_is_collected_at_the_start_deadline() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-before-register".into()],
        extra: vec!["--start-timeout-ms", "3000", "--capacity", "1"],
        ..paired()
    });
    h.ensure("a");
    let leaf = logged_pid(&h.dir.join("run/c1.l.sock"), "pid");
    assert_eq!(h.down_of("a"), DeathCause::Stalled);
    assert!(wait_until(|| gone(leaf)));
    assert_start_timed_out(&h, 1, true);

    // 名額只有一個：沒讓出來的話這裡回的是 `capacity`。這一對的葉子一起來就放行。
    std::fs::write(h.dir.join("run/c2.l.sock.go"), b"").unwrap();
    assert_eq!(h.up("b"), h.dir.join("run/c2.sock"));
    assert_eq!(shut_down(&mut h), [down(b"b", DeathCause::Shutdown)]);
}

/// `--start-timeout-ms 0` 不是「馬上逾時」：不登記的葉子留著，停機時回一次 `down(shutdown)`。
#[test]
fn a_leaf_that_never_registers_stays_when_the_start_deadline_is_off() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--no-register".into()],
        extra: vec!["--start-timeout-ms", "0"],
        ..paired()
    });
    h.ensure("a");
    let leaf = logged_pid(&h.dir.join("run/c1.l.sock"), "pid");
    std::thread::sleep(Duration::from_millis(500));
    assert!(!gone(leaf));
    assert_eq!(shut_down(&mut h), [down(b"a", DeathCause::Shutdown)]);
}

/// 組合行程一直不送 `hello`（拿不送 `hello` 的假對話行程當組合行程）：葉子不會起，過了 `--start-timeout-ms` 一樣被收。
#[test]
fn a_composition_that_never_says_hello_is_collected_at_the_start_deadline() {
    let mut h = Harness::start(Options {
        composition: Some(example("fake_conversation")),
        extra: vec![
            "--composition-arg",
            "--skip-hello",
            "--composition-arg",
            "--no-register",
            "--start-timeout-ms",
            "1000",
        ],
        ..Options::default()
    });
    assert_eq!(h.down("a"), DeathCause::Stalled);
    assert_start_timed_out(&h, 1, false);
    assert_eq!(shut_down(&mut h), []);
    assert_eq!(pair_audit(&h).len(), 1, "{:?}", pair_audit(&h));
}

/// 預熱池裡的一對起動逾時：沒有 thread，不回 `down`；之後再補一對。
#[test]
fn a_warm_pair_past_the_start_deadline_is_collected_and_refilled() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--no-register".into()],
        extra: vec!["--warm", "1", "--start-timeout-ms", "1000"],
        ..paired()
    });
    let first = logged_pid(&h.dir.join("run/c1.l.sock"), "pid");
    let second = logged_pid(&h.dir.join("run/c2.l.sock"), "pid");
    assert!(wait_until(|| gone(first)));
    assert_ne!(first, second);
    assert_start_timed_out(&h, 1, true);
    assert_eq!(shut_down(&mut h), []);
}

/// 期限內登記完的不受影響：過了 `--start-timeout-ms` 還是同一對、同一個葉子，沒有人被判 `stalled`。
#[test]
fn a_pair_that_is_ready_in_time_outlives_the_start_deadline() {
    let mut h = Harness::start(Options {
        extra: vec!["--start-timeout-ms", "3000"],
        ..paired()
    });
    let socket = h.up("a");
    let leaf = last_leaf_pid(&leaf_socket(&socket));
    std::thread::sleep(Duration::from_millis(3_500));
    assert_eq!(h.up("a"), socket);
    assert_eq!(leaf_behind(&socket), leaf);
    shut_down(&mut h);
    let audit = h.audit();
    assert!(
        !audit.iter().any(|line| line.contains("stalled")),
        "{audit:?}"
    );
}

/// `bind` 還沒回 `bound` 葉子就死了：整對收（分不出組合行程那邊的 `bind` 還留不留著），`down` 一次。
#[test]
fn a_leaf_that_dies_before_bound_takes_the_pair_with_it() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--die-on-attach".into()],
        ..paired()
    });
    assert_eq!(h.down("a"), DeathCause::Crash);
    let line = h.audit_line("\"role\":\"composition\"");
    assert!(line.contains("\"cause\":\"peer\""), "{line}");
    assert_eq!(shut_down(&mut h), []);
}

/// 葉子收到 `attach` 不回、也沒有開始送心跳（真的葉子在綁定裡才起心跳）：`bind` 起算的沉默到了 `--stall-ms`，葉子被判 `stalled`，
/// 整對收。
#[test]
fn a_leaf_that_never_answers_attach_without_a_heartbeat_is_stalled() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ignore-attach".into()],
        extra: vec!["--stall-ms", "3000"],
        ..paired()
    });
    assert_eq!(h.down("a"), DeathCause::Stalled);
    let line = h.audit_line("\"role\":\"composition\"");
    assert!(line.contains("\"cause\":\"peer\""), "{line}");
    assert_eq!(shut_down(&mut h), []);
}

/// 葉子回 `attach` 錯：組合行程自己以 4 結束，整對當場收。心跳照送，所以沒有沉默可判；`--stall-ms` 開到比 [`WAIT`] 長，
/// 等得到 `down` 就不是沉默判出來的。
#[test]
fn a_leaf_that_refuses_attach_with_a_heartbeat_takes_the_pair_down_at_once() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--refuse-attach".into(), "--heartbeat-early".into()],
        extra: vec!["--stall-ms", "60000"],
        ..paired()
    });
    assert_eq!(h.down("a"), DeathCause::Crash);
    let line = h.audit_line("\"role\":\"composition\"");
    assert!(
        line.contains("\"cause\":\"crash\"") && line.contains("\"exit_code\":4"),
        "{line}"
    );
    let line = h.audit_line("\"role\":\"conversation\"");
    assert!(line.contains("\"cause\":\"peer\""), "{line}");
    assert_eq!(shut_down(&mut h), []);
}

/// 已知限制：葉子收到 `attach` 一直不回、心跳照送（冷開不結束），這一對留在 `Binding`，沒有期限。等 1.5 倍 `--stall-ms`
/// 沒有 `up` 也沒有 `down`，停機才回 `down(shutdown)`。
#[test]
fn a_leaf_that_never_answers_attach_with_a_heartbeat_stays_until_shutdown() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ignore-attach".into(), "--heartbeat-early".into()],
        extra: vec!["--stall-ms", "3000"],
        ..paired()
    });
    h.ensure("a");
    let leaf = h.dir.join("run/c1.l.sock");
    assert!(wait_until(|| log(&leaf)
        .iter()
        .any(|l| l == "attach ignored")));
    std::thread::sleep(Duration::from_millis(4_500));
    assert_eq!(pair_audit(&h), Vec::<String>::new());
    assert_eq!(shut_down(&mut h), [down(b"a", DeathCause::Shutdown)]);
}

/// 殺葉子：前台讀到 `down`，組合行程留著。留著的見證：停機時它那一行的死因是 `shutdown`，不是被葉子連帶收掉的 `peer`。
#[test]
fn killing_the_leaf_is_down_and_the_composition_stays() {
    let mut h = Harness::start(paired());
    let socket = h.up("a");
    let composition = composition_pid(&h, &socket);
    kill(last_leaf_pid(&leaf_socket(&socket)), libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    assert!(!gone(composition as i32));
    let audit = pair_audit(&h);
    assert_eq!(audit.len(), 1, "{audit:?}");
    assert!(
        audit[0].contains("\"role\":\"conversation\"")
            && audit[0].contains("\"cause\":\"crash\"")
            && audit[0].contains("\"pair\":1"),
        "{audit:?}"
    );
    assert_eq!(shut_down(&mut h), []);
    let audit = pair_audit(&h);
    assert_eq!(audit.len(), 2, "{audit:?}");
    assert!(
        audit[1].contains("\"role\":\"composition\"")
            && audit[1].contains("\"cause\":\"shutdown\""),
        "{audit:?}"
    );
}

/// 殺葉子再 `ensure`：`down` 然後 `up`，socket 不變（同一個組合行程），連進去到的是新葉子。
#[test]
fn ensure_after_the_leaf_died_refills_the_leaf_behind_the_same_socket() {
    let mut h = Harness::start(paired());
    let socket = h.up("a");
    let leaf = leaf_socket(&socket);
    let composition = composition_pid(&h, &socket);
    let old = last_leaf_pid(&leaf);
    kill(old, libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    assert_eq!(h.up("a"), socket);
    let new = last_leaf_pid(&leaf);
    assert_ne!(new, old);
    assert_eq!(leaf_behind(&socket), new);
    assert_eq!(composition_pid(&h, &socket), composition);
}

/// 起一對、讓第一個葉子登記完（`--ready-before-register` 的葉子等 `.go` 才連橋），再殺掉它並要回同一條 thread：
/// 回來時補起的葉子已經起來、還沒連橋。回前台連的 socket 與葉子的 socket。
fn refilled_leaf_waiting_to_register(h: &mut Harness) -> (PathBuf, PathBuf) {
    h.ensure("a");
    let leaf = h.dir.join("run/c1.l.sock");
    let go = format!("{}.go", leaf.display());
    let readies = |leaf: &Path| log(leaf).iter().filter(|line| *line == "ready").count();
    assert!(wait_until(|| readies(&leaf) == 1));
    std::fs::write(&go, b"").unwrap();
    let socket = h.up_of("a");
    std::fs::remove_file(&go).unwrap();
    kill(last_leaf_pid(&leaf), libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    h.ensure("a");
    assert!(wait_until(|| readies(&leaf) == 2));
    (socket, leaf)
}

/// 補起的葉子登記得慢（超過 `--stall-ms`）：登記之前不算它的沉默，登記完照常 `up`。
#[test]
fn a_refilled_leaf_slow_to_register_is_not_stalled() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-before-register".into()],
        extra: vec!["--stall-ms", "3000"],
        ..paired()
    });
    let (socket, leaf) = refilled_leaf_waiting_to_register(&mut h);
    let new = last_leaf_pid(&leaf);
    std::thread::sleep(Duration::from_millis(3_500));
    assert!(!gone(new as i32));
    std::fs::write(format!("{}.go", leaf.display()), b"").unwrap();
    assert_eq!(h.up_of("a"), socket);
    assert_eq!(leaf_behind(&socket), new);
    shut_down(&mut h);
    let audit = h.audit();
    assert!(
        !audit.iter().any(|line| line.contains("stalled")),
        "{audit:?}"
    );
}

/// 補起的葉子一直沒登記：`--stall-ms` 不判它（起動期限還沒到），停機時跟組合行程一起收掉。
#[test]
fn shutdown_collects_a_refilled_leaf_that_never_registered() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-before-register".into()],
        extra: vec!["--stall-ms", "3000"],
        ..paired()
    });
    let (_, leaf) = refilled_leaf_waiting_to_register(&mut h);
    let new = last_leaf_pid(&leaf);
    std::thread::sleep(Duration::from_millis(3_500));
    assert!(!gone(new as i32));
    assert_eq!(shut_down(&mut h), [down(b"a", DeathCause::Shutdown)]);
    assert!(gone(new as i32));
    let audit = h.audit();
    assert!(
        !audit.iter().any(|line| line.contains("stalled")),
        "{audit:?}"
    );
}

#[test]
fn a_refilled_leaf_that_never_registers_is_collected_at_the_start_deadline() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-before-register".into()],
        extra: vec!["--start-timeout-ms", "3000"],
        ..paired()
    });
    let (socket, leaf) = refilled_leaf_waiting_to_register(&mut h);
    let composition = composition_pid(&h, &socket);
    let new = last_leaf_pid(&leaf);
    assert_eq!(h.down_of("a"), DeathCause::Stalled);
    assert!(wait_until(|| gone(composition as i32) && gone(new as i32)));
    assert_start_timed_out(&h, 1, true);

    // 這條連續死了兩次（補葉子之前的 crash、這次的 stalled），窗是 harness 的 `--front-restart-ms 100`；窗內再要只會拿到 `down`。
    std::thread::sleep(Duration::from_millis(250));
    std::fs::write(h.dir.join("run/c2.l.sock.go"), b"").unwrap();
    assert_eq!(h.up("a"), h.dir.join("run/c2.sock"));
}

/// 補起的葉子在期限內登記完的不受影響：過了 `--start-timeout-ms` 還是那個葉子。
#[test]
fn a_refilled_leaf_that_is_ready_in_time_outlives_the_start_deadline() {
    let mut h = Harness::start(Options {
        extra: vec!["--start-timeout-ms", "3000"],
        ..paired()
    });
    let socket = h.up("a");
    let leaf = leaf_socket(&socket);
    kill(last_leaf_pid(&leaf), libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    assert_eq!(h.up("a"), socket);
    let new = last_leaf_pid(&leaf);
    std::thread::sleep(Duration::from_millis(3_500));
    assert_eq!(h.up("a"), socket);
    assert_eq!(leaf_behind(&socket), new);
    shut_down(&mut h);
    let audit = h.audit();
    assert!(
        !audit.iter().any(|line| line.contains("stalled")),
        "{audit:?}"
    );
}

/// 補起的葉子還沒登記就死：前台拿到這條 thread 的一則 `down`，組合行程連帶收；再要就起新的一對。
#[test]
fn a_refilled_leaf_killed_before_it_registers_takes_the_pair_down_once() {
    let mut h = Harness::start(Options {
        conversation_args: vec!["--ready-before-register".into()],
        ..paired()
    });
    let (socket, leaf) = refilled_leaf_waiting_to_register(&mut h);
    let composition = composition_pid(&h, &socket);
    kill(last_leaf_pid(&leaf), libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    assert!(wait_until(|| gone(composition as i32)));

    // 這條連續死了兩次（先殺的第一個葉子、這次的補起葉子），窗是 harness 的 `--front-restart-ms 100`；窗內再要只會拿到 `down`。
    std::thread::sleep(Duration::from_millis(250));
    h.ensure("a");
    let next = h.dir.join("run/c2.l.sock");
    assert!(wait_until(|| log(&next).contains(&"ready".to_string())));
    std::fs::write(format!("{}.go", next.display()), b"").unwrap();
    // 中間再來一則 `down` 的話 `up_of` 會當場失敗。
    assert_eq!(h.up_of("a"), h.dir.join("run/c2.sock"));
    assert_eq!(shut_down(&mut h), [down(b"a", DeathCause::Shutdown)]);
}

/// 補起的葉子登記、綁定之後卡住：照 `--stall-ms` 被收，跟第一個葉子一樣。
#[test]
fn a_refilled_leaf_that_hangs_after_bound_is_stalled() {
    let mut h = Harness::start(Options {
        extra: vec!["--stall-ms", "3000"],
        ..paired()
    });
    let socket = h.up("a,hang");
    let leaf = leaf_socket(&socket);
    let old = last_leaf_pid(&leaf);
    assert_eq!(h.down_of("a,hang"), DeathCause::Stalled);
    assert_eq!(h.up("a,hang"), socket);
    assert_ne!(last_leaf_pid(&leaf), old);
    assert_eq!(h.down_of("a,hang"), DeathCause::Stalled);
    let stalled = |h: &Harness| {
        pair_audit(h)
            .iter()
            .filter(|line| {
                line.contains("\"cause\":\"stalled\"") && line.contains("\"role\":\"conversation\"")
            })
            .count()
    };
    assert!(wait_until(|| stalled(&h) == 2), "{:?}", pair_audit(&h));
}

/// 補起的葉子在舊葉子收屍之後才起：舊葉子留在同一個群組的子孫，新葉子 `up` 時已經不在了。
#[test]
fn the_leaf_is_refilled_after_the_old_one_is_reaped() {
    let mut h = Harness::start(paired());
    let thread = "a,grandchild";
    let socket = h.up(thread);
    let leaf = leaf_socket(&socket);
    let grandchild = logged_pid(&leaf, "grandchild");
    kill(last_leaf_pid(&leaf), libc::SIGKILL);
    assert_eq!(h.down_of(thread), DeathCause::Crash);
    assert_eq!(h.up(thread), socket);
    assert!(gone(grandchild));
}

/// 殺組合行程：整對收，`down` 只一次、死因是組合行程的；稽核兩行同一個 `pair`，葉子那行是 `peer`。
#[test]
fn killing_the_composition_takes_the_pair_down_once() {
    let mut h = Harness::start(paired());
    let socket = h.up("a");
    let leaf = last_leaf_pid(&leaf_socket(&socket));
    kill(composition_pid(&h, &socket), libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    h.audit_line("\"role\":\"conversation\"");
    assert!(gone(leaf as i32));
    assert_eq!(shut_down(&mut h), []);
    let audit = pair_audit(&h);
    assert_eq!(audit.len(), 2, "{audit:?}");
    assert!(
        audit[0].contains("\"role\":\"composition\"")
            && audit[0].contains("\"cause\":\"crash\"")
            && audit[0].contains("\"signal\":9")
            && audit[0].contains("\"pair\":1"),
        "{audit:?}"
    );
    assert!(
        audit[1].contains("\"role\":\"conversation\"")
            && audit[1].contains("\"cause\":\"peer\"")
            && audit[1].contains("\"pair\":1"),
        "{audit:?}"
    );
}

/// 先起的、後起的各當一次被殺的那一對：只殺先起的，監督行程挑錯成第一對也看不出來。
fn killing_one_of_a_pair_leaves_the_other_pair_alone(victim: fn(&Harness, &Path) -> u32) {
    for (dying, living) in [("a", "b"), ("b", "a")] {
        kill_one_and_check_the_other(victim, dying, living);
    }
}

/// 起 a、b 兩對，`victim` 從 `dying` 那一對（前台連的 socket）挑一個行程殺掉：`living` 的 socket、葉子、組合行程都沒換，也沒有它的 `down`。
/// 「沒有 `down`」不靠等時間：前台的訊息照順序來，讀到停機為止的每一則，`living` 只在停機時結束。
fn kill_one_and_check_the_other(victim: fn(&Harness, &Path) -> u32, dying: &str, living: &str) {
    let mut h = Harness::start(paired());
    let sockets = ["a", "b"].map(|thread| (thread, h.up(thread)));
    let socket_of = |wanted: &str| {
        let found = sockets.iter().find(|(thread, _)| *thread == wanted);
        found.unwrap().1.clone()
    };
    let killed = socket_of(dying);
    let kept = socket_of(living);
    let leaf = leaf_behind(&kept);
    let composition = composition_pid(&h, &kept);
    assert_ne!(leaf_behind(&killed), leaf);
    let same_pair = |h: &Harness| {
        assert_eq!(leaf_behind(&kept), leaf, "殺 {dying}");
        assert_eq!(last_leaf_pid(&leaf_socket(&kept)), leaf, "殺 {dying}");
        assert_eq!(composition_pid(h, &kept), composition, "殺 {dying}");
    };

    kill(victim(&h, &killed), libc::SIGKILL);
    assert_eq!(h.down_of(dying), DeathCause::Crash);
    same_pair(&h);
    // `dying` 再要得回來，`living` 再要一次是同一對：這兩個 `up` 之前若送過 `living` 的 `down`，`up` 會先拿到它而失敗。
    let back = h.up(dying);
    assert_eq!(h.up(living), kept);
    assert_ne!(leaf_behind(&back), leaf);
    same_pair(&h);

    let mut ends = shut_down(&mut h);
    ends.sort_by_key(|event| format!("{event:?}"));
    assert_eq!(
        ends,
        [
            down(b"a", DeathCause::Shutdown),
            down(b"b", DeathCause::Shutdown)
        ]
    );
    // 正常停機先收葉子，組合行程跟著它收（`peer`）。
    for (pid, cause) in [(leaf, "shutdown"), (composition, "peer")] {
        let line = h.audit_line(&format!("\"pid\":{pid},"));
        assert!(line.contains(&format!("\"cause\":\"{cause}\"")), "{line}");
    }
}

#[test]
fn killing_the_leaf_of_one_pair_leaves_the_other_pair_alone() {
    killing_one_of_a_pair_leaves_the_other_pair_alone(|_, up| last_leaf_pid(&leaf_socket(up)));
}

#[test]
fn killing_the_composition_of_one_pair_leaves_the_other_pair_alone() {
    killing_one_of_a_pair_leaves_the_other_pair_alone(composition_pid);
}

/// 起 a、b 兩對，殺掉 `dying` 那一對的一個行程：宿主只收到死掉的行程的 `revoke`，另一對的葉子與組合行程都沒有。
/// `dead_of` 拿 `dying` 的葉子與組合行程，回會死的那幾個；殺的是第一個，其餘跟著它死。
/// 「沒有 `revoke`」不靠等時間：控制通道照順序，死掉的都撤銷之後才要回 `dying`，新葉子的 `grant` 進了宿主，收屍時送的每一筆就都在它前面。
fn only_the_dead_are_revoked(dead_of: fn(u32, u32) -> Vec<u32>, dying: &str) {
    let mut h = Harness::start(Options {
        host: fake_host(&[]),
        ..paired()
    });
    let mut pair = |thread: &str| {
        let socket = h.up(thread);
        let leaf = last_leaf_pid(&leaf_socket(&socket));
        let composition = composition_pid(&h, &socket);
        // 宿主 `ready` 之前收的屍不送 `revoke`：兩對都進了宿主的表才殺。
        for grant in [
            format!("grant {leaf} conversation {thread}"),
            format!("grant {composition} composition {thread}"),
        ] {
            wait_host_line(&h, &grant);
        }
        (leaf, composition)
    };
    let pairs = ["a", "b"].map(|thread| (thread, pair(thread)));
    let (leaf, composition) = pairs.iter().find(|(thread, _)| *thread == dying).unwrap().1;
    let mut dead = dead_of(leaf, composition);

    kill(dead[0], libc::SIGKILL);
    assert_eq!(h.down_of(dying), DeathCause::Crash);
    for pid in &dead {
        wait_host_line(&h, &format!("revoke {pid}"));
    }
    let back = leaf_behind(&h.up(dying));
    wait_host_line(&h, &format!("grant {back} conversation {dying}"));

    let mut revoked: Vec<u32> = host_log(&h)
        .iter()
        .filter_map(|line| line.strip_prefix("revoke "))
        .map(|pid| pid.parse().unwrap())
        .collect();
    revoked.sort();
    dead.sort();
    assert_eq!(
        revoked,
        dead,
        "殺 {dying}，兩對的（葉子, 組合行程）是 {pairs:?}：{:?}",
        host_log(&h)
    );
}

fn wait_host_line(h: &Harness, wanted: &str) {
    assert!(
        wait_until(|| host_log(h).iter().any(|line| line == wanted)),
        "等不到 {wanted}：{:?}",
        host_log(h)
    );
}

#[test]
fn killing_the_leaf_of_the_first_pair_revokes_only_that_leaf() {
    only_the_dead_are_revoked(|leaf, _| vec![leaf], "a");
}

#[test]
fn killing_the_leaf_of_the_later_pair_revokes_only_that_leaf() {
    only_the_dead_are_revoked(|leaf, _| vec![leaf], "b");
}

#[test]
fn killing_the_composition_of_the_first_pair_revokes_only_that_pair() {
    only_the_dead_are_revoked(|leaf, composition| vec![composition, leaf], "a");
}

#[test]
fn killing_the_composition_of_the_later_pair_revokes_only_that_pair() {
    only_the_dead_are_revoked(|leaf, composition| vec![composition, leaf], "b");
}

/// 兩個行程各看各的沉默：葉子停住只殺葉子（`stalled`），組合行程的心跳沒斷、留著（停機時它那一行是 `shutdown`）。
/// `--stall-ms` 要比組合行程的心跳間隔（1 秒）長。
#[test]
fn a_stalled_leaf_is_killed_alone() {
    let mut h = Harness::start(Options {
        extra: vec!["--stall-ms", "3000"],
        ..paired()
    });
    h.up("a,hang");
    let line = h.audit_line("\"cause\":\"stalled\"");
    assert!(line.contains("\"role\":\"conversation\""), "{line}");
    shut_down(&mut h);
    let audit = pair_audit(&h);
    assert_eq!(audit.len(), 2, "{audit:?}");
    assert!(
        audit[1].contains("\"role\":\"composition\"")
            && audit[1].contains("\"cause\":\"shutdown\""),
        "{audit:?}"
    );
}

/// 葉子死後沒人再要：留了 `--idle-ms` 就收掉組合行程，不再送一次 `down`。
#[test]
fn a_leafless_composition_is_collected_after_the_idle_limit() {
    let mut h = Harness::start(Options {
        extra: vec!["--idle-ms", "300"],
        ..paired()
    });
    let socket = h.up("a");
    kill(last_leaf_pid(&leaf_socket(&socket)), libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    let line = h.audit_line("\"role\":\"composition\"");
    assert!(line.contains("\"cause\":\"peer\""), "{line}");
    assert!(
        supervisor_stderr(&h).contains("沒有葉子已經 300 ms"),
        "{}",
        supervisor_stderr(&h)
    );
    assert_eq!(shut_down(&mut h), []);
}

/// 停機時排著的那條 thread 只剩一個不會再回 `down` 的行程（這裡是被連帶收、還沒收完的組合行程）：當場回 `down(shutdown)`。
/// 組合行程先停住，讀不到 EOF，被收時留在拆除梯度上；`b` 的 `capacity` 回來就表示前面那則 `ensure(a)` 已經排進去了。
#[test]
fn shutdown_answers_a_thread_queued_behind_a_composition_that_will_not_tell_down() {
    let mut h = Harness::start(Options {
        eof_grace_ms: 3_000,
        extra: vec!["--idle-ms", "300", "--capacity", "1"],
        ..paired()
    });
    let socket = h.up("a");
    kill(composition_pid(&h, &socket), libc::SIGSTOP);
    kill(last_leaf_pid(&leaf_socket(&socket)), libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    assert!(wait_until(
        || supervisor_stderr(&h).contains("沒有葉子已經 300 ms")
    ));
    h.ensure("a");
    h.ensure("b");
    assert_eq!(h.next_event(), Some(capacity("b", 1, 1)));
    assert_eq!(shut_down(&mut h), [down(b"a", DeathCause::Shutdown)]);
}

/// 成對時也一樣：被逐出、還在收的是葉子，它收完回的是 `down(evicted)`；組合行程等它收完才連帶收、不回 `down`。
/// 兩個都不是排著那則 `ensure` 的回答，所以停機當場回 `down(shutdown)`。
#[test]
fn shutdown_answers_a_thread_queued_behind_its_own_evicted_leaf() {
    let mut h = Harness::start(Options {
        eof_grace_ms: 2_000,
        extra: vec!["--idle-ms", "300", "--capacity", "1"],
        ..paired()
    });
    let thread = "a,idle:0,ignore-eof";
    let socket = h.up(thread);
    let leaf = leaf_socket(&socket);
    assert!(wait_until(|| log(&leaf).contains(&"eof".to_string())));
    h.ensure(thread);
    h.ensure("b");
    assert_eq!(h.next_event(), Some(capacity("b", 1, 1)));
    assert_eq!(
        shut_down(&mut h),
        [
            FrontEvent::Down {
                thread_id: thread.as_bytes().to_vec(),
                cause: DeathCause::Shutdown
            },
            FrontEvent::Down {
                thread_id: thread.as_bytes().to_vec(),
                cause: DeathCause::Evicted
            },
        ]
    );
}

/// 名額滿時先收沒有葉子的那一對，排著的才起得來。
#[test]
fn a_leafless_composition_is_the_first_to_make_room() {
    let mut h = Harness::start(Options {
        extra: vec!["--capacity", "1"],
        ..paired()
    });
    let socket = h.up("a");
    kill(last_leaf_pid(&leaf_socket(&socket)), libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    assert_eq!(h.up("b"), h.dir.join("run/c2.sock"));
    assert!(
        supervisor_stderr(&h).contains("先收沒有葉子的組合行程"),
        "{}",
        supervisor_stderr(&h)
    );
    let line = h.audit_line("\"role\":\"composition\"");
    assert!(
        line.contains("\"cause\":\"peer\"") && line.contains("\"pair\":1"),
        "{line}"
    );
}

/// 停機：先葉子後組合行程。葉子不理 EOF、要等到 SIGTERM 才走；組合行程那一行還是排在它後面。
#[test]
fn shutdown_collects_the_leaf_before_the_composition() {
    let mut h = Harness::start(paired());
    let thread = "a,ignore-eof";
    h.up(thread);
    assert_eq!(
        shut_down(&mut h),
        [down(thread.as_bytes(), DeathCause::Shutdown)]
    );
    let audit = pair_audit(&h);
    assert_eq!(audit.len(), 2, "{audit:?}");
    assert!(
        audit[0].contains("\"role\":\"conversation\"")
            && audit[0].contains("\"cause\":\"shutdown\""),
        "{audit:?}"
    );
    assert!(
        audit[1].contains("\"role\":\"composition\"") && audit[1].contains("\"cause\":\"peer\""),
        "{audit:?}"
    );
}

/// 預熱一對：`ensure` 用池裡那一對（第一個序號），不另起；用掉之後池子補回一對。
#[test]
fn ensure_takes_the_warm_pair() {
    let mut h = Harness::start(Options {
        extra: vec!["--warm", "1"],
        ..paired()
    });
    assert_eq!(h.up("a"), h.dir.join("run/c1.sock"));
    logged_pid(&h.dir.join("run/c2.l.sock"), "pid");
    assert_eq!(h.up("b"), h.dir.join("run/c2.sock"));
}

/// 不給 `--composition`：稽核那一行沒有 `pair`。
#[test]
fn an_unpaired_conversation_has_no_pair_in_the_audit() {
    let mut h = Harness::start(Options::default());
    assert_eq!(h.down("x,exit:3"), DeathCause::Crash);
    let line = h.audit_line("\"thread\":\"x,exit:3\"");
    assert!(!line.contains("pair"), "{line}");
}

// 宿主是 `host/examples/stdio_host.rs`：用真的 `stdio::spawn` 起一個 MCP server（`sh` 腳本），腳本再起一個孫行程。
// server 與孫行程各自成一組、都留在宿主的 session 裡。每支測試結尾對監督行程 SIGTERM 並等它結束：停機會再掃一次，
// 不留 `sleep` 在測試機上（腳本的 `sleep` 只有 60 秒，是最後一道保險）。

/// 一個 MCP server 的腳本：起一個孫行程、把孫行程的 pid 寫進 `$1`。`$2` 是模式：
/// `threads-outlive-leader` 孫行程是 `leader_exits member`（主執行緒結束、執行緒還在），server 本身 `exec sleep`；
/// `leader-exits` 領頭先結束；`setsid` 孫行程自己開 session，另外先起一個留在 session 裡的 `sleep`，pid 寫進 `$1.kept`；`ignore-term` 領頭與孫行程都忽略 SIGTERM（忽略跨 `exec` 繼承），
/// 這樣「保底層改送 SIGTERM」的改動收不掉它們。
fn server_script(dir: &Path) -> PathBuf {
    let path = dir.join("server.sh");
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\ncase \"$2\" in\n  threads-outlive-leader) '{}' member \"$1\" & exec /bin/sleep 60 ;;\nesac\n",
            example("leader_exits").display()
        ) + "\
         case \"$2\" in\n\
           ignore-term) trap '' TERM ;;\n\
         esac\n\
         case \"$2\" in\n\
           setsid) /bin/sleep 60 &\n\
                   echo $! > \"$1.kept.tmp\" && mv \"$1.kept.tmp\" \"$1.kept\"\n\
                   setsid /bin/sleep 60 & ;;\n\
           *) /bin/sleep 60 & ;;\n\
         esac\n\
         echo $! > \"$1\"\n\
         case \"$2\" in\n\
           leader-exits) exit 0 ;;\n\
           *) exec /bin/sleep 60 ;;\n\
         esac\n",
    )
    .unwrap();
    path
}

/// server 的包法：`stdio::spawn` 直接起 `sh`，或被 spawner 的 `--guard`／`--exec` 包起來。
#[derive(Clone, Copy, PartialEq)]
enum Wrap {
    Bare,
    Guard,
    Exec,
}

/// 用 `stdio_host` 起宿主：`flags` 是它自己的旗標，之後接 `-- [<spawner> --guard|--exec …] /bin/sh <腳本> <孫行程 pid 檔> [<模式>]`。
/// 回宿主設定、孫行程 pid 檔與暫存目錄。
fn stdio_host(
    flags: &[&str],
    mode: Option<&str>,
) -> (Option<(PathBuf, Vec<String>)>, PathBuf, PathBuf) {
    stdio_host_wrapped(flags, mode, Wrap::Bare)
}

fn stdio_host_wrapped(
    flags: &[&str],
    mode: Option<&str>,
    wrap: Wrap,
) -> (Option<(PathBuf, Vec<String>)>, PathBuf, PathBuf) {
    // 先轉成真實路徑：`--exec` 的 Landlock 規則吃真實路徑。
    let dir = std::fs::canonicalize(temp_dir("nsup", "sh")).unwrap();
    let script = server_script(&dir);
    let grandchild_file = dir.join("grandchild.pid");
    let mut args: Vec<String> = flags.iter().map(|f| f.to_string()).collect();
    // 帶 --exit-after-spawn 的宿主要等孫行程的 pid 檔寫好才結束，否則掃描可能沒東西可掃；pid 檔路徑在這裡才定，所以由這裡補 --exit-when-file。
    if flags.iter().any(|f| f.starts_with("--exit-after-spawn")) {
        args.push(format!("--exit-when-file={}", grandchild_file.display()));
    }
    args.push("--".into());
    let spawner = Path::new(SUPERVISOR)
        .parent()
        .unwrap()
        .join("nexus-sandbox-spawner");
    match wrap {
        Wrap::Bare => {}
        Wrap::Guard => {
            args.extend([spawner.display().to_string(), "--guard".into(), "--".into()]);
        }
        Wrap::Exec => {
            args.extend([spawner.display().to_string(), "--exec".into()]);
            for root in ["/usr", "/bin", "/lib", "/lib64"] {
                if let Ok(real) = std::fs::canonicalize(root) {
                    args.extend(["--read".into(), real.display().to_string()]);
                }
            }
            args.extend(["--write".into(), dir.display().to_string(), "--".into()]);
        }
    }
    args.extend(["/bin/sh".into(), script.display().to_string()]);
    args.push(grandchild_file.display().to_string());
    args.extend(mode.map(String::from));
    (Some((example("stdio_host"), args)), grandchild_file, dir)
}

fn host_socket_log(h: &Harness) -> PathBuf {
    h.dir.join("run/host.sock")
}

/// 宿主紀錄裡第 `n`（從 0）個 `<key> <pid>` 的 pid。
fn nth_logged(h: &Harness, key: &str, n: usize) -> i32 {
    let mut pid = None;
    assert!(
        wait_until(|| {
            pid = log(&host_socket_log(h))
                .iter()
                .filter_map(|line| line.strip_prefix(&format!("{key} ")))
                .nth(n)
                .map(|p| p.parse().unwrap());
            pid.is_some()
        }),
        "{:?}",
        raw_log(&host_socket_log(h))
    );
    pid.unwrap()
}

fn grandchild_pid(file: &Path) -> i32 {
    let mut pid = None;
    assert!(wait_until(|| {
        pid = std::fs::read_to_string(file)
            .ok()
            .and_then(|t| t.trim().parse().ok());
        pid.is_some()
    }));
    pid.unwrap()
}

/// `/proc/<pid>/stat` 的 session 欄（括號後第 4 欄）；行程不在或讀不到是 `None`。
fn session_of(pid: i32) -> Option<i32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(3)?
        .parse()
        .ok()
}

/// 宿主已經起了 server 與孫行程，兩個都還活著；回（宿主 pid、server 領頭 pid、孫行程 pid）。
fn host_with_members(h: &Harness, file: &Path) -> (i32, i32, i32) {
    let host = nth_logged(h, "start", 0);
    let leader = nth_logged(h, "spawned", 0);
    let grandchild = grandchild_pid(file);
    assert!(!gone(leader) && !gone(grandchild));
    (host, leader, grandchild)
}

fn sweep_line(h: &Harness) -> String {
    h.audit_line("\"event\":\"sweep\"")
}

/// 測試結尾：停機（會再掃一次，宿主重起後新起的 server 也收掉）並等監督行程結束。
fn finish(mut h: Harness) {
    kill(h.pid(), libc::SIGTERM);
    assert!(h.wait_exit().success());
}

/// 稽核 `sweep` 那一行的 `"signalled":[…]`，逐個 pid 取出來比，不用整行 `contains`（pid 可能剛好是時間戳或別的欄位的一段）。
fn signalled_pids(line: &str) -> Vec<i32> {
    let rest = line
        .split("\"signalled\":[")
        .nth(1)
        .unwrap_or_else(|| panic!("sweep 行沒有 signalled：{line}"));
    let list = rest.split(']').next().unwrap();
    list.split(',')
        .filter(|pid| !pid.is_empty())
        .map(|pid| pid.parse().unwrap())
        .collect()
}

/// 掃描只收宿主 session 裡的行程：已經 `up` 的對話行程（監督行程自己起的，不在宿主的 session）掃完還活著。
/// 宿主死了不會連帶收對話行程，所以選這一種，不選「`signalled` 等於成員數」（那個數字含宿主重起時新起的 server，不穩）。
fn assert_sweep_left_the_conversation_alone(conversation_pid: i32, line: &str) {
    assert!(
        !gone(conversation_pid),
        "對話行程 {conversation_pid} 被誤殺：{line}"
    );
    assert!(
        !signalled_pids(line).contains(&conversation_pid),
        "sweep 把對話行程列進 signalled：{line}"
    );
}

/// 宿主被殺，它 session 裡的 server 領頭與孫行程都被收掉，稽核有 `sweep`；同時已 `up` 的對話行程不受影響。
/// server 與孫行程都忽略 SIGTERM，所以只有 SIGKILL 收得掉它們：孫行程只有掃描會送（`sweep::kill_member`），`signalled` 一定有它。
/// 領頭是宿主那條執行緒的直接子行程：它若設了 `PR_SET_PDEATHSIG`，宿主一死就被核心殺掉，可能早於掃描，所以不斷言領頭在不在 `signalled`。
#[test]
fn s1_a_killed_host_takes_its_mcp_server_and_grandchild_with_it() {
    let (host, file, _dir) = stdio_host(&[], Some("ignore-term"));
    let mut h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let socket = h.up("a");
    let conversation = logged_pid(&socket, "pid");
    let (host, leader, grandchild) = host_with_members(&h, &file);
    kill(host as u32, libc::SIGKILL);
    assert!(
        wait_until(|| gone(leader) && gone(grandchild)),
        "{leader} {grandchild}"
    );
    let line = sweep_line(&h);
    let signalled = signalled_pids(&line);
    assert!(signalled.contains(&grandchild), "{line}");
    assert!(line.contains("\"left\":[]"), "{line}");
    assert_sweep_left_the_conversation_alone(conversation, &line);
    finish(h);
}

/// 等到成員真的是「主執行緒結束、其他執行緒還在」：`stat` 是 `Z`、執行緒數至少 2。不等的話掃到的是主執行緒還沒結束的普通行程，
/// 測試會綠，卻沒測到主執行緒已結束、執行緒還在的成員。
fn wait_until_zombie_with_threads(pid: i32) {
    assert!(
        wait_until(|| sweep::read_member(pid)
            .unwrap()
            .is_some_and(|m| m.exited && m.threads >= 2)),
        "{pid} 沒變成主執行緒結束、執行緒還在的樣子：{:?}",
        sweep::read_member(pid)
    );
}

/// 自成行程群組的領頭（自成 session 的也是）：收尾時殺它那一組（成員也在組內）再收屍，測試中途 panic 也照跑。
struct SessionLeader(Child);

impl Drop for SessionLeader {
    fn drop(&mut self) {
        let pid = self.0.id() as i32;
        // SAFETY: `kill` 只收整數。領頭由 `self.0` 持有、下面才收屍，它的 pid 與組號不會被重用。
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// 真的 `/proc`、真的 `pidfd`：session 裡有一個主執行緒已結束、執行緒還在的成員，掃要送到它、收得掉它，不當成殭屍濾掉。
#[test]
fn zu5_a_member_whose_main_thread_exited_is_swept_in_a_real_session() {
    let file = temp_dir("nsup", "zu5").join("member.pid");
    let leader = SessionLeader(
        Command::new(example("leader_exits"))
            .arg("leader")
            .arg(&file)
            .spawn()
            .unwrap(),
    );
    let leader_pid = leader.0.id() as i32;
    let member = grandchild_pid(&file);
    wait_until_zombie_with_threads(member);
    assert_eq!(session_of(member), Some(leader_pid));
    assert!(!gone(member));
    let result = sweep::sweep(leader_pid, sweep::list_members, |m| {
        sweep::kill_member(leader_pid, m)
    });
    assert!(result.signalled.contains(&member), "{result:?}");
    assert!(
        result.left.is_empty() && result.error.is_none() && !result.fallback,
        "{result:?}"
    );
    assert!(wait_until(|| gone(member)), "{member} 還在：{result:?}");
}

/// 整條路：宿主被殺，它 session 裡主執行緒已結束、執行緒還在的行程照樣被收，稽核的 `signalled` 有它。
/// 這個行程是 server 的孫行程（server 本身是 `sleep`），不是宿主的直接子行程，不受 `PR_SET_PDEATHSIG` 影響，只有掃描收得掉它。
/// 這支的斷言有兩半：`gone`（行程真的死了）與稽核 `signalled`（掃真的送到了，不靠 `gone` 的判斷）。
#[test]
fn zs1_a_server_whose_main_thread_exited_is_swept_when_the_host_dies() {
    let (host, file, _dir) = stdio_host(&[], Some("threads-outlive-leader"));
    let mut h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let socket = h.up("a");
    let conversation = logged_pid(&socket, "pid");
    let host = nth_logged(&h, "start", 0);
    let member = grandchild_pid(&file);
    let leader = nth_logged(&h, "spawned", 0);
    assert_ne!(member, leader, "pid 檔寫的該是孫行程，不是 server 自己");
    assert_eq!(session_of(member), Some(host), "孫行程要留在宿主的 session");
    wait_until_zombie_with_threads(member);
    assert!(!gone(member));
    kill(host as u32, libc::SIGKILL);
    assert!(wait_until(|| gone(member)), "{member} 還在");
    let line = sweep_line(&h);
    assert!(signalled_pids(&line).contains(&member), "{line}");
    assert!(line.contains("\"left\":[]"), "{line}");
    assert_sweep_left_the_conversation_alone(conversation, &line);
    finish(h);
}

/// 宿主自己結束（不經收線），結果同宿主被殺。宿主等孫行程的 pid 檔寫好才結束（`--exit-when-file`），所以掃描一定有孫行程可收。
/// 領頭若設了 `PR_SET_PDEATHSIG`，可能在掃描前就被核心殺掉，所以不斷言它在不在 `signalled`。
#[test]
fn s1e_a_host_that_exits_by_itself_leaves_nothing_behind() {
    let (host, file, _dir) = stdio_host(&["--exit-after-spawn"], None);
    let h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let leader = nth_logged(&h, "spawned", 0);
    let grandchild = grandchild_pid(&file);
    assert!(
        wait_until(|| gone(leader) && gone(grandchild)),
        "{leader} {grandchild}"
    );
    let line = sweep_line(&h);
    assert!(signalled_pids(&line).contains(&grandchild), "{line}");
    assert!(line.contains("\"left\":[]"), "{line}");
    finish(h);
}

/// 領頭先走、孫行程成了孤兒，宿主死後孫行程照樣被收（它還在宿主的 session 裡）。
#[test]
fn s1g_an_orphaned_grandchild_is_swept_after_its_leader_is_gone() {
    let (host, file, _dir) = stdio_host(&[], Some("leader-exits"));
    let h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let host = nth_logged(&h, "start", 0);
    let grandchild = grandchild_pid(&file);
    let leader = nth_logged(&h, "spawned", 0);
    assert!(wait_until(|| gone(leader)));
    assert!(!gone(grandchild));
    kill(host as u32, libc::SIGKILL);
    assert!(wait_until(|| gone(grandchild)), "孤兒 {grandchild} 還在");
    finish(h);
}

/// 被 spawner 的 `--guard` 包起來的 server 與它的孫行程，宿主被殺後都不在。
#[test]
fn a_guard_wrapped_server_and_its_grandchild_are_swept() {
    let (host, file, _dir) = stdio_host_wrapped(&[], None, Wrap::Guard);
    let h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let (host, leader, grandchild) = host_with_members(&h, &file);
    kill(host as u32, libc::SIGKILL);
    assert!(
        wait_until(|| gone(leader) && gone(grandchild)),
        "{leader} {grandchild}"
    );
    sweep_line(&h);
    finish(h);
}

/// 被 spawner 的 `--exec` 包起來的 server 與它的孫行程，宿主被殺後都不在。這條路在領頭不是 session 長時會走 `tty_nr` 的判斷
/// （宿主自己是 session 長、沒有控制終端，所以放行），要有 Landlock 的核心才起得來；沒有時這支紅，不跳過。
#[test]
fn an_exec_wrapped_server_and_its_grandchild_are_swept() {
    let (host, file, _dir) = stdio_host_wrapped(&[], None, Wrap::Exec);
    let h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let (host, leader, grandchild) = host_with_members(&h, &file);
    assert_eq!(
        session_of(leader),
        Some(host),
        "包 --exec 的 server 要留在宿主的 session"
    );
    kill(host as u32, libc::SIGKILL);
    assert!(
        wait_until(|| gone(leader) && gone(grandchild)),
        "{leader} {grandchild}"
    );
    sweep_line(&h);
    finish(h);
}

/// 停機收宿主時也掃：前台還在的那條路（對照 s3 前台已不在）。
#[test]
fn s2_shutdown_sweeps_the_host_session_too() {
    let (host, file, _dir) = stdio_host(&[], None);
    let h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let (_, leader, grandchild) = host_with_members(&h, &file);
    finish_checking(h, leader, grandchild);
}

/// 同 `finish`，另外確認 server 與孫行程都被收掉、稽核有 `sweep`。
fn finish_checking(h: Harness, leader: i32, grandchild: i32) {
    let socket_log = h.dir.clone();
    kill(h.pid(), libc::SIGTERM);
    let mut h = h;
    assert!(h.wait_exit().success());
    assert!(
        wait_until(|| gone(leader) && gone(grandchild)),
        "{leader} {grandchild} {socket_log:?}"
    );
    sweep_line(&h);
}

/// 前台已經不在了才停機：照樣掃。前台不在時監督行程不送 `stop-admission`、也不等它（`advance_shutdown` 的 `front_admitting`），
/// 所以 `--admission-timeout-ms` 設成 20 秒，停機還是要在幾秒內結束，才證明走的是「前台不在」這條路，不是等逾時。
/// `--front-restart-ms` 拉長，前台不會在殺掉之後立刻被重起。
#[test]
fn s3_shutdown_with_the_front_already_gone_still_sweeps() {
    let (host, file, _dir) = stdio_host(&[], None);
    let mut h = Harness::start(Options {
        host,
        extra: vec![
            "--admission-timeout-ms",
            "20000",
            "--front-restart-ms",
            "600000",
        ],
        ..Options::default()
    });
    let (_, leader, grandchild) = host_with_members(&h, &file);
    h.front = None;
    // 等監督行程認出前台沒了：稽核裡有前台那一行（行程結束的紀錄）。
    h.audit_line("\"role\":\"front\"");
    let started = Instant::now();
    kill(h.pid(), libc::SIGTERM);
    assert!(h.wait_exit().success());
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "停機等了 {:?}：前台不在不該等 stop-admission 的回答",
        started.elapsed()
    );
    assert!(
        wait_until(|| gone(leader) && gone(grandchild)),
        "{leader} {grandchild}"
    );
    sweep_line(&h);
}

/// 讓監督行程下一次 `poll` 回錯：放好觸發檔，再送一個 `SIGCHLD` 叫醒它走到下一輪。
fn fail_next_poll(h: &Harness, trigger: &Path) {
    std::fs::write(trigger, "").unwrap();
    kill(h.pid(), libc::SIGCHLD);
}

/// 執行中 `poll` 失敗：結束之前照樣收屍、掃宿主的 session，結束碼是 1。
/// 孫行程自成一組、留在宿主的 session，對宿主那一組送的 SIGKILL 打不到它，只有掃描收得掉。
#[test]
fn p1_a_failing_poll_still_sweeps_the_host_session() {
    let (host, file, dir) = stdio_host(&[], None);
    let trigger = dir.join("fail-poll");
    let mut h = Harness::start(Options {
        host,
        env: vec![("NEXUS_SUPERVISOR_TEST_FAIL_POLL", trigger.clone())],
        // 開著預熱池：收屍途中要是補行程，就永遠收不完。
        extra: vec!["--warm", "1"],
        ..Options::default()
    });
    let conversation = h.up("a");
    let conversation = logged_pid(&conversation, "pid");
    let (_, leader, grandchild) = host_with_members(&h, &file);
    fail_next_poll(&h, &trigger);
    assert_eq!(h.wait_exit().code(), Some(1));
    assert!(
        wait_until(|| gone(leader) && gone(grandchild) && gone(conversation)),
        "{leader} {grandchild} {conversation}"
    );
    let line = sweep_line(&h);
    assert!(signalled_pids(&line).contains(&grandchild), "{line}");
    h.audit_line("\"thread\":\"a\"");
    let stderr = std::fs::read_to_string(h.dir.join("supervisor.err")).unwrap();
    assert!(!stderr.contains("收不完子行程"), "{stderr}");
}

/// 收屍等不到時到期限就結束，結束碼仍是 1。測試用 `ptrace` 接住 `traced`：它被殺之後的殭屍要等追蹤者收過，監督行程的 `waitid` 才看得到。
fn assert_gives_up_on(mut h: Harness, trigger: &Path, traced: i32) {
    // SAFETY: `PTRACE_SEIZE` 的位址與資料都是 0，不碰這個行程的記憶體；`traced` 是測試自己的後代，不停住它。
    let seized = unsafe { libc::ptrace(libc::PTRACE_SEIZE, traced, 0, 0) };
    assert_eq!(seized, 0, "{}", std::io::Error::last_os_error());
    let started = Instant::now();
    fail_next_poll(&h, trigger);
    let code = h.wait_exit().code();
    let elapsed = started.elapsed();
    let mut status = 0;
    // SAFETY: `status` 是這個 frame 上可寫的 `c_int`；`traced` 正由這條測試追蹤，收掉它的殭屍，讓它回到原本的父行程手上。
    unsafe { libc::waitpid(traced, &mut status, libc::__WALL) };
    assert_eq!(code, Some(1));
    // 早於期限結束的話，代表沒有等 `traced`，這支什麼都沒測到。
    assert!(elapsed >= Duration::from_secs(4), "{elapsed:?}");
    // 期限是 5 秒，留寬一點給忙的機器。
    assert!(elapsed < Duration::from_secs(10), "{elapsed:?}");
}

fn failing_poll_options(options: Options, trigger: &Path) -> Options {
    Options {
        env: vec![("NEXUS_SUPERVISOR_TEST_FAIL_POLL", trigger.to_path_buf())],
        ..options
    }
}

#[test]
fn p2_a_failing_poll_gives_up_on_a_host_it_cannot_collect() {
    let (host, file, dir) = stdio_host(&[], None);
    let trigger = dir.join("fail-poll");
    let h = Harness::start(failing_poll_options(
        Options {
            host,
            ..Options::default()
        },
        &trigger,
    ));
    let (host_pid, leader, grandchild) = host_with_members(&h, &file);
    assert_gives_up_on(h, &trigger, host_pid);
    // 宿主沒被收，掃描沒跑到它的 session：自己收掉。
    for pid in [leader, grandchild] {
        kill(pid as u32, libc::SIGKILL);
    }
}

#[test]
fn p3_a_failing_poll_waits_for_the_front_until_the_limit() {
    let trigger = temp_dir("nsup", "p3").join("fail-poll");
    let h = Harness::start(failing_poll_options(Options::default(), &trigger));
    let front = children(h.pid());
    assert_eq!(front.len(), 1, "只起了前台：{front:?}");
    assert_gives_up_on(h, &trigger, front[0] as i32);
}

#[test]
fn p4_a_failing_poll_waits_for_a_conversation_until_the_limit() {
    let trigger = temp_dir("nsup", "p4").join("fail-poll");
    let mut h = Harness::start(failing_poll_options(Options::default(), &trigger));
    let socket = h.up("a");
    let conversation = logged_pid(&socket, "pid");
    assert_gives_up_on(h, &trigger, conversation);
}

#[test]
fn p5_a_failing_poll_waits_for_a_composition_until_the_limit() {
    let trigger = temp_dir("nsup", "p5").join("fail-poll");
    let mut h = Harness::start(failing_poll_options(paired(), &trigger));
    let socket = h.up("a");
    let composition = composition_pid(&h, &socket) as i32;
    assert_gives_up_on(h, &trigger, composition);
}

/// 對話行程留下、自己 `setsid` 的背景行程過繼給監督行程：`poll` 失敗的收尾不收它。
#[test]
fn p6_a_failing_poll_leaves_an_adopted_background_process_alone() {
    let dir = temp_dir("nsup", "p6");
    let trigger = dir.join("fail-poll");
    let pid_file = dir.join("background.pid");
    let wrapper = dir.join("conversation.sh");
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\n(setsid sh -c 'echo $$ > {}; exec /bin/sleep 60' </dev/null >/dev/null 2>&1 &)\nexec {} \"$@\"\n",
            pid_file.display(),
            Options::default().conversation.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(
        &wrapper,
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();
    let mut h = Harness::start(failing_poll_options(
        Options {
            conversation: wrapper,
            ..Options::default()
        },
        &trigger,
    ));
    h.up("a");
    let background = grandchild_pid(&pid_file);
    // 中間那層 subshell 結束了，它已經是監督行程的子行程；還掛在對話行程底下的話，這支分不出收不收過繼來的。
    assert!(
        wait_until(|| session_of(background) == Some(background)
            && children(h.pid()).contains(&(background as u32))),
        "{background} 沒有過繼給監督行程"
    );
    fail_next_poll(&h, &trigger);
    assert_eq!(h.wait_exit().code(), Some(1));
    let survived = !gone(background);
    kill(background as u32, libc::SIGKILL);
    assert!(survived, "過繼來的背景行程 {background} 被收掉了");
}

/// 宿主被殺後重起，舊宿主的成員先收乾淨，新宿主有自己的一組。
#[test]
fn s4_a_restarted_host_starts_from_a_clean_session() {
    let (host, file, _dir) = stdio_host(&[], None);
    let h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let (host, leader, grandchild) = host_with_members(&h, &file);
    kill(host as u32, libc::SIGKILL);
    assert!(wait_until(|| gone(leader) && gone(grandchild)));
    let new_host = nth_logged(&h, "start", 1);
    let new_leader = nth_logged(&h, "spawned", 1);
    assert_ne!(new_host, host);
    assert_ne!(new_leader, leader);
    assert!(!gone(new_leader), "新宿主的 server 不能被舊的掃描帶走");
    finish(h);
}

/// 宿主還沒 `ready` 就被殺，也要掃：server 已經起了。
#[test]
fn a_host_killed_before_ready_is_still_swept() {
    let (host, file, _dir) = stdio_host(&["--spawn-before-ready", "--no-ready"], None);
    let h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let (host, leader, grandchild) = host_with_members(&h, &file);
    kill(host as u32, libc::SIGKILL);
    assert!(
        wait_until(|| gone(leader) && gone(grandchild)),
        "{leader} {grandchild}"
    );
    finish(h);
}

/// 自己 `setsid` 的後代掃不到，這是已知的界線（`docs/internals/mcp-host.md`）；這條釘住它，改了要連文件一起改。
/// 殺宿主之前先等孫行程的 session 欄真的換掉，不靠 pid 檔出現：腳本是先寫 pid、`setsid` 才換，不等的話孫行程可能還在宿主的 session 裡、被掃掉，測試就靠運氣才綠。
/// 腳本另外先起一個留在 session 裡的 `sleep`（`$1.kept`）：它一定被掃到，`signalled` 有它、沒有自己換 session 的那個，
/// 這樣「掃描有跑、只是這個後代不在範圍」不靠領頭有沒有先被 `PR_SET_PDEATHSIG` 殺掉來證明。
#[test]
fn l1_a_descendant_that_calls_setsid_is_out_of_reach() {
    let (host, file, _dir) = stdio_host(&[], Some("setsid"));
    let h = Harness::start(Options {
        host,
        ..Options::default()
    });
    let (host, leader, grandchild) = host_with_members(&h, &file);
    // `kept` 先於孫行程的 pid 檔寫好（腳本的順序），`grandchild_pid` 讀到之後它一定在。
    let kept: i32 = std::fs::read_to_string(format!("{}.kept", file.display()))
        .expect("kept 檔")
        .trim()
        .parse()
        .expect("kept pid");
    assert_eq!(session_of(kept), Some(host), "kept 要留在宿主的 session");
    assert!(
        wait_until(|| session_of(grandchild).is_some_and(|session| session != host)),
        "孫行程 {grandchild} 的 session 一直沒換掉：{:?}",
        session_of(grandchild)
    );
    kill(host as u32, libc::SIGKILL);
    assert!(wait_until(|| gone(leader) && gone(kept)));
    let line = sweep_line(&h);
    let signalled = signalled_pids(&line);
    assert!(signalled.contains(&kept), "{line}");
    assert!(!signalled.contains(&grandchild), "{line}");
    let survived = !gone(grandchild);
    kill(grandchild as u32, libc::SIGKILL);
    // 宿主重起後新一代的 server 也有一個自己 `setsid` 的孫行程：停機前先收掉，不留在測試機上。
    let _ = nth_logged(&h, "spawned", 1);
    assert!(wait_until(|| {
        let next = grandchild_pid(&file);
        next != grandchild && session_of(next) == Some(next)
    }));
    kill(grandchild_pid(&file) as u32, libc::SIGKILL);
    finish(h);
    assert!(survived, "自己開 session 的後代不在掃描範圍");
}

/// `done` 在 `within` 之內一直不成立。只拿來斷言「沒有發生」：一成立就回 `false`，機器慢不會誤報。
fn stays_false(within: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + within;
    while Instant::now() < deadline {
        if done() {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    !done()
}

fn logged(socket: &Path, line: &str) -> bool {
    log(socket).iter().any(|l| l == line)
}

#[test]
fn model_requests_count_across_conversations_and_a_killed_holder_hands_its_slots_on() {
    let mut h = harness_with(vec!["--model-requests", "2"]);
    let a = h.up("a,acquire:1,acquire:2");
    assert!(
        wait_until(|| logged(&a, "granted 1") && logged(&a, "granted 2")),
        "{:?}",
        raw_log(&a)
    );
    assert!(raw_log(&a).contains(&"model-requests 2".to_string()));
    assert!(
        supervisor_stderr(&h).contains("模型請求並行上限：2（全機"),
        "{}",
        supervisor_stderr(&h)
    );
    let b = h.up("b,acquire:1");
    assert!(
        stays_false(Duration::from_millis(500), || logged(&b, "granted 1")),
        "{:?}",
        log(&b)
    );
    kill(logged_pid(&a, "pid") as u32, libc::SIGKILL);
    assert_eq!(h.down_of("a,acquire:1,acquire:2"), DeathCause::Crash);
    assert!(wait_until(|| logged(&b, "granted 1")), "{:?}", log(&b));
    kill(h.pid(), libc::SIGTERM);
    assert!(h.wait_exit().success());
}

#[test]
fn a_model_request_queued_past_the_wait_times_out() {
    let mut h = harness_with(vec![
        "--model-requests",
        "1",
        "--model-request-wait-ms",
        "200",
    ]);
    let a = h.up("a,acquire:1");
    assert!(wait_until(|| logged(&a, "granted 1")));
    let b = h.up("b,acquire:7");
    assert!(
        wait_until(|| logged(&b, "timed-out 7 1 1 1")),
        "{:?}",
        log(&b)
    );
    assert!(!logged(&b, "granted 7"));
    kill(h.pid(), libc::SIGTERM);
    assert!(h.wait_exit().success());
}

#[test]
fn at_shutdown_a_queued_model_request_ends_without_a_slot() {
    let mut h = harness_with(vec!["--model-requests", "1"]);
    let a = h.up("a,acquire:1");
    assert!(wait_until(|| logged(&a, "granted 1")));
    let b = h.up("b,acquire:1");
    assert!(stays_false(Duration::from_millis(300), || logged(
        &b,
        "granted 1"
    )));
    kill(h.pid(), libc::SIGTERM);
    assert!(h.wait_exit().success());
    assert!(logged(&b, "eof"), "{:?}", log(&b));
    assert!(!logged(&b, "granted 1"), "{:?}", log(&b));
}

#[test]
fn without_the_flag_the_hello_carries_no_limit_and_acquire_is_granted_at_once() {
    let mut h = Harness::start(Options::default());
    let a = h.up("a,acquire:1,acquire:2,acquire:3");
    assert!(wait_until(|| logged(&a, "granted 3")), "{:?}", log(&a));
    assert!(!raw_log(&a).iter().any(|l| l.starts_with("model-requests")));
    assert!(
        supervisor_stderr(&h).contains("模型請求並行上限：不限"),
        "{}",
        supervisor_stderr(&h)
    );
    kill(h.pid(), libc::SIGTERM);
    assert!(h.wait_exit().success());
}

/// 只印量測、不斷言：每個模型請求取名額的管線來回（`acquire` 到 `granted`）與監督行程多吃的 CPU。
/// `cargo test --test supervisor model_request_round_trip -- --ignored --nocapture`。
#[test]
#[ignore = "量測，只印數字"]
fn model_request_round_trip_and_supervisor_cpu() {
    const ROUNDS: u32 = 20_000;
    for extra in [vec![], vec!["--model-requests", "8"]] {
        let gated = !extra.is_empty();
        let mut h = harness_with(extra);
        let thread = format!("r,roundtrip:{ROUNDS}");
        let before = cpu_ticks(h.pid());
        let started = Instant::now();
        let socket = h.up(&thread);
        let mut line = None;
        assert!(wait_until(|| {
            line = log(&socket)
                .into_iter()
                .find(|l| l.starts_with("roundtrip "));
            line.is_some()
        }));
        let elapsed = started.elapsed();
        let ticks = cpu_ticks(h.pid()) - before;
        // SAFETY: `sysconf` 只收整數，只讀常數。
        let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as f64;
        println!(
            "gate={gated} {} ；牆鐘 {:?}；監督行程 CPU {:.0} ms（每千次 {:.2} ms）",
            line.unwrap(),
            elapsed,
            ticks as f64 / hz * 1000.0,
            ticks as f64 / hz * 1000.0 / f64::from(ROUNDS) * 1000.0
        );
        kill(h.pid(), libc::SIGTERM);
        assert!(h.wait_exit().success());
    }
}

/// 組合行程的 `hello` 也帶模型請求上限（拿假對話行程當組合行程：不宣告 loop、不連橋，只記收到的 `hello`）。葉子的紀錄是 `.l.sock.log`，不算。
#[test]
fn the_composition_hello_carries_the_model_request_limit_too() {
    let mut h = Harness::start(Options {
        composition: Some(example("fake_conversation")),
        extra: vec![
            "--model-requests",
            "3",
            "--composition-arg",
            "--no-loop",
            "--composition-arg",
            "--no-register",
        ],
        ..Options::default()
    });
    h.ensure("a");
    let run = h.dir.join("run");
    let heard = || {
        std::fs::read_dir(&run)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                let name = path.to_string_lossy();
                name.ends_with(".sock.log") && !name.ends_with(".l.sock.log")
            })
            .any(|path| {
                std::fs::read_to_string(path)
                    .unwrap_or_default()
                    .lines()
                    .any(|line| line == "model-requests 3")
            })
    };
    assert!(wait_until(heard));
}

fn landlock_or_skip() -> bool {
    if nexus_sandbox_spawner::landlock::kernel_abi() >= 1 {
        return true;
    }
    assert_ne!(
        std::env::var("NEXUS_REQUIRE_LANDLOCK").as_deref(),
        Ok("1"),
        "這個核心沒有 Landlock"
    );
    eprintln!("跳過：這個核心沒有 Landlock");
    false
}

fn log_in(dir: &Path, socket: &Path) -> Vec<String> {
    std::fs::read_to_string(dir.join(format!(
        "{}.log",
        socket.file_name().unwrap().to_string_lossy()
    )))
    .unwrap_or_default()
    .lines()
    .map(String::from)
    .collect()
}

#[track_caller]
fn logged_outcome(dir: &Path, socket: &Path, prefix: &str) -> String {
    let mut found = None;
    assert!(
        wait_until(|| {
            found = log_in(dir, socket).into_iter().find_map(|line| {
                line.strip_prefix(prefix)
                    .map(|rest| rest.trim().to_string())
            });
            found.is_some()
        }),
        "紀錄裡沒有 {prefix}：{:?}",
        log_in(dir, socket)
    );
    found.unwrap()
}

const EACCES: &str = "errno 13";

#[test]
fn a_conversation_can_only_write_its_write_roots_its_tmpdir_and_sockets_in_the_run_dir() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(Options {
        write_roots: vec!["w"],
        log_dir: Some("w"),
        ..Options::default()
    });
    let w = h.dir.join("w");
    let run = h.dir.join("run");
    let journal = h.dir.join("plugin-journal.jsonl");
    let key = h.dir.join("config-hash-key.json");
    std::fs::write(&journal, b"").unwrap();
    std::fs::write(&key, b"{}").unwrap();
    let audit = h.dir.join("audit.jsonl");
    // 別條對話的 socket：測試自己在 run 綁一個、整條測試都留著，不靠另一條對話活到試刪的時候（它可能被逐出、socket 先被監督行程刪掉）。
    let other = run.join("c18446744073709551615.sock");
    let _other = UnixListener::bind(&other).unwrap();
    // 自己的程式所在的目錄（真的對話行程是 node 讀的 .js）：改不了旁邊的檔、也建不了新檔。正在跑的那支執行檔不拿來試：開它來寫是 ETXTBSY，輪不到 Landlock。
    let program = example("pgexec");
    assert!(program.exists());
    let beside = program.with_file_name("planted");
    let thread = [
        "probe".to_string(),
        format!("write:{}/inside", w.display()),
        format!("write:{}/outside", h.dir.display()),
        format!("write:{}", audit.display()),
        format!("write:{}", journal.display()),
        format!("write:{}", key.display()),
        format!("write:{}", program.display()),
        format!("write:{}", beside.display()),
        format!("unlink:{}", other.display()),
        format!("write:{}/plain", run.display()),
        format!("bind:{}/mine.sock", run.display()),
        "tmpdir".to_string(),
    ]
    .join(",");
    let socket = h.up(&thread);
    let outcome = |prefix: String| logged_outcome(&w, &socket, &prefix);
    assert_eq!(outcome(format!("write {}/inside ", w.display())), "ok");
    assert!(w.join("inside").exists());
    assert_eq!(
        outcome(format!("write {}/outside ", h.dir.display())),
        EACCES
    );
    assert!(!h.dir.join("outside").exists());
    assert_eq!(outcome(format!("write {} ", audit.display())), EACCES);
    assert_eq!(outcome(format!("write {} ", journal.display())), EACCES);
    assert_eq!(outcome(format!("write {} ", key.display())), EACCES);
    assert_eq!(outcome(format!("write {} ", program.display())), EACCES);
    assert_eq!(outcome(format!("write {} ", beside.display())), EACCES);
    assert!(!beside.exists());
    assert_eq!(outcome(format!("unlink {} ", other.display())), EACCES);
    assert!(other.exists());
    assert_eq!(outcome(format!("write {}/plain ", run.display())), EACCES);
    assert_eq!(outcome(format!("bind {}/mine.sock ", run.display())), "ok");
    let tmpdir = PathBuf::from(logged_outcome(&w, &socket, "tmpdir "));
    assert_eq!(tmpdir.parent().unwrap(), run);
    assert_eq!(std::fs::metadata(&tmpdir).unwrap().mode() & 0o777, 0o700);
    assert_eq!(outcome(format!("write {}/probe ", tmpdir.display())), "ok");
    let abi = nexus_sandbox_spawner::landlock::kernel_abi();
    if abi >= nexus_sandbox_spawner::landlock::WANTED_ABI {
        assert!(!h
            .audit()
            .iter()
            .any(|line| line.contains("conversation-landlock")));
    }
}

fn legacy_options(extra: Vec<&'static str>) -> Options {
    Options {
        write_roots: vec!["w"],
        shared_write: Some("ws"),
        log_dir: Some("w"),
        extra,
        ..Options::default()
    }
}

#[test]
fn only_a_shared_root_thread_can_write_the_shared_dir_and_it_never_takes_a_warm_one() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(legacy_options(vec!["--warm", "1"]));
    let (w, ws) = (h.dir.join("w"), h.dir.join("ws"));
    let warm = h.dir.join("run/c1.sock");
    assert!(
        wait_until(|| log_in(&w, &warm)
            .iter()
            .any(|line| line.starts_with("pid "))),
        "預熱的沒起來"
    );

    let old = h.up_shared(&format!("old,write:{}/old", ws.display()));
    assert_ne!(old, warm);
    assert_eq!(
        logged_outcome(&w, &old, &format!("write {}/old ", ws.display())),
        "ok"
    );

    let new = h.up(&format!("new,write:{}/new", ws.display()));
    assert_eq!(new, warm);
    assert_eq!(
        logged_outcome(&w, &new, &format!("write {}/new ", ws.display())),
        EACCES
    );
    assert!(!ws.join("new").exists());
}

#[test]
fn a_shared_root_thread_takes_the_slot_of_a_warm_conversation_when_full() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(legacy_options(vec!["--warm", "1", "--capacity", "1"]));
    let w = h.dir.join("w");
    let warm = h.dir.join("run/c1.sock");
    assert!(
        wait_until(|| log_in(&w, &warm)
            .iter()
            .any(|line| line.starts_with("pid "))),
        "預熱的沒起來"
    );
    assert_eq!(h.up_shared("old"), h.dir.join("run/c2.sock"));
    let line = h.audit_line("\"cause\":\"evicted\"");
    assert!(line.contains("\"thread\":\"\""), "{line}");
    let err = std::fs::read_to_string(h.dir.join("supervisor.err")).unwrap();
    assert!(!err.contains("後再補"), "{err}");
}

#[test]
fn without_landlock_a_shared_root_thread_still_takes_the_warm_one() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(Options {
        env: vec![("NEXUS_SPAWNER_TEST_ABI_CAP", PathBuf::from("0"))],
        ..legacy_options(vec!["--warm", "1"])
    });
    let w = h.dir.join("w");
    let warm = h.dir.join("run/c1.sock");
    assert!(
        wait_until(|| log_in(&w, &warm)
            .iter()
            .any(|line| line.starts_with("pid "))),
        "預熱的沒起來"
    );
    assert_eq!(h.up_shared("old"), warm);
}

#[test]
fn without_the_shared_write_flag_a_shared_root_thread_still_takes_the_warm_one() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(Options {
        shared_write: None,
        ..legacy_options(vec!["--warm", "1"])
    });
    let w = h.dir.join("w");
    let warm = h.dir.join("run/c1.sock");
    assert!(
        wait_until(|| log_in(&w, &warm)
            .iter()
            .any(|line| line.starts_with("pid "))),
        "預熱的沒起來"
    );
    assert_eq!(h.up_shared("old"), warm);
}

#[test]
fn a_shared_root_thread_does_not_take_a_warm_pair() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(Options {
        composition: paired().composition,
        ..legacy_options(vec!["--warm", "1", "--capacity", "1"])
    });
    let w = h.dir.join("w");
    let leaf = h.dir.join("run/c1.l.sock");
    assert!(
        wait_until(|| !log_in(&w, &leaf).is_empty()),
        "預熱的葉子沒起來"
    );
    assert_eq!(h.up_shared("old"), h.dir.join("run/c2.sock"));
    let err = std::fs::read_to_string(h.dir.join("supervisor.err")).unwrap();
    assert!(err.contains("收掉預熱的組合行程"), "{err}");
}

#[test]
fn without_a_shared_dir_the_flag_changes_nothing() {
    let mut h = harness_with(vec!["--warm", "1"]);
    let warm = h.dir.join("run/c1.sock");
    assert!(wait_until(|| log(&warm).len() == 1), "預熱的沒起來");
    assert_eq!(h.up_shared("old"), warm);
}

#[test]
fn the_tmpdir_goes_away_with_its_conversation() {
    let mut h = Harness::start(Options::default());
    let socket = h.up("a,tmpdir");
    let run = h.dir.join("run");
    let tmpdir = PathBuf::from(logged_outcome(&run, &socket, "tmpdir "));
    assert!(tmpdir.is_dir());
    assert_eq!(
        logged_outcome(&run, &socket, &format!("write {}/probe ", tmpdir.display())),
        "ok"
    );
    kill(logged_pid(&socket, "pid") as u32, libc::SIGKILL);
    assert_eq!(h.down_of("a,tmpdir"), DeathCause::Crash);
    assert!(wait_until(|| !tmpdir.exists()), "{} 還在", tmpdir.display());
}

#[test]
fn an_old_kernel_abi_is_partial_audited_and_still_confines_writes() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(Options {
        write_roots: vec!["w"],
        log_dir: Some("w"),
        env: vec![("NEXUS_SPAWNER_TEST_ABI_CAP", PathBuf::from("3"))],
        ..Options::default()
    });
    let line = h.audit_line("conversation-landlock");
    assert!(line.contains("\"abi\":3,\"status\":\"partial\""), "{line}");
    let w = h.dir.join("w");
    let socket = h.up(&format!("p,write:{}/outside", h.dir.display()));
    assert_eq!(
        logged_outcome(&w, &socket, &format!("write {}/outside ", h.dir.display())),
        EACCES
    );
}

#[test]
fn an_unopenable_write_root_refuses_to_start_the_conversation() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(Options {
        write_roots: vec!["w"],
        log_dir: Some("w"),
        ..Options::default()
    });
    std::fs::remove_dir(h.dir.join("w")).unwrap();
    assert_eq!(h.down("gone"), DeathCause::Crash);
    let line = h.audit_line("\"thread\":\"gone\"");
    assert!(line.contains("Landlock 規則建不起來"), "{line}");
}

/// 卡上定的對話行程 `oom_score_adj`（#4153）。照卡寫在這裡，不從被測的 crate 取。
const LEAF_OOM_SCORE_ADJ: i32 = 800;

fn oom_score_adj(pid: u32) -> i32 {
    std::fs::read_to_string(format!("/proc/{pid}/oom_score_adj"))
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

fn leaves_and_others(h: &Harness) -> (Vec<u32>, Vec<(u32, String)>) {
    let mut leaves = Vec::new();
    let mut others = Vec::new();
    for pid in children(h.pid()) {
        let cmdline = proc_file(pid, "cmdline");
        let program = cmdline.split(|b| *b == 0).next().unwrap_or_default();
        let name = String::from_utf8_lossy(program)
            .rsplit('/')
            .next()
            .unwrap()
            .to_string();
        if name == "fake_conversation" {
            leaves.push(pid);
        } else {
            others.push((pid, name));
        }
    }
    (leaves, others)
}

#[track_caller]
fn assert_oom_score_adj(h: &Harness, leaves: usize, others: &[&str], leaf: i32, baseline: i32) {
    let mut seen = (Vec::new(), Vec::new());
    let settled = wait_until(|| {
        seen = leaves_and_others(h);
        let mut names: Vec<&str> = seen.1.iter().map(|(_, name)| name.as_str()).collect();
        names.sort_unstable();
        seen.0.len() == leaves && names == others
    });
    assert!(settled, "監督行程底下的行程不對：{seen:?}");
    let got: Vec<i32> = seen.0.iter().map(|&pid| oom_score_adj(pid)).collect();
    assert_eq!(got, vec![leaf; leaves], "對話行程 {:?}", seen.0);
    for (pid, name) in &seen.1 {
        assert_eq!(oom_score_adj(*pid), baseline, "{name}（{pid}）被動到了");
    }
    assert_eq!(oom_score_adj(h.pid()), baseline, "監督行程本身被動到了");
}

#[test]
fn paired_leaves_raise_oom_score_adj_and_nothing_else_moves() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(Options {
        host: fake_host(&[]),
        write_roots: vec!["w"],
        log_dir: Some("w"),
        extra: vec!["--warm", "1"],
        ..paired()
    });
    let baseline = oom_score_adj(h.pid());
    assert!(baseline < LEAF_OOM_SCORE_ADJ, "{baseline}");
    let socket = h.up("a");
    let others = [
        "fake_front",
        "fake_host",
        "nexus-composition",
        "nexus-composition",
    ];
    assert_oom_score_adj(&h, 2, &others, LEAF_OOM_SCORE_ADJ, baseline);
    let old = leaf_behind(&socket);
    kill(old, libc::SIGKILL);
    assert_eq!(h.down_of("a"), DeathCause::Crash);
    assert_eq!(h.up("a"), socket);
    let refilled = leaf_behind(&socket);
    assert_ne!(refilled, old);
    assert_eq!(oom_score_adj(refilled), LEAF_OOM_SCORE_ADJ);
    assert_oom_score_adj(&h, 2, &others, LEAF_OOM_SCORE_ADJ, baseline);
}

#[test]
fn unpaired_conversations_raise_oom_score_adj_and_nothing_else_moves() {
    if !landlock_or_skip() {
        return;
    }
    let mut h = Harness::start(Options {
        host: fake_host(&[]),
        write_roots: vec!["w"],
        log_dir: Some("w"),
        extra: vec!["--warm", "1"],
        ..Options::default()
    });
    let baseline = oom_score_adj(h.pid());
    assert!(baseline < LEAF_OOM_SCORE_ADJ, "{baseline}");
    h.up("a");
    assert_oom_score_adj(
        &h,
        2,
        &["fake_front", "fake_host"],
        LEAF_OOM_SCORE_ADJ,
        baseline,
    );
}

#[test]
fn an_inherited_oom_score_adj_above_the_constant_is_not_lowered() {
    let mut h = Harness::start(Options {
        host: fake_host(&[]),
        oom_score_adj: Some(LEAF_OOM_SCORE_ADJ + 100),
        ..paired()
    });
    assert_eq!(oom_score_adj(h.pid()), LEAF_OOM_SCORE_ADJ + 100);
    let socket = h.up("a");
    assert_eq!(
        oom_score_adj(leaf_behind(&socket)),
        LEAF_OOM_SCORE_ADJ + 100
    );
    assert_oom_score_adj(
        &h,
        1,
        &["fake_front", "fake_host", "nexus-composition"],
        LEAF_OOM_SCORE_ADJ + 100,
        LEAF_OOM_SCORE_ADJ + 100,
    );
}

#[test]
fn an_unwritable_oom_score_adj_is_announced_once_and_conversations_still_start() {
    // 目錄讀得開、寫不開：只有不存在的路徑的話，探測開成唯讀也看不出來。
    let dir = temp_dir("nsup", "oom");
    for (path, errno) in [
        (dir.join("missing/oom_score_adj"), libc::ENOENT),
        (dir, libc::EISDIR),
    ] {
        let mut h = Harness::start(Options {
            env: vec![("NEXUS_SPAWNER_TEST_OOM_SCORE_ADJ_PATH", path)],
            ..Options::default()
        });
        let line = h.audit_line("conversation-oom-score-adj");
        assert!(line.contains(&format!("\"errno\":{errno}")), "{line}");
        let baseline = oom_score_adj(h.pid());
        h.up("a");
        h.up("b");
        assert_oom_score_adj(&h, 2, &["fake_front"], baseline, baseline);
        let announced = h
            .audit()
            .iter()
            .filter(|line| line.contains("conversation-oom-score-adj"))
            .count();
        assert_eq!(announced, 1, "{:?}", h.audit());
        let err = std::fs::read_to_string(h.dir.join("supervisor.err")).unwrap();
        assert_eq!(err.matches("oom_score_adj 寫不進去").count(), 1, "{err}");
    }
}

/// 一個行程：pid 加起動時間，pid 被重用時分得出來。
type ProcessId = (i32, u64);

/// 一台監督行程此刻佔著的東西，全部從外面讀。只看這條測試自己起的那一台，同時跑的別條測試不影響。
struct Footprint {
    /// 監督行程的所有子孫（含還沒收的殭屍）與各自的命令列。
    processes: BTreeMap<ProcessId, String>,
    /// 監督行程的 fd 指到哪、各有幾個。
    fds: BTreeMap<String, usize>,
    /// 宿主開著幾個不同的 socket：一條連線佔兩個 fd，是同一個 socket。
    host_sockets: usize,
    /// 執行目錄下的檔名，不含假葉子的紀錄與測試放的 `.go`。
    files: BTreeSet<String>,
}

impl Footprint {
    fn of(h: &Harness) -> Footprint {
        let mut fds = BTreeMap::new();
        for target in fd_targets(h.pid()) {
            *fds.entry(target).or_default() += 1;
        }
        Footprint {
            processes: descendants(Path::new("/proc"), h.pid()),
            fds,
            host_sockets: host_sockets(h),
            files: run_files(h),
        }
    }

    fn has_process(&self, pid: u32) -> bool {
        self.processes.keys().any(|(seen, _)| *seen == pid as i32)
    }
}

/// `proc`（平常是 `/proc`）裡 `root` 的子孫與各自的命令列。
fn descendants(proc: &Path, root: u32) -> BTreeMap<ProcessId, String> {
    let processes = processes(proc);
    let mut found = BTreeMap::new();
    let mut pending = vec![root];
    while let Some(parent) = pending.pop() {
        for process in processes.iter().filter(|p| p.parent == parent) {
            let id = (process.pid as i32, process.start);
            found.insert(id, command_line(process.pid));
            pending.push(process.pid);
        }
    }
    found
}

fn command_line(pid: u32) -> String {
    let raw = proc_file(pid, "cmdline");
    if raw.is_empty() {
        return "（沒有命令列）".to_string();
    }
    String::from_utf8_lossy(&raw)
        .trim_end_matches('\0')
        .replace('\0', " ")
}

/// 這個行程的每個 fd 指到哪。列的當下剛關掉的略過。
fn fd_targets(pid: u32) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(format!("/proc/{pid}/fd")) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| std::fs::read_link(entry.path()).ok())
        .map(|target| target.to_string_lossy().into_owned())
        .collect()
}

fn host_sockets(h: &Harness) -> usize {
    let sockets: BTreeSet<String> = running_host(h)
        .map(fd_targets)
        .unwrap_or_default()
        .into_iter()
        .filter(|target| target.starts_with("socket:["))
        .collect();
    sockets.len()
}

fn run_files(h: &Harness) -> BTreeSet<String> {
    std::fs::read_dir(h.dir.join("run"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| !name.ends_with(".log") && !name.contains(".go"))
        .collect()
}

/// 監督行程與 `pid` 兩邊都握著的 pipe。拿兩邊的交集：假葉子把自己的 fd 0 換成別的 pipe，只看它的 0、1、2 對不到控制通道。
fn pipes_shared_with(h: &Harness, pid: u32) -> BTreeSet<String> {
    let supervisor: BTreeSet<String> = fd_targets(h.pid()).into_iter().collect();
    fd_targets(pid)
        .into_iter()
        .filter(|target| target.starts_with("pipe:[") && supervisor.contains(target))
        .collect()
}

fn file_name(path: &Path) -> String {
    path.file_name().unwrap().to_string_lossy().into_owned()
}

/// 對話 `b` 全程開著，對話 `a` 結束之後要收乾淨。
struct Residue {
    h: Harness,
    /// `a` 起來之前，只有 `b` 的時候。
    baseline: Footprint,
    b: PathBuf,
    b_leaf: u32,
    thread: String,
    leaf: u32,
    composition: u32,
    grandchild: u32,
    leaf_pipes: BTreeSet<String>,
    /// `c<n>.sock`、`c<n>.p.sock`。
    composition_files: [String; 2],
    /// `c<n>.l.sock`、`t<n>`。
    leaf_files: [String; 2],
    /// `a` 還在的時候所有的子孫。
    alive: BTreeMap<ProcessId, String>,
}

impl Residue {
    /// 起 `b`、拍基線、起 `a`，並確認 `a` 的行程、pipe、socket 檔與暫存目錄真的都在。
    /// `actions` 接在 `a` 的名字後面。`confined`：葉子在 Landlock 規則底下跑，並確認規則真的擋著 `a` 的葉子。
    #[track_caller]
    fn start(extra: Vec<&'static str>, open: OpenMode, actions: &str, confined: bool) -> Residue {
        let write_root = confined.then_some("w");
        let mut h = Harness::start(Options {
            host: real_host(),
            extra,
            write_roots: write_root.into_iter().collect(),
            log_dir: write_root,
            ..paired()
        });
        let run = h.dir.join("run");
        assert!(wait_until(|| run.join("host.sock").exists()), "宿主沒起來");
        let host_alone = host_sockets(&h);
        assert!(host_alone > 0, "讀不到宿主的 socket");
        let b = h.up("b");
        wait_host_sockets(&h, host_alone + 1);
        let baseline = Footprint::of(&h);
        assert_eq!(baseline.host_sockets, host_alone + 1);

        // 在規則底下的葉子寫不進執行目錄，紀錄放在寫根。
        let logs = h.dir.join(write_root.unwrap_or("run"));
        let outside = h.dir.join("outside");
        let probe = if confined {
            format!(",write:{}", outside.display())
        } else {
            String::new()
        };
        let thread = format!("a,grandchild,tmpdir{probe}{actions}");
        h.ensure_open(&thread, open);
        let up = h.up_of(&thread);
        wait_host_sockets(&h, host_alone + 2);
        let a_socket = leaf_socket(&up);
        let a_log = logs.join(file_name(&a_socket));
        let leaf = last_leaf_pid(&a_log);
        let composition = composition_pid(&h, &up);
        let grandchild = logged_pid(&a_log, "grandchild") as u32;
        let tmpdir = PathBuf::from(logged_outcome(&logs, &a_socket, "tmpdir "));
        assert_eq!(
            logged_outcome(
                &logs,
                &a_socket,
                &format!("write {}/probe ", tmpdir.display())
            ),
            "ok"
        );
        assert_eq!(tmpdir.parent().unwrap(), run);
        if confined {
            let prefix = format!("write {} ", outside.display());
            assert_eq!(logged_outcome(&logs, &a_socket, &prefix), EACCES);
        }

        let present = Footprint::of(&h);
        for (role, pid) in [
            ("葉子", leaf),
            ("組合行程", composition),
            ("孫行程", grandchild),
        ] {
            assert!(present.has_process(pid), "{role} {pid} 不在子孫裡");
        }
        let leaf_pipes = pipes_shared_with(&h, leaf);
        let composition_pipes = pipes_shared_with(&h, composition);
        assert_eq!(leaf_pipes.len(), 3, "葉子的 pipe：{leaf_pipes:?}");
        assert_eq!(
            composition_pipes.len(),
            2,
            "組合行程的 pipe：{composition_pipes:?}"
        );
        for pipe in leaf_pipes.iter().chain(&composition_pipes) {
            assert!(!baseline.fds.contains_key(pipe), "{pipe} 起 a 之前就在");
        }
        let composition_files = [
            file_name(&up),
            file_name(&a_socket).replace(".l.sock", ".p.sock"),
        ];
        let leaf_files = [file_name(&a_socket), file_name(&tmpdir)];
        for name in composition_files.iter().chain(&leaf_files) {
            assert!(
                present.files.contains(name) && !baseline.files.contains(name),
                "{name} 不是 a 起來才有的：{:?}",
                present.files
            );
        }
        Residue {
            b_leaf: last_leaf_pid(&logs.join(file_name(&leaf_socket(&b)))),
            h,
            baseline,
            b,
            thread,
            leaf,
            composition,
            grandchild,
            leaf_pipes,
            composition_files,
            leaf_files,
            alive: present.processes,
        }
    }

    /// 放行 `a` 的 `wait-go`。
    fn go(&self) {
        let go = format!("{}.go", self.leaf_files[0]);
        std::fs::write(self.h.dir.join("run").join(go), b"").unwrap();
    }

    /// `a` 還在的時候記下的行程裡，不在 `expected` 而現在還活著的。離開了監督行程底下的也看得到。
    fn survivors(&self, expected: &BTreeMap<ProcessId, String>) -> Vec<String> {
        self.alive
            .iter()
            .filter(|(id, _)| !expected.contains_key(id))
            .filter(|((pid, start), _)| {
                !gone(*pid)
                    && sweep::read_member(*pid)
                        .unwrap()
                        .is_some_and(|member| member.start == *start)
            })
            .map(|((pid, _), command)| format!("行程還活著：{pid} {command}"))
            .collect()
    }

    /// 現在跟基線差在哪；空的就是收乾淨了。
    /// 監督行程的 fd 只看有沒有變多：基線可能剛好拍到它短暫多開的那一個。
    fn differences(&self) -> Vec<String> {
        let now = Footprint::of(&self.h);
        let base = &self.baseline;
        let mut found = self.survivors(&base.processes);
        for (id, command) in &now.processes {
            if !base.processes.contains_key(id) {
                found.push(format!("多了行程：{} {command}", id.0));
            }
        }
        for (id, command) in &base.processes {
            if !now.processes.contains_key(id) {
                found.push(format!("少了行程：{} {command}", id.0));
            }
        }
        for (target, count) in &now.fds {
            let before = base.fds.get(target).copied().unwrap_or(0);
            if *count > before {
                found.push(format!("監督行程多了 fd：{target}（{before} → {count}）"));
            }
        }
        if now.host_sockets != base.host_sockets {
            found.push(format!(
                "宿主的 socket：{} → {}",
                base.host_sockets, now.host_sockets
            ));
        }
        for name in now.files.difference(&base.files) {
            found.push(format!("多了檔案：{name}"));
        }
        for name in base.files.difference(&now.files) {
            found.push(format!("少了檔案：{name}"));
        }
        found
    }

    /// 行程被收屍之後監督行程還有事要做，那時才漏的東西第一次比可能還看不到。監督行程只有一條執行緒：
    /// 都收屍了再要一次 `b`，它回了就是那些事都做完了，這時再比一次。
    #[track_caller]
    fn assert_back_to_baseline(&mut self) {
        wait_for_nothing(|| self.differences());
        assert_eq!(self.h.up("b"), self.b);
        wait_for_nothing(|| self.differences());
        assert_eq!(leaf_behind(&self.b), self.b_leaf, "b 換了葉子");
    }
}

/// 等到 `left` 回空的；等不到就列出還剩什麼。
#[track_caller]
fn wait_for_nothing(mut left: impl FnMut() -> Vec<String>) {
    let mut last = Vec::new();
    let settled = wait_until(|| {
        last = left();
        last.is_empty()
    });
    assert!(settled, "沒收乾淨：\n{}", last.join("\n"));
}

#[track_caller]
fn wait_host_sockets(h: &Harness, wanted: usize) {
    assert!(
        wait_until(|| host_sockets(h) == wanted),
        "宿主的 socket 要 {wanted} 個，有 {} 個",
        host_sockets(h)
    );
}

#[test]
fn nothing_is_left_after_a_released_conversation() {
    // 出貨時葉子在寫根底下跑，每起一個就開一個規則的 fd。核心沒有 Landlock 時照樣測其餘的。
    let confined = landlock_or_skip();
    let mut r = Residue::start(vec![], OpenMode::ReadOnly, ",wait-go,idle:0", confined);
    r.go();
    r.h.release(&r.thread);
    assert_eq!(r.h.down_of(&r.thread), DeathCause::Evicted);
    r.assert_back_to_baseline();
}

#[test]
fn nothing_is_left_after_an_idle_conversation_is_evicted() {
    let mut r = Residue::start(
        vec!["--idle-ms", "300"],
        OpenMode::Run,
        ",wait-go,idle:0",
        false,
    );
    r.go();
    assert_eq!(r.h.down_of(&r.thread), DeathCause::Evicted);
    r.assert_back_to_baseline();
}

/// 沒設 `--idle-ms`，組合行程留著等補葉子：葉子的東西要在它還在的時候就收掉。
/// 收組合行程時會再刪一次葉子的 socket，等它也收了才看，就看不出葉子那一次沒刪。
#[test]
fn a_killed_leaf_leaves_only_its_composition() {
    let mut r = Residue::start(vec![], OpenMode::Run, "", false);
    kill(r.leaf, libc::SIGKILL);
    assert_eq!(r.h.down_of(&r.thread), DeathCause::Crash);
    wait_for_nothing(|| {
        let now = Footprint::of(&r.h);
        let mut left = Vec::new();
        for (role, pid) in [("葉子", r.leaf), ("孫行程", r.grandchild)] {
            if now.has_process(pid) || !gone(pid as i32) {
                left.push(format!("{role} {pid} 還在：{}", command_line(pid)));
            }
        }
        for pipe in r.leaf_pipes.iter().filter(|p| now.fds.contains_key(*p)) {
            left.push(format!("監督行程還握著葉子的 {pipe}"));
        }
        for name in r.leaf_files.iter().filter(|n| now.files.contains(*n)) {
            left.push(format!("檔案還在：{name}"));
        }
        left
    });
    let now = Footprint::of(&r.h);
    assert!(now.has_process(r.composition) && !gone(r.composition as i32));
    for name in &r.composition_files {
        assert!(now.files.contains(name), "{name} 不見了：{:?}", now.files);
    }
    assert_eq!(now.host_sockets, r.baseline.host_sockets + 1);
    // 正要被收的組合行程這一刻也還活著，所以再要一次：補上的葉子要接到原來那一個。
    let up = r.h.dir.join("run").join(&r.composition_files[0]);
    assert_eq!(r.h.up(&r.thread), up);
    assert_eq!(composition_pid(&r.h, &up), r.composition);
    assert_ne!(leaf_behind(&up), r.leaf);
    assert_eq!(leaf_behind(&r.b), r.b_leaf, "b 換了葉子");
}

#[test]
fn nothing_is_left_after_a_leafless_composition_is_collected() {
    let mut r = Residue::start(vec!["--idle-ms", "300"], OpenMode::Run, "", false);
    kill(r.leaf, libc::SIGKILL);
    assert_eq!(r.h.down_of(&r.thread), DeathCause::Crash);
    r.assert_back_to_baseline();
}

#[test]
fn nothing_is_left_after_a_killed_composition() {
    let mut r = Residue::start(vec![], OpenMode::Run, "", false);
    kill(r.composition, libc::SIGKILL);
    assert_eq!(r.h.down_of(&r.thread), DeathCause::Crash);
    r.assert_back_to_baseline();
}

#[test]
fn nothing_is_left_after_shutdown() {
    let mut r = Residue::start(vec![], OpenMode::Run, "", false);
    assert!(run_files(&r.h).contains("host.sock"));
    shut_down(&mut r.h);
    wait_for_nothing(|| {
        let mut left = r.survivors(&BTreeMap::new());
        left.extend(
            run_files(&r.h)
                .iter()
                .map(|name| format!("檔案還在：{name}")),
        );
        left
    });
}
