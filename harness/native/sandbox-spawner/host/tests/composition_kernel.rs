#![cfg_attr(not(target_os = "linux"), allow(dead_code, unused_imports))]

use nexus_host::composition::leaf_exec::{
    encode_report, METHOD_APPLY, METHOD_BEGIN, METHOD_DISPOSE, METHOD_REPORT,
};
use nexus_host::json::Value;
use nexus_host::kernel::leaf::{Outcome, Report};
use nexus_host::pair_protocol::{
    decode, encode, CallRef, PairMessage, Side, MAX_FRAME, PAIR_PROTOCOL_VERSION, RETRY_BACKOFF_MIN,
};
use nexus_sandbox_spawner::protocol::{frame, take_frame, take_frame_within};
use nexus_sandbox_spawner::supervisor_protocol::{
    decode_conversation_report, encode_conversation_command, ConversationCommand,
    ConversationReport, PROTOCOL_VERSION,
};
use serde_json::json;
use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

const GUARD: Duration = Duration::from_secs(30);

fn me() -> u32 {
    std::process::id()
}

struct Rig {
    child: Child,
    stdin: Option<ChildStdin>,
    reports: Receiver<ConversationReport>,
    dir: PathBuf,
    _leaf_listener: UnixListener,
}

impl Rig {
    fn start(tag: &str, tree: Option<Value>) -> Rig {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("nkern-{tag}-{}-{n}", me()));
        std::fs::create_dir_all(&dir).unwrap();
        let leaf_listener = UnixListener::bind(dir.join("leaf.sock")).unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_nexus-composition"));
        command
            .arg("--socket")
            .arg(dir.join("front.sock"))
            .arg("--pair-socket")
            .arg(dir.join("pair.sock"))
            .arg("--leaf-socket")
            .arg(dir.join("leaf.sock"));
        if let Some(tree) = tree {
            let path = dir.join("tree.json");
            std::fs::write(&path, tree.to_string()).unwrap();
            command.arg("--tree").arg(path);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let mut stdout = child.stdout.take().unwrap();
        let (tx, reports) = channel();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                while let Some(payload) = take_frame(&mut buf).unwrap() {
                    if tx
                        .send(decode_conversation_report(&payload).unwrap())
                        .is_err()
                    {
                        return;
                    }
                }
                match stdout.read(&mut chunk) {
                    Ok(0) | Err(_) => return,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
            }
        });
        let mut rig = Rig {
            child,
            stdin,
            reports,
            dir,
            _leaf_listener: leaf_listener,
        };
        rig.command(&ConversationCommand::Hello {
            version: PROTOCOL_VERSION,
            token: b"token".to_vec(),
        });
        assert!(matches!(rig.next(), ConversationReport::Hello { .. }));
        rig.command(&ConversationCommand::Leaf { pid: me() });
        rig
    }

    fn command(&mut self, command: &ConversationCommand) {
        let stdin = self.stdin.as_mut().unwrap();
        stdin
            .write_all(&frame(&encode_conversation_command(command)))
            .unwrap();
        stdin.flush().unwrap();
    }

    fn next(&mut self) -> ConversationReport {
        self.reports
            .recv_timeout(GUARD)
            .expect("等不到組合行程的下一則回報")
    }

    fn next_but_heartbeats(&mut self) -> ConversationReport {
        loop {
            let report = self.next();
            if report != ConversationReport::Heartbeat {
                return report;
            }
        }
    }

    fn arrived(&mut self) -> Vec<ConversationReport> {
        self.reports
            .try_iter()
            .filter(|report| *report != ConversationReport::Heartbeat)
            .collect()
    }

    fn close_stdin(&mut self) {
        self.stdin = None;
    }

    fn exit(&mut self) -> Option<i32> {
        let until = Instant::now() + GUARD;
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status.code();
            }
            assert!(Instant::now() < until, "組合行程一直不結束");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Leaf {
    stream: UnixStream,
    buf: Vec<u8>,
    next_call: u64,
}

impl Leaf {
    fn join(rig: &Rig) -> Leaf {
        let until = Instant::now() + GUARD;
        loop {
            let stream = UnixStream::connect(rig.dir.join("pair.sock")).unwrap();
            stream.set_read_timeout(Some(GUARD)).unwrap();
            let mut leaf = Leaf {
                stream,
                buf: Vec::new(),
                next_call: 1,
            };
            leaf.send(&PairMessage::Hello {
                version: PAIR_PROTOCOL_VERSION,
            });
            match leaf.read() {
                Some(PairMessage::Hello { .. }) => return leaf,
                Some(PairMessage::Rejected { .. }) => {
                    assert!(Instant::now() < until, "橋一直要葉子稍後再試");
                    std::thread::sleep(RETRY_BACKOFF_MIN);
                }
                other => panic!("橋沒收葉子：{other:?}"),
            }
        }
    }

    fn send(&mut self, message: &PairMessage) {
        self.stream.write_all(&frame(&encode(message))).unwrap();
    }

    fn register(&mut self) {
        self.send(&PairMessage::Register {
            tools: Vec::new(),
            hooks: Vec::new(),
        });
    }

    fn read(&mut self) -> Option<PairMessage> {
        let mut chunk = [0u8; 4096];
        loop {
            if let Some(payload) = take_frame_within(&mut self.buf, MAX_FRAME).unwrap() {
                return Some(decode(&payload).unwrap());
            }
            match self.stream.read(&mut chunk) {
                Ok(0) => return None,
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                Err(err) if err.kind() == ErrorKind::ConnectionReset => return None,
                Err(err) => panic!("讀橋失敗：{err}"),
            }
        }
    }

    fn call(&mut self, method: &str) -> (CallRef, Value) {
        match self.read() {
            Some(PairMessage::Call {
                call,
                parent: None,
                method: got,
                payload,
            }) => {
                assert_eq!(got, method, "payload {payload}");
                (call, payload)
            }
            other => panic!("要的是 {method}，讀到 {other:?}"),
        }
    }

    fn answer(&mut self, call: CallRef, result: Value) {
        self.send(&PairMessage::Result {
            call,
            outcome: Ok(result),
        });
    }

    fn begin(&mut self) -> (u64, String) {
        let (call, payload) = self.call(METHOD_BEGIN);
        let era = payload["era"].as_u64().unwrap();
        let credential = payload["credential"].as_str().unwrap().to_string();
        self.answer(call, payload);
        (era, credential)
    }

    fn report(&mut self, report: &Report) {
        let id = self.next_call;
        self.next_call += 1;
        self.send(&PairMessage::Call {
            call: CallRef {
                side: Side::Leaf,
                id,
            },
            parent: None,
            method: METHOD_REPORT.to_string(),
            payload: encode_report(report),
        });
        match self.read() {
            Some(PairMessage::Result { call, outcome }) if call.id == id => {
                assert_eq!(outcome, Ok(Value::Null));
            }
            Some(other) => panic!("等 report 的結果，讀到 {other:?}"),
            None => panic!("橋斷了"),
        }
    }
}

fn echo_tree(host_tools: bool) -> Value {
    json!({
        "host": if host_tools { json!(["tools"]) } else { json!([]) },
        "rows": [{
            "manifest": { "name": "echo", "inject": [{ "service": "tools", "range": "^2.0.0" }] },
            "config": { "prefix": "回聲" }
        }]
    })
}

fn bound(thread: &str) -> ConversationReport {
    ConversationReport::Bound {
        thread_id: thread.as_bytes().to_vec(),
    }
}

fn applied(row: u64, era: u64, seq: u64) -> Report {
    Report {
        row: row as u32,
        era,
        seq,
        outcome: Outcome::Applied,
    }
}

fn expect_apply(leaf: &mut Leaf) -> (u64, u64, u64) {
    let (call, payload) = leaf.call(METHOD_APPLY);
    assert_eq!(payload["plugin"], "echo", "{payload}");
    assert_eq!(payload["config"], json!({ "prefix": "回聲" }), "{payload}");
    assert_eq!(payload["handles"], json!(["tools"]), "{payload}");
    leaf.answer(call, Value::Null);
    (
        payload["row"].as_u64().unwrap(),
        payload["era"].as_u64().unwrap(),
        payload["seq"].as_u64().unwrap(),
    )
}

#[test]
fn the_row_is_applied_with_its_identity_and_attach_waits_for_it() {
    let mut rig = Rig::start("apply", Some(echo_tree(true)));
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    rig.command(&ConversationCommand::Bind {
        thread_id: b"thread-1".to_vec(),
    });
    let (era, _) = leaf.begin();
    assert_eq!(era, 1);
    let (row, apply_era, seq) = expect_apply(&mut leaf);
    assert_eq!(apply_era, era);

    leaf.report(&applied(row, apply_era, seq));
    let (call, payload) = leaf.call("attach");
    assert_eq!(payload, json!({ "threadId": "thread-1" }));
    leaf.answer(call, Value::Null);
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
}

#[test]
fn attach_does_not_go_out_while_the_row_is_still_applying() {
    let mut rig = Rig::start("held", Some(echo_tree(true)));
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    rig.command(&ConversationCommand::Bind {
        thread_id: b"thread-1".to_vec(),
    });
    leaf.begin();
    let (row, era, seq) = expect_apply(&mut leaf);
    leaf.send(&PairMessage::Call {
        call: CallRef {
            side: Side::Leaf,
            id: 900,
        },
        parent: None,
        method: "settle".to_string(),
        payload: Value::Null,
    });
    loop {
        match leaf.read() {
            Some(PairMessage::Result { call, .. }) if call.id == 900 => break,
            Some(PairMessage::Call { method, .. }) => {
                panic!("apply 還沒回報就送了 {method}")
            }
            Some(_) => {}
            None => panic!("橋斷了"),
        }
    }
    assert!(rig.arrived().is_empty());
    leaf.report(&applied(row, era, seq));
    leaf.call("attach");
}

#[test]
fn a_row_whose_provider_is_missing_waits_and_does_not_hold_attach_forever() {
    let mut rig = Rig::start("missing", Some(echo_tree(false)));
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    rig.command(&ConversationCommand::Bind {
        thread_id: b"thread-1".to_vec(),
    });
    leaf.begin();
    let (call, payload) = leaf.call("attach");
    assert_eq!(payload, json!({ "threadId": "thread-1" }));
    leaf.answer(call, Value::Null);
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
}

#[test]
fn a_report_from_the_dead_era_is_dropped_and_the_new_era_applies_again() {
    let mut rig = Rig::start("stale", Some(echo_tree(true)));
    let mut first = Leaf::join(&rig);
    first.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    rig.command(&ConversationCommand::Bind {
        thread_id: b"thread-1".to_vec(),
    });
    let (era1, _) = first.begin();
    let (row, _, seq1) = expect_apply(&mut first);
    drop(first);

    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut second = Leaf::join(&rig);
    second.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    let (era2, _) = second.begin();
    assert!(era2 > era1, "世代要往前：{era1} → {era2}");
    let (row2, apply_era2, seq2) = expect_apply(&mut second);
    assert_eq!(row2, row);
    assert!(seq2 > seq1, "序號不歸零、不重用");

    second.report(&applied(row, era1, seq1));
    assert!(
        rig.arrived().is_empty(),
        "舊世代的回報不能讓這一列變成 Active"
    );
    second.report(&applied(row, apply_era2, seq2));
    let (call, _) = second.call("attach");
    second.answer(call, Value::Null);
    assert_eq!(rig.next_but_heartbeats(), bound("thread-1"));
}

#[test]
fn closing_stdin_disposes_the_row_on_the_leaf_before_the_composition_exits() {
    let mut rig = Rig::start("dispose", Some(echo_tree(true)));
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    leaf.begin();
    let (row, era, seq) = expect_apply(&mut leaf);
    leaf.report(&applied(row, era, seq));

    rig.close_stdin();
    let (call, payload) = leaf.call(METHOD_DISPOSE);
    assert_eq!(payload["row"].as_u64().unwrap(), row);
    leaf.answer(call, Value::Null);
    leaf.report(&Report {
        row: row as u32,
        era,
        seq: payload["seq"].as_u64().unwrap(),
        outcome: Outcome::Disposed,
    });
    assert_eq!(rig.exit(), Some(0));
}

#[test]
fn a_sigterm_during_wind_down_ends_it_without_waiting_for_the_leaf() {
    let mut rig = Rig::start("term", Some(echo_tree(true)));
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    leaf.begin();
    let (row, era, seq) = expect_apply(&mut leaf);
    leaf.report(&applied(row, era, seq));

    rig.close_stdin();
    let (_call, payload) = leaf.call(METHOD_DISPOSE);
    assert_eq!(payload["row"].as_u64().unwrap(), row);
    let asked = Instant::now();
    let pid = rig.child.id().to_string();
    assert!(Command::new("kill")
        .args(["-TERM", &pid])
        .status()
        .unwrap()
        .success());
    assert_eq!(rig.exit(), Some(0));
    assert!(
        asked.elapsed() < nexus_host::composition::kernel_host::WIND_DOWN,
        "收尾期間的 SIGTERM 沒有立刻結束"
    );
}

#[test]
fn a_tree_file_that_does_not_parse_stops_the_start_with_exit_2() {
    let bad = Rig::start_with_raw_tree(
        "bad-tree",
        r#"{ "rows": [ { "manifest": { "name": "" } } ] }"#,
    );
    assert_eq!(bad, Some(2));
}

impl Rig {
    fn start_with_raw_tree(tag: &str, raw: &str) -> Option<i32> {
        let dir = std::env::temp_dir().join(format!("nkern-{tag}-{}", me()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tree.json");
        std::fs::write(&path, raw).unwrap();
        let status = Command::new(env!("CARGO_BIN_EXE_nexus-composition"))
            .arg("--socket")
            .arg(dir.join("front.sock"))
            .arg("--pair-socket")
            .arg(dir.join("pair.sock"))
            .arg("--leaf-socket")
            .arg(dir.join("leaf.sock"))
            .arg("--tree")
            .arg(&path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        status.code()
    }
}
