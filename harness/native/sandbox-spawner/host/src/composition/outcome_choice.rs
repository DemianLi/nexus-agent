//! `tool/outcome-choice`（使用者對「結果不明」的選擇）寫進日誌之前的核對。
//!
//! 人答了之後，組合行程自己的問題簿交一張[回條](Receipt)進來；葉子要寫的那一行要跟回條組出來的一模一樣才收。只有兩種收：
//! 有回條的，和分叉從來源日誌原樣抄來的。兩種主迴圈都核，跟 [`super::approval_gate`] 開不開無關。

use std::collections::{HashMap, VecDeque};

use serde_json::{json, Value};

use super::approval_gate::Source;
use super::approval_port::{keep, parse_line};
use crate::session_log::is_outcome_choice_line;

/// 日誌裡的一次呼叫，同 `session-log.ts` 的 `LoggedCallRef`。
#[derive(Debug, Clone)]
pub struct CallRef {
    /// 子代理的會話 id；這條對話自己的日誌是 `None`。
    pub child: Option<String>,
    /// 第一行 `tool/call` 的 `seq`。
    pub seq: u64,
    /// 落單的代理對換成幾個 U+FFFD 都可以，見 [`fold_replacements`]。
    pub call_id: String,
    pub tool_name: String,
}

#[derive(Debug, Clone)]
#[cfg_attr(not(test), expect(dead_code))]
pub enum Unknown {
    Call(CallRef),
    /// 讀不到的那一份子代理日誌。
    Unreadable {
        child: String,
    },
}

#[derive(Debug, Clone, Copy)]
#[cfg_attr(not(test), expect(dead_code))]
pub enum Choice {
    Done,
    Redo,
    Stop,
}

#[derive(Debug, Clone)]
pub struct Answer {
    pub unknown: Unknown,
    pub choice: Choice,
}

/// 一題的答案。每一筆 `answers` 對每一個 `currents` 各准寫一行。
#[derive(Debug, Clone)]
pub struct Receipt {
    pub question: String,
    /// 這一題擋下的每一筆。
    pub currents: Vec<CallRef>,
    pub answers: Vec<Answer>,
}

impl CallRef {
    fn to_value(&self) -> Value {
        let mut value = json!({
            "seq": self.seq, "callId": self.call_id, "toolName": self.tool_name
        });
        if let Some(child) = &self.child {
            value["child"] = child.as_str().into();
        }
        value
    }
}

impl Receipt {
    /// 這張回條准的每一行的 `data`，不含 `interruptId`。
    fn lines(&self) -> Vec<Value> {
        let line = |answer: &Answer, current: &CallRef| {
            let unknown = match &answer.unknown {
                Unknown::Call(call) => call.to_value(),
                Unknown::Unreadable { child } => json!({ "child": child, "unreadable": true }),
            };
            let choice = match answer.choice {
                Choice::Done => "done",
                Choice::Redo => "redo",
                Choice::Stop => "stop",
            };
            comparable(json!({
                "question": self.question, "unknown": unknown, "choice": choice,
                "current": current.to_value()
            }))
        };
        self.answers
            .iter()
            .flat_map(|answer| {
                self.currents
                    .iter()
                    .map(move |current| line(answer, current))
            })
            .collect()
    }
}

/// `callId` 裡落單的代理對在這一側表示不了，換成幾個 U+FFFD 看走哪條路（照碼元是一個，照 WTF-8 的位元組是三個；葉子自己記著的
/// 還是 `\ud800`）。連續的收成一個再比，不然對不上會讓整份日誌停寫；認身分靠 `child` 加 `seq`。
fn fold_replacements(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for next in text.chars() {
        if next != '\u{fffd}' || !out.ends_with('\u{fffd}') {
            out.push(next);
        }
    }
    out
}

fn comparable(mut data: Value) -> Value {
    for call in ["unknown", "current"] {
        if let Some(Value::String(id)) = data.pointer_mut(&format!("/{call}/callId")) {
            *id = fold_replacements(id);
        }
    }
    data
}

/// 還沒寫進日誌的回條。一張回條的每一行寫過就用掉。
#[derive(Default)]
pub struct Receipts {
    waiting: VecDeque<Vec<Value>>,
}

/// [`Receipts::check`] 收下的那一批要用掉的行。
#[derive(Debug, Default)]
pub struct Used(Vec<Value>);

impl Receipts {
    pub fn answered(&mut self, receipt: &Receipt) {
        keep(&mut self.waiting, receipt.lines());
    }

    pub fn disconnected(&mut self) {
        self.waiting.clear();
    }

    pub fn consume(&mut self, used: &Used) {
        for lines in &mut self.waiting {
            lines.retain(|line| !used.0.contains(line));
        }
        self.waiting.retain(|lines| !lines.is_empty());
    }

    /// 核一批，不用掉回條；呼叫端確定整批都收才叫 [`Receipts::consume`]。`child_log` 是這份日誌屬於子代理；
    /// `source` 是分叉的來源，只有新日誌的第一批有。
    pub fn check(
        &self,
        batch: &[u8],
        child_log: bool,
        source: Option<&Source>,
    ) -> Result<Used, String> {
        // 沒有換行的尾巴會跟下一批接成一行，那一行就沒有人看過。
        if !batch.is_empty() && !batch.ends_with(b"\n") {
            return Err("這一批不是以換行結尾".to_string());
        }
        let mut used = Used::default();
        let mut inherited = None;
        for line in batch.split(|&byte| byte == b'\n') {
            if !is_outcome_choice_line(line) {
                continue;
            }
            let refused = |why: &str| format!("tool/outcome-choice {why}");
            if child_log {
                return Err(refused("只能寫進主對話的日誌"));
            }
            let event = parse_line(line).map_err(|_| refused("那一行解不開"))?;
            if event.get("ignorable").is_some() {
                return Err(refused("不能帶 ignorable"));
            }
            let mut data = event["data"].clone();
            let interrupt = data
                .as_object_mut()
                .and_then(|data| data.remove("interruptId"));
            if interrupt
                .as_ref()
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
            {
                return Err(refused("的 interruptId 要是非空字串"));
            }
            let data = comparable(data);
            if !used.0.contains(&data) && self.waiting.iter().flatten().any(|line| *line == data) {
                used.0.push(data);
                continue;
            }
            let Some(source) = source else {
                return Err(refused("沒有對應的回條"));
            };
            let found = match &inherited {
                Some(found) => found,
                None => inherited.insert(choices_in(source)?),
            };
            let seq = event["seq"].as_u64();
            if seq.and_then(|seq| found.get(&seq)) != Some(&event["data"]) {
                return Err(refused("和來源日誌記的不一樣"));
            }
        }
        Ok(used)
    }
}

fn choices_in(source: &Source) -> Result<HashMap<u64, Value>, String> {
    let body = source.body()?;
    Ok(body
        .split(|&byte| byte == b'\n')
        .filter(|line| is_outcome_choice_line(line))
        .filter_map(|line| parse_line(line).ok())
        .filter_map(|event| Some((event["seq"].as_u64()?, event["data"].clone())))
        .collect())
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};

    use super::super::log_port::LogPort;
    use super::*;
    use crate::session_log::{tool_event, ToolEvent};

    const QUESTION: &str = "0123456789abcdef0123456789abcdef";

    fn call(seq: u64, name: &str) -> CallRef {
        CallRef {
            child: None,
            seq,
            call_id: format!("c{seq}"),
            tool_name: name.into(),
        }
    }

    fn answer(unknown: Unknown, choice: Choice) -> Answer {
        Answer { unknown, choice }
    }

    fn receipt(currents: &[u64], answers: Vec<Answer>) -> Receipt {
        Receipt {
            question: QUESTION.into(),
            currents: currents.iter().map(|&seq| call(seq, "now")).collect(),
            answers,
        }
    }

    fn done_on_first(currents: &[u64]) -> Receipt {
        receipt(
            currents,
            vec![answer(Unknown::Call(call(1, "old")), Choice::Done)],
        )
    }

    fn choice_data(current: u64) -> Value {
        json!({
            "question": QUESTION, "interruptId": "i1",
            "unknown": { "seq": 1, "callId": "c1", "toolName": "old" },
            "choice": "done",
            "current": { "seq": current, "callId": format!("c{current}"), "toolName": "now" }
        })
    }

    fn event(seq: u64, kind: &str, data: &Value) -> String {
        let line = json!({ "type": kind, "seq": seq, "time": 1, "data": data });
        format!("{line}\n")
    }

    fn choice_line(seq: u64, data: &Value) -> String {
        event(seq, "tool/outcome-choice", data)
    }

    struct Logs {
        root: PathBuf,
        port: Option<LogPort>,
        calls: u64,
    }

    impl Drop for Logs {
        fn drop(&mut self) {
            self.port.take().unwrap().stop();
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    impl Logs {
        /// 不開核准帳本，也不開 MCP 核准檢查。
        fn start(tag: &str) -> Logs {
            Logs::start_with(tag, false)
        }

        fn start_with(tag: &str, approval_ledger: bool) -> Logs {
            let root = std::env::temp_dir().join(format!("noc-{tag}-{}", std::process::id()));
            Logs {
                port: Some(LogPort::start(root.clone(), approval_ledger, false).unwrap()),
                root,
                calls: 0,
            }
        }

        fn port(&mut self) -> &mut LogPort {
            self.port.as_mut().unwrap()
        }

        fn call(&mut self, method: &str, payload: &Value) -> Result<Value, String> {
            self.calls += 1;
            let call = self.calls;
            self.port().call(call, method, payload);
            self.port().outcome().map_err(|error| error.message)
        }

        fn names(&self, id: &str) -> Value {
            json!({
                "root": self.root, "id": id, "project": "p", "directory": id,
                "log": "session.v58.jsonl", "tombstone": format!("{id}.header.json"),
            })
        }

        fn create(&mut self, id: &str, lineage: &Value) -> Value {
            let mut header = json!({ "type": "session", "version": 58, "id": id, "createdAt": 1 });
            header
                .as_object_mut()
                .unwrap()
                .extend(lineage.as_object().unwrap().clone());
            let mut payload = self.names(id);
            payload["header"] = format!("{header}\n").into();
            payload["sourceDirectory"] = lineage["parentSession"].clone();
            self.call("log_open", &payload).unwrap()["log"].clone()
        }

        fn append(&mut self, log: &Value, lines: &str) -> Result<(), String> {
            self.call("log_append", &json!({ "log": log, "lines": lines }))
                .map(|_| ())
        }

        fn refused(&mut self, log: &Value, lines: &str, want: &str) {
            let why = self.append(log, lines).unwrap_err();
            assert!(why.starts_with("approval_refused: "), "{why}");
            assert!(why.contains(want), "{why}");
        }

        fn body(&self, id: &str) -> String {
            let text = std::fs::read_to_string(self.root.join(format!("p/{id}/session.v58.jsonl")));
            let text = text.unwrap();
            text.split_once('\n').unwrap().1.to_owned()
        }
    }

    fn top() -> Value {
        json!({})
    }

    #[test]
    fn a_card_with_three_unknowns_writes_three_lines() {
        let mut logs = Logs::start("three");
        let child = CallRef {
            child: Some("t/sub".into()),
            ..call(7, "now")
        };
        let gone = Unknown::Unreadable {
            child: "t/gone".into(),
        };
        logs.port().answered(receipt(
            &[9],
            vec![
                answer(Unknown::Call(call(1, "old")), Choice::Done),
                answer(Unknown::Call(child), Choice::Redo),
                answer(gone, Choice::Stop),
            ],
        ));
        let current = json!({ "seq": 9, "callId": "c9", "toolName": "now" });
        let line = |seq, unknown: Value, choice: &str| {
            let data = json!({
                "question": QUESTION, "interruptId": "i1", "unknown": unknown,
                "choice": choice, "current": current
            });
            choice_line(seq, &data)
        };
        let lines = [
            line(
                0,
                json!({ "seq": 1, "callId": "c1", "toolName": "old" }),
                "done",
            ),
            line(
                1,
                json!({ "child": "t/sub", "seq": 7, "callId": "c7", "toolName": "now" }),
                "redo",
            ),
            line(2, json!({ "child": "t/gone", "unreadable": true }), "stop"),
        ];
        let log = logs.create("t", &top());
        logs.append(&log, &lines[0]).unwrap();
        logs.append(&log, &(lines[1].clone() + &lines[2])).unwrap();
        assert_eq!(logs.body("t"), lines.concat());
    }

    #[test]
    fn every_current_of_a_question_is_written_once() {
        let mut logs = Logs::start("currents");
        logs.port().answered(done_on_first(&[9, 10]));
        let log = logs.create("t", &top());
        logs.append(&log, &choice_line(0, &choice_data(9))).unwrap();
        let mut other_card = choice_data(10);
        other_card["interruptId"] = "i2".into();
        logs.append(&log, &choice_line(1, &other_card)).unwrap();
        let before = logs.body("t");
        logs.refused(&log, &choice_line(2, &choice_data(9)), "沒有對應的回條");
        assert_eq!(logs.body("t"), before);
    }

    #[test]
    fn receipts_wait_side_by_side_and_used_ones_make_room() {
        let mut logs = Logs::start("several");
        logs.port().answered(done_on_first(&[9]));
        let log = logs.create("t", &top());
        let many = 300;
        for seq in 0..many {
            logs.port().answered(done_on_first(&[100 + seq]));
            let line = choice_line(seq, &choice_data(100 + seq));
            logs.append(&log, &line).unwrap();
        }
        logs.append(&log, &choice_line(many, &choice_data(9)))
            .unwrap();

        logs.port().answered(done_on_first(&[10]));
        logs.port().answered(done_on_first(&[11]));
        let second = choice_line(many + 1, &choice_data(11));
        logs.append(&log, &second).unwrap();
        let again = choice_line(many + 2, &choice_data(11));
        logs.refused(&log, &again, "沒有對應的回條");
    }

    #[test]
    fn only_repeated_replacement_characters_are_folded() {
        assert_eq!(
            fold_replacements("aa\u{fffd}\u{fffd}\u{fffd}11\u{fffd}"),
            "aa\u{fffd}11\u{fffd}"
        );
    }

    #[test]
    fn a_line_that_differs_from_its_receipt_writes_nothing() {
        type Change = fn(&mut Value);
        let changes: [(&str, Change); 16] = [
            ("question", |d| {
                d["question"] = "0".repeat(32).into();
            }),
            ("choice", |d| d["choice"] = "redo".into()),
            ("unknown.seq", |d| d["unknown"]["seq"] = 2.into()),
            ("unknown.callId", |d| d["unknown"]["callId"] = "x".into()),
            ("unknown.toolName", |d| {
                d["unknown"]["toolName"] = "x".into();
            }),
            ("unknown.child", |d| d["unknown"]["child"] = "x".into()),
            ("current.seq", |d| d["current"]["seq"] = 8.into()),
            ("current.callId", |d| d["current"]["callId"] = "x".into()),
            ("current.toolName", |d| {
                d["current"]["toolName"] = "x".into();
            }),
            ("current.child", |d| d["current"]["child"] = "x".into()),
            ("unreadable", |d| {
                d["unknown"] = json!({ "child": "t/gone", "unreadable": true });
            }),
            ("extra", |d| d["note"] = 1.into()),
            ("extra in current", |d| d["current"]["note"] = 1.into()),
            ("empty interruptId", |d| d["interruptId"] = "".into()),
            ("interruptId type", |d| d["interruptId"] = 1.into()),
            ("no interruptId", |d| {
                d.as_object_mut().unwrap().remove("interruptId");
            }),
        ];
        let mut logs = Logs::start("differs");
        logs.port().answered(done_on_first(&[9]));
        for (index, (what, change)) in changes.into_iter().enumerate() {
            let id = format!("t{index}");
            let log = logs.create(&id, &top());
            let before = event(0, "turn/start", &json!({}));
            logs.append(&log, &before).unwrap();
            let mut data = choice_data(9);
            change(&mut data);
            let batch = event(1, "turn/start", &json!({})) + &choice_line(2, &data);
            let why = logs.append(&log, &batch).expect_err(what);
            assert!(why.starts_with("approval_refused: "), "{what}: {why}");
            assert_eq!(logs.body(&id), before, "{what}");
        }
        let log = logs.create("same", &top());
        logs.append(&log, &choice_line(0, &choice_data(9))).unwrap();

        let gone = Unknown::Unreadable {
            child: "t/gone".into(),
        };
        logs.port()
            .answered(receipt(&[9], vec![answer(gone, Choice::Done)]));
        let mut data = choice_data(9);
        for (id, unknown) in [
            ("missing", json!({ "child": "t/gone" })),
            ("false", json!({ "child": "t/gone", "unreadable": false })),
        ] {
            let log = logs.create(id, &top());
            data["unknown"] = unknown;
            logs.refused(&log, &choice_line(0, &data), "沒有對應的回條");
            assert!(!logs.root.join("p").join(id).exists(), "{id}");
        }
        let log = logs.create("gone", &top());
        data["unknown"] = json!({ "child": "t/gone", "unreadable": true });
        logs.append(&log, &choice_line(0, &data)).unwrap();
    }

    #[test]
    fn a_batch_that_cannot_be_trusted_is_refused_whole() {
        let mut logs = Logs::start("batch");
        let good = choice_line(0, &choice_data(9));
        let none = logs.create("none", &top());
        logs.refused(&none, &good, "沒有對應的回條");

        logs.port().answered(done_on_first(&[9]));
        let twice = logs.create("twice", &top());
        let batch = good.clone() + &choice_line(1, &choice_data(9));
        logs.refused(&twice, &batch, "沒有對應的回條");
        let ignorable = logs.create("ignorable", &top());
        let marked = good.replace("\"time\"", "\"ignorable\":true,\"time\"");
        logs.refused(&ignorable, &marked, "不能帶 ignorable");
        let torn = logs.create("torn", &top());
        logs.refused(&torn, &good[..good.len() - 9], "不是以換行結尾");
        let deep = logs.create("deep", &top());
        let nested = format!("{}{}", "[".repeat(200), "]".repeat(200));
        let unread = good.replace("\"done\"", &nested);
        logs.refused(&deep, &unread, "解不開");
        let spelled = logs.create("spelled", &top());
        let other = choice_line(0, &choice_data(8)).replace("tool/", "tool\\/");
        logs.refused(&spelled, &other, "沒有對應的回條");

        for id in ["none", "twice", "ignorable", "torn", "deep", "spelled"] {
            assert!(!logs.root.join("p").join(id).exists(), "{id}");
        }
        let log = logs.create("t", &top());
        logs.append(&log, &good).unwrap();
        logs.append(&log, "").unwrap();
    }

    #[test]
    fn only_the_log_of_a_conversation_takes_a_choice() {
        let mut logs = Logs::start("lineage");
        logs.port().answered(done_on_first(&[9]));
        let good = choice_line(0, &choice_data(9));
        let spawned = json!({ "parentSession": "t", "origin": "subagent" });
        let child = logs.create("child", &spawned);
        logs.refused(&child, &good, "只能寫進主對話的日誌");
        // 51 以前的子代理日誌沒有 `origin`，轉檔也不補。
        let older = logs.create("older", &json!({ "parentSession": "t" }));
        logs.refused(&older, &good, "只能寫進主對話的日誌");

        let resumed = logs.create("resumed", &spawned);
        logs.append(&resumed, &event(0, "turn/start", &json!({})))
            .unwrap();
        logs.call("log_close", &json!({ "log": resumed })).unwrap();
        let mut reopen = logs.names("resumed");
        reopen["events"] = 1.into();
        let resumed = logs.call("log_open", &reopen).unwrap()["log"].clone();
        let next = choice_line(1, &choice_data(9));
        logs.refused(&resumed, &next, "只能寫進主對話的日誌");

        let forked = json!({ "parentSession": "t", "isSeeded": true });
        let fork = logs.create("fork", &forked);
        logs.append(&fork, &good).unwrap();
        assert_eq!(logs.body("fork"), good);
    }

    #[test]
    fn a_gone_leaf_takes_its_receipts_with_it() {
        let mut logs = Logs::start("gone");
        logs.port().answered(done_on_first(&[9]));
        logs.port().disconnected();
        let log = logs.create("t", &top());
        logs.refused(&log, &choice_line(0, &choice_data(9)), "沒有對應的回條");
    }

    #[test]
    fn a_refused_approval_in_the_batch_keeps_the_receipt() {
        let mut logs = Logs::start_with("with-gate", true);
        logs.port().answered(done_on_first(&[9]));
        logs.port().approved(b"a");
        let good = choice_line(0, &choice_data(9));
        let allowed = |id: &str| {
            let data = json!({ "id": id, "outcome": "allowed-once" });
            event(1, "approval/decided", &data)
        };
        let log = logs.create("t", &top());
        logs.refused(&log, &(good.clone() + &allowed("b")), "沒收過人的核准");
        let log = logs.create("u", &top());
        let unanswered = choice_line(0, &choice_data(8));
        logs.refused(&log, &(unanswered + &allowed("a")), "沒有對應的回條");
        let log = logs.create("v", &top());
        logs.append(&log, &(good + &allowed("a"))).unwrap();
    }

    #[test]
    fn a_fork_may_repeat_the_choices_in_its_source() {
        let mut logs = Logs::start("forked");
        logs.port().answered(done_on_first(&[9]));
        let first = event(0, "turn/start", &json!({}));
        let good = choice_line(1, &choice_data(9));
        let copied = first.clone() + &good;
        let source = logs.create("source", &top());
        logs.append(&source, &copied).unwrap();

        let lineage = json!({ "parentSession": "source", "isSeeded": true });
        let child = logs.create("same", &lineage);
        logs.append(&child, &copied).unwrap();
        logs.refused(&child, &choice_line(2, &choice_data(9)), "沒有對應的回條");
        assert_eq!(logs.body("same"), copied);

        let late = logs.create("late", &lineage);
        logs.append(&late, &first).unwrap();
        logs.refused(&late, &good, "沒有對應的回條");

        let mut other_card = choice_data(9);
        other_card["interruptId"] = "i2".into();
        for (id, batch) in [
            ("choice", copied.replace("\"done\"", "\"stop\"")),
            ("seq", choice_line(0, &choice_data(9))),
            ("card", first + &choice_line(1, &other_card)),
        ] {
            let child = logs.create(id, &lineage);
            logs.refused(&child, &batch, "和來源日誌記的不一樣");
        }
        let other = logs.create("other", &top());
        logs.append(&other, &event(0, "turn/start", &choice_data(9)))
            .unwrap();
        let lineage = json!({ "parentSession": "other", "isSeeded": true });
        let child = logs.create("kind", &lineage);
        let forged = choice_line(0, &choice_data(9));
        logs.refused(&child, &forged, "和來源日誌記的不一樣");

        let orphan = json!({ "parentSession": "no-such", "isSeeded": true });
        let child = logs.create("orphan", &orphan);
        logs.refused(&child, &copied, "來源日誌讀不到");
    }

    /// 組合行程只放得下 U+FFFD，走哪條路決定換成幾個；葉子照收到的寫，或照自己記著的原樣寫。
    #[test]
    fn a_call_id_with_a_lone_surrogate_survives_the_bridge_and_node() {
        let logged = br#"{"type":"tool/call","data":{"callId":"c\ud800-\udfff","name":"old"}}"#;
        let Some(ToolEvent::Call(bytes)) = tool_event(logged) else {
            panic!("那一行是工具呼叫");
        };
        let by_bytes = String::from_utf8_lossy(&bytes).into_owned();
        let parsed = parse_line(logged).unwrap();
        let by_units = parsed["data"]["callId"].as_str().unwrap().to_owned();
        assert_ne!(by_bytes, by_units);

        let template = choice_data(9);
        let to_node = json!({ "data": template, "ids": [by_bytes, by_units] });
        let script = r"
            const { data, ids } = JSON.parse(require('fs').readFileSync(0, 'utf8'));
            for (const callId of [...ids, 'c\ud800-\udfff'])
              console.log(JSON.stringify({ type: 'tool/outcome-choice', seq: 0, time: 1,
                data: { ...data, unknown: { ...data.unknown, callId },
                  current: { ...data.current, callId } } }));
        ";
        let mut node = Command::new("node")
            .args(["-e", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = node.stdin.take().unwrap();
        stdin.write_all(&crate::json::encode(&to_node)).unwrap();
        drop(stdin);
        let written = String::from_utf8(node.wait_with_output().unwrap().stdout).unwrap();
        let lines: Vec<&str> = written.split_inclusive('\n').collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[2].contains(r"c\ud800-\udfff"), "{}", lines[2]);

        let mut logs = Logs::start("surrogate");
        for (from, kept) in [&by_bytes, &by_units].into_iter().enumerate() {
            for (to, line) in lines.iter().enumerate() {
                let named = |seq, name| CallRef {
                    call_id: kept.clone(),
                    ..call(seq, name)
                };
                let unknown = Unknown::Call(named(1, "old"));
                logs.port().answered(Receipt {
                    question: QUESTION.into(),
                    currents: vec![named(9, "now")],
                    answers: vec![answer(unknown, Choice::Done)],
                });
                let id = format!("t{from}{to}");
                let log = logs.create(&id, &top());
                logs.append(&log, line).unwrap();
                assert_eq!(logs.body(&id), *line);
            }
        }
    }
}
