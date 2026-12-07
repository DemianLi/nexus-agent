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
    ConversationCommand, ConversationReport, PROTOCOL_VERSION,
};
use rig::{me, Leaf, Rig, GUARD};
use serde_json::json;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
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
    let mut rig = Rig::launch("ncmcp", tag, "front.sock", |dir, command| {
        command.arg("--host-socket").arg(dir.join("host.sock"));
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
