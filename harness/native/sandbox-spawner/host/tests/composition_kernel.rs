#![cfg_attr(not(target_os = "linux"), allow(dead_code, unused_imports))]

#[path = "common/composition_rig.rs"]
#[allow(dead_code)]
mod rig;

use nexus_host::composition::leaf_exec::{
    encode_report, METHOD_APPLY, METHOD_BEGIN, METHOD_DISPOSE, METHOD_REPORT, METHOD_TREE,
};
use nexus_host::json::Value;
use nexus_host::kernel::leaf::{Outcome, Report};
use nexus_host::pair_protocol::{decode, CallRef, PairMessage, Side, MAX_FRAME};
use nexus_sandbox_spawner::protocol::take_frame_within;
use nexus_sandbox_spawner::supervisor_protocol::{
    ConversationCommand, ConversationReport, PROTOCOL_VERSION,
};
use rig::{me, Leaf, Rig, GUARD};
use serde_json::json;
use std::collections::HashSet;
use std::io::{ErrorKind, Read};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

impl Rig {
    fn start(tag: &str, tree: Option<Value>) -> Rig {
        Rig::start_with_tree_limit(tag, tree, None)
    }

    /// `tree_ms`：整棵樹的時限（`Limits::tree`）改成這麼多毫秒；只有 `test-hooks` 的建置認這個環境變數。
    fn start_with_tree_limit(tag: &str, tree: Option<Value>, tree_ms: Option<u64>) -> Rig {
        let mut rig = Rig::launch("nkern", tag, "front.sock", |dir, command| {
            if let Some(ms) = tree_ms {
                command.env("NEXUS_COMPOSITION_TEST_TREE_MS", ms.to_string());
            }
            if let Some(tree) = tree {
                let path = dir.join("tree.json");
                std::fs::write(&path, tree.to_string()).unwrap();
                command.arg("--tree").arg(path);
            }
        });
        rig.command(&ConversationCommand::Hello {
            version: PROTOCOL_VERSION,
            token: b"token".to_vec(),
            model_requests: 0,
        });
        assert!(matches!(rig.next(), ConversationReport::Hello { .. }));
        rig.command(&ConversationCommand::Leaf { pid: me() });
        rig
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
}

impl Leaf {
    fn join(rig: &Rig) -> Leaf {
        Leaf::join_with(rig, rig::Accept::Anything)
    }

    fn register(&mut self) {
        self.send(&PairMessage::Register {
            tools: Vec::new(),
            hooks: Vec::new(),
        });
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
        "host": if host_tools { json!([{ "name": "tools", "version": "2.0.0" }]) } else { json!([]) },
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

const ECHO: &str = "echo";

fn echo_manifest() -> Value {
    json!({ "name": ECHO, "inject": [{ "service": "tools", "range": "^2.0.0" }] })
}

fn rows_of(configs: &[Value]) -> Value {
    json!({ "rows": configs.iter().map(|config| json!({ "manifest": echo_manifest(), "config": config })).collect::<Vec<_>>() })
}

fn started_empty(tag: &str) -> (Rig, Leaf) {
    let mut rig = Rig::start(
        tag,
        Some(json!({ "host": [{ "name": "tools", "version": "2.0.0" }], "rows": [] })),
    );
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    leaf.begin();
    (rig, leaf)
}

struct Conversation {
    result: Result<Value, (String, String)>,
    commands: Vec<(String, u64, Value)>,
}

impl Leaf {
    fn read_for(&mut self, wait: Duration) -> Option<Option<PairMessage>> {
        self.stream.set_read_timeout(Some(wait)).unwrap();
        let mut chunk = [0u8; 4096];
        let outcome = loop {
            if let Some(payload) = take_frame_within(&mut self.buf, MAX_FRAME).unwrap() {
                break Some(Some(decode(&payload).unwrap()));
            }
            match self.stream.read(&mut chunk) {
                Ok(0) => break Some(None),
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                Err(err) if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    break None
                }
                Err(err) => panic!("讀橋失敗：{err}"),
            }
        };
        // 對方關掉的連線，macOS 對它設逾時回 EINVAL；那時已經讀到 EOF，不用再設。
        if !matches!(outcome, Some(None)) {
            self.stream.set_read_timeout(Some(GUARD)).unwrap();
        }
        outcome
    }

    fn send_call(&mut self, method: &str, payload: Value) -> u64 {
        let id = self.next_call;
        self.next_call += 1;
        self.send(&PairMessage::Call {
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

    fn serve_command(
        &mut self,
        call: CallRef,
        method: &str,
        payload: &Value,
        fail_config: Option<&Value>,
    ) {
        self.answer(call, Value::Null);
        let row = payload["row"].as_u64().unwrap() as u32;
        let era = payload["era"].as_u64().unwrap();
        let seq = payload["seq"].as_u64().unwrap();
        let outcome = match method {
            METHOD_APPLY if fail_config == Some(&payload["config"]) => {
                Outcome::Failed("葉子拒掛".to_string())
            }
            METHOD_APPLY => Outcome::Applied,
            _ => Outcome::Disposed,
        };
        self.send_call(
            METHOD_REPORT,
            encode_report(&Report {
                row,
                era,
                seq,
                outcome,
            }),
        );
    }

    fn tree(
        &mut self,
        payload: Value,
        fail_config: Option<&Value>,
        after: Duration,
    ) -> Conversation {
        let id = self.send_call(METHOD_TREE, payload);
        self.converse(id, fail_config, after)
    }

    /// 送出的 `tree`（呼叫編號 `id`）等結果：途中來的 apply／dispose 照 `serve_command` 回，結果到了之後再等 `after` 看還有沒有指令。
    fn converse(&mut self, id: u64, fail_config: Option<&Value>, after: Duration) -> Conversation {
        let mut commands = Vec::new();
        let mut result = None;
        let mut wait = GUARD;
        loop {
            let Some(message) = self.read_for(wait) else {
                assert!(result.is_some(), "等不到 tree 的結果");
                return Conversation {
                    result: result.unwrap(),
                    commands,
                };
            };
            match message.expect("橋斷了") {
                PairMessage::Call {
                    call,
                    method,
                    payload,
                    ..
                } if method == METHOD_APPLY || method == METHOD_DISPOSE => {
                    commands.push((
                        method.clone(),
                        payload["row"].as_u64().unwrap(),
                        payload["config"].clone(),
                    ));
                    self.serve_command(call, &method, &payload, fail_config);
                }
                PairMessage::Result { call, outcome } if call.id == id => {
                    result =
                        Some(outcome.map_err(|err| (err.code.as_str().to_string(), err.message)));
                    wait = after;
                }
                _ => {}
            }
        }
    }
}

const QUIET: Duration = Duration::from_millis(400);

#[test]
fn a_tree_message_adds_a_row_and_replies_once_it_is_active() {
    let (_rig, mut leaf) = started_empty("tree-add");
    let talk = leaf.tree(rows_of(&[json!({ "prefix": "甲" })]), None, QUIET);
    assert_eq!(talk.result, Ok(Value::Null));
    assert_eq!(
        talk.commands,
        vec![("apply".to_string(), 0, json!({ "prefix": "甲" }))]
    );
}

/// 葉子 `register` 之後就能送 `tree`，不等 `begin` 的回覆：`tree` 比回覆先到時，內核留著，握手完成、第一次填樹之後再處理（#3734）。
#[test]
fn a_tree_message_that_arrives_before_the_begin_reply_waits_for_the_handshake() {
    let mut rig = Rig::start(
        "tree-early",
        Some(json!({ "host": [{ "name": "tools", "version": "2.0.0" }], "rows": [] })),
    );
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    let (begin, handshake) = leaf.call(METHOD_BEGIN);
    let id = leaf.send_call(METHOD_TREE, rows_of(&[json!({ "prefix": "甲" })]));
    leaf.answer(begin, handshake);
    let talk = leaf.converse(id, None, QUIET);
    assert_eq!(talk.result, Ok(Value::Null));
    assert_eq!(
        talk.commands,
        vec![("apply".to_string(), 0, json!({ "prefix": "甲" }))]
    );
}

#[test]
fn a_second_tree_message_while_one_waits_for_the_handshake_is_busy() {
    let mut rig = Rig::start(
        "tree-early-busy",
        Some(json!({ "host": [{ "name": "tools", "version": "2.0.0" }], "rows": [] })),
    );
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    let (begin, handshake) = leaf.call(METHOD_BEGIN);
    let first = leaf.send_call(METHOD_TREE, rows_of(&[json!({ "prefix": "甲" })]));
    let second = leaf.send_call(METHOD_TREE, rows_of(&[json!({ "prefix": "乙" })]));
    match leaf.read() {
        Some(PairMessage::Result { call, outcome }) if call.id == second => {
            assert_eq!(outcome.unwrap_err().code.as_str(), "busy");
        }
        other => panic!("等第二則 tree 的 busy，讀到 {other:?}"),
    }
    leaf.answer(begin, handshake);
    let talk = leaf.converse(first, None, QUIET);
    assert_eq!(talk.result, Ok(Value::Null));
}

#[test]
fn an_identical_tree_message_touches_nothing() {
    let (_rig, mut leaf) = started_empty("tree-same");
    let first = leaf.tree(rows_of(&[json!({ "prefix": "甲" })]), None, QUIET);
    assert_eq!(first.result, Ok(Value::Null));
    let again = leaf.tree(rows_of(&[json!({ "prefix": "甲" })]), None, QUIET);
    assert_eq!(again.result, Ok(Value::Null));
    assert!(again.commands.is_empty(), "{:?}", again.commands);
}

#[test]
fn a_changed_config_mounts_a_new_row_first_and_only_then_disposes_the_old_one() {
    let (_rig, mut leaf) = started_empty("tree-swap");
    leaf.tree(rows_of(&[json!({ "prefix": "甲" })]), None, QUIET);
    let swap = leaf.tree(rows_of(&[json!({ "prefix": "乙" })]), None, QUIET);
    assert_eq!(swap.result, Ok(Value::Null));
    assert_eq!(
        swap.commands,
        vec![
            ("apply".to_string(), 1, json!({ "prefix": "乙" })),
            ("dispose".to_string(), 0, Value::Null),
        ]
    );
}

#[test]
fn a_candidate_the_leaf_refuses_fails_the_message_and_leaves_the_old_row_alone() {
    let (_rig, mut leaf) = started_empty("tree-refused");
    leaf.tree(rows_of(&[json!({ "prefix": "甲" })]), None, QUIET);
    let refuse = json!({ "prefix": "壞" });
    let talk = leaf.tree(rows_of(std::slice::from_ref(&refuse)), Some(&refuse), QUIET);
    let Err((code, message)) = talk.result else {
        panic!("候選被葉子拒了，tree 應該回錯");
    };
    assert_eq!(code, "service_error");
    assert!(message.contains("葉子拒掛"), "{message}");
    assert!(
        talk.commands
            .iter()
            .all(|(method, row, _)| method != "dispose" || *row != 0),
        "舊的那一列不該被收：{:?}",
        talk.commands
    );
}

#[test]
fn a_tree_message_with_an_unknown_field_or_a_bad_row_or_host_is_refused() {
    let (_rig, mut leaf) = started_empty("tree-bad");
    for bad in [
        json!({ "rows": [], "extra": [] }),
        json!({ "rows": [], "host": [{ "name": "nope", "version": "1.0.0" }] }),
        json!({ "rows": [{ "manifest": { "name": "" } }] }),
        json!({ "rows": [{ "manifest": echo_manifest(), "extra": 1 }] }),
        json!({ "rows": [{ "manifest": echo_manifest(), "site": 1 }] }),
        json!({}),
    ] {
        let talk = leaf.tree(bad.clone(), None, Duration::from_millis(50));
        let Err((code, _)) = talk.result else {
            panic!("{bad} 該被拒");
        };
        assert_eq!(code, "bad_payload", "{bad}");
    }
}

const MCP_HOST_SERVICES: [&str; 5] = [
    "mcp.pool@1",
    "mcp.host-row@1",
    "mcp.credentials@1",
    "mcp.sandbox-wrapper@1",
    "mcp.guard-wrapper@1",
];

fn mcp_host() -> Value {
    json!(MCP_HOST_SERVICES
        .iter()
        .map(|name| json!({ "name": name, "version": "1.0.0" }))
        .collect::<Vec<_>>())
}

fn host_taker_manifest(name: &str, declared: &[&str]) -> Value {
    let mut inject = vec![json!({ "service": "tools", "range": "^2.0.0" })];
    inject.extend(declared.iter().map(|service| {
        json!({ "service": service, "range": "^1.0.0", "optional": true, "provider": "host" })
    }));
    json!({ "name": name, "inject": inject })
}

impl Leaf {
    fn take(&mut self, row: &str, service: &str) -> Result<Value, (String, String)> {
        let id = self.send_call(
            nexus_host::composition::leaf_exec::METHOD_TAKE,
            json!({ "row": row, "service": service }),
        );
        loop {
            match self.read().expect("橋斷了") {
                PairMessage::Result { call, outcome } if call.id == id => {
                    return outcome.map_err(|err| (err.code.as_str().to_string(), err.message));
                }
                _ => {}
            }
        }
    }
}

fn mounted_takers(tag: &str) -> (Rig, Leaf) {
    let (rig, mut leaf) = started_empty(tag);
    let tree = json!({
        "host": mcp_host(),
        "rows": [
            { "manifest": host_taker_manifest("declares-all", &MCP_HOST_SERVICES), "config": {} },
            { "manifest": host_taker_manifest("declares-none", &[]), "config": {} },
        ]
    });
    let talk = leaf.tree(tree, None, QUIET);
    assert_eq!(talk.result, Ok(Value::Null), "{:?}", talk.commands);
    (rig, leaf)
}

#[test]
fn every_mcp_interface_is_taken_when_declared_and_denied_when_not() {
    let (rig, mut leaf) = mounted_takers("take-mcp");
    for service in MCP_HOST_SERVICES {
        assert_eq!(
            leaf.take("declares-all", service),
            Ok(Value::Null),
            "{service} 宣告了 provider: host 就放行"
        );
        let Err((code, message)) = leaf.take("declares-none", service) else {
            panic!("{service} 沒宣告就取用該被拒");
        };
        assert_eq!(code, "service_error", "{service}");
        assert!(message.starts_with("denied:"), "{service}：{message}");
        // 回覆先到、稽核行之後才寫；要等這個服務自己的那一行。
        let audited = format!("name: \"declares-none\", service: \"{service}\"");
        assert!(
            rig.wait_stderr(&audited),
            "{service}：稽核沒有 AccessDenied"
        );
        assert!(
            rig.stderr_text()
                .lines()
                .any(|line| line.contains("AccessDenied")
                    && line.contains("declares-none")
                    && line.contains(&format!("service: \"{service}\""))),
            "{service}：稽核沒記到這一筆：{}",
            rig.stderr_text()
        );
    }
}

#[test]
fn a_service_that_is_not_a_host_interface_is_denied_even_to_a_row_that_declares_it() {
    let (_rig, mut leaf) = mounted_takers("take-unknown");
    let Err((_, message)) = leaf.take("declares-all", "someoneElse") else {
        panic!("宿主沒有提供的服務不該放行");
    };
    assert!(message.starts_with("denied:"), "{message}");
}

#[test]
fn a_provider_host_declaration_for_a_service_the_host_does_not_provide_refuses_the_tree() {
    let (_rig, mut leaf) = started_empty("take-bad-decl");
    let talk = leaf.tree(
        json!({ "rows": [{ "manifest": host_taker_manifest("bad", &["notHosted"]), "config": {} }] }),
        None,
        Duration::from_millis(50),
    );
    let Err((code, message)) = talk.result else {
        panic!("宿主沒有的服務宣告成 provider: host，tree 該被拒");
    };
    assert_eq!(code, "bad_payload");
    assert!(message.contains("provider: host"), "{message}");
}

#[test]
fn a_provider_other_than_host_is_refused_by_the_manifest_parser() {
    let (_rig, mut leaf) = started_empty("take-bad-provider");
    let manifest = json!({ "name": "x", "inject": [{ "service": "tools", "provider": "plugin" }] });
    let talk = leaf.tree(
        json!({ "rows": [{ "manifest": manifest, "config": {} }] }),
        None,
        Duration::from_millis(50),
    );
    let Err((code, _)) = talk.result else {
        panic!("provider 只認 host");
    };
    assert_eq!(code, "bad_payload");
}

const ECHO_SITE: &str = "@nexus/plugin-echo/src/index.ts:12";
const EFFECT_SITE: &str = "@nexus/plugin-echo/src/index.ts:20";

fn sited_rows(configs: &[Value]) -> Value {
    json!({ "rows": configs.iter().map(|config| json!({ "manifest": echo_manifest(), "config": config, "site": ECHO_SITE })).collect::<Vec<_>>() })
}

fn started_with_tree_limit(tag: &str, tree_ms: u64) -> (Rig, Leaf) {
    let mut rig = Rig::start_with_tree_limit(
        tag,
        Some(json!({ "host": [{ "name": "tools", "version": "2.0.0" }], "rows": [] })),
        Some(tree_ms),
    );
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    leaf.begin();
    (rig, leaf)
}

impl Leaf {
    fn tree_settling(&mut self, payload: Value) -> (Option<Result<Value, String>>, Vec<Value>) {
        let id = self.send_call(METHOD_TREE, payload);
        self.drive_tree(id, GUARD)
    }

    fn drive_tree(
        &mut self,
        id: u64,
        mut wait: Duration,
    ) -> (Option<Result<Value, String>>, Vec<Value>) {
        let mut held = Vec::new();
        let mut result = None;
        while let Some(message) = self.read_for(wait) {
            match message.expect("橋斷了") {
                PairMessage::Call {
                    call,
                    method,
                    payload,
                    ..
                } if method == METHOD_APPLY => {
                    self.answer(call, Value::Null);
                    let mut report = encode_report(&Report {
                        row: payload["row"].as_u64().unwrap() as u32,
                        era: payload["era"].as_u64().unwrap(),
                        seq: payload["seq"].as_u64().unwrap(),
                        outcome: Outcome::Applied,
                    });
                    report["sites"] = json!([EFFECT_SITE]);
                    self.send_call(METHOD_REPORT, report);
                }
                PairMessage::Call {
                    call,
                    method,
                    payload,
                    ..
                } if method == METHOD_DISPOSE => {
                    self.answer(call, Value::Null);
                    held.push(payload);
                }
                PairMessage::Result { call, outcome } if call.id == id => {
                    result = Some(outcome.map_err(|err| err.message));
                    wait = QUIET;
                }
                _ => {}
            }
        }
        (result, held)
    }

    fn tree_unanswered(&mut self, payload: Value, wait: Duration) -> Vec<Value> {
        self.send_call(METHOD_TREE, payload);
        let mut held = Vec::new();
        while let Some(message) = self.read_for(wait) {
            match message.expect("橋斷了") {
                PairMessage::Call {
                    call,
                    method,
                    payload,
                    ..
                } if method == METHOD_APPLY || method == METHOD_DISPOSE => {
                    self.answer(call, Value::Null);
                    held.push(payload);
                }
                PairMessage::Result { .. } => panic!("候選還沒回報，tree 不該回"),
                _ => {}
            }
        }
        held
    }

    fn report_applied(&mut self, command: &Value) {
        self.send_call(
            METHOD_REPORT,
            encode_report(&applied(
                command["row"].as_u64().unwrap(),
                command["era"].as_u64().unwrap(),
                command["seq"].as_u64().unwrap(),
            )),
        );
    }

    fn report_disposed(&mut self, command: &Value) {
        self.send_call(
            METHOD_REPORT,
            encode_report(&Report {
                row: command["row"].as_u64().unwrap() as u32,
                era: command["era"].as_u64().unwrap(),
                seq: command["seq"].as_u64().unwrap(),
                outcome: Outcome::Disposed,
            }),
        );
    }

    fn cut_within(&mut self, wait: Duration) -> bool {
        let until = Instant::now() + wait;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            if left < Duration::from_millis(1) {
                return false;
            }
            match self.read_for(left) {
                Some(None) => return true,
                Some(Some(_)) => {}
                None => return false,
            }
        }
    }
}

#[test]
fn a_tree_that_does_not_settle_in_time_prints_the_stuck_rows_and_then_cuts_the_leaf() {
    let (rig, mut leaf) = started_with_tree_limit("tree-stuck", 600);
    let (first, _) = leaf.tree_settling(sited_rows(&[json!({ "prefix": "甲" })]));
    assert_eq!(first, Some(Ok(Value::Null)));
    let started = Instant::now();
    let held = leaf.tree_unanswered(
        sited_rows(&[json!({ "prefix": "乙" })]),
        Duration::from_millis(100),
    );
    assert_eq!(held.len(), 1, "{held:?}");
    assert!(leaf.cut_within(GUARD), "過了整棵樹的時限，橋該斷");
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "要在 apply 的時限（10 秒）之前斷：{:?}",
        started.elapsed()
    );
    let err = rig.stderr_text();
    let stuck = err
        .lines()
        .find(|line| line.contains("還沒收斂"))
        .unwrap_or_else(|| panic!("沒寫卡住的樹：{err}"));
    for needle in ["echo（Loading", "leaf-row", ECHO_SITE, EFFECT_SITE] {
        assert!(stuck.contains(needle), "少了 {needle}：{stuck}");
    }
    let printed = err.find("還沒收斂").unwrap();
    let killed = err
        .find("整棵樹逾時")
        .unwrap_or_else(|| panic!("沒走殺葉子的路：{err}"));
    assert!(printed < killed, "要先寫卡住的樹再殺：{err}");
}

#[test]
fn a_tree_that_settles_in_time_is_left_alone() {
    let (rig, mut leaf) = started_with_tree_limit("tree-in-time", 600);
    let (result, _) = leaf.tree_settling(sited_rows(&[json!({ "prefix": "甲" })]));
    assert_eq!(result, Some(Ok(Value::Null)));
    assert!(!leaf.cut_within(Duration::from_millis(1500)));
    assert!(
        !rig.stderr_text().contains("還沒收斂"),
        "{}",
        rig.stderr_text()
    );
}

#[test]
fn a_tree_is_answered_only_after_the_old_row_is_disposed() {
    let (rig, mut leaf) = started_with_tree_limit("tree-waits-dispose", 20_000);
    let (first, _) = leaf.tree_settling(sited_rows(&[json!({ "prefix": "甲" })]));
    assert_eq!(first, Some(Ok(Value::Null)));
    let id = leaf.send_call(METHOD_TREE, sited_rows(&[json!({ "prefix": "乙" })]));
    let (early, held) = leaf.drive_tree(id, QUIET);
    assert_eq!(early, None, "甲還沒收完就回了");
    assert_eq!(held.len(), 1, "甲的 dispose：{held:?}");
    leaf.report_disposed(&held[0]);
    let (second, _) = leaf.drive_tree(id, GUARD);
    assert_eq!(second, Some(Ok(Value::Null)), "{}", rig.stderr_text());
}

#[test]
fn a_tree_whose_old_row_times_out_in_dispose_is_cut_without_a_reply() {
    let (rig, mut leaf) = started_with_tree_limit("tree-dispose-timeout", 30_000);
    let (first, _) = leaf.tree_settling(sited_rows(&[json!({ "prefix": "甲" })]));
    assert_eq!(first, Some(Ok(Value::Null)));
    let id = leaf.send_call(METHOD_TREE, sited_rows(&[json!({ "prefix": "乙" })]));
    let (early, held) = leaf.drive_tree(id, QUIET);
    assert_eq!(early, None);
    assert_eq!(held.len(), 1, "甲的 dispose：{held:?}");
    while let Some(message) = leaf.read_for(GUARD) {
        let Some(message) = message else { return };
        assert!(
            !matches!(message, PairMessage::Result { ref call, .. } if call.id == id),
            "收尾逾時要斷橋，不能回成功：{}",
            rig.stderr_text()
        );
    }
    panic!("收尾逾時沒有斷橋：{}", rig.stderr_text());
}

impl Leaf {
    fn drive_rows(
        &mut self,
        id: u64,
        outcome: impl Fn(&str) -> Option<Outcome>,
    ) -> (Option<Result<Value, String>>, Vec<Value>) {
        let mut unreported = HashSet::new();
        let mut held = Vec::new();
        let mut result = None;
        let mut wait = GUARD;
        while let Some(message) = self.read_for(wait) {
            match message.expect("橋斷了") {
                PairMessage::Call {
                    call,
                    method,
                    payload,
                    ..
                } if method == METHOD_APPLY || method == METHOD_DISPOSE => {
                    self.answer(call, Value::Null);
                    let row = payload["row"].as_u64().unwrap() as u32;
                    let outcome = if method == METHOD_APPLY {
                        outcome(payload["plugin"].as_str().unwrap())
                    } else {
                        (!unreported.contains(&row)).then_some(Outcome::Disposed)
                    };
                    match outcome {
                        Some(outcome) => {
                            self.send_call(
                                METHOD_REPORT,
                                encode_report(&Report {
                                    row,
                                    era: payload["era"].as_u64().unwrap(),
                                    seq: payload["seq"].as_u64().unwrap(),
                                    outcome,
                                }),
                            );
                        }
                        None => {
                            unreported.insert(row);
                            held.push(payload);
                        }
                    }
                    wait = QUIET;
                }
                PairMessage::Result { call, outcome } if call.id == id => {
                    result = Some(outcome.map_err(|err| err.message));
                    wait = QUIET;
                }
                _ => {}
            }
        }
        (result, held)
    }
}

fn greeting_rows(prefix: &str) -> Value {
    json!({ "rows": [
        { "manifest": { "name": "greeting", "provides": [{ "name": "greet", "version": "1.0.0" }] }, "config": { "prefix": prefix } },
        { "manifest": { "name": "greeted", "inject": [{ "service": "greet", "range": "^1.0.0" }] }, "config": {} },
    ] })
}

#[test]
fn a_tree_is_answered_only_after_the_dependent_row_is_applied_again() {
    let (rig, mut leaf) = started_with_tree_limit("tree-waits-reapply", 30_000);
    let id = leaf.send_call(METHOD_TREE, greeting_rows("甲"));
    let (first, _) = leaf.drive_rows(id, |_| Some(Outcome::Applied));
    assert_eq!(first, Some(Ok(Value::Null)), "{}", rig.stderr_text());

    let id = leaf.send_call(METHOD_TREE, greeting_rows("乙"));
    let (early, held) =
        leaf.drive_rows(id, |name| (name == "greeting").then_some(Outcome::Applied));
    assert_eq!(early, None, "依賴列還在掛就回了");
    assert_eq!(held.len(), 1, "{held:?}");
    leaf.report_applied(&held[0]);
    let (second, _) = leaf.drive_tree(id, GUARD);
    assert_eq!(second, Some(Ok(Value::Null)), "{}", rig.stderr_text());
}

#[test]
fn a_failed_commit_is_answered_at_once_and_a_leftover_still_applying_is_not_waited_for() {
    let (rig, mut leaf) = started_with_tree_limit("tree-failed", 30_000);
    let rows = |names: &[&str]| json!({ "rows": names.iter().map(|name| json!({ "manifest": { "name": name }, "config": {} })).collect::<Vec<_>>() });
    let id = leaf.send_call(METHOD_TREE, rows(&["bad", "slow"]));
    let (failed, held) = leaf.drive_rows(id, |name| {
        (name == "bad").then(|| Outcome::Failed("壞了".to_string()))
    });
    let Some(Err(message)) = failed else {
        panic!("失敗的提交要當場回：{failed:?}\n{}", rig.stderr_text());
    };
    assert!(message.contains("bad"), "{message}");
    assert!(!held.is_empty(), "slow 的 apply 還扣著");

    let id = leaf.send_call(METHOD_TREE, rows(&["slow"]));
    let (next, _) = leaf.drive_rows(id, |_| Some(Outcome::Applied));
    assert_eq!(next, Some(Ok(Value::Null)), "{}", rig.stderr_text());
}

#[test]
fn a_leftover_still_disposing_is_not_waited_for() {
    let (rig, mut leaf) = started_with_tree_limit("tree-leftover-dispose", 30_000);
    let rows = |names: &[&str]| json!({ "rows": names.iter().map(|name| json!({ "manifest": { "name": name }, "config": {} })).collect::<Vec<_>>() });
    let id = leaf.send_call(METHOD_TREE, rows(&["bad", "slow"]));
    let mut slow = None;
    let mut bad = None;
    while slow.is_none() || bad.is_none() {
        let (call, payload) = leaf.call(METHOD_APPLY);
        leaf.answer(call, Value::Null);
        if payload["plugin"] == "slow" {
            slow = Some(payload);
        } else {
            bad = Some(payload);
        }
    }
    leaf.report_applied(&slow.unwrap());
    let bad = bad.unwrap();
    leaf.send_call(
        METHOD_REPORT,
        encode_report(&Report {
            row: bad["row"].as_u64().unwrap() as u32,
            era: bad["era"].as_u64().unwrap(),
            seq: bad["seq"].as_u64().unwrap(),
            outcome: Outcome::Failed("壞了".to_string()),
        }),
    );
    let (failed, held) = leaf.drive_tree(id, QUIET);
    assert!(matches!(failed, Some(Err(_))), "{failed:?}");
    assert!(!held.is_empty(), "slow 的 dispose 還扣著");

    let id = leaf.send_call(METHOD_TREE, rows(&["slow"]));
    let (next, _) = leaf.drive_rows(id, |_| Some(Outcome::Applied));
    assert_eq!(next, Some(Ok(Value::Null)), "{}", rig.stderr_text());
}

#[test]
fn a_failed_commit_is_answered_while_a_row_is_still_applying_on_a_new_leaf() {
    let (mut rig, mut first) = started_with_tree_limit("tree-failed-reapply", 30_000);
    let rows = |names: &[&str]| json!({ "rows": names.iter().map(|name| json!({ "manifest": { "name": name }, "config": {} })).collect::<Vec<_>>() });
    let id = first.send_call(METHOD_TREE, rows(&["kept"]));
    let (filled, _) = first.drive_rows(id, |_| Some(Outcome::Applied));
    assert_eq!(filled, Some(Ok(Value::Null)), "{}", rig.stderr_text());
    drop(first);

    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    leaf.begin();
    let (call, _) = leaf.call(METHOD_APPLY);
    leaf.answer(call, Value::Null);

    let id = leaf.send_call(METHOD_TREE, rows(&["kept", "bad"]));
    let (failed, _) = leaf.drive_rows(id, |_| Some(Outcome::Failed("壞了".to_string())));
    assert!(matches!(failed, Some(Err(_))), "{failed:?}");
}

#[test]
fn a_tree_still_waiting_when_shutdown_starts_is_answered_with_an_error() {
    let (rig, mut leaf) = started_with_tree_limit("tree-shutdown", 30_000);
    let (first, _) = leaf.tree_settling(sited_rows(&[json!({ "prefix": "甲" })]));
    assert_eq!(first, Some(Ok(Value::Null)));
    let id = leaf.send_call(METHOD_TREE, sited_rows(&[json!({ "prefix": "乙" })]));
    let (early, _) = leaf.drive_tree(id, QUIET);
    assert_eq!(early, None);
    let pid = rig.child.id().to_string();
    assert!(Command::new("kill")
        .args(["-TERM", &pid])
        .status()
        .unwrap()
        .success());
    let (reply, _) = leaf.drive_tree(id, QUIET);
    let Some(Err(message)) = reply else {
        panic!("收尾中要回錯：{reply:?}\n{}", rig.stderr_text());
    };
    assert!(message.contains("關機"), "{message}");
}

/// 提交還沒有結果就關機：拆樹會讓提交失敗，回的仍是關機那一句，不是拆樹引出的提交錯誤。
#[test]
fn a_tree_still_committing_when_shutdown_starts_keeps_the_shutdown_error() {
    let (rig, mut leaf) = started_with_tree_limit("tree-shutdown-early", 30_000);
    let (first, _) = leaf.tree_settling(sited_rows(&[json!({ "prefix": "甲" })]));
    assert_eq!(first, Some(Ok(Value::Null)));
    let id = leaf.send_call(METHOD_TREE, sited_rows(&[json!({ "prefix": "乙" })]));
    let (early, held) = leaf.drive_rows(id, |_| None);
    assert_eq!(early, None);
    assert_eq!(held.len(), 1, "{held:?}");
    let pid = rig.child.id().to_string();
    assert!(Command::new("kill")
        .args(["-TERM", &pid])
        .status()
        .unwrap()
        .success());
    let (reply, _) = leaf.drive_rows(id, |_| None);
    let Some(Err(message)) = reply else {
        panic!("收尾中要回錯：{reply:?}\n{}", rig.stderr_text());
    };
    assert!(message.contains("關機"), "{message}");
}

#[test]
fn a_new_tree_before_the_limit_restarts_the_clock() {
    const LIMIT: u64 = 2000;
    let mut rig = Rig::start_with_tree_limit("tree-superseded", Some(echo_tree(true)), Some(LIMIT));
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    leaf.begin();
    expect_apply(&mut leaf);
    let filled = Instant::now();
    std::thread::sleep(Duration::from_millis(LIMIT / 2));
    leaf.send_call(METHOD_TREE, rows_of(&[json!({ "prefix": "乙" })]));
    let watch = Duration::from_millis(LIMIT * 5 / 4).saturating_sub(filled.elapsed());
    assert!(
        !leaf.cut_within(watch),
        "照第一次填樹起算的時限到了就斷：沒有重新起算"
    );
    assert!(leaf.cut_within(GUARD), "照新的那一則起算的時限到了該斷");
}

fn stuck_line(rig: &Rig) -> String {
    let err = rig.stderr_text();
    err.lines()
        .find(|line| line.contains("還沒收斂"))
        .unwrap_or_else(|| panic!("沒寫卡住的樹：{err}"))
        .to_string()
}

#[test]
fn the_stuck_tree_lists_only_rows_that_have_not_settled_and_no_failure_message() {
    const SECRET: &str = "插件自己的錯誤訊息";
    let tools = json!([{ "service": "tools", "range": "^2.0.0" }]);
    let mut rig = Rig::start_with_tree_limit(
        "tree-only-stuck",
        Some(json!({
            "host": [{ "name": "tools", "version": "2.0.0" }],
            "rows": [
                { "manifest": echo_manifest(), "config": { "prefix": "甲" } },
                { "manifest": { "name": "boom", "inject": tools }, "config": {} },
            ]
        })),
        Some(600),
    );
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    leaf.begin();
    while let Some(message) = leaf.read_for(Duration::from_millis(100)) {
        match message.expect("橋斷了") {
            PairMessage::Call {
                call,
                method,
                payload,
                ..
            } if method == METHOD_APPLY => {
                leaf.answer(call, Value::Null);
                if payload["plugin"] == "boom" {
                    leaf.send_call(
                        METHOD_REPORT,
                        encode_report(&Report {
                            row: payload["row"].as_u64().unwrap() as u32,
                            era: payload["era"].as_u64().unwrap(),
                            seq: payload["seq"].as_u64().unwrap(),
                            outcome: Outcome::Failed(SECRET.to_string()),
                        }),
                    );
                }
            }
            _ => {}
        }
    }
    assert!(leaf.cut_within(GUARD), "過了整棵樹的時限，橋該斷");
    let stuck = stuck_line(&rig);
    assert!(stuck.contains("卡住 1 列：echo（Loading"), "{stuck}");
    assert!(!stuck.contains("boom"), "掛不上的列算收斂：{stuck}");
    assert!(!stuck.contains(SECRET), "錯誤訊息不進卡住的樹：{stuck}");
}

#[test]
fn a_row_stuck_in_dispose_lists_the_effect_it_is_still_disposing() {
    let (rig, mut leaf) = started_with_tree_limit("tree-disposing", 600);
    let (first, _) = leaf.tree_settling(sited_rows(&[json!({ "prefix": "甲" })]));
    assert_eq!(first, Some(Ok(Value::Null)));
    let id = leaf.send_call(METHOD_TREE, sited_rows(&[json!({ "prefix": "乙" })]));
    let (second, held) = leaf.drive_tree(id, QUIET);
    assert_eq!(second, None, "甲還沒收完就回了");
    assert_eq!(held.len(), 1, "甲的 dispose：{held:?}");
    assert!(leaf.cut_within(GUARD), "甲一直收不完，過了時限橋該斷");
    let stuck = stuck_line(&rig);
    assert!(stuck.contains("卡住 1 列：echo（"), "{stuck}");
    assert!(stuck.contains("effect [leaf-row]"), "{stuck}");
}

#[test]
fn the_first_fill_of_a_new_composition_starts_the_clock() {
    let mut rig = Rig::start_with_tree_limit("tree-first-fill", Some(echo_tree(true)), Some(600));
    let mut leaf = Leaf::join(&rig);
    leaf.register();
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
    leaf.begin();
    expect_apply(&mut leaf);
    let started = Instant::now();
    assert!(leaf.cut_within(GUARD), "第一次填樹沒收斂，過了時限橋該斷");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "要在 apply 的時限（10 秒）之前斷：{:?}",
        started.elapsed()
    );
    assert!(stuck_line(&rig).contains("echo（Loading"));
}

#[test]
fn a_leaf_that_goes_away_stops_the_clock() {
    let (rig, mut leaf) = started_with_tree_limit("tree-leaf-gone", 600);
    let held = leaf.tree_unanswered(
        sited_rows(&[json!({ "prefix": "甲" })]),
        Duration::from_millis(100),
    );
    assert_eq!(held.len(), 1, "{held:?}");
    drop(leaf);
    std::thread::sleep(Duration::from_millis(1500));
    assert!(
        !rig.stderr_text().contains("還沒收斂"),
        "葉子走了不算樹逾時：{}",
        rig.stderr_text()
    );
}

#[test]
fn a_row_sent_without_a_site_drops_the_one_its_name_had() {
    let (rig, mut leaf) = started_with_tree_limit("tree-site-cleared", 600);
    let (first, _) = leaf.tree_settling(sited_rows(&[json!({ "prefix": "甲" })]));
    assert_eq!(first, Some(Ok(Value::Null)));
    leaf.tree_unanswered(
        rows_of(&[json!({ "prefix": "乙" })]),
        Duration::from_millis(100),
    );
    assert!(leaf.cut_within(GUARD));
    let stuck = stuck_line(&rig);
    assert!(stuck.contains("echo（Loading"), "{stuck}");
    assert!(
        !stuck.contains(ECHO_SITE),
        "新的 tree 沒帶 site，舊的不留：{stuck}"
    );
}

#[test]
fn the_sites_a_name_shows_are_those_of_its_latest_report() {
    let (rig, mut leaf) = started_with_tree_limit("tree-site-latest", 600);
    let (first, _) = leaf.tree_settling(sited_rows(&[json!({ "prefix": "甲" })]));
    assert_eq!(first, Some(Ok(Value::Null)));
    leaf.send_call(METHOD_TREE, rows_of(&[json!({ "prefix": "乙" })]));
    while let Some(message) = leaf.read_for(Duration::from_millis(200)) {
        match message.expect("橋斷了") {
            PairMessage::Call {
                call,
                method,
                payload,
                ..
            } if method == METHOD_APPLY => {
                leaf.answer(call, Value::Null);
                leaf.send_call(
                    METHOD_REPORT,
                    encode_report(&Report {
                        row: payload["row"].as_u64().unwrap() as u32,
                        era: payload["era"].as_u64().unwrap(),
                        seq: payload["seq"].as_u64().unwrap(),
                        outcome: Outcome::Applied,
                    }),
                );
            }
            PairMessage::Call { call, method, .. } if method == METHOD_DISPOSE => {
                leaf.answer(call, Value::Null);
            }
            _ => {}
        }
    }
    assert!(leaf.cut_within(GUARD), "甲一直收不完，過了時限橋該斷");
    let stuck = stuck_line(&rig);
    assert!(
        stuck.contains("登記位置 []"),
        "乙的回報沒帶位置，蓋掉甲那一則：{stuck}"
    );
}
