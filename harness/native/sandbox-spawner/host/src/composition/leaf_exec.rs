//! 葉子執行器協定在橋上的接頭：把 [`crate::kernel::leaf`] 的指令與回報編成橋上的 `call`。
//!
//! 不自己跑事件迴圈：擁有它的一方每一輪把 [`Pair::step`] 交出的事件逐個給 [`LeafPort::on_event`]，再叫 [`LeafPort::pump`] 送指令。
//!
//! | method | 方向 | payload | 結果 |
//! | --- | --- | --- | --- |
//! | `begin` | 組合行程 → 葉子 | `{era, credential}` | `{era, credential}`，原樣帶回 |
//! | `apply`、`dispose` | 組合行程 → 葉子 | `{row, era, seq}`；登記過這一列的 [`RowInfo`]（[`LeafPort::describe`]）時，`apply` 另帶 `plugin`、`config`、`handles`，有綁到別列提供的服務時再帶 `bindings`（`{服務名: 提供者那一列}`） | `null`（收到了）；回錯算這道指令失敗 |
//! | `report` | 葉子 → 組合行程 | `{row, era, seq, outcome, message?, sites?}`，`outcome` 是 `applied`、`disposed` 或 `failed`；`sites` 是這一列 effect 的登記位置（字串陣列，不解讀，見 [`LeafPort::sites`]） | `null` |
//! | `tree` | 葉子 → 組合行程 | `{rows, host?}`，見 [`super::kernel_host`] | 提交完成才回：`null` 是切換成功，錯是被拒或沒能穩定 |
//!
//! - 世代與憑證放在 `begin` 呼叫、不放進 `hello` 框：不動橋的協定版本與 `pair-vectors.json`。
//!   `begin` 之前不送任何指令；葉子帶回的世代或憑證不符、或憑證已用過，這條連線不算握手成功（[`PortEvent::Refused`]），由擁有者斷線。
//! - `apply`、`dispose` 的結果 `null` 只代表收到，回錯才算這道指令失敗。指令成功與否由 `report` 說，所以葉子可以晚送、重送、亂序送；過時的由 [`LeafLink::accept`] 丟。
//! - 橋斷線：[`PortEvent::LeafLost`]，指令不再送，擁有者要呼叫 [`LeafLink::revoke`]。

use std::collections::{HashMap, VecDeque};

use serde_json::json;

use crate::host_protocol::{CallError, ErrorCode};
use crate::json::Value;
use crate::kernel::leaf::{Command, Handshake, LeafLink, Outcome, Report, Verb};
use crate::pair::{Failure, Pair, PairEvent, SendError};

pub const METHOD_BEGIN: &str = "begin";
pub const METHOD_APPLY: &str = "apply";
pub const METHOD_DISPOSE: &str = "dispose";
pub const METHOD_REPORT: &str = "report";
pub const METHOD_TREE: &str = "tree";
pub const METHOD_TAKE: &str = "take_service";

/// 交給 [`Pair::new`] 的清單：葉子可以發的 method。
pub const LEAF_METHODS: [&str; 3] = [METHOD_REPORT, METHOD_TREE, METHOD_TAKE];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortEvent {
    /// `begin` 對上了，這個世代的葉子開始收指令。
    Handshaken {
        era: u64,
    },
    /// `begin` 送不出去，或葉子對 `begin` 回的東西不對（或回錯）。
    Refused {
        why: String,
    },
    LeafLost,
}

enum Sent {
    Begin(Handshake),
    Command(Command),
}

/// 一列的身分：葉子照 `apply` 帶的這三樣掛插件，不自己決定掛什麼。
#[derive(Debug, Clone, PartialEq)]
pub struct RowInfo {
    /// manifest 的 `name`。
    pub plugin: String,
    pub config: Value,
    /// 這一列依 manifest 的 `inject` 要的服務名。葉子拿到的是其中綁得到的（[`LeafLink::unbound`] 扣掉缺著的選配依賴）。
    pub handles: Vec<String>,
}

pub struct LeafPort {
    link: LeafLink,
    rows: HashMap<u32, RowInfo>,
    sent: HashMap<u64, Sent>,
    /// 取出來了、橋暫時送不出去的指令（背壓或已滿）。
    unsent: VecDeque<Command>,
    /// 每個插件最近一則回報帶的 effect 登記位置，鍵是插件名（[`RowInfo::plugin`]）。
    sites: HashMap<String, Vec<String>>,
}

fn command_payload(
    cmd: &Command,
    info: Option<&RowInfo>,
    unbound: &[String],
    bound: &[(String, u32)],
) -> Value {
    let mut payload = json!({ "row": cmd.row, "era": cmd.era, "seq": cmd.seq });
    if let (Verb::Apply, Some(info), Value::Object(map)) = (cmd.verb, info, &mut payload) {
        map.insert("plugin".to_string(), Value::String(info.plugin.clone()));
        map.insert("config".to_string(), info.config.clone());
        let handles: Vec<&String> = info
            .handles
            .iter()
            .filter(|name| !unbound.contains(name))
            .collect();
        map.insert("handles".to_string(), json!(handles));
        if !bound.is_empty() {
            let bindings: serde_json::Map<String, Value> = bound
                .iter()
                .map(|(name, row)| (name.clone(), json!(row)))
                .collect();
            map.insert("bindings".to_string(), Value::Object(bindings));
        }
    }
    payload
}

fn bad_payload(message: &str) -> CallError {
    CallError {
        code: ErrorCode::BadPayload,
        message: message.to_string(),
    }
}

/// `report` 帶的登記位置；沒帶是空的。
pub fn decode_report_sites(payload: &Value) -> Result<Vec<String>, &'static str> {
    match payload.get("sites") {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(String::from).ok_or("sites 要是字串陣列"))
            .collect(),
        Some(_) => Err("sites 要是字串陣列"),
    }
}

/// 解 `report` 的 payload。欄位少了、多了或型別不對都不收。
pub fn decode_report(payload: &Value) -> Result<Report, &'static str> {
    let Value::Object(all) = payload else {
        return Err("report 要是物件");
    };
    decode_report_sites(payload)?;
    let int = |key: &str| all.get(key).and_then(Value::as_u64).ok_or("欄位不對");
    let message = all.get("message");
    let outcome = match all.get("outcome").and_then(Value::as_str) {
        Some("applied") => Outcome::Applied,
        Some("disposed") => Outcome::Disposed,
        Some("failed") => Outcome::Failed(match message {
            None => "葉子沒說原因".to_string(),
            Some(Value::String(text)) => text.clone(),
            Some(_) => return Err("message 要是字串"),
        }),
        _ => return Err("outcome 不認得"),
    };
    let allowed = 4
        + usize::from(matches!(outcome, Outcome::Failed(_)) && message.is_some())
        + usize::from(all.contains_key("sites"));
    if all.len() != allowed {
        return Err("欄位不對");
    }
    Ok(Report {
        row: u32::try_from(int("row")?).map_err(|_| "row 太大")?,
        era: int("era")?,
        seq: int("seq")?,
        outcome,
    })
}

/// [`decode_report`] 的反向：葉子那一側（與測試）用。
pub fn encode_report(report: &Report) -> Value {
    let (outcome, message) = match &report.outcome {
        Outcome::Applied => ("applied", None),
        Outcome::Disposed => ("disposed", None),
        Outcome::Failed(message) => ("failed", Some(message.clone())),
    };
    let mut value = json!({
        "row": report.row,
        "era": report.era,
        "seq": report.seq,
        "outcome": outcome,
    });
    if let (Some(message), Value::Object(map)) = (message, &mut value) {
        map.insert("message".to_string(), Value::String(message));
    }
    value
}

impl LeafPort {
    pub fn new(link: &LeafLink) -> LeafPort {
        LeafPort {
            link: link.clone(),
            rows: HashMap::new(),
            sent: HashMap::new(),
            unsent: VecDeque::new(),
            sites: HashMap::new(),
        }
    }

    /// `plugin` 最近一則回報帶的 effect 登記位置。
    pub fn sites(&self, plugin: &str) -> &[String] {
        self.sites.get(plugin).map_or(&[], Vec::as_slice)
    }

    /// 登記一列的身分；之後這一列的 `apply` 帶上它。
    pub fn describe(&mut self, row: u32, info: RowInfo) {
        self.rows.insert(row, info);
    }

    fn send_begin(&mut self, pair: &mut Pair) -> Option<PortEvent> {
        let handshake = self.link.pending_handshake()?;
        let payload = json!({ "era": handshake.era, "credential": handshake.credential });
        match pair.call(None, METHOD_BEGIN, payload) {
            Ok(id) => {
                self.sent.insert(id, Sent::Begin(handshake));
                None
            }
            Err(err) => Some(PortEvent::Refused {
                why: format!("begin 送不出去（{err:?}）"),
            }),
        }
    }

    /// 處理 [`Pair::step`] 交出的一個事件，回要告訴擁有者的事。
    pub fn on_event(&mut self, pair: &mut Pair, event: PairEvent) -> Vec<PortEvent> {
        match event {
            PairEvent::Connected { .. } => self.send_begin(pair).into_iter().collect(),
            PairEvent::Disconnected { .. } => {
                self.link.leaf_gone();
                self.sent.clear();
                self.unsent.clear();
                vec![PortEvent::LeafLost]
            }
            PairEvent::Finished { id, outcome } => match self.sent.remove(&id) {
                Some(Sent::Begin(handshake)) => vec![self.finish_begin(&handshake, outcome)],
                Some(Sent::Command(cmd)) => {
                    if let Err(Failure::Error(err)) = outcome {
                        self.link.accept(Report {
                            row: cmd.row,
                            era: cmd.era,
                            seq: cmd.seq,
                            outcome: Outcome::Failed(err.message),
                        });
                    }
                    Vec::new()
                }
                None => Vec::new(),
            },
            PairEvent::Call {
                id,
                method,
                payload,
                ..
            } if method == METHOD_REPORT => {
                let outcome = match decode_report(&payload) {
                    Ok(report) => {
                        if let Some(info) = self.rows.get(&report.row) {
                            let sites = decode_report_sites(&payload).unwrap_or_default();
                            self.sites.insert(info.plugin.clone(), sites);
                        }
                        self.link.accept(report);
                        Ok(Value::Null)
                    }
                    Err(why) => Err(bad_payload(why)),
                };
                let _ = pair.finish(id, outcome);
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn finish_begin(&self, handshake: &Handshake, outcome: Result<Value, Failure>) -> PortEvent {
        let echoed = match outcome {
            Ok(Value::Object(all)) if all.len() == 2 => (
                all.get("era").and_then(Value::as_u64),
                all.get("credential")
                    .and_then(Value::as_str)
                    .map(String::from),
            ),
            Ok(_) => (None, None),
            Err(failure) => {
                return PortEvent::Refused {
                    why: format!("葉子回了錯或斷了：{failure:?}"),
                }
            }
        };
        match echoed {
            (Some(era), Some(credential)) if era == handshake.era => {
                match self.link.handshake(era, &credential) {
                    Ok(()) => PortEvent::Handshaken { era },
                    Err(err) => PortEvent::Refused {
                        why: format!("握手被拒（{err:?}）"),
                    },
                }
            }
            _ => PortEvent::Refused {
                why: "葉子帶回的世代或憑證不對".to_string(),
            },
        }
    }

    /// 把內核排著的指令送上橋。橋暫時送不出去的留著下次；指令的 payload 超過一框之類永遠送不出去的，當成這道指令失敗。
    pub fn pump(&mut self, pair: &mut Pair) {
        self.unsent.extend(self.link.take_commands());
        while let Some(cmd) = self.unsent.pop_front() {
            let method = match cmd.verb {
                Verb::Apply => METHOD_APPLY,
                Verb::Dispose => METHOD_DISPOSE,
            };
            let payload = command_payload(
                &cmd,
                self.rows.get(&cmd.row),
                &self.link.unbound(cmd.row),
                &self.link.bound(cmd.row),
            );
            match pair.call(None, method, payload) {
                Ok(id) => {
                    self.sent.insert(id, Sent::Command(cmd));
                }
                Err(SendError::Paused | SendError::Busy) => {
                    self.unsent.push_front(cmd);
                    return;
                }
                Err(SendError::NotConnected) => {
                    self.unsent.push_front(cmd);
                    return;
                }
                Err(err) => {
                    self.link.accept(Report {
                        row: cmd.row,
                        era: cmd.era,
                        seq: cmd.seq,
                        outcome: Outcome::Failed(format!("指令送不出去（{err:?}）")),
                    });
                }
            }
        }
    }
}

#[cfg(test)]
mod payload_tests {
    use super::*;

    #[test]
    fn apply_carries_bindings_only_when_bound_to_leaf_services() {
        let cmd = Command {
            verb: Verb::Apply,
            row: 1,
            era: 1,
            seq: 1,
        };
        let info = RowInfo {
            plugin: "p".to_string(),
            config: Value::Null,
            handles: Vec::new(),
        };
        let none = command_payload(&cmd, Some(&info), &[], &[]);
        assert!(none.get("bindings").is_none(), "{none}");
        let bound = command_payload(&cmd, Some(&info), &[], &[("x".to_string(), 2)]);
        assert_eq!(bound["bindings"], json!({ "x": 2 }));
    }

    #[test]
    fn report_takes_sites_only_as_a_list_of_strings() {
        let base = json!({ "row": 0, "era": 1, "seq": 2, "outcome": "applied" });
        assert_eq!(decode_report_sites(&base), Ok(Vec::new()));
        assert!(decode_report(&base).is_ok());
        let mut with = base.clone();
        with["sites"] = json!(["@nexus/plugin-echo/src/index.ts:20"]);
        assert_eq!(
            decode_report_sites(&with),
            Ok(vec!["@nexus/plugin-echo/src/index.ts:20".to_string()])
        );
        assert!(decode_report(&with).is_ok());
        for bad in [json!("a:1"), json!([1]), json!({ "a": 1 })] {
            let mut broken = base.clone();
            broken["sites"] = bad;
            assert_eq!(decode_report(&broken).err(), Some("sites 要是字串陣列"));
        }
        let mut extra = with.clone();
        extra["other"] = json!(1);
        assert_eq!(decode_report(&extra).err(), Some("欄位不對"));
    }
}
