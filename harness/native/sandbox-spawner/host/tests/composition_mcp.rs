//! 組合行程代發 MCP（#2699）：測試行程站在三個位置：監督行程（交 token）、宿主（listen、回 `hello`、回 `mcp/client` 的塊與結果）、葉子（經橋叫 `mcp_*`）。
//! 驗的是組合行程在中間做的事：葉子只送名字、塊原樣轉不整份緩衝、取消與斷線傳到宿主、宿主斷線時綁定作廢、葉子不讀時宿主被擋住（背壓）。

#![cfg_attr(not(target_os = "linux"), allow(dead_code, unused_imports))]

#[path = "common/composition_rig.rs"]
#[allow(dead_code)]
mod rig;

use nexus_host::host_protocol::{
    decode_client_message, encode_host_message, CallError, ClientMessage, ErrorCode, HostMessage,
    Side as HostSide, HOST_PROTOCOL_VERSION,
};
use nexus_host::json::Value;
use nexus_host::pair_protocol::{CallRef, PairMessage, Side};
use nexus_sandbox_spawner::protocol::{frame, take_frame};
use nexus_sandbox_spawner::supervisor_protocol::{
    Answer, Answered, Choice, ConversationCommand, ConversationReport, Receipt, UnknownOutcome,
    PROTOCOL_VERSION,
};
use rig::{me, Leaf, Rig, GUARD};
use serde_json::json;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

const TOKEN: &[u8] = b"0123456789abcdef0123456789abcdef";

struct Host {
    stream: UnixStream,
    buf: Vec<u8>,
}

impl Host {
    fn send(&mut self, message: &HostMessage) {
        self.stream
            .write_all(&frame(&encode_host_message(message)))
            .unwrap();
    }

    /// 客戶端的下一框；連線關了是 `None`。
    fn read(&mut self) -> Option<ClientMessage> {
        let mut chunk = [0u8; 4096];
        loop {
            if let Some(payload) = take_frame(&mut self.buf).unwrap() {
                return Some(decode_client_message(&payload).unwrap());
            }
            match self.stream.read(&mut chunk) {
                Ok(0) => return None,
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                Err(err) if err.kind() == std::io::ErrorKind::ConnectionReset => return None,
                Err(err) => panic!("讀組合行程的框失敗：{err}"),
            }
        }
    }

    fn expect_call(&mut self, method: &str) -> (u64, Value) {
        match self.read() {
            Some(ClientMessage::Call {
                id,
                service,
                method: got,
                payload,
                ..
            }) => {
                assert_eq!(service, "mcp/client");
                assert_eq!(got, method);
                (id, payload)
            }
            other => panic!("要 {method} 的 call，收到 {other:?}"),
        }
    }

    fn chunk(&mut self, id: u64, seq: u64, payload: Value) {
        self.send(&HostMessage::Chunk {
            side: HostSide::Client,
            id,
            seq,
            payload,
        });
    }

    fn result(&mut self, id: u64, outcome: Result<Value, CallError>) {
        self.send(&HostMessage::Result {
            side: HostSide::Client,
            id,
            outcome,
        });
    }
}

struct World {
    rig: Rig,
    host: Host,
    leaf: Leaf,
    _listener: UnixListener,
}

fn world(tag: &str) -> World {
    world_with(tag, |_, _| {})
}

fn world_with(tag: &str, configure: impl FnOnce(&Path, &mut Command)) -> World {
    let mut rig = Rig::launch("ncmcp", tag, "front.sock", |dir, command| {
        command.arg("--host-socket").arg(dir.join("host.sock"));
        configure(dir, command);
    });

    let listener = UnixListener::bind(rig.dir.join("host.sock")).unwrap();
    rig.command(&ConversationCommand::Hello {
        version: PROTOCOL_VERSION,
        token: TOKEN.to_vec(),
        model_requests: 0,
    });
    match rig.next() {
        ConversationReport::Hello { .. } => {}
        other => panic!("第一則回報不是 hello：{other:?}"),
    }
    listener.set_nonblocking(true).unwrap();
    let until = Instant::now() + GUARD;
    let stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(_) => {
                assert!(Instant::now() < until, "組合行程一直沒連宿主");
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream.set_read_timeout(Some(GUARD)).unwrap();
    let mut host = Host {
        stream,
        buf: Vec::new(),
    };
    assert!(matches!(host.read(), Some(ClientMessage::Hello { .. })));
    host.send(&HostMessage::Hello {
        version: HOST_PROTOCOL_VERSION,
    });
    assert!(
        rig.wait_stderr("連上宿主（第 1 次）"),
        "{}",
        rig.stderr_text()
    );
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut leaf = Leaf::join_with(&rig, rig::Accept::SameVersionOrRetryLater);
    leaf.send(&PairMessage::Register {
        tools: vec!["tool".into()],
        hooks: Vec::new(),
    });
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    World {
        rig,
        host,
        leaf,
        _listener: listener,
    }
}

impl World {
    /// 葉子發一次呼叫，回它的編號。
    fn leaf_call(&mut self, method: &str, payload: Value) -> u64 {
        let id = self.leaf.next_call;
        self.leaf.next_call += 1;
        self.leaf.send(&PairMessage::Call {
            call: CallRef {
                side: Side::Leaf,
                id,
            },
            parent: None,
            method: method.to_string(),
            payload,
        });
        id
    }

    /// 讀這一次呼叫的塊，直到結果；回塊（照序）與結果。別的呼叫的框不該出現。
    fn leaf_result(&mut self, id: u64) -> (Vec<String>, Result<Value, CallError>) {
        let mut pieces = Vec::new();
        loop {
            match self.leaf.read().expect("橋斷了") {
                PairMessage::Chunk { call, seq, payload } if call.id == id => {
                    assert_eq!(seq, pieces.len() as u64, "塊的序號要連續");
                    pieces.push(payload);
                }
                PairMessage::Result { call, outcome } if call.id == id => return (pieces, outcome),
                other => panic!("要 {id} 的框，收到 {other:?}"),
            }
        }
    }

    /// 開一個綁定：宿主那邊送兩塊清單文件加 `ready`。回 `(binding, 宿主那一次 open 的編號)`。
    fn open_binding(&mut self, name: &str) -> (u64, u64) {
        let id = self.leaf_call("mcp_open", json!({ "name": name }));
        let (host_id, payload) = self.host.expect_call("open");
        assert_eq!(payload, json!({ "name": name, "elicitation": false }));
        self.host.chunk(host_id, 0, json!("{\"tools\":[],"));
        self.host.chunk(host_id, 1, json!("\"hidden\":false}"));
        self.host
            .chunk(host_id, 2, json!({ "ready": { "chunks": 2, "bytes": 27 } }));
        let (pieces, outcome) = self.leaf_result(id);
        assert_eq!(pieces.concat(), "{\"tools\":[],\"hidden\":false}");
        let done = outcome.expect("open 成功");
        assert_eq!(done["ready"], json!({ "chunks": 2, "bytes": 27 }));
        (done["binding"].as_u64().expect("binding"), host_id)
    }
}

#[test]
fn an_open_by_name_reaches_the_host_and_the_listing_streams_back_as_it_arrived() {
    let mut world = world("open");
    let (binding, _) = world.open_binding("docs");
    assert!(binding > 0);
}

#[test]
fn a_call_goes_to_the_host_on_the_binding_and_its_pieces_come_back_in_order() {
    let mut world = world("call");
    let (binding, host_open) = world.open_binding("docs");
    let id = world.leaf_call(
        "mcp_call",
        json!({ "binding": binding, "method": "tools/call", "params": "{\"name\":\"a\"}" }),
    );
    let (host_id, payload) = world.host.expect_call("call");
    assert_eq!(
        payload,
        json!({ "open": host_open, "method": "tools/call", "params": "{\"name\":\"a\"}" })
    );
    world.host.chunk(host_id, 0, json!("abc"));
    world.host.chunk(host_id, 1, json!("def"));
    world
        .host
        .result(host_id, Ok(json!({ "chunks": 2, "bytes": 6 })));
    let (pieces, outcome) = world.leaf_result(id);
    assert_eq!(pieces, vec!["abc".to_string(), "def".to_string()]);
    assert_eq!(outcome, Ok(json!({ "chunks": 2, "bytes": 6 })));
}

#[test]
fn the_leaf_can_only_name_a_server_never_send_a_url_or_a_credential() {
    let mut world = world("names");
    for payload in [
        json!({ "server": { "serverName": "x" } }),
        json!({ "name": "docs", "url": "https://example.test" }),
        json!({ "name": 5 }),
    ] {
        let id = world.leaf_call("mcp_open", payload);
        let (_, outcome) = world.leaf_result(id);
        assert_eq!(outcome.expect_err("要被拒").code, ErrorCode::BadPayload);
    }
}

#[test]
fn a_call_on_a_binding_this_bridge_never_made_is_refused_without_asking_the_host() {
    let mut world = world("unknown-binding");
    let id = world.leaf_call(
        "mcp_call",
        json!({ "binding": 99, "method": "tools/call", "params": "{}" }),
    );
    let (_, outcome) = world.leaf_result(id);
    assert_eq!(outcome.expect_err("沒有綁定").code, ErrorCode::BadPayload);
}

#[test]
fn the_hosts_error_code_passes_through_unchanged() {
    let mut world = world("host-error");
    let id = world.leaf_call("mcp_open", json!({ "name": "nope" }));
    let (host_id, _) = world.host.expect_call("open");
    world.host.result(
        host_id,
        Err(CallError {
            code: ErrorCode::Denied,
            message: "只收組合行程".into(),
        }),
    );
    let (_, outcome) = world.leaf_result(id);
    let error = outcome.expect_err("被拒");
    assert_eq!(error.code, ErrorCode::Denied);
    assert_eq!(error.message, "只收組合行程");
}

#[test]
fn a_cancelled_call_is_cancelled_at_the_host() {
    let mut world = world("cancel");
    let (binding, _) = world.open_binding("docs");
    let id = world.leaf_call(
        "mcp_call",
        json!({ "binding": binding, "method": "tools/call", "params": "{}" }),
    );
    let (host_id, _) = world.host.expect_call("call");
    world.leaf.send(&PairMessage::Cancel {
        call: CallRef {
            side: Side::Leaf,
            id,
        },
    });
    match world.host.read() {
        Some(ClientMessage::Cancel { id: got, .. }) => assert_eq!(got, host_id),
        other => panic!("要 cancel，收到 {other:?}"),
    }
    let (_, outcome) = world.leaf_result(id);
    assert_eq!(outcome.expect_err("取消了").code, ErrorCode::Cancelled);
}

#[test]
fn releasing_a_binding_cancels_the_open_that_holds_it_and_ends_its_watch() {
    let mut world = world("release");
    let (binding, host_open) = world.open_binding("docs");
    let watch = world.leaf_call("mcp_watch", json!({ "binding": binding }));
    world
        .host
        .chunk(host_open, 3, json!({ "state": { "hidden": true } }));
    match world.leaf.read().expect("橋斷了") {
        PairMessage::Chunk { call, payload, .. } => {
            assert_eq!(call.id, watch);
            assert_eq!(payload, "hidden");
        }
        other => panic!("要 watch 的塊，收到 {other:?}"),
    }
    let release = world.leaf_call("mcp_release", json!({ "binding": binding }));
    match world.host.read() {
        Some(ClientMessage::Cancel { id, .. }) => assert_eq!(id, host_open),
        other => panic!("要 cancel，收到 {other:?}"),
    }
    let mut finished = Vec::new();
    while finished.len() < 2 {
        match world.leaf.read().expect("橋斷了") {
            PairMessage::Result { call, outcome } => {
                assert_eq!(outcome, Ok(Value::Null));
                finished.push(call.id);
            }
            other => panic!("要 result，收到 {other:?}"),
        }
    }
    finished.sort_unstable();
    assert_eq!(finished, vec![watch, release]);
    let after = world.leaf_call(
        "mcp_call",
        json!({ "binding": binding, "method": "tools/call", "params": "{}" }),
    );
    let (_, outcome) = world.leaf_result(after);
    assert_eq!(outcome.expect_err("綁定已放掉").code, ErrorCode::BadPayload);
}

#[test]
fn when_the_leaf_goes_away_the_host_calls_and_the_open_are_cancelled() {
    let mut world = world("leaf-gone");
    let (binding, host_open) = world.open_binding("docs");
    let _ = world.leaf_call(
        "mcp_call",
        json!({ "binding": binding, "method": "tools/call", "params": "{}" }),
    );
    let (host_call, _) = world.host.expect_call("call");
    drop(std::mem::replace(
        &mut world.leaf.stream,
        UnixStream::pair().unwrap().0,
    ));
    let mut cancelled = Vec::new();
    while cancelled.len() < 2 {
        match world.host.read() {
            Some(ClientMessage::Cancel { id, .. }) => cancelled.push(id),
            other => panic!("要 cancel，收到 {other:?}"),
        }
    }
    cancelled.sort_unstable();
    let mut expected = vec![host_call, host_open];
    expected.sort_unstable();
    assert_eq!(cancelled, expected);
}

#[test]
fn when_the_host_goes_away_every_binding_and_running_call_is_lost_with_a_clear_error() {
    let mut world = world("host-gone");
    let (binding, _) = world.open_binding("docs");
    let id = world.leaf_call(
        "mcp_call",
        json!({ "binding": binding, "method": "tools/call", "params": "{}" }),
    );
    let _ = world.host.expect_call("call");
    world
        .host
        .stream
        .shutdown(std::net::Shutdown::Both)
        .unwrap();
    let (_, outcome) = world.leaf_result(id);
    let error = outcome.expect_err("宿主斷了");
    assert_eq!(error.code, ErrorCode::ServiceError);
    assert!(error.message.contains("宿主斷線"), "{error:?}");
    let after = world.leaf_call(
        "mcp_call",
        json!({ "binding": binding, "method": "tools/call", "params": "{}" }),
    );
    let (_, outcome) = world.leaf_result(after);
    assert_eq!(outcome.expect_err("綁定沒了").code, ErrorCode::BadPayload);
    assert!(world.rig.child.try_wait().unwrap().is_none());
}

#[test]
fn a_big_result_streams_through_without_the_leaf_or_the_host_deadlocking() {
    let mut world = world("big");
    let (binding, _) = world.open_binding("docs");
    let id = world.leaf_call(
        "mcp_call",
        json!({ "binding": binding, "method": "tools/call", "params": "{}" }),
    );
    let (host_id, _) = world.host.expect_call("call");
    let piece = "x".repeat(32 * 1024);
    let pieces = 128u64;
    let mut writer = world.host.stream.try_clone().unwrap();
    let sender = std::thread::spawn(move || {
        for seq in 0..pieces {
            let message = HostMessage::Chunk {
                side: HostSide::Client,
                id: host_id,
                seq,
                payload: json!("x".repeat(32 * 1024)),
            };
            writer
                .write_all(&frame(&encode_host_message(&message)))
                .unwrap();
        }
        let done = HostMessage::Result {
            side: HostSide::Client,
            id: host_id,
            outcome: Ok(json!({ "chunks": pieces, "bytes": pieces * 32 * 1024 })),
        };
        writer
            .write_all(&frame(&encode_host_message(&done)))
            .unwrap();
    });
    let (got, outcome) = world.leaf_result(id);
    sender.join().unwrap();
    assert_eq!(got.len() as u64, pieces);
    assert!(got.iter().all(|p| *p == piece));
    assert_eq!(outcome.expect("成功")["chunks"], json!(pieces));
}

#[test]
fn a_big_result_is_held_back_at_the_host_while_the_leaf_does_not_read_and_arrives_whole_after() {
    let mut world = world("backpressure");
    let (binding, _) = world.open_binding("docs");
    let id = world.leaf_call(
        "mcp_call",
        json!({ "binding": binding, "method": "tools/call", "params": "{}" }),
    );
    let (host_id, _) = world.host.expect_call("call");
    let pieces = 128u64;
    let written = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let mut writer = world.host.stream.try_clone().unwrap();
    let counter = std::sync::Arc::clone(&written);
    let sender = std::thread::spawn(move || {
        for seq in 0..pieces {
            let message = HostMessage::Chunk {
                side: HostSide::Client,
                id: host_id,
                seq,
                payload: json!("y".repeat(32 * 1024)),
            };
            writer
                .write_all(&frame(&encode_host_message(&message)))
                .unwrap();
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        let done = HostMessage::Result {
            side: HostSide::Client,
            id: host_id,
            outcome: Ok(json!({ "chunks": pieces, "bytes": pieces * 32 * 1024 })),
        };
        writer
            .write_all(&frame(&encode_host_message(&done)))
            .unwrap();
    });
    // 葉子先不讀：橋上排滿之後組合行程不再讀宿主，宿主的寫入被核心擋住。
    std::thread::sleep(Duration::from_secs(3));
    let held = written.load(std::sync::atomic::Ordering::SeqCst);
    assert!(
        held < pieces,
        "葉子沒在讀，宿主卻把 {held}/{pieces} 塊全寫出去了：組合行程在整份緩衝，沒有背壓"
    );
    assert!(held > 0, "一塊都沒寫出去，測試沒量到東西");
    let (got, outcome) = world.leaf_result(id);
    sender.join().unwrap();
    assert_eq!(got.len() as u64, pieces, "擋住之後要整份都到");
    assert!(got.iter().all(|p| p.len() == 32 * 1024));
    assert_eq!(outcome.expect("成功")["chunks"], json!(pieces));
    assert_eq!(written.load(std::sync::atomic::Ordering::SeqCst), pieces);
}

#[test]
fn releasing_a_binding_that_is_not_ready_ends_the_waiting_open_with_an_error() {
    let mut world = world("release-early");
    let open = world.leaf_call("mcp_open", json!({ "name": "docs" }));
    let (host_open, _) = world.host.expect_call("open");
    let release = world.leaf_call("mcp_release", json!({ "binding": 1 }));
    match world.host.read() {
        Some(ClientMessage::Cancel { id, .. }) => assert_eq!(id, host_open),
        other => panic!("要 cancel，收到 {other:?}"),
    }
    let mut seen = std::collections::HashMap::new();
    while seen.len() < 2 {
        match world.leaf.read().expect("橋斷了") {
            PairMessage::Result { call, outcome } => {
                seen.insert(call.id, outcome);
            }
            other => panic!("要 result，收到 {other:?}"),
        }
    }
    assert_eq!(seen[&release], Ok(Value::Null));
    assert_eq!(
        seen[&open].clone().expect_err("open 被放掉").code,
        ErrorCode::Cancelled
    );
}

#[test]
fn without_host_socket_the_four_mcp_methods_do_not_exist() {
    let mut rig = Rig::launch("ncmcp", "nohost", "front.sock", |_, _| {});
    rig.command(&ConversationCommand::Hello {
        version: PROTOCOL_VERSION,
        token: TOKEN.to_vec(),
        model_requests: 0,
    });
    match rig.next() {
        ConversationReport::Hello { .. } => {}
        other => panic!("第一則回報不是 hello：{other:?}"),
    }
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut leaf = Leaf::join_with(&rig, rig::Accept::SameVersionOrRetryLater);
    leaf.send(&PairMessage::Register {
        tools: vec!["tool".into()],
        hooks: Vec::new(),
    });
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    // 正常會馬上回 `unknown_method`；method 被誤登記時橋不回，這裡 5 秒就判紅，不等 30 秒。
    leaf.stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    for (n, method) in ["mcp_open", "mcp_call", "mcp_watch", "mcp_release"]
        .into_iter()
        .enumerate()
    {
        let id = n as u64 + 1;
        leaf.send(&PairMessage::Call {
            call: CallRef {
                side: Side::Leaf,
                id,
            },
            parent: None,
            method: method.to_string(),
            payload: json!({ "name": "docs", "binding": 1 }),
        });
        match leaf.read().expect("橋斷了") {
            PairMessage::Result { call, outcome } if call.id == id => assert_eq!(
                outcome.expect_err("沒有這個 method").code,
                ErrorCode::UnknownMethod,
                "{method}"
            ),
            other => panic!("要 {method} 的 result，收到 {other:?}"),
        }
    }
}

#[test]
fn the_other_payload_mistakes_of_open_and_watch_are_refused_without_asking_the_host() {
    let mut world = world("payload-checks");
    let id = world.leaf_call("mcp_open", json!({ "name": "docs", "elicitation": "yes" }));
    let (_, outcome) = world.leaf_result(id);
    assert_eq!(outcome.expect_err("型別不對").code, ErrorCode::BadPayload);
    let id = world.leaf_call(
        "mcp_call",
        json!({ "binding": 1, "method": "m", "params": 5 }),
    );
    let (_, outcome) = world.leaf_result(id);
    assert_eq!(
        outcome.expect_err("params 不是文字").code,
        ErrorCode::BadPayload
    );
    let (binding, _) = world.open_binding("docs");
    let first = world.leaf_call("mcp_watch", json!({ "binding": binding }));
    let second = world.leaf_call("mcp_watch", json!({ "binding": binding }));
    let (_, outcome) = world.leaf_result(second);
    assert_eq!(
        outcome.expect_err("已經有人在 watch").code,
        ErrorCode::BadPayload
    );
    let _ = first;
}

#[test]
fn the_thirty_third_binding_is_refused_as_busy_the_thirty_second_is_let_through() {
    let mut world = world("max-bindings");
    for n in 1..=32u64 {
        let id = world.leaf_call("mcp_open", json!({ "name": format!("s{n}") }));
        let (_, payload) = world.host.expect_call("open");
        assert_eq!(payload["name"], json!(format!("s{n}")));
        let _ = id;
    }
    let id = world.leaf_call("mcp_open", json!({ "name": "one-too-many" }));
    let (_, outcome) = world.leaf_result(id);
    assert_eq!(outcome.expect_err("太多綁定").code, ErrorCode::Busy);
}

/// 核准檔壞掉、或內容跟檔名對不上：起不來，寫到標準錯誤的那一句不帶檔裡的值。
#[test]
fn a_broken_approval_file_is_reported_without_its_contents() {
    let run = |file: &Path| {
        let output = Command::new(env!("CARGO_BIN_EXE_nexus-composition"))
            .arg("--mcp-approval")
            .arg(file)
            .output()
            .unwrap();
        assert!(!output.status.success());
        String::from_utf8(output.stderr).unwrap()
    };
    let dir = std::env::temp_dir().join(format!("ncomp-approval-broken-{}", me()));
    std::fs::create_dir_all(&dir).unwrap();
    for (text, needle) in [
        (format!("{{\"docs\": {SECRET}"), "解不開"),
        (format!("[\"{SECRET}\"]"), "要是 server 名對設定的物件"),
        (
            format!("{{\"docs\":{{\"default\":\"{SECRET}\"}}}}"),
            "docs 形狀不對",
        ),
    ] {
        let said = run(&approval_file(&dir, &text));
        assert!(said.contains(needle), "{said}");
        assert!(!said.contains(SECRET), "{said}");
    }
    let file = approval_file(&dir, "{}");
    std::fs::write(&file, format!("{{\"{SECRET}\":1}}")).unwrap();
    let said = run(&file);
    assert!(said.contains("雜湊對不上"), "{said}");
    assert!(!said.contains(SECRET), "{said}");
}

const APPROVAL: &str = r#"{"docs":{"exempt":["search"]},"free":{"default":"allow"}}"#;
const LOG_HEADER: &str = "{\"type\":\"session\",\"version\":58,\"id\":\"t\",\"createdAt\":1}\n";
const WRITE: &str = "mcp__docs__write";
const SECRET: &str = "do-not-echo-7f3a";

struct Guarded {
    world: World,
    binding: u64,
    host_open: u64,
    log: Value,
    seq: u64,
    request: u32,
    refusals: usize,
    recorded: std::collections::BTreeSet<String>,
}

fn approval_file(dir: &Path, text: &str) -> std::path::PathBuf {
    let digest = ring::digest::digest(&ring::digest::SHA256, text.as_bytes());
    let hex: String = digest.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    let path = dir.join(format!("mcp-approval-{hex}.json"));
    std::fs::write(&path, text).unwrap();
    path
}

fn guarded(tag: &str) -> Guarded {
    guarded_on(tag, "docs", Some(APPROVAL))
}

fn guarded_on(tag: &str, server: &str, approval: Option<&str>) -> Guarded {
    guarded_with(tag, server, approval, &[])
}

fn guarded_with(tag: &str, server: &str, approval: Option<&str>, extra: &[&str]) -> Guarded {
    let mut world = world_with(tag, |dir, command| {
        command.args(extra);
        command.arg("--session-log-root").arg(dir.join("logs"));
        if let Some(text) = approval {
            command.arg("--mcp-approval").arg(approval_file(dir, text));
        }
    });
    let (binding, host_open) = world.open_binding(server);
    let mut guarded = Guarded {
        world,
        binding,
        host_open,
        log: Value::Null,
        seq: 0,
        request: 0,
        refusals: 0,
        recorded: Default::default(),
    };
    guarded.open_log("t");
    guarded
}

fn params(name: &str, arguments: &str) -> String {
    format!("{{\"name\":\"{name}\",\"arguments\":{arguments}}}")
}

fn write_params() -> String {
    params("write", &format!("{{\"item\":\"{SECRET}\"}}"))
}

impl Guarded {
    fn open_log(&mut self, name: &str) {
        let header = LOG_HEADER.replace("\"t\"", &format!("\"{name}\""));
        let id = self.world.leaf_call(
            "log_open",
            json!({
                "root": self.world.rig.dir.join("logs"), "id": name, "project": "p",
                "directory": name, "log": "session.v58.jsonl",
                "tombstone": format!("{name}.header.json"), "header": header
            }),
        );
        let (_, outcome) = self.world.leaf_result(id);
        self.log = outcome.expect("log_open")["log"].clone();
        self.seq = 0;
        self.recorded.clear();
    }

    fn line(&mut self, kind: &str, data: Value) -> String {
        let line = json!({
            "type": kind, "seq": self.seq, "time": 1, "data": data, "ignorable": true
        });
        self.seq += 1;
        format!("{line}\n")
    }

    fn append(&mut self, text: &str, more: bool) {
        let id = self.world.leaf_call(
            "log_append",
            json!({ "log": self.log, "lines": text, "more": more }),
        );
        let (_, outcome) = self.world.leaf_result(id);
        outcome.expect("log_append");
    }

    fn asked(&mut self, id: &str, tool: &str, call: Option<&str>) {
        let mut data = json!({ "id": id, "toolName": tool });
        if let Some(call) = call {
            data["callId"] = json!(call);
        }
        let line = self.line("approval/asked", data);
        self.append(&line, false);
    }

    fn approve(&mut self, interrupt: &str) {
        self.request += 1;
        let request = self.request;
        self.world.rig.command(&ConversationCommand::Approve {
            request,
            interrupt_id: interrupt.as_bytes().to_vec(),
            answer: Answer::Approval,
        });
        assert_eq!(
            self.world.rig.next_but_heartbeats(),
            ConversationReport::Approved {
                request,
                receipt: Receipt::Approval
            }
        );
    }

    /// 拿 `interrupt` 答一題沒人問過的「結果不明」，選「再做一次」：要回 `stale`。
    fn redo_nothing(&mut self, interrupt: &str) {
        self.request += 1;
        let request = self.request;
        let question = b"00112233445566778899aabbccddeeff".to_vec();
        self.world.rig.command(&ConversationCommand::Approve {
            request,
            interrupt_id: interrupt.as_bytes().to_vec(),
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
            self.world.rig.next_but_heartbeats(),
            ConversationReport::Approved {
                request,
                receipt: Receipt::UnknownOutcome {
                    question,
                    result: UnknownOutcome::Stale
                }
            }
        );
    }

    fn approved(&mut self, interrupt: &str, call: &str) {
        self.asked(interrupt, WRITE, Some(call));
        self.approve(interrupt);
    }

    fn tool_call(&mut self, call: &str) -> String {
        self.recorded.insert(call.to_string());
        self.line(
            "tool/call",
            json!({ "callId": call, "name": WRITE, "arguments": "{}" }),
        )
    }

    /// 帶著這份日誌的把手；還沒記過的 `callId` 先記一行 `tool/call`，同葉子。
    fn send(&mut self, call: Option<&str>, method: &str, params: &str) -> u64 {
        if let Some(call) = call.filter(|call| !self.recorded.contains(*call)) {
            let line = self.tool_call(call);
            self.append(&line, false);
        }
        self.send_bare(call, method, params)
    }

    fn send_bare(&mut self, call: Option<&str>, method: &str, params: &str) -> u64 {
        let mut payload = json!({
            "binding": self.binding, "method": method, "params": params, "log": self.log
        });
        if let Some(call) = call {
            payload["callId"] = json!(call);
        }
        self.world.leaf_call("mcp_call", payload)
    }

    fn arrives(&mut self, id: u64, method: &str, params: &str) {
        let (host_id, payload) = self.world.host.expect_call("call");
        assert_eq!(
            payload,
            json!({ "open": self.host_open, "method": method, "params": params })
        );
        self.world
            .host
            .result(host_id, Ok(json!({ "chunks": 0, "bytes": 0 })));
        let (_, outcome) = self.world.leaf_result(id);
        outcome.expect("放行的呼叫要成功");
    }

    fn passes(&mut self, call: Option<&str>, params: &str) {
        let id = self.send(call, "tools/call", params);
        self.arrives(id, "tools/call", params);
    }

    fn refused(&mut self, call: Option<&str>, params: &str) -> String {
        let id = self.send(call, "tools/call", params);
        let why = self.never_arrives(id, params);
        assert!(why.contains("重啟"), "{why}");
        why
    }

    /// 這一次要被拒，而且宿主沒收到：宿主下一個收到的是之後才送的哨兵。
    fn never_arrives(&mut self, id: u64, params: &str) -> String {
        let (_, outcome) = self.world.leaf_result(id);
        let sentinel = self.send(None, "resources/list", "{\"sentinel\":true}");
        let (host_id, payload) = self.world.host.expect_call("call");
        assert_eq!(
            payload["method"], "resources/list",
            "宿主收到了該拒的呼叫：{params}"
        );
        let error = outcome.expect_err("要被拒");
        assert_eq!(error.code, ErrorCode::ServiceError, "{}", error.message);
        assert!(!error.message.contains(SECRET), "{}", error.message);
        self.world
            .host
            .result(host_id, Ok(json!({ "chunks": 0, "bytes": 0 })));
        let (_, outcome) = self.world.leaf_result(sentinel);
        outcome.expect("哨兵要成功");
        self.refusals += 1;
        let until = Instant::now() + GUARD;
        while self
            .world
            .rig
            .stderr_text()
            .matches("拒絕 mcp_call")
            .count()
            < self.refusals
        {
            assert!(Instant::now() < until, "{}", self.world.rig.stderr_text());
            std::thread::sleep(Duration::from_millis(5));
        }
        let stderr = self.world.rig.stderr_text();
        assert_eq!(stderr.matches("拒絕 mcp_call").count(), self.refusals);
        assert!(!stderr.contains(SECRET), "{stderr}");
        error.message
    }
}

#[test]
fn an_asking_tool_nobody_approved_never_reaches_the_host() {
    let mut g = guarded("ck-none");
    g.refused(Some("c1"), &write_params());
    g.asked("i1", WRITE, Some("c1"));
    g.refused(Some("c1"), &write_params());
}

#[test]
fn an_unknown_outcome_answer_is_not_an_approval_for_the_call() {
    let mut g = guarded("ck-outcome");
    g.redo_nothing("i1");
    g.asked("i1", WRITE, Some("c1"));
    g.refused(Some("c1"), &write_params());
    g.asked("i2", WRITE, Some("c2"));
    g.redo_nothing("i2");
    g.refused(Some("c2"), &write_params());
}

#[test]
fn an_approval_for_one_tool_does_not_let_another_through() {
    let mut g = guarded("ck-other");
    g.approved("i1", "c1");
    g.refused(Some("c1"), &params("delete", "{}"));
}

#[test]
fn a_leaf_that_hands_in_empty_rules_and_gets_run_is_still_refused() {
    let mut g = guarded("ck-empty");
    let gates = g
        .world
        .leaf_call("approval_gates", json!({ "chain": 1, "gates": [] }));
    g.world.leaf_result(gates).1.expect("收下空規則");
    let judge = g.world.leaf_call(
        "approval_judge",
        json!({
            "chain": 1, "name": WRITE, "owner": "mcp", "channel": "human",
            "humanUnavailable": false, "policy": "ask", "callId": "c1", "recheck": false
        }),
    );
    let answer = g.world.leaf_result(judge).1.expect("判得出來");
    assert_eq!(answer["kind"], "run");
    g.refused(Some("c1"), &write_params());
}

#[test]
fn every_way_of_not_matching_the_approval_is_refused() {
    let mut g = guarded("ck-match");
    g.approve("lonely");
    g.refused(Some("c1"), &write_params());
    g.asked("unapproved", WRITE, Some("c1"));
    g.refused(Some("c1"), &write_params());
    let line = g.line(
        "approval/decided",
        json!({ "id": "unapproved", "outcome": "allowed-once" }),
    );
    g.append(&line, false);
    g.refused(Some("c1"), &write_params());
    g.approved("i2", "c2");
    let why = g.refused(None, &write_params());
    assert!(why.contains("識別碼沒送到"), "{why}");
    g.refused(Some("c3"), &write_params());
    g.asked("i4", WRITE, None);
    g.approve("i4");
    g.refused(Some("c4"), &write_params());
    g.refused(None, &write_params());
}

#[test]
fn an_approval_that_lands_after_the_call_only_helps_the_next_one() {
    let mut g = guarded("ck-late");
    g.asked("i1", WRITE, Some("c1"));
    g.refused(Some("c1"), &write_params());
    g.approve("i1");
    g.passes(Some("c1"), &write_params());
}

#[test]
fn an_allowed_server_an_exempt_tool_and_resources_are_not_checked() {
    let mut g = guarded("ck-exempt");
    g.passes(Some("c1"), &params("search", "{}"));
    for method in [
        "resources/list",
        "resources/templates/list",
        "resources/read",
    ] {
        let id = g.send(None, method, "{}");
        g.arrives(id, method, "{}");
    }
    let mut free = guarded_on("ck-allow", "free", Some(APPROVAL));
    free.passes(Some("c1"), &write_params());
}

#[test]
fn an_approved_call_goes_through_and_so_do_its_follow_ups() {
    let mut g = guarded("ck-pass");
    g.approved("i1", "c1");
    let first = write_params();
    g.passes(Some("c1"), &first);
    let follow_up = format!(
        "{{\"name\":\"write\",\"arguments\":{{\"item\":\"{SECRET}\"}},\"inputResponses\":{{}},\"requestState\":\"s1\"}}"
    );
    g.passes(Some("c1"), &follow_up);
    g.passes(Some("c1"), &first);
    g.passes(Some("c1"), &first);
}

#[test]
fn a_receipt_that_arrives_before_its_asked_line_still_counts() {
    let mut g = guarded("ck-early");
    g.approve("i1");
    let line = g.line(
        "approval/asked",
        json!({ "id": "i1", "toolName": WRITE, "callId": "c1" }),
    );
    let (head, tail) = line.split_at(line.len() / 2);
    g.append(head, true);
    g.append(tail, false);
    g.passes(Some("c1"), &write_params());
}

#[test]
fn an_approval_binds_the_tool_and_arguments_it_was_first_used_with() {
    let mut g = guarded("ck-bind");
    g.approved("i1", "c1");
    g.passes(Some("c1"), &write_params());
    g.refused(Some("c1"), &params("write", "{\"item\":\"other\"}"));
    g.refused(
        Some("c1"),
        &params("delete", &format!("{{\"item\":\"{SECRET}\"}}")),
    );
    g.approve("i1");
    g.refused(Some("c1"), &params("write", "{\"item\":\"other\"}"));
    g.approved("i2", "c1");
    g.passes(Some("c1"), &params("write", "{\"item\":\"other\"}"));
}

#[test]
fn arguments_that_only_a_float_would_call_equal_are_a_change() {
    for (tag, first, second) in [
        ("ck-int", "18446744073709551616", "18446744073709551617"),
        ("ck-float", "0.1", "0.1000000000000000000001"),
    ] {
        let mut g = guarded(tag);
        g.approved("i1", "c1");
        g.passes(Some("c1"), &params("write", &format!("{{\"n\":{first}}}")));
        g.refused(Some("c1"), &params("write", &format!("{{\"n\":{second}}}")));
    }
}

#[test]
fn params_it_cannot_read_one_way_are_refused_even_with_an_approval() {
    let mut g = guarded("ck-params");
    g.approved("i1", "c1");
    for bad in [
        "not json",
        "[]",
        "{\"arguments\":{}}",
        "{\"name\":5}",
        "{\"name\":\"search\",\"name\":\"write\"}",
        "{\"name\":\"write\",\"name\":\"search\"}",
        "{\"name\":\"write\",\"\\u006eame\":\"search\"}",
        "{\"name\":\"search\",\"arguments\":{\"a\":[{\"k\":1,\"k\":2}]}}",
    ] {
        g.refused(Some("c1"), bad);
    }
}

#[test]
fn two_asked_lines_that_disagree_void_the_approval() {
    for (tag, before) in [("ck-clash-before", true), ("ck-clash-after", false)] {
        let mut g = guarded(tag);
        g.asked("i1", WRITE, Some("c1"));
        if before {
            g.asked("i1", WRITE, Some("c2"));
        }
        g.approve("i1");
        if !before {
            g.asked("i1", "mcp__docs__delete", Some("c1"));
        }
        g.refused(Some("c1"), &write_params());
        g.refused(Some("c2"), &write_params());
    }
}

#[test]
fn an_asked_line_that_disagrees_after_use_voids_the_approval_for_good() {
    let mut g = guarded("ck-clash-used");
    g.approved("i1", "c1");
    g.passes(Some("c1"), &write_params());
    g.asked("i1", WRITE, Some("c2"));
    g.refused(Some("c1"), &write_params());
    g.asked("i1", WRITE, Some("c1"));
    g.refused(Some("c1"), &write_params());
}

#[test]
fn a_method_it_does_not_know_is_not_forwarded_even_for_an_allowed_server() {
    // 整台放行的 server：拿掉方法那一道判斷的話，這裡沒有別的檢查接得住。
    let mut g = guarded_on("ck-method", "free", Some(APPROVAL));
    for method in ["tools/call ", "tools/calls", "prompts/get", ""] {
        let id = g.send(Some("c1"), method, &write_params());
        let (_, outcome) = g.world.leaf_result(id);
        assert_eq!(
            outcome.expect_err("要被拒").code,
            ErrorCode::ServiceError,
            "{method:?}"
        );
    }
}

#[test]
fn a_tool_marked_repeatable_is_still_checked() {
    let marked = r#"{"docs":{"exempt":["search"],"repeatable":["write"]}}"#;
    let mut g = guarded_on("ck-repeatable", "docs", Some(marked));
    g.refused(Some("c1"), &write_params());
    g.refused(Some("c1"), &params("delete", "{}"));
    g.approved("i1", "c1");
    g.passes(Some("c1"), &write_params());
}

#[test]
fn marking_repeatable_never_adds_a_check() {
    let marked = r#"{"docs":{"exempt":["search"],"repeatable":["search"]},"free":{"default":"allow","repeatable":["write"]}}"#;
    guarded_on("rep-exempt", "docs", Some(marked)).passes(Some("c1"), &params("search", "{}"));
    guarded_on("rep-allow", "free", Some(marked)).passes(Some("c1"), &write_params());
}

#[test]
fn a_server_the_file_does_not_name_asks() {
    let mut unnamed = guarded_on("ck-unnamed", "other", Some(APPROVAL));
    unnamed.refused(Some("c1"), &params("search", "{}"));
}

#[test]
fn without_an_approval_file_nothing_is_checked() {
    let mut g = guarded_on("ck-nofile", "docs", None);
    g.passes(Some("c1"), &write_params());
}

#[test]
fn a_new_leaf_starts_with_no_receipts() {
    let mut g = guarded("ck-newleaf");
    g.approved("i1", "c1");
    // 測試裡兩個葉子是同一個 pid：等組合行程收掉舊連線（讀到 EOF 就是見證），新的才不會被當成連了兩次。
    g.world
        .leaf
        .stream
        .shutdown(std::net::Shutdown::Write)
        .unwrap();
    assert_eq!(g.world.leaf.read(), None);
    g.world
        .rig
        .command(&ConversationCommand::Leaf { pid: me() });
    let mut leaf = Leaf::join_with(&g.world.rig, rig::Accept::SameVersionOrRetryLater);
    leaf.send(&PairMessage::Register {
        tools: vec!["tool".into()],
        hooks: Vec::new(),
    });
    assert_eq!(g.world.rig.next_but_heartbeats(), ConversationReport::Ready);
    g.world.leaf = leaf;
    assert!(matches!(
        g.world.host.read(),
        Some(ClientMessage::Cancel { .. })
    ));
    (g.binding, g.host_open) = g.world.open_binding("docs");
    g.open_log("t2");
    g.asked("i1", WRITE, Some("c1"));
    g.refused(Some("c1"), &write_params());
}

#[test]
fn without_a_session_log_nothing_is_checked() {
    let mut world = world_with("ck-off", |dir, command| {
        command
            .arg("--mcp-approval")
            .arg(approval_file(dir, APPROVAL));
    });
    let (binding, host_open) = world.open_binding("docs");
    let id = world.leaf_call(
        "mcp_call",
        json!({ "binding": binding, "method": "tools/call", "params": write_params() }),
    );
    let (_, payload) = world.host.expect_call("call");
    assert_eq!(payload["open"], host_open);
    assert!(id > 0);
}

impl World {
    fn reconnect_host(&mut self) {
        self.host.stream.shutdown(std::net::Shutdown::Both).unwrap();
        self._listener.set_nonblocking(true).unwrap();
        let until = Instant::now() + GUARD;
        let stream = loop {
            match self._listener.accept() {
                Ok((stream, _)) => break stream,
                Err(_) => {
                    assert!(Instant::now() < until, "組合行程一直沒重連宿主");
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        };
        stream.set_nonblocking(false).unwrap();
        stream.set_read_timeout(Some(GUARD)).unwrap();
        self.host = Host {
            stream,
            buf: Vec::new(),
        };
        assert!(matches!(
            self.host.read(),
            Some(ClientMessage::Hello { .. })
        ));
        self.host.send(&HostMessage::Hello {
            version: HOST_PROTOCOL_VERSION,
        });
        assert!(
            self.rig.wait_stderr("連上宿主（第 2 次）"),
            "{}",
            self.rig.stderr_text()
        );
    }
}

#[test]
fn an_approved_call_still_goes_through_on_a_new_binding() {
    let mut g = guarded("ck-rebind");
    g.approved("i1", "c1");
    g.passes(Some("c1"), &write_params());
    let id = g
        .world
        .leaf_call("mcp_release", json!({ "binding": g.binding }));
    g.world.leaf_result(id).1.expect("release");
    assert!(matches!(
        g.world.host.read(),
        Some(ClientMessage::Cancel { .. })
    ));
    (g.binding, g.host_open) = g.world.open_binding("docs");
    g.passes(Some("c1"), &write_params());
    g.refused(Some("c1"), &params("write", "{}"));
    g.world.reconnect_host();
    (g.binding, g.host_open) = g.world.open_binding("docs");
    g.refusals = g.world.rig.stderr_text().matches("拒絕 mcp_call").count();
    g.passes(Some("c1"), &write_params());
    g.refused(Some("c1"), &params("write", "{}"));
}

/// 認組合行程收到的那一行，不等落盤。
#[test]
fn an_asked_line_that_could_not_be_written_still_counts() {
    let mut g = guarded("ck-disk");
    let first = g.line("turn/start", json!({}));
    g.append(&first, false);
    let heal = g.break_log();
    let write = |g: &mut Guarded, line: &str| {
        let id = g
            .world
            .leaf_call("log_append", json!({ "log": g.log, "lines": line }));
        g.world.leaf_result(id).1
    };
    let next = g.line("turn/end", json!({}));
    write(&mut g, &next).expect_err("寫不進去");
    let asked = g.line(
        "approval/asked",
        json!({ "id": "i1", "toolName": WRITE, "callId": "c1" }),
    );
    write(&mut g, &asked).expect_err("寫不進去");
    g.approve("i1");
    let called = g.tool_call("c1");
    write(&mut g, &called).expect_err("寫不進去");
    heal();
    g.passes(Some("c1"), &write_params());
}

impl Guarded {
    /// 之後每次寫日誌都失敗，直到呼叫回傳的那個：日誌檔的位置上換成一個目錄。
    fn break_log(&mut self) -> impl FnOnce() {
        let log = self.world.rig.dir.join("logs/p/t/session.v58.jsonl");
        let aside = log.with_extension("aside");
        std::fs::rename(&log, &aside).unwrap();
        std::fs::create_dir(&log).unwrap();
        move || {
            std::fs::remove_dir(&log).unwrap();
            std::fs::rename(&aside, &log).unwrap();
        }
    }

    /// 第一次寫日誌卡住，直到呼叫回傳的那個：租約檔先放成一條沒人讀的 FIFO，開它寫的那一方要等讀的那一頭。
    fn block_first_write(&mut self) -> impl FnOnce() -> std::fs::File {
        self.block_first_write_of("t")
    }

    fn block_first_write_of(&mut self, session: &str) -> impl FnOnce() -> std::fs::File {
        let lock = self
            .world
            .rig
            .dir
            .join(format!("logs/p/{session}/session.lock"));
        std::fs::create_dir_all(lock.parent().unwrap()).unwrap();
        assert!(Command::new("mkfifo")
            .arg(&lock)
            .status()
            .unwrap()
            .success());
        move || {
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(lock)
                .unwrap()
        }
    }

    fn log_text(&self) -> String {
        std::fs::read_to_string(self.world.rig.dir.join("logs/p/t/session.v58.jsonl")).unwrap()
    }

    /// 送一批日誌，不等它落盤的回覆。
    fn append_unanswered(&mut self, text: &str) -> u64 {
        self.world
            .leaf_call("log_append", json!({ "log": self.log, "lines": text }))
    }

    /// 宿主現在收得到別的呼叫，而且在它之前沒收到任何 `tools/call`。
    fn host_saw_nothing_yet(&mut self) {
        // 同一批裡哨兵會排在 `tools/call` 前面：第一個走完一趟，第二個才一定在它後面。
        for _ in 0..2 {
            let sentinel = self.send_bare(None, "resources/list", "{}");
            self.arrives(sentinel, "resources/list", "{}");
        }
    }

    /// 交一批核准閘門不收的：`lines` 後面跟一顆沒人核准的 `approval/decided`。
    fn append_refused(&mut self, lines: &str) {
        let forged = self.line(
            "approval/decided",
            json!({ "id": "nope", "outcome": "allowed-once" }),
        );
        let append = self.append_unanswered(&format!("{lines}{forged}"));
        let refused = self.world.leaf_result(append).1.expect_err("閘門要拒收");
        assert!(refused.message.contains("approval_refused"), "{refused:?}");
    }

    /// 再送一次 `c1`，要因為那份日誌被閘門拒收過而被拒。
    fn refused_by_the_gate(&mut self) {
        let id = self.send_bare(Some("c1"), "tools/call", &params("write", "{\"n\":2}"));
        let why = self.never_arrives(id, "c1");
        assert!(
            why.contains("沒有執行") && why.contains("approval_refused"),
            "{why}"
        );
    }
}

#[test]
fn a_call_waits_while_its_line_is_stuck_on_the_way_to_disk_and_goes_out_once_after() {
    // 整台放行與免核准的工具也要等。
    for (tag, server, tool) in [
        ("du-stuck-allow", "free", "write"),
        ("du-stuck-exempt", "docs", "search"),
    ] {
        let mut g = guarded_on(tag, server, Some(APPROVAL));
        let release = g.block_first_write();
        let line = g.tool_call("c1");
        let append = g.append_unanswered(&line);
        let id = g.send_bare(Some("c1"), "tools/call", &params(tool, "{}"));
        g.host_saw_nothing_yet();
        std::thread::sleep(Duration::from_millis(100));
        g.host_saw_nothing_yet();
        let log = g.world.rig.dir.join("logs/p/t/session.v58.jsonl");
        assert!(!log.exists());
        let _reader = release();
        g.world.leaf_result(append).1.expect("寫進去了");
        let (host_id, payload) = g.world.host.expect_call("call");
        assert_eq!(payload["params"], params(tool, "{}"));
        assert!(std::fs::read_to_string(&log).unwrap().contains(&line));
        g.world
            .host
            .result(host_id, Ok(json!({ "chunks": 0, "bytes": 0 })));
        g.world.leaf_result(id).1.expect("放開後成功");
        g.host_saw_nothing_yet();
    }
}

#[test]
fn a_held_call_that_is_cancelled_never_goes_out() {
    let mut g = guarded_on("du-cancel", "free", Some(APPROVAL));
    let release = g.block_first_write();
    let line = g.tool_call("c1");
    let append = g.append_unanswered(&line);
    let id = g.send_bare(Some("c1"), "tools/call", "{\"name\":\"write\"}");
    g.host_saw_nothing_yet();
    g.world.leaf.send(&PairMessage::Cancel {
        call: CallRef {
            side: Side::Leaf,
            id,
        },
    });
    let (_, outcome) = g.world.leaf_result(id);
    assert_eq!(outcome.expect_err("取消了").code, ErrorCode::Cancelled);
    let _reader = release();
    g.world.leaf_result(append).1.expect("寫進去了");
    // 後送的那一次問日誌排在取消的那一次後面：它到了宿主，取消的那一次就不會再到。
    g.passes(Some("c2"), &params("other", "{}"));
    g.host_saw_nothing_yet();
}

#[test]
fn a_call_whose_line_cannot_be_written_is_refused_and_goes_out_after_the_disk_heals() {
    let mut g = guarded_on("du-disk", "free", Some(APPROVAL));
    let first = g.line("turn/start", json!({}));
    g.append(&first, false);
    let heal = g.break_log();
    let line = g.tool_call("c1");
    let append = g.append_unanswered(&line);
    g.world.leaf_result(append).1.expect_err("寫不進去");
    let id = g.send_bare(Some("c1"), "tools/call", "{\"name\":\"write\"}");
    let why = g.never_arrives(id, "c1");
    assert!(
        why.contains("沒有執行") && why.contains("寫不進去"),
        "{why}"
    );
    heal();
    g.passes(Some("c1"), "{\"name\":\"write\"}");
}

/// 已經在磁碟上的呼叫再送一次也一樣：日誌寫不進去時不執行 MCP 工具。
#[test]
fn a_call_on_disk_is_refused_while_later_lines_cannot_be_written() {
    let mut g = guarded_on("du-later", "free", Some(APPROVAL));
    g.passes(Some("c1"), "{\"name\":\"write\"}");
    let heal = g.break_log();
    let line = g.tool_call("c2");
    let append = g.append_unanswered(&line);
    g.world.leaf_result(append).1.expect_err("寫不進去");
    let id = g.send_bare(Some("c1"), "tools/call", "{\"name\":\"write\"}");
    let why = g.never_arrives(id, "c1");
    assert!(why.contains("寫不進去"), "{why}");
    heal();
    g.passes(Some("c1"), "{\"name\":\"write\"}");
}

#[test]
fn a_call_its_log_does_not_hold_is_refused() {
    let mut g = guarded("du-unknown");
    let search = params("search", "{}");
    let line = g.tool_call("c1");
    g.append(&line, false);
    let bare = |g: &mut Guarded, extra: Value| {
        let mut payload = json!({ "binding": g.binding, "method": "tools/call", "params": params("search", "{}") });
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let id = g.world.leaf_call("mcp_call", payload);
        g.never_arrives(id, "")
    };
    let handle = g.log.clone();
    let why = bare(&mut g, json!({ "callId": "c1" }));
    assert!(why.contains("哪一份會話日誌"), "{why}");
    let why = bare(&mut g, json!({ "log": handle }));
    assert!(why.contains("哪一次呼叫"), "{why}");
    let why = bare(&mut g, json!({ "log": null, "callId": "c1" }));
    assert!(why.contains("寫不進去"), "{why}");
    let why = bare(&mut g, json!({ "log": 99, "callId": "c1" }));
    assert!(why.contains("沒有這份會話日誌的寫入把手"), "{why}");
    let why = bare(&mut g, json!({ "log": handle, "callId": "c2" }));
    assert!(why.contains("沒有這次呼叫的紀錄"), "{why}");
    g.passes(Some("c1"), &search);

    // 別份日誌的把手。
    g.open_log("t2");
    let other = g.log.clone();
    assert_ne!(other, handle);
    let why = bare(&mut g, json!({ "log": other, "callId": "c1" }));
    assert!(why.contains("沒有這次呼叫的紀錄"), "{why}");
    g.passes(Some("c2"), &search);

    // 關掉的把手。
    let close = g.world.leaf_call("log_close", json!({ "log": other }));
    g.world.leaf_result(close).1.expect("log_close");
    let why = bare(&mut g, json!({ "log": other, "callId": "c2" }));
    assert!(why.contains("沒有這份會話日誌的寫入把手"), "{why}");
}

#[test]
fn a_call_that_already_has_its_result_is_refused_until_it_is_recorded_again() {
    let mut g = guarded_on("du-done", "free", Some(APPROVAL));
    g.passes(Some("c1"), &write_params());
    let result = g.line("tool/result", json!({ "callId": "c1", "isError": false }));
    g.append(&result, false);
    let id = g.send_bare(Some("c1"), "tools/call", &write_params());
    let why = g.never_arrives(id, "c1");
    assert!(why.contains("已經有結果"), "{why}");
    let again = g.tool_call("c1");
    g.append(&again, false);
    g.passes(Some("c1"), &write_params());
}

/// 寫入執行緒所有日誌共用：卡在別份時，這一份新交的行還排著。磁碟上那一行是舊的，不能讓這一次過關；上一次有沒有結果都一樣。
#[test]
fn a_reused_call_id_waits_for_its_own_line_while_another_log_is_stuck() {
    for (tag, settled) in [("du-reuse", true), ("du-resume", false)] {
        let mut g = guarded_on(tag, "free", Some(APPROVAL));
        g.passes(Some("c1"), &params("write", "{\"n\":1}"));
        let (log, seq) = (g.log.clone(), g.seq);
        g.open_log("t2");
        let release = g.block_first_write_of("t2");
        // 收尾事件一到就寫：執行緒收到這一行就卡住，還沒看到後面的。
        let other = g.line("turn/end", json!({}));
        let mut appends = vec![g.append_unanswered(&other)];
        (g.log, g.seq) = (log, seq);
        if settled {
            let result = g.line("tool/result", json!({ "callId": "c1", "isError": false }));
            appends.push(g.append_unanswered(&result));
        }
        let line = g.tool_call("c1");
        appends.push(g.append_unanswered(&line));
        let second = params("write", "{\"n\":2}");
        let id = g.send_bare(Some("c1"), "tools/call", &second);
        g.host_saw_nothing_yet();
        let _reader = release();
        for append in appends {
            g.world.leaf_result(append).1.expect("寫進去了");
        }
        assert!(g.log_text().contains(&line));
        g.arrives(id, "tools/call", &second);
        g.host_saw_nothing_yet();
    }
}

/// 核准前後各記一行：人核准之後日誌才寫不進去，核准前那一行不算這一次的。
#[test]
fn a_call_recorded_again_after_its_approval_needs_the_new_line_on_disk() {
    let mut g = guarded("du-again");
    let line = g.tool_call("c1");
    g.append(&line, false);
    g.approved("i1", "c1");
    let heal = g.break_log();
    let decided = g.line(
        "approval/decided",
        json!({ "id": "i1", "outcome": "allowed-once" }),
    );
    let again = g.tool_call("c1");
    let append = g.append_unanswered(&format!("{decided}{again}"));
    g.world.leaf_result(append).1.expect_err("寫不進去");
    let id = g.send_bare(Some("c1"), "tools/call", &write_params());
    let why = g.never_arrives(id, "c1");
    assert!(why.contains("寫不進去"), "{why}");
    heal();
    g.passes(Some("c1"), &write_params());
}

#[test]
fn a_call_in_a_batch_the_gate_refused_does_not_count() {
    let mut g = guarded_with("du-gate", "free", Some(APPROVAL), &["--approval-ledger"]);
    let call = g.tool_call("c1");
    g.append_refused(&call);
    g.refused_by_the_gate();
}

/// 上一次的 `tool/call` 在磁碟上、還沒有結果。
#[test]
fn a_reused_call_id_in_a_batch_the_gate_refused_does_not_count() {
    let mut g = guarded_with(
        "du-gate-reuse",
        "free",
        Some(APPROVAL),
        &["--approval-ledger"],
    );
    g.passes(Some("c1"), &params("write", "{\"n\":1}"));
    let call = g.tool_call("c1");
    g.append_refused(&call);
    g.refused_by_the_gate();
}

/// 上一次的結果也在被拒收的那一批裡。
#[test]
fn a_refused_batch_does_not_fall_back_to_the_older_line() {
    let mut g = guarded_with(
        "du-gate-again",
        "free",
        Some(APPROVAL),
        &["--approval-ledger"],
    );
    g.passes(Some("c1"), &params("write", "{\"n\":1}"));
    let result = g.line("tool/result", json!({ "callId": "c1", "isError": false }));
    let call = g.tool_call("c1");
    g.append_refused(&format!("{result}{call}"));
    g.refused_by_the_gate();
}

#[test]
fn three_calls_in_one_batch_all_go_out() {
    let mut g = guarded_on("du-three", "free", Some(APPROVAL));
    let lines: String = ["c1", "c2", "c3"].map(|call| g.tool_call(call)).concat();
    let append = g.append_unanswered(&lines);
    let ids = ["c1", "c2", "c3"].map(|call| {
        g.send_bare(
            Some(call),
            "tools/call",
            &params("write", &format!("{{\"n\":\"{call}\"}}")),
        )
    });
    g.world.leaf_result(append).1.expect("寫進去了");
    for (id, call) in ids.into_iter().zip(["c1", "c2", "c3"]) {
        g.arrives(
            id,
            "tools/call",
            &params("write", &format!("{{\"n\":\"{call}\"}}")),
        );
    }
}

/// 扣住時綁定沒了：回的是葉子會換新綁定再送的那一種錯，不是「已經送出、結果不明」。
#[test]
fn a_binding_that_goes_away_while_its_call_is_held_is_a_missing_binding() {
    let mut g = guarded_on("du-binding", "free", Some(APPROVAL));
    let release = g.block_first_write();
    let line = g.tool_call("c1");
    let append = g.append_unanswered(&line);
    let id = g.send_bare(Some("c1"), "tools/call", "{\"name\":\"write\"}");
    let released = g
        .world
        .leaf_call("mcp_release", json!({ "binding": g.binding }));
    g.world.leaf_result(released).1.expect("release");
    let _reader = release();
    g.world.leaf_result(append).1.expect("寫進去了");
    let (_, outcome) = g.world.leaf_result(id);
    assert_eq!(outcome.expect_err("沒有綁定").code, ErrorCode::BadPayload);
}

#[test]
fn params_with_a_key_it_does_not_know_are_refused() {
    let mut g = guarded("ck-keys");
    for exempt in [
        r#"{"name":"search","NAME":"write","arguments":5,"ARGUMENTS":{"item":"x"}}"#,
        r#"{"name":"search","Name":"write","arguments":{}}"#,
        r#"{"name":"search","arguments":{},"requestState":5,"NAME":"write"}"#,
        r#"{"name":"search","arguments":{},"inputResponses":5,"NAME":"write"}"#,
        r#"{"name":"search","arguments":"x","NAME":"write"}"#,
        r#"{"name":"search","arguments":[],"NAME":"write"}"#,
        r#"{"name":"search","\u004eAME":"write"}"#,
        r#"{"name":"search","arguments":{},"_meta":{}}"#,
        r#"{"name":"search","arguments":5}"#,
        r#"{"name":"search","arguments":"x"}"#,
        r#"{"name":"search","arguments":[]}"#,
        r#"{"name":"search","arguments":null}"#,
        r#"{"name":"search","arguments":true}"#,
    ] {
        g.refused(None, exempt);
    }
    g.approved("i1", "c1");
    for item in ["x", "y"] {
        g.refused(
            Some("c1"),
            &format!(
                r#"{{"name":"write","NAME":"drop","arguments":5,"ARGUMENTS":{{"item":"{item}"}}}}"#
            ),
        );
    }
}

#[test]
fn the_four_known_keys_and_a_missing_arguments_still_go_through() {
    let mut g = guarded("ck-four");
    g.approved("i1", "c1");
    g.passes(Some("c1"), &params("write", "{\"item\":1}"));
    g.passes(
        Some("c1"),
        r#"{"name":"write","arguments":{"item":1},"inputResponses":{},"requestState":"s"}"#,
    );
    g.approved("i2", "c2");
    g.passes(Some("c2"), r#"{"name":"write"}"#);
    g.passes(Some("c3"), r#"{"name":"search"}"#);
    g.passes(
        Some("c3"),
        r#"{"name":"search","requestState":5,"inputResponses":5}"#,
    );
}

#[test]
fn escapes_and_whitespace_are_read_the_same_way() {
    let mut g = guarded("ck-escape");
    let quoted = r#"{"item":"say \"}\" and \\"}"#;
    g.approved("i1", "c1");
    g.passes(Some("c1"), &params("write", quoted));
    g.passes(Some("c3"), &params("search", quoted));
    g.passes(Some("c3"), r#"{"\u006eame":"search"}"#);
    g.approved("i2", "c2");
    g.passes(
        Some("c2"),
        " {\n \"name\" : \"write\" ,\n \"arguments\" \t:  {\"item\": 1}  \n } ",
    );
    g.passes(Some("c2"), &params("write", "{\"item\": 1}"));
}

#[test]
fn auto_refused_approvals_after_a_humans_do_not_push_it_out() {
    for (tag, pairs, tool) in [
        ("ck-bg-256", 256, "mcp__docs__other"),
        ("ck-bg-1000", 1000, "mcp__docs__other"),
        ("ck-bg-plain", 1000, "memory_write"),
    ] {
        let mut g = guarded(tag);
        g.asked("human", WRITE, Some("c1"));
        let mut batch = String::new();
        for i in 0..pairs {
            let id = format!("auto{i}");
            batch += &g.line(
                "approval/asked",
                json!({ "id": id, "toolName": tool, "callId": format!("bg{i}") }),
            );
            batch += &g.line(
                "approval/decided",
                json!({ "id": id, "outcome": "rejected" }),
            );
            if i % 100 == 99 || i + 1 == pairs {
                g.append(&std::mem::take(&mut batch), false);
            }
        }
        g.approve("human");
        g.passes(Some("c1"), &write_params());
    }
}

#[test]
fn a_call_that_may_have_run_is_said_once_and_only_when_calls_are_checked() {
    for (tag, approval, said) in [("un-checked", Some(APPROVAL), 1), ("un-free", None, 0)] {
        let mut g = guarded_on(tag, "docs", approval);
        let result = |g: &mut Guarded, call: &str, code: &str| {
            let data = json!({
                "callId": call, "isError": true, "message": SECRET,
                "error": { "name": "E", "code": code }
            });
            g.line("tool/result", data)
        };
        // 兩批都還沒落盤就餵下一批：前一批不能再餵一次。
        let first = g.tool_call("c1");
        let rest = result(&mut g, "c1", "MCP_UNREACHABLE");
        let turn = g.tool_call("c2") + &result(&mut g, "c2", "MCP_TIMEOUT");
        let sent = [&first, &rest, &turn].map(|lines| g.append_unanswered(lines));
        for id in sent {
            g.world.leaf_result(id).1.expect("log_append");
        }
        g.append("", false);
        let stderr = g.world.rig.stderr_text();
        let lines: Vec<&str> = stderr
            .lines()
            .filter(|line| line.contains("MCP 呼叫結果不明"))
            .collect();
        assert_eq!(lines.len(), said, "{stderr}");
        assert!(lines.iter().all(|line| line.contains("\"c2\"")), "{stderr}");
        assert!(!stderr.contains(SECRET), "{stderr}");
    }
}
