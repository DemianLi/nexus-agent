//! 組合行程的執行檔（[`nexus_host::composition`]）：測試行程自己當監督行程（子行程的 stdin／stdout）、當葉子（連橋，
//! 所以 `leaf{pid}` 給的是測試行程的 pid；另外 listen 資料 socket）、當前台（連 `--socket`）。
//!
//! 「沒有發生」不靠等一段時間來證：用同一條通道上排在後面、一定會發生的事當見證（之後的回報、行程結束、一次來回）。
//! 用到牆鐘的只有兩種，各自寫在用的地方：[`GUARD`]（只在壞掉時讓測試紅，正常不會等到）、與只影響「抓不抓得到錯」的等待。

#![cfg_attr(not(target_os = "linux"), allow(dead_code, unused_imports))]

#[path = "common/composition_rig.rs"]
#[allow(dead_code)]
mod rig;

use nexus_host::composition::forward::MAX_LINKS;
use nexus_host::composition::{EXIT_ATTACH, EXIT_PROTOCOL, HEARTBEAT};
use nexus_host::host_protocol::{CallError, ErrorCode};
use nexus_host::json::Value;
use nexus_host::pair_protocol::{CallRef, PairMessage, Side, METHOD_ATTACH};
use nexus_sandbox_spawner::protocol::frame;
use nexus_sandbox_spawner::supervisor_protocol::{
    Answer, Answered, Choice, ConversationCommand, ConversationReport, Receipt, UnknownOutcome,
    PROTOCOL_VERSION,
};
use nexus_sandbox_spawner::sys::pollfd;
use rig::{me, Leaf, Rig, GUARD};
use std::io::{ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

const NONE: [ConversationReport; 0] = [];

impl Rig {
    /// 起組合行程，什麼都還沒送。
    fn start(tag: &str) -> Rig {
        Rig::start_at(tag, "front.sock")
    }

    /// 同 [`Rig::start`]，`--socket` 給的是暫存目錄底下的 `front`。
    fn start_at(tag: &str, front: &str) -> Rig {
        Rig::spawn(tag, front, false, false)
    }

    fn spawn(tag: &str, front: &str, session_log: bool, ledger: bool) -> Rig {
        Rig::launch("ncomp", tag, front, |dir, command| {
            if session_log {
                let stderr = std::fs::File::create(dir.join("stderr.log")).unwrap();
                command
                    .arg("--session-log-root")
                    .arg(dir.join("logs"))
                    .stderr(stderr);
            }
            if ledger {
                command.arg("--approval-ledger");
            }
        })
    }

    /// 兩邊的 `hello` 都過了。
    fn greeted(tag: &str) -> Rig {
        let mut rig = Rig::start(tag);
        rig.command(&hello());
        match rig.next() {
            ConversationReport::Hello { .. } => rig,
            other => panic!("第一則回報不是 hello：{other:?}"),
        }
    }

    /// 葉子連上橋、登記了，`ready` 也收到了。
    fn ready(tag: &str) -> (Rig, Leaf) {
        let mut rig = Rig::greeted(tag);
        rig.command(&ConversationCommand::Leaf { pid: me() });
        let mut leaf = Leaf::join(&rig);
        leaf.register();
        assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
        (rig, leaf)
    }

    /// 再加上綁好 `thread-1`。
    fn bound(tag: &str) -> (Rig, Leaf) {
        let (mut rig, mut leaf) = Rig::ready(tag);
        rig.command(&bind("thread-1"));
        leaf.answer_attach("thread-1", Ok(Value::Null));
        assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
        (rig, leaf)
    }

    /// 現在已經到的回報，不等。
    fn arrived(&mut self) -> Vec<ConversationReport> {
        self.reports.try_iter().collect()
    }

    /// 到 stdout 關掉為止剩下的回報。
    fn rest(&mut self) -> Vec<ConversationReport> {
        let mut rest = Vec::new();
        loop {
            match self.reports.recv_timeout(GUARD) {
                Ok(report) => rest.push(report),
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return rest,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    panic!("組合行程的 stdout 一直不關")
                }
            }
        }
    }

    fn front(&self) -> UnixStream {
        let stream = UnixStream::connect(self.dir.join("front.sock")).unwrap();
        stream.set_read_timeout(Some(GUARD)).unwrap();
        stream.set_write_timeout(Some(GUARD)).unwrap();
        stream
    }

    /// 葉子那一端收下一條轉送過來的連線。
    fn accept(&self) -> UnixStream {
        let listener = self.leaf_listener.as_ref().unwrap();
        listener.set_nonblocking(true).unwrap();
        let until = Instant::now() + GUARD;
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    stream.set_read_timeout(Some(GUARD)).unwrap();
                    stream.set_write_timeout(Some(GUARD)).unwrap();
                    return stream;
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => {
                    assert!(Instant::now() < until, "轉送的連線一直沒到葉子");
                    std::thread::sleep(Duration::from_millis(2));
                }
                Err(err) => panic!("accept 失敗：{err}"),
            }
        }
    }

    /// 前台連一條、葉子收下它。
    fn link(&self) -> (UnixStream, UnixStream) {
        let front = self.front();
        (front, self.accept())
    }

    /// 這一刻有沒有還沒收的轉送連線。
    fn nothing_to_accept(&self) -> bool {
        let listener = self.leaf_listener.as_ref().unwrap();
        listener.set_nonblocking(true).unwrap();
        matches!(listener.accept(), Err(err) if err.kind() == ErrorKind::WouldBlock)
    }

    /// 子行程的 `VmHWM`，直接寫到 fd 2（不被測試框架收走）。只當參考，不下斷言。
    fn print_peak_rss(&self, when: &str) {
        let status = std::fs::read_to_string(format!("/proc/{}/status", self.child.id()));
        let peak = status
            .as_deref()
            .ok()
            .and_then(|text| text.lines().find(|line| line.starts_with("VmHWM:")))
            .unwrap_or("VmHWM: 讀不到");
        let line = format!("nexus-composition {when}：{peak}\n");
        // SAFETY: 指標與長度出自同一個 `line`，`write` 只讀它。
        unsafe { libc::write(2, line.as_ptr().cast(), line.len()) };
    }
}

impl Leaf {
    fn join(rig: &Rig) -> Leaf {
        Leaf::join_with(rig, rig::Accept::SameVersionOrRetryLater)
    }

    fn register(&mut self) {
        self.send(&PairMessage::Register {
            tools: vec!["tool".into()],
            hooks: Vec::new(),
        });
    }

    /// 下一框要是這條 thread 的 `attach`，回它的識別。
    fn attach_call(&mut self, thread: &str) -> CallRef {
        match self.read() {
            Some(PairMessage::Call {
                call,
                parent: None,
                method,
                payload,
            }) => {
                assert_eq!(method, METHOD_ATTACH);
                assert_eq!(payload, serde_json::json!({ "threadId": thread }));
                call
            }
            other => panic!("要的是 attach，讀到 {other:?}"),
        }
    }

    /// 等組合行程把這條連線上先前送的都處理完：送一個它沒有的 method，橋照順序處理，讀到這一則的錯誤就表示前面的都處理過了。
    fn settle(&mut self) {
        let call = CallRef {
            side: Side::Leaf,
            id: 1,
        };
        self.send(&PairMessage::Call {
            call,
            parent: None,
            method: "settle".into(),
            payload: Value::Null,
        });
        match self.read() {
            Some(PairMessage::Result {
                call: answered,
                outcome: Err(err),
            }) if answered == call => assert_eq!(err.code, ErrorCode::UnknownMethod),
            other => panic!("要的是 settle 的錯誤，讀到 {other:?}"),
        }
    }

    /// 葉子自己斷線，等到組合行程處理完才回來：關掉寫的方向，組合行程讀到 EOF 就收掉這條連線，這一端讀到 EOF 就是見證。
    /// 少了這一步，下一個葉子（測試裡是同一個 pid）可能在橋還認為這一條在的時候連上，被當成同一個葉子連了兩次而拒絕。
    fn die(mut self) {
        self.stream.shutdown(Shutdown::Write).unwrap();
        assert_eq!(self.read(), None);
    }

    fn answer_attach(&mut self, thread: &str, outcome: Result<Value, CallError>) {
        let call = self.attach_call(thread);
        self.send(&PairMessage::Result { call, outcome });
    }
}

fn hello() -> ConversationCommand {
    ConversationCommand::Hello {
        version: PROTOCOL_VERSION,
        token: b"token".to_vec(),
        model_requests: 0,
    }
}

fn bind(thread: &str) -> ConversationCommand {
    ConversationCommand::Bind {
        thread_id: thread.as_bytes().to_vec(),
    }
}

fn bound(thread: &str) -> ConversationReport {
    ConversationReport::Bound {
        thread_id: thread.as_bytes().to_vec(),
    }
}

fn count(reports: &[ConversationReport], wanted: &ConversationReport) -> usize {
    reports.iter().filter(|report| *report == wanted).count()
}

/// 有規律、不是全零的位元組。
fn pattern(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i % 251) as u8).collect()
}

/// 在另一條執行緒把 `bytes` 寫完，之後照 `then` 關。
fn write_in_background(
    mut stream: UnixStream,
    bytes: Vec<u8>,
    then: Option<Shutdown>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        stream.write_all(&bytes).unwrap();
        if let Some(how) = then {
            stream.shutdown(how).unwrap();
        }
    })
}

fn read_exactly(stream: &mut UnixStream, len: usize) -> Vec<u8> {
    let mut bytes = vec![0; len];
    stream.read_exact(&mut bytes).unwrap();
    bytes
}

fn read_to_end(stream: &mut UnixStream) -> Vec<u8> {
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).unwrap();
    bytes
}

#[test]
fn the_first_frame_is_a_hello_that_does_not_claim_the_loop() {
    let mut rig = Rig::start("hello");
    assert_eq!(
        rig.next(),
        ConversationReport::Hello {
            version: PROTOCOL_VERSION,
            runs_loop: false
        }
    );
}

#[test]
fn another_supervisor_version_exits_with_a_protocol_error() {
    let mut rig = Rig::start("version");
    rig.command(&ConversationCommand::Hello {
        version: PROTOCOL_VERSION + 1,
        token: Vec::new(),
        model_requests: 0,
    });
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
    assert_eq!(count(&rig.rest(), &ConversationReport::Ready), 0);
}

#[test]
fn a_first_frame_other_than_hello_exits_with_a_protocol_error() {
    let mut rig = Rig::start("first");
    rig.command(&ConversationCommand::Leaf { pid: me() });
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
}

#[test]
fn a_frame_that_does_not_decode_exits_with_a_protocol_error() {
    let mut rig = Rig::greeted("garbage");
    rig.write(&frame(b"?"));
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
}

/// 綁不了 socket 就不送 `hello`：監督行程讀到 `hello` 時兩個 socket 一定都在聽。前台的綁不了時，已經綁好的橋不留在磁碟上。
#[test]
fn a_socket_that_cannot_be_bound_exits_1_without_a_hello() {
    let mut rig = Rig::start_at("unbound", "no-such-dir/front.sock");
    assert_eq!(rig.exit(), Some(1));
    assert_eq!(rig.rest(), NONE);
    assert!(!rig.dir.join("pair.sock").exists());
}

/// 開檔上限 4：0、1、2 之外只開得了一個，接手 stdin、stdout 要兩個。
#[cfg(target_os = "linux")]
#[test]
fn a_control_channel_that_cannot_be_duplicated_exits_1_without_a_hello() {
    let dir = std::env::temp_dir();
    let out = std::process::Command::new("sh")
        .args(["-c", "ulimit -n 4; exec \"$0\" \"$@\""])
        .arg(env!("CARGO_BIN_EXE_nexus-composition"))
        .arg("--socket")
        .arg(dir.join("dup-f"))
        .arg("--pair-socket")
        .arg(dir.join("dup-p"))
        .arg("--leaf-socket")
        .arg(dir.join("dup-l"))
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
}

/// `ready` 之前的 `bind` 是協定錯誤，所以拿它當見證：行程因它結束，就證明到那一刻為止沒送過 `ready`。
#[test]
fn there_is_no_ready_while_no_leaf_pid_came() {
    let mut rig = Rig::greeted("nopid");
    rig.command(&bind("thread-1"));
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
    assert_eq!(count(&rig.rest(), &ConversationReport::Ready), 0);
}

/// 同上：葉子讀到橋的 `hello` 表示已經驗過，這時還沒 `register`。
#[test]
fn there_is_no_ready_while_the_leaf_has_not_registered() {
    let mut rig = Rig::greeted("noreg");
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let _leaf = Leaf::join(&rig);
    rig.command(&bind("thread-1"));
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
    assert_eq!(count(&rig.rest(), &ConversationReport::Ready), 0);
}

#[test]
fn ready_comes_once_for_a_leaf_however_often_it_registers() {
    let (mut rig, mut leaf) = Rig::ready("ready");
    leaf.register();
    rig.command(&bind("thread-1"));
    leaf.answer_attach("thread-1", Ok(Value::Null));
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
    drop(rig.stdin.take());
    assert_eq!(rig.exit(), Some(0));
    assert_eq!(count(&rig.rest(), &ConversationReport::Ready), 0);
}

/// 葉子拿到 `attach` 之後先等一次心跳才回：`bound` 若不等葉子，會排在這次心跳前面。
#[test]
fn bound_waits_for_the_leaf_to_answer_attach() {
    let (mut rig, mut leaf) = Rig::ready("bound");
    rig.command(&bind("thread-1"));
    let call = leaf.attach_call("thread-1");
    assert_eq!(rig.next(), ConversationReport::Heartbeat);
    leaf.send(&PairMessage::Result {
        call,
        outcome: Ok(Value::Null),
    });
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
}

/// 葉子回 `attach` 錯：不送 `bound`，以 4 結束。監督行程不會再送 `bind`，留著只會讓這一對停在等 `bound`。
#[test]
fn a_refused_attach_sends_no_bound_and_exits_4() {
    let (mut rig, mut leaf) = Rig::ready("attach-error");
    rig.command(&bind("thread-1"));
    leaf.answer_attach(
        "thread-1",
        Err(CallError {
            code: ErrorCode::ServiceError,
            message: "綁不了".into(),
        }),
    );
    assert_eq!(rig.exit(), Some(EXIT_ATTACH));
    assert_eq!(count(&rig.rest(), &bound("thread-1")), 0);
    assert!(!rig.dir.join("front.sock").exists());
    assert!(!rig.dir.join("pair.sock").exists());
}

/// 等 3 個心跳間隔再看：正確的程式在 `bind` 之前永遠不送心跳，等多久都不會紅；這段等待只決定「從起動就送心跳」這種錯抓不抓得到
/// （間隔 1 秒，留 3 倍）。
#[test]
fn heartbeats_start_at_bind_and_keep_coming() {
    let (mut rig, mut leaf) = Rig::ready("heartbeat");
    std::thread::sleep(HEARTBEAT * 3);
    assert_eq!(rig.arrived(), NONE);
    rig.command(&bind("thread-1"));
    leaf.answer_attach("thread-1", Ok(Value::Null));
    let mut heartbeats = 0;
    while heartbeats < 3 {
        if rig.next() == ConversationReport::Heartbeat {
            heartbeats += 1;
        }
    }
}

#[test]
fn drain_is_ignored() {
    let (mut rig, mut leaf) = Rig::ready("drain");
    rig.command(&ConversationCommand::Drain);
    rig.command(&bind("thread-1"));
    leaf.answer_attach("thread-1", Ok(Value::Null));
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
}

#[test]
fn a_second_bind_for_the_same_leaf_exits_with_a_protocol_error() {
    let (mut rig, mut leaf) = Rig::bound("rebind");
    // `attach` 的結果確定處理完了：下面的結束碼才是「已經綁了」那一條，不是「`attach` 還沒回」那一條。
    leaf.settle();
    rig.command(&bind("thread-1"));
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
}

#[test]
fn a_bind_while_attach_is_unanswered_exits_with_a_protocol_error() {
    let (mut rig, mut leaf) = Rig::ready("bind-twice");
    rig.command(&bind("thread-1"));
    leaf.attach_call("thread-1");
    rig.command(&bind("thread-1"));
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
}

/// 新的 `leaf{pid}` 讓舊葉子的連線被關（舊葉子讀到 EOF 就是見證）；`bind` 比新葉子早到，留著等它 `register`。
#[test]
fn a_bind_ahead_of_the_replacement_leaf_waits_for_it_to_register() {
    let (mut rig, mut old) = Rig::bound("swap-held");
    rig.command(&ConversationCommand::Leaf { pid: me() });
    assert_eq!(old.read(), None);
    rig.command(&bind("thread-1"));
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    leaf.answer_attach("thread-1", Ok(Value::Null));
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
    drop(rig.stdin.take());
    assert_eq!(rig.exit(), Some(0));
    assert_eq!(count(&rig.rest(), &ConversationReport::Ready), 0);
}

/// 換上來的葉子 `register` 之後再送一次 `ready`（監督行程靠它決定什麼時候送 `bind`）。同一個葉子再 `register` 不再送。
#[test]
fn a_replacement_leaf_gets_its_own_ready() {
    let (mut rig, old) = Rig::bound("swap-ready");
    old.die();
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    leaf.register();
    rig.command(&bind("thread-1"));
    leaf.answer_attach("thread-1", Ok(Value::Null));
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
}

/// 葉子自己斷線（沒有新的 `leaf{pid}`）：組合行程照活，之後的 `leaf{pid}`、新葉子、`bind` 照常。
#[test]
fn the_composition_survives_its_leaf_and_takes_the_next_one() {
    let (mut rig, old) = Rig::bound("swap-died");
    old.die();
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    rig.command(&bind("thread-1"));
    leaf.answer_attach("thread-1", Ok(Value::Null));
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
    let (mut front, mut behind) = rig.link();
    front.write_all(b"again").unwrap();
    assert_eq!(read_exactly(&mut behind, 5), b"again");
}

#[test]
fn a_second_bind_while_one_is_held_exits_with_a_protocol_error() {
    let (mut rig, mut old) = Rig::bound("held-twice");
    rig.command(&ConversationCommand::Leaf { pid: me() });
    assert_eq!(old.read(), None);
    rig.command(&bind("thread-1"));
    rig.command(&bind("thread-1"));
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
}

#[test]
fn a_bind_whose_thread_is_not_utf8_exits_with_a_protocol_error() {
    let (mut rig, _leaf) = Rig::ready("not-utf8");
    rig.command(&ConversationCommand::Bind {
        thread_id: vec![0xff],
    });
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
}

/// 葉子拿到 `attach` 還沒回就斷線：不送 `bound`、行程照活，下一個葉子來了再 `bind` 照常。
#[test]
fn a_leaf_that_dies_before_answering_attach_gets_no_bound() {
    let (mut rig, mut old) = Rig::ready("attach-dropped");
    rig.command(&bind("thread-1"));
    old.attach_call("thread-1");
    old.die();
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    rig.command(&bind("thread-1"));
    leaf.answer_attach("thread-1", Ok(Value::Null));
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
    drop(rig.stdin.take());
    assert_eq!(count(&rig.rest(), &bound("thread-1")), 0);
}

#[test]
fn a_bind_for_another_thread_after_the_leaf_changed_exits_with_a_protocol_error() {
    let (mut rig, mut old) = Rig::bound("swap-thread");
    rig.command(&ConversationCommand::Leaf { pid: me() });
    assert_eq!(old.read(), None);
    rig.command(&bind("thread-2"));
    assert_eq!(rig.exit(), Some(EXIT_PROTOCOL));
}

#[test]
fn stdin_eof_exits_0_and_removes_both_sockets() {
    let (mut rig, _leaf) = Rig::ready("eof");
    drop(rig.stdin.take());
    assert_eq!(rig.exit(), Some(0));
    assert!(!rig.dir.join("front.sock").exists());
    assert!(!rig.dir.join("pair.sock").exists());
}

#[test]
fn sigterm_exits_0() {
    let (mut rig, _leaf) = Rig::ready("sigterm");
    // SAFETY: `kill` 只收整數。`rig.child` 是這條測試自己起的，還沒收屍，pid 不會被重用。
    unsafe { libc::kill(rig.child.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(rig.exit(), Some(0));
}

/// 接好的控制通道（0、1）與 stderr 以外，開著的 fd 都是 close-on-exec；管線（叫醒 SIGTERM 的那一條在內）另外都是非阻塞。
#[cfg(target_os = "linux")]
#[test]
fn every_fd_it_opens_is_close_on_exec_and_its_pipes_do_not_block() {
    let (rig, _leaf) = Rig::ready("fds");
    let (_front, _behind) = rig.link();
    let proc = PathBuf::from(format!("/proc/{}", rig.child.id()));
    let mut pipes = 0;
    let mut sockets = 0;
    for entry in std::fs::read_dir(proc.join("fd")).unwrap() {
        let name = entry.unwrap().file_name();
        let fd: u32 = name.to_str().unwrap().parse().unwrap();
        if fd <= 2 {
            continue;
        }
        let target = std::fs::read_link(proc.join("fd").join(&name)).unwrap();
        let target = target.to_str().unwrap();
        let info = std::fs::read_to_string(proc.join("fdinfo").join(&name)).unwrap();
        let flags = info
            .lines()
            .find_map(|line| line.strip_prefix("flags:"))
            .unwrap();
        let flags = libc::c_int::from_str_radix(flags.trim(), 8).unwrap();
        assert!(flags & libc::O_CLOEXEC != 0, "fd {fd}（{target}）會被繼承");
        if target.starts_with("pipe:") {
            pipes += 1;
            assert!(flags & libc::O_NONBLOCK != 0, "fd {fd}（{target}）會擋");
        } else if target.starts_with("socket:") {
            sockets += 1;
            assert!(flags & libc::O_NONBLOCK != 0, "fd {fd}（{target}）會擋");
        }
    }
    assert!(pipes >= 2, "看不到叫醒 SIGTERM 的那條管線");
    // 前台、橋的 listener，葉子的橋，轉送的兩端。
    assert!(sockets >= 5, "只看到 {sockets} 個 socket");
}

#[test]
fn bytes_cross_unchanged_in_both_directions() {
    let (rig, _leaf) = Rig::ready("bytes");
    rig.print_peak_rss("ready 之後");
    let (mut front, mut behind) = rig.link();
    front.write_all(b"GET / HTTP/1.1\r\n\r\n").unwrap();
    assert_eq!(read_exactly(&mut behind, 18), b"GET / HTTP/1.1\r\n\r\n");
    behind.write_all(b"HTTP/1.1 200 OK\r\n\r\n").unwrap();
    assert_eq!(read_exactly(&mut front, 19), b"HTTP/1.1 200 OK\r\n\r\n");

    let big = pattern(64 * 1024 * 1024);
    let writer = write_in_background(front.try_clone().unwrap(), big.clone(), None);
    assert!(
        read_exactly(&mut behind, big.len()) == big,
        "前台 → 葉子的內容變了"
    );
    writer.join().unwrap();
    let writer = write_in_background(behind.try_clone().unwrap(), big.clone(), None);
    assert!(
        read_exactly(&mut front, big.len()) == big,
        "葉子 → 前台的內容變了"
    );
    writer.join().unwrap();
    rig.print_peak_rss("兩個方向各轉送 64 MiB 之後");
}

/// 葉子不讀時，前台最多寫得進去：自己 socket 的緩衝＋組合行程留的一份＋往葉子那條 socket 的緩衝，預設值下不到 1 MiB。
/// 門檻取 16 MiB（留給調大過 socket 緩衝的機器），拿掉背壓的話 64 MiB 會全部寫進去。
/// 「寫不進去了」用 2 秒內都不可寫來判：正確的程式只會更早停，這段等待只影響這種錯抓不抓得到。
#[test]
fn a_reader_that_stops_holds_the_writer_back() {
    let (rig, _leaf) = Rig::ready("backpressure");
    let (front, mut behind) = rig.link();
    front.set_nonblocking(true).unwrap();
    let big = pattern(64 * 1024 * 1024);
    let mut written = 0;
    while written < big.len() {
        match (&front).write(&big[written..]) {
            Ok(n) => written += n,
            Err(err) if err.kind() == ErrorKind::WouldBlock => {
                let mut pfd = pollfd(std::os::fd::AsRawFd::as_raw_fd(&front), libc::POLLOUT);
                // SAFETY: `pfd` 是這個 frame 上的一個 `pollfd`，個數是 1。
                if unsafe { libc::poll(&mut pfd, 1, 2_000) } == 0 {
                    break;
                }
            }
            Err(err) => panic!("寫不進去：{err}"),
        }
    }
    assert!(
        written < 16 * 1024 * 1024,
        "葉子沒在讀，前台卻寫進了 {written} 個位元組"
    );
    // 葉子開始讀之後，剩下的寫得完，內容一個位元組都沒少。
    front.set_nonblocking(false).unwrap();
    let writer = write_in_background(front, big[written..].to_vec(), Some(Shutdown::Write));
    assert!(read_to_end(&mut behind) == big, "卡住又恢復之後內容變了");
    writer.join().unwrap();
}

#[test]
fn a_half_closed_request_still_gets_its_whole_response() {
    let (rig, _leaf) = Rig::ready("half-close");
    let (mut front, mut behind) = rig.link();
    front.write_all(b"request").unwrap();
    front.shutdown(Shutdown::Write).unwrap();
    assert_eq!(read_to_end(&mut behind), b"request");
    let response = pattern(4 * 1024 * 1024);
    // 葉子寫完就整條關：還沒轉完的不能跟著丟。
    let writer = std::thread::spawn({
        let response = response.clone();
        move || {
            behind.write_all(&response).unwrap();
            drop(behind);
        }
    });
    assert!(read_to_end(&mut front) == response, "回應被截了");
    writer.join().unwrap();
}

/// 停住的組合行程；放掉時（測試失敗的路上也一樣）讓它繼續跑，不留一個停住的行程。
struct Stopped(libc::pid_t);

impl Stopped {
    /// 送 `SIGSTOP`，等到它真的停住才回來。
    // `waitpid` 只等自己起的那一個 pid，不是 `-1`。
    #[allow(clippy::disallowed_methods)]
    fn stop(rig: &Rig) -> Stopped {
        let pid = rig.child.id() as libc::pid_t;
        // SAFETY: `kill` 只收整數。`pid` 是 `rig` 起的子行程，還沒收屍，不會被重用。
        assert_eq!(unsafe { libc::kill(pid, libc::SIGSTOP) }, 0);
        let stopped = Stopped(pid);
        let mut status = 0;
        // SAFETY: `status` 是這個 frame 上可寫的 `c_int`。`pid` 是自己的子行程；`WUNTRACED` 讓它停住時也回來，停住的不會被收掉。
        let waited = unsafe { libc::waitpid(pid, &mut status, libc::WUNTRACED) };
        assert_eq!(waited, pid);
        assert!(libc::WIFSTOPPED(status), "組合行程沒有停住：{status:#x}");
        stopped
    }
}

impl Drop for Stopped {
    fn drop(&mut self) {
        // SAFETY: `kill` 只收整數。這個 pid 是 `rig` 起的子行程；測試只在 `Stopped` 還在時讓它停著，由 `Rig` 收屍。
        unsafe { libc::kill(self.0, libc::SIGCONT) };
    }
}

/// 葉子沒讀請求就回應、然後整條關（提早回的錯誤回應就是這樣）：回應還是要完整到前台。
/// 組合行程停住的期間葉子寫完並關掉，所以它不會在「寫完」與「關」之間醒來把整份回應轉走。它停在哪裡有兩種：
/// 停在 poll 裡，醒來那一次 poll 同時看到回應與斷線；停在轉請求的那一輪中間，醒來先照 poll 當時的結果讀葉子一次
/// （最多 [`nexus_host::composition::forward::BUFFER`]），下一次 poll 才看到斷線。
/// 回應取 128 KiB：比一次讀的量大，第二種停法也還有沒轉走的；組合行程停著不讀，又要整份放得進 socket 的緩衝。
#[cfg(target_os = "linux")]
#[test]
fn a_response_from_a_leaf_that_never_read_the_request_arrives_whole() {
    let (rig, _leaf) = Rig::ready("early-response");
    let (mut front, mut behind) = rig.link();
    front.write_all(b"request").unwrap();
    // 葉子這一端可讀就表示請求已經轉到。故意不讀：帶著沒讀的資料關，Linux 讓對端收到 `ECONNRESET`（`POLLERR`），
    // 不只是 `POLLHUP`。
    let mut pfd = pollfd(std::os::fd::AsRawFd::as_raw_fd(&behind), libc::POLLIN);
    // SAFETY: `pfd` 是這個 frame 上的一個 `pollfd`，個數是 1。
    let ready = unsafe { libc::poll(&mut pfd, 1, GUARD.as_millis() as libc::c_int) };
    assert_eq!(ready, 1, "請求一直沒轉到葉子");

    let response = pattern(128 * 1024);
    let stopped = Stopped::stop(&rig);
    behind.write_all(&response).unwrap();
    drop(behind);
    drop(stopped);
    assert!(read_to_end(&mut front) == response, "回應被截了");
}

#[test]
fn a_connection_is_closed_when_the_leaf_socket_is_gone_and_the_next_one_works() {
    let (mut rig, _leaf) = Rig::ready("no-leaf");
    drop(rig.leaf_listener.take());
    std::fs::remove_file(rig.dir.join("leaf.sock")).unwrap();
    let mut front = rig.front();
    assert_eq!(read_to_end(&mut front), b"");
    rig.leaf_listener = Some(UnixListener::bind(rig.dir.join("leaf.sock")).unwrap());
    let (mut front, mut behind) = rig.link();
    front.write_all(b"ping").unwrap();
    assert_eq!(read_exactly(&mut behind, 4), b"ping");
}

/// 第 65 條連得上（排在 backlog）但不該被轉送。見證是既有連線上的一次來回：多收的話，那條連線在這次來回走完之前就已經連到葉子了。
#[test]
fn links_are_capped_and_the_next_one_waits_for_a_free_slot() {
    let (rig, _leaf) = Rig::ready("cap");
    let mut links: Vec<_> = (0..MAX_LINKS).map(|_| rig.link()).collect();
    let mut extra = rig.front();
    let (front, behind) = &mut links[0];
    front.write_all(b"ping").unwrap();
    assert_eq!(read_exactly(behind, 4), b"ping");
    behind.write_all(b"pong").unwrap();
    assert_eq!(read_exactly(front, 4), b"pong");
    assert!(rig.nothing_to_accept(), "超過上限的連線被轉送了");

    drop(links.pop());
    let mut behind = rig.accept();
    extra.write_all(b"late").unwrap();
    assert_eq!(read_exactly(&mut behind, 4), b"late");
}

const LOG_HEADER: &str = "{\"type\":\"session\",\"version\":58,\"id\":\"t\",\"createdAt\":1}\n";

fn log_event(seq: u64, kind: &str) -> String {
    format!("{{\"type\":\"{kind}\",\"seq\":{seq},\"time\":1,\"data\":{{}}}}\n")
}

fn log_names(rig: &Rig) -> serde_json::Value {
    serde_json::json!({
        "root": rig.dir.join("logs"), "id": "t", "project": "p", "directory": "t",
        "log": "session.v58.jsonl", "tombstone": "t.header.json"
    })
}

fn writing(tag: &str) -> (Rig, Leaf) {
    writing_with(tag, false)
}

fn writing_with(tag: &str, ledger: bool) -> (Rig, Leaf) {
    let mut rig = Rig::spawn(tag, "front.sock", true, ledger);
    rig.command(&hello());
    assert!(matches!(rig.next(), ConversationReport::Hello { .. }));
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    (rig, leaf)
}

impl Leaf {
    fn ask(&mut self, id: u64, method: &str, payload: serde_json::Value) {
        self.send(&PairMessage::Call {
            call: CallRef {
                side: Side::Leaf,
                id,
            },
            parent: None,
            method: method.into(),
            payload,
        });
    }

    fn answer(&mut self) -> (u64, Result<Value, CallError>) {
        match self.read() {
            Some(PairMessage::Result { call, outcome }) => (call.id, outcome),
            other => panic!("不是回覆：{other:?}"),
        }
    }

    fn call_log(
        &mut self,
        id: u64,
        method: &str,
        payload: serde_json::Value,
    ) -> Result<Value, CallError> {
        self.ask(id, method, payload);
        let (answered, outcome) = self.answer();
        assert_eq!(answered, id);
        outcome
    }

    fn create_log(&mut self, rig: &Rig, id: u64) -> u64 {
        let mut payload = log_names(rig);
        payload["header"] = LOG_HEADER.into();
        self.call_log(id, "log_open", payload).unwrap()["log"]
            .as_u64()
            .unwrap()
    }
}

fn log_file(rig: &Rig) -> PathBuf {
    rig.dir.join("logs/p/t/session.v58.jsonl")
}

#[test]
fn an_append_is_answered_only_once_it_is_on_disk() {
    let (rig, mut leaf) = writing("log-append");
    let log = leaf.create_log(&rig, 1);
    assert!(!log_file(&rig).exists());

    leaf.ask(
        2,
        "log_append",
        serde_json::json!({ "log": log, "lines": log_event(0, "turn/start") }),
    );
    let line = log_event(1, "turn/start");
    let (head, tail) = line.split_at(10);
    leaf.ask(
        3,
        "log_append",
        serde_json::json!({ "log": log, "lines": head, "more": true }),
    );
    leaf.ask(
        4,
        "log_append",
        serde_json::json!({ "log": log, "lines": tail }),
    );
    let mut answered = Vec::new();
    for _ in 0..3 {
        let (id, outcome) = leaf.answer();
        outcome.unwrap();
        answered.push(id);
        if id == 4 {
            let expected = [LOG_HEADER, &log_event(0, "turn/start"), &line].concat();
            assert_eq!(std::fs::read_to_string(log_file(&rig)).unwrap(), expected);
        }
    }
    answered.sort_unstable();
    assert_eq!(answered, [2, 3, 4]);
}

#[test]
fn disconnecting_writes_what_was_sent_and_releases_the_lease() {
    let (mut rig, mut leaf) = writing("log-gone");
    let log = leaf.create_log(&rig, 1);
    leaf.ask(
        2,
        "log_append",
        serde_json::json!({ "log": log, "lines": log_event(0, "turn/start") }),
    );
    // 排在後面、馬上回的一段當見證：上一則已經進了寫入執行緒。它也在窗口裡就斷線。
    leaf.ask(
        3,
        "log_append",
        serde_json::json!({ "log": log, "lines": "{", "more": true }),
    );
    // 機器慢的話窗口先到期，第 2 號的回覆排在前面。
    while leaf.answer().0 != 3 {}
    leaf.stream.shutdown(Shutdown::Both).unwrap();

    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut next = Leaf::join(&rig);
    next.register();
    let mut resume = log_names(&rig);
    resume["events"] = 1.into();
    let opened = next.call_log(1, "log_open", resume).unwrap()["log"]
        .as_u64()
        .unwrap();
    assert_ne!(opened, log);
    let stale = next.call_log(2, "log_flush", serde_json::json!({ "log": log }));
    assert_eq!(stale.unwrap_err().code, ErrorCode::ServiceError);
}

#[test]
fn resume_refuses_a_different_event_count_and_names_stay_under_the_root() {
    let (rig, mut leaf) = writing("log-refuse");
    let log = leaf.create_log(&rig, 1);
    leaf.call_log(2, "log_flush", serde_json::json!({ "log": log }))
        .unwrap();
    leaf.call_log(3, "log_close", serde_json::json!({ "log": log }))
        .unwrap();

    let mut resume = log_names(&rig);
    resume["events"] = 1.into();
    assert!(leaf.call_log(4, "log_open", resume).is_err());

    for (id, escape) in ["..", "a/b", "/etc", ""].into_iter().enumerate() {
        let mut payload = log_names(&rig);
        payload["project"] = escape.into();
        payload["header"] = LOG_HEADER.into();
        let got = leaf.call_log(5 + id as u64, "log_open", payload);
        assert_eq!(got.unwrap_err().code, ErrorCode::BadPayload, "{escape:?}");
    }
    let mut elsewhere = log_names(&rig);
    elsewhere["root"] = rig.dir.join("other").to_str().unwrap().into();
    elsewhere["header"] = LOG_HEADER.into();
    let got = leaf.call_log(9, "log_open", elsewhere);
    assert_eq!(got.unwrap_err().code, ErrorCode::BadPayload);
    assert_eq!(std::fs::read_to_string(log_file(&rig)).unwrap(), LOG_HEADER);
}

fn named(rig: &Rig, id: &str) -> serde_json::Value {
    let mut payload = log_names(rig);
    payload["id"] = id.into();
    payload["directory"] = id.into();
    payload["tombstone"] = format!("{id}.header.json").into();
    payload["header"] = LOG_HEADER
        .replace("\"id\":\"t\"", &format!("\"id\":\"{id}\""))
        .into();
    payload
}

#[test]
fn a_turn_closer_does_not_wait_for_the_window() {
    let (rig, mut leaf) = writing("log-closer");
    let slow = leaf.create_log(&rig, 1);
    let closing = leaf.call_log(2, "log_open", named(&rig, "u")).unwrap()["log"]
        .as_u64()
        .unwrap();
    let ask = |log: u64, kind: &str| serde_json::json!({ "log": log, "lines": log_event(0, kind) });
    leaf.ask(3, "log_append", ask(slow, "turn/start"));
    leaf.ask(4, "log_append", ask(closing, "turn/end"));
    let no_such_log = u64::from(u32::MAX);
    leaf.ask(5, "log_append", ask(no_such_log, "turn/start"));
    let order: Vec<u64> = (0..3).map(|_| leaf.answer().0).collect();
    let at = |call: u64| order.iter().position(|&answered| answered == call);
    assert!(at(4) < at(5) && at(4) < at(3), "{order:?}");
}

#[test]
fn a_failed_write_keeps_the_lines_until_a_flush_and_close_writes_the_rest() {
    use std::os::unix::fs::PermissionsExt;

    let (rig, mut leaf) = writing("log-fail");
    let log = leaf.create_log(&rig, 1);
    let append = |seq: u64| serde_json::json!({ "log": log, "lines": log_event(seq, "turn/end") });
    leaf.call_log(2, "log_append", append(0)).unwrap();
    let mode = |mode: u32| {
        std::fs::set_permissions(log_file(&rig), std::fs::Permissions::from_mode(mode)).unwrap();
    };
    let on_disk = || std::fs::read_to_string(log_file(&rig)).unwrap();
    mode(0o400);
    assert!(leaf.call_log(3, "log_append", append(1)).is_err());
    mode(0o600);
    assert!(leaf.call_log(4, "log_append", append(2)).is_err());
    assert_eq!(on_disk(), [LOG_HEADER, &log_event(0, "turn/end")].concat());
    leaf.call_log(5, "log_flush", serde_json::json!({ "log": log }))
        .unwrap();
    let all: String = (0..3).map(|seq| log_event(seq, "turn/end")).collect();
    assert_eq!(on_disk(), [LOG_HEADER, &all].concat());

    leaf.ask(
        6,
        "log_append",
        serde_json::json!({ "log": log, "lines": log_event(3, "turn/start") }),
    );
    leaf.ask(7, "log_close", serde_json::json!({ "log": log }));
    assert!(leaf.answer().1.is_ok());
    assert!(leaf.answer().1.is_ok());
    assert!(on_disk().ends_with(&log_event(3, "turn/start")));
    let closed = leaf.call_log(8, "log_close", serde_json::json!({ "log": log }));
    assert_eq!(closed.unwrap_err().code, ErrorCode::ServiceError);
}

#[test]
fn a_failed_publish_on_flush_makes_close_fail_too() {
    use std::os::unix::fs::PermissionsExt;

    let (rig, mut leaf) = writing("log-publish-fail");
    let log = leaf.create_log(&rig, 1);
    let store = log_file(&rig)
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_owned();
    std::fs::create_dir_all(&store).unwrap();
    let mode = |mode: u32| {
        std::fs::set_permissions(&store, std::fs::Permissions::from_mode(mode)).unwrap();
    };
    mode(0o500);
    let handle = serde_json::json!({ "log": log });
    assert!(leaf.call_log(2, "log_flush", handle.clone()).is_err());
    let closed = leaf.call_log(3, "log_close", handle);
    mode(0o700);
    assert!(closed.is_err(), "{closed:?}");
}

#[test]
fn without_a_session_root_there_are_no_log_methods() {
    let (rig, mut leaf) = Rig::ready("log-off");
    let got = leaf.call_log(1, "log_open", log_names(&rig));
    assert!(
        matches!(
            &got,
            Err(CallError {
                code: ErrorCode::UnknownMethod,
                ..
            })
        ),
        "{got:?}"
    );
}

fn call(leaf: &mut Leaf, id: u64, method: &str, payload: Value) -> Result<Value, CallError> {
    let call = CallRef {
        side: Side::Leaf,
        id,
    };
    leaf.send(&PairMessage::Call {
        call,
        parent: None,
        method: method.into(),
        payload,
    });
    match leaf.read() {
        Some(PairMessage::Result {
            call: answered,
            outcome,
        }) if answered == call => outcome,
        other => panic!("要的是 {method} 的結果，讀到 {other:?}"),
    }
}

fn judge_payload(chain: u64, name: &str, channel: &str, policy: &str) -> Value {
    serde_json::json!({
        "chain": chain, "name": name, "channel": channel,
        "humanUnavailable": false, "policy": policy
    })
}

#[test]
fn the_leaf_asks_for_approval_judgements_over_the_bridge() {
    let (_rig, mut leaf) = Rig::ready("approval");
    let gates = serde_json::json!({ "chain": 1, "gates": [{ "rules": [
        { "match": { "kind": "names", "names": ["rm"] }, "decision": "deny", "reason": ["不行"] },
        { "match": { "kind": "owner", "owner": "mcp" }, "decision": "ask", "reason": ["看看"] }
    ] }] });
    assert_eq!(call(&mut leaf, 1, "approval_gates", gates), Ok(Value::Null));
    let answers = [
        (
            judge_payload(1, "ls", "human", "ask"),
            serde_json::json!({ "kind": "run" }),
        ),
        (
            judge_payload(1, "rm", "human", "ask"),
            serde_json::json!({ "kind": "deny", "reason": "不行" }),
        ),
    ];
    for (id, (payload, expected)) in (2..).zip(answers) {
        assert_eq!(call(&mut leaf, id, "approval_judge", payload), Ok(expected));
    }
    let mut unreachable = judge_payload(1, "t", "human", "ask");
    unreachable["owner"] = "mcp".into();
    unreachable["humanUnavailable"] = true.into();
    assert_eq!(
        call(&mut leaf, 5, "approval_judge", unreachable),
        Ok(serde_json::json!({ "kind": "refuse", "because": "看看", "cause": "no-channel" }))
    );
    let mut owned = judge_payload(1, "t", "human", "never");
    owned["owner"] = "mcp".into();
    assert_eq!(
        call(&mut leaf, 4, "approval_judge", owned),
        Ok(serde_json::json!({ "kind": "refuse", "because": "看看", "cause": "policy-never" }))
    );
}

#[test]
fn a_judgement_that_cannot_be_made_is_an_error_not_an_allow() {
    let (_rig, mut leaf) = Rig::ready("approval-bad");
    let refused = |leaf: &mut Leaf, id: u64, method: &str, payload: Value| {
        let outcome = call(leaf, id, method, payload);
        assert_eq!(outcome.map_err(|err| err.code), Err(ErrorCode::BadPayload));
    };
    let ask = || judge_payload(7, "ls", "human", "ask");
    refused(&mut leaf, 1, "approval_judge", ask());
    let bad = serde_json::json!({ "chain": 7, "gates": [{ "rules": "" }] });
    refused(&mut leaf, 2, "approval_gates", bad);
    refused(&mut leaf, 3, "approval_judge", ask());
    let empty = serde_json::json!({ "chain": 7, "gates": [] });
    assert_eq!(call(&mut leaf, 4, "approval_gates", empty), Ok(Value::Null));
    for (id, (field, value)) in (5..).zip([
        ("chain", Value::from("7")),
        ("name", Value::Null),
        ("owner", Value::from(1)),
        ("channel", Value::from("robot")),
        ("humanUnavailable", Value::Null),
        ("policy", Value::from("always")),
    ]) {
        let mut payload = ask();
        payload[field] = value;
        refused(&mut leaf, id, "approval_judge", payload);
    }
    assert_eq!(
        call(&mut leaf, 20, "approval_judge", ask()),
        Ok(serde_json::json!({ "kind": "run" }))
    );
}

#[test]
fn a_full_chain_table_drops_the_oldest_and_keeps_taking_new_ones() {
    let (_rig, mut leaf) = Rig::ready("approval-full");
    let newest = 33;
    for chain in 1..=newest {
        let empty = serde_json::json!({ "chain": chain, "gates": [] });
        assert_eq!(
            call(&mut leaf, chain, "approval_gates", empty),
            Ok(Value::Null)
        );
    }
    let ask = |chain| judge_payload(chain, "ls", "human", "ask");
    let dropped = call(&mut leaf, 100, "approval_judge", ask(1));
    assert_eq!(dropped.map_err(|err| err.code), Err(ErrorCode::BadPayload));
    for (id, chain) in [(101, 2), (102, newest)] {
        assert_eq!(
            call(&mut leaf, id, "approval_judge", ask(chain)),
            Ok(serde_json::json!({ "kind": "run" }))
        );
    }
}

#[test]
fn a_new_leaf_does_not_inherit_the_gates_of_the_last_one() {
    let (mut rig, mut leaf) = Rig::ready("approval-replaced");
    let empty = serde_json::json!({ "chain": 1, "gates": [] });
    assert_eq!(call(&mut leaf, 1, "approval_gates", empty), Ok(Value::Null));
    leaf.die();
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut next = Leaf::join(&rig);
    next.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    let outcome = call(
        &mut next,
        1,
        "approval_judge",
        judge_payload(1, "ls", "human", "ask"),
    );
    assert_eq!(outcome.map_err(|err| err.code), Err(ErrorCode::BadPayload));
}

fn audit_event(seq: u64, kind: &str, data: Value) -> String {
    let line = serde_json::json!({
        "type": kind, "seq": seq, "time": 1, "data": data, "ignorable": true
    });
    format!("{line}\n")
}

fn asked(seq: u64, id: &str, tool: &str, call: &str) -> String {
    let data = serde_json::json!({ "id": id, "toolName": tool, "callId": call });
    audit_event(seq, "approval/asked", data)
}

fn decided(seq: u64, id: &str) -> String {
    decided_as(seq, id, "allowed-once")
}

fn decided_as(seq: u64, id: &str, outcome: &str) -> String {
    let data = serde_json::json!({ "id": id, "outcome": outcome });
    audit_event(seq, "approval/decided", data)
}

fn approve(rig: &mut Rig, request: u32, id: &str) {
    rig.command(&ConversationCommand::Approve {
        request,
        interrupt_id: id.as_bytes().to_vec(),
        answer: Answer::Approval,
    });
    assert_eq!(
        rig.next_but_heartbeats(),
        ConversationReport::Approved {
            request,
            receipt: Receipt::Approval
        }
    );
}

/// 拿 `id` 答一題沒人問過的「結果不明」，每一筆都選「再做一次」：要回 `stale`。
fn redo_nothing(rig: &mut Rig, request: u32, id: &str) {
    let question = b"00112233445566778899aabbccddeeff".to_vec();
    rig.command(&ConversationCommand::Approve {
        request,
        interrupt_id: id.as_bytes().to_vec(),
        answer: Answer::UnknownOutcome {
            question: question.clone(),
            answers: vec![Answered {
                log: b"t".to_vec(),
                seq: 1,
                choice: Choice::Redo,
            }],
        },
    });
    assert_eq!(
        rig.next_but_heartbeats(),
        ConversationReport::Approved {
            request,
            receipt: Receipt::UnknownOutcome {
                question,
                result: UnknownOutcome::Stale
            }
        }
    );
}

fn mismatches(rig: &Rig) -> Vec<String> {
    std::fs::read_to_string(rig.dir.join("stderr.log"))
        .unwrap()
        .lines()
        .filter_map(|line| {
            line.split_once("核准對不上：")
                .map(|(_, why)| why.to_string())
        })
        .collect()
}

#[test]
fn approval_lines_in_the_log_are_checked_against_what_was_judged() {
    let (mut rig, mut leaf) = writing_with("ledger", true);
    let log = leaf.create_log(&rig, 1);
    let gates = serde_json::json!({ "chain": 1, "gates": [{ "rules": [
        { "match": { "kind": "any" }, "decision": "ask", "reason": ["看看"] }
    ] }] });
    assert_eq!(call(&mut leaf, 2, "approval_gates", gates), Ok(Value::Null));
    let judge = |leaf: &mut Leaf, id: u64, call_id: &str, policy: &str, recheck: bool| {
        let mut payload = judge_payload(1, "w", "human", policy);
        payload["callId"] = call_id.into();
        payload["recheck"] = recheck.into();
        call(leaf, id, "approval_judge", payload).unwrap();
    };
    let append = |leaf: &mut Leaf, id: u64, lines: String, more: bool| {
        let payload = serde_json::json!({ "log": log, "lines": lines, "more": more });
        leaf.call_log(id, "log_append", payload).unwrap();
    };

    judge(&mut leaf, 3, "c1", "ask", false);
    let first = asked(0, "a1", "w", "c1");
    let (head, tail) = first.split_at(first.find("asked").unwrap() + 2);
    append(&mut leaf, 4, head.into(), true);
    append(&mut leaf, 5, tail.into(), false);
    judge(&mut leaf, 6, "c1", "ask", true);
    approve(&mut rig, 1, "a1");
    append(
        &mut leaf,
        7,
        decided(1, "a1") + &asked(2, "a2", "w", "c1"),
        false,
    );

    judge(&mut leaf, 8, "c2", "never", true);
    let refused = asked(3, "a3", "w", "c2") + &decided_as(4, "a3", "rejected");
    append(&mut leaf, 9, refused, false);

    judge(&mut leaf, 10, "c3", "ask", false);
    append(&mut leaf, 11, asked(5, "a4", "w", "other"), false);
    append(&mut leaf, 12, asked(6, "a5", "x", "c3"), false);

    let escalation = asked(7, "a6", "request_sandbox_escalation", "c4") + &decided(8, "a6");
    approve(&mut rig, 2, "a6");
    append(&mut leaf, 13, escalation, false);
    append(&mut leaf, 14, decided_as(9, "a1", "rejected"), false);

    judge(&mut leaf, 16, "c5", "ask", false);
    let twice = asked(10, "a7", "w", "c5")
        + &decided_as(11, "a7", "rejected")
        + &decided_as(12, "a7", "rejected");
    append(&mut leaf, 17, twice, false);

    let expected = [
        "approval/asked a2（\"w\"）沒有判過要問",
        "approval/asked a4（\"w\"）沒有判過要問",
        "approval/asked a5（\"x\"）沒有判過要問",
        "approval/decided a1 沒有開著的詢問",
        "approval/decided a7 沒有開著的詢問",
    ];
    let deadline = Instant::now() + GUARD;
    while mismatches(&rig).len() < expected.len() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(mismatches(&rig), expected);
    let written = std::fs::read_to_string(log_file(&rig)).unwrap();
    assert_eq!(written.lines().count(), 1 + 13, "對不上的行照樣寫進日誌");
}

fn refused_because(outcome: Result<Value, CallError>) -> String {
    let error = outcome.unwrap_err();
    assert_eq!(error.code, ErrorCode::ServiceError);
    error.message
}

fn create_named_log(rig: &Rig, leaf: &mut Leaf, call: u64, name: &str) -> Value {
    let header = LOG_HEADER.replace("\"t\"", &format!("\"{name}\""));
    let payload = serde_json::json!({
        "root": rig.dir.join("logs"), "id": name, "project": "p", "directory": name,
        "log": "session.v58.jsonl", "tombstone": format!("{name}.header.json"), "header": header
    });
    leaf.call_log(call, "log_open", payload).unwrap()["log"].clone()
}

#[test]
fn an_allowed_once_nobody_approved_never_reaches_the_log() {
    let (mut rig, mut leaf) = writing_with("forged", true);
    let log = create_named_log(&rig, &mut leaf, 1, "t");
    let append = |leaf: &mut Leaf, id: u64, log: &Value, lines: &str, more: bool| {
        let payload = serde_json::json!({ "log": log, "lines": lines, "more": more });
        leaf.call_log(id, "log_append", payload)
    };
    append(&mut leaf, 2, &log, &log_event(0, "turn/start"), false).unwrap();

    approve(&mut rig, 1, "someone-else");
    let batch = asked(1, "a1", "w", "c1") + &decided(2, "a1");
    let why = refused_because(append(&mut leaf, 3, &log, &batch, false));
    assert!(why.starts_with("approval_refused: "), "{why}");
    assert!(why.contains("a1 是 allowed-once"), "{why}");
    let next = log_event(1, "turn/end");
    for (id, more) in [(4, true), (5, false)] {
        assert_eq!(
            refused_because(append(&mut leaf, id, &log, &next, more)),
            why
        );
    }
    for (id, method) in [(6, "log_flush"), (7, "log_close")] {
        let outcome = leaf.call_log(id, method, serde_json::json!({ "log": log }));
        assert_eq!(refused_because(outcome), why);
    }
    let written = std::fs::read_to_string(log_file(&rig)).unwrap();
    assert_eq!(written.lines().count(), 1 + 1, "拒收之前收下的照寫");

    let split = create_named_log(&rig, &mut leaf, 8, "split");
    let (head, tail) = batch.split_at(batch.find("decided").unwrap() + 2);
    append(&mut leaf, 9, &split, head, true).unwrap();
    refused_because(append(&mut leaf, 10, &split, tail, false));

    let torn = create_named_log(&rig, &mut leaf, 11, "torn");
    let unterminated = decided(0, "a1");
    refused_because(append(&mut leaf, 12, &torn, unterminated.trim_end(), false));

    approve(&mut rig, 2, "a1");
    let once = create_named_log(&rig, &mut leaf, 13, "once");
    let batch = asked(0, "a1", "w", "c1") + &decided(1, "a1");
    append(&mut leaf, 14, &once, &batch, false).unwrap();
    refused_because(append(&mut leaf, 15, &once, &decided(2, "a1"), false));

    rig.stdin = None;
    assert!(rig.child.wait().unwrap().success());
    assert_eq!(
        mismatches(&rig),
        [
            "approval/asked a1（\"w\"）沒有判過要問",
            "approval/decided a1 沒有開著的詢問"
        ],
        "不收的那幾批沒有轉給對帳"
    );
}

#[test]
fn an_unknown_outcome_answer_is_not_an_approval_for_the_log() {
    let (mut rig, mut leaf) = writing_with("outcome-log", true);
    redo_nothing(&mut rig, 1, "a1");
    let log = create_named_log(&rig, &mut leaf, 1, "t");
    let payload = serde_json::json!({
        "log": log, "lines": asked(0, "a1", "w", "c1") + &decided(1, "a1")
    });
    let why = refused_because(leaf.call_log(2, "log_append", payload));
    assert!(why.contains("a1 是 allowed-once"), "{why}");
}

#[test]
fn a_policy_event_outside_its_values_never_reaches_the_log() {
    let (rig, mut leaf) = writing_with("policy-values", true);
    let log = create_named_log(&rig, &mut leaf, 1, "t");
    let mut append = |id: u64, lines: String| {
        let payload = serde_json::json!({ "log": log, "lines": lines });
        leaf.call_log(id, "log_append", payload)
    };
    let policy = |seq, value: &str| {
        audit_event(
            seq,
            "approval/policy",
            serde_json::json!({ "policy": value }),
        )
    };
    append(2, policy(0, "never")).unwrap();
    let why = refused_because(append(3, policy(1, "always")));
    assert!(why.starts_with("approval_refused: "), "{why}");
    assert!(why.ends_with("policy 不在值域裡"), "{why}");
    refused_because(append(4, policy(1, "ask")));
    let written = std::fs::read_to_string(log_file(&rig)).unwrap();
    assert_eq!(written.lines().count(), 1 + 1);
}

#[test]
fn a_new_leaf_does_not_inherit_the_approvals_of_the_last_one() {
    let (mut rig, leaf) = writing_with("forged-leaf", true);
    approve(&mut rig, 1, "a1");
    leaf.die();
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut next = Leaf::join(&rig);
    next.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    let log = next.create_log(&rig, 1);
    let payload = serde_json::json!({ "log": log, "lines": decided(0, "a1") });
    refused_because(next.call_log(2, "log_append", payload));
}

#[test]
fn a_choice_nobody_made_never_reaches_the_log_even_without_a_ledger() {
    let (rig, mut leaf) = writing("outcome-choice");
    let log = leaf.create_log(&rig, 1);
    let append = |leaf: &mut Leaf, id: u64, lines: &str| {
        let payload = serde_json::json!({ "log": log, "lines": lines });
        leaf.call_log(id, "log_append", payload)
    };
    append(&mut leaf, 2, &log_event(0, "turn/start")).unwrap();
    let call = serde_json::json!({ "seq": 0, "callId": "c", "toolName": "w" });
    let choice = serde_json::json!({
        "question": "0".repeat(32), "interruptId": "i", "unknown": call, "choice": "done",
        "current": call
    });
    let batch = log_event(1, "turn/start") + &audit_event(2, "tool/outcome-choice", choice);
    let why = refused_because(append(&mut leaf, 3, &batch));
    assert!(why.starts_with("approval_refused: "), "{why}");
    let written = std::fs::read_to_string(log_file(&rig)).unwrap();
    assert_eq!(written, LOG_HEADER.to_owned() + &log_event(0, "turn/start"));
}

#[test]
fn a_fork_of_a_log_that_was_never_resumed_reads_the_older_log() {
    let (rig, mut leaf) = writing_with("forked-older", true);
    let inherited = decided(0, "a1");
    for (source, version) in [("cold", 57), ("mismatched", 56)] {
        let directory = rig.dir.join("logs/p").join(source);
        std::fs::create_dir_all(&directory).unwrap();
        let header = serde_json::json!({
            "type": "session", "version": version, "id": source, "createdAt": 1
        });
        let text = format!("{header}\n{inherited}");
        std::fs::write(directory.join("session.v57.jsonl"), text).unwrap();
    }
    let mut fork = |call: u64, id: &str, source: &str| {
        let header = serde_json::json!({
            "type": "session", "version": 58, "id": id, "createdAt": 1,
            "isSeeded": true, "parentSession": source, "eventsBeforeV58": 1
        });
        let payload = serde_json::json!({
            "root": rig.dir.join("logs"), "id": id, "project": "p", "directory": id,
            "log": "session.v58.jsonl", "tombstone": format!("{id}.header.json"),
            "sourceDirectory": source, "header": format!("{header}\n")
        });
        let log = leaf.call_log(call, "log_open", payload).unwrap()["log"].clone();
        let payload = serde_json::json!({ "log": log, "lines": inherited });
        leaf.call_log(call + 1, "log_append", payload)
    };
    fork(1, "c0", "cold").unwrap();
    refused_because(fork(3, "c1", "mismatched"));
}

#[test]
fn a_forked_log_may_only_repeat_the_approvals_in_its_source() {
    let (rig, mut leaf) = writing_with("forked", true);
    let source = rig.dir.join("logs/p/parent");
    std::fs::create_dir_all(&source).unwrap();
    let header = "{\"type\":\"session\",\"version\":58,\"id\":\"parent\",\"createdAt\":1}\n";
    let inherited = decided(0, "a1");
    std::fs::write(
        source.join("session.v58.jsonl"),
        format!("{header}{inherited}{}", decided(1, "a2")),
    )
    .unwrap();

    let mut next_call = 0;
    let mut open = |leaf: &mut Leaf, id: &str, change: &dyn Fn(&mut Value, &mut Value)| {
        let mut header = serde_json::json!({
            "type": "session", "version": 58, "id": id, "createdAt": 1,
            "isSeeded": true, "parentSession": "parent"
        });
        let mut payload = serde_json::json!({
            "root": rig.dir.join("logs"), "id": id, "project": "p", "directory": id,
            "log": "session.v58.jsonl", "tombstone": format!("{id}.header.json"),
            "sourceDirectory": "parent"
        });
        change(&mut header, &mut payload);
        payload["header"] = format!("{header}\n").into();
        next_call += 1;
        leaf.call_log(next_call, "log_open", payload)
    };
    let append = |leaf: &mut Leaf, id: u64, log: &Value, lines: &str| {
        let payload = serde_json::json!({ "log": log["log"], "lines": lines });
        leaf.call_log(id, "log_append", payload)
    };

    let child = open(&mut leaf, "c0", &|_, _| {}).unwrap();
    refused_because(append(&mut leaf, 100, &child, &decided(0, "a3")));
    let child = open(&mut leaf, "c1", &|_, _| {}).unwrap();
    append(&mut leaf, 101, &child, &inherited).unwrap();
    refused_because(append(&mut leaf, 102, &child, &decided(1, "a2")));

    type Change = fn(&mut Value, &mut Value);
    let ignored: [(&str, Change); 3] = [
        ("c2", |header, _| header["isSeeded"] = false.into()),
        ("c3", |header, _| header["parentSession"] = Value::Null),
        ("c4", |_, payload| {
            payload.as_object_mut().unwrap().remove("sourceDirectory");
        }),
    ];
    for (call, (id, change)) in (103..).zip(ignored) {
        let log = open(&mut leaf, id, &change).unwrap();
        refused_because(append(&mut leaf, call, &log, &inherited));
    }

    for (id, directory) in [
        ("c5", Value::from("../p/parent")),
        ("c6", Value::from("..")),
        ("c7", Value::from(1)),
    ] {
        let outcome = open(&mut leaf, id, &|_, payload| {
            payload["sourceDirectory"] = directory.clone();
        });
        assert_eq!(outcome.map_err(|err| err.code), Err(ErrorCode::BadPayload));
    }

    let unseeded = open(&mut leaf, "c9", &|header, payload| {
        header["isSeeded"] = false.into();
        payload["sourceDirectory"] = "..".into();
    });
    assert!(unseeded.is_ok(), "用不到的來源名不檢查");
    let mut unparsed = log_names(&rig);
    unparsed["header"] = concat!(
        r#"{"type":"session","version":58,"id":"t","createdAt":1,"#,
        r#""isSeeded":true,"parentSession":"parent","cwd":"\ud800"}"#,
        "\n"
    )
    .into();
    unparsed["sourceDirectory"] = "parent".into();
    let log = leaf.call_log(200, "log_open", unparsed).unwrap();
    refused_because(append(&mut leaf, 201, &log, &inherited));

    let child = open(&mut leaf, "c8", &|_, _| {}).unwrap();
    append(&mut leaf, 106, &child, &log_event(0, "turn/start")).unwrap();
    refused_because(append(&mut leaf, 107, &child, &decided(1, "a2")));
}

#[test]
fn an_approval_with_no_log_to_write_is_still_answered() {
    let mut rig = Rig::spawn("no-log", "front.sock", false, true);
    rig.command(&hello());
    assert!(matches!(rig.next(), ConversationReport::Hello { .. }));
    approve(&mut rig, 1, "a1");
}

#[test]
fn without_the_ledger_flag_nothing_is_checked() {
    let (mut rig, mut leaf) = writing("no-ledger");
    let log = leaf.create_log(&rig, 1);
    let payload = serde_json::json!({ "log": log, "lines": decided(0, "nobody") });
    leaf.call_log(2, "log_append", payload).unwrap();
    approve(&mut rig, 1, "nobody");
    rig.stdin = None;
    assert!(rig.child.wait().unwrap().success());
    assert_eq!(mismatches(&rig), [""; 0]);
}
