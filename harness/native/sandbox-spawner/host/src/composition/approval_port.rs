//! 核准的判斷在組合行程裡的那一層：葉子經橋交閘門鏈、逐次問，這裡用 [`crate::approval`] 判。
//!
//! | method | 方向 | payload | 結果 |
//! | --- | --- | --- | --- |
//! | `approval_gates` | 葉子 → 組合行程 | `{chain, gates: [{rules, tightenOnly?}]}` | `null`（收下了） |
//! | `approval_judge` | 葉子 → 組合行程 | `{chain, name, owner?, callId?, recheck?, channel, humanUnavailable, policy}` | `{kind}`，見下 |
//!
//! - `chain` 是葉子自己編的號，越晚的越大；同一號再送一次是整份換掉。鏈只屬於送它的那條連線，葉子斷線就全丟。
//! - 最多留 32 條（`MAX_CHAINS`），滿了丟號最小的那條；問到被丟掉的回錯，葉子換新號重送。
//! - `channel` 是 `human`、`no-channel` 或 `policy-never`；`policy` 是 `ask` 或 `never`。
//! - 結果的 `kind`：`run`；`ask` 帶 `because`；`deny` 帶 `reason`；`refuse` 帶 `because` 與 `cause`
//!   （`channel-never`、`no-channel`、`policy-never`）。
//! - 規則形狀不對、鏈沒收過、payload 不合：回錯。葉子把回錯當成「沒判出來」，那次呼叫不執行。
//!
//! ## 對帳（[`ApprovalPort::with_ledger`]）
//!
//! 葉子寫進會話日誌的 `approval/asked`、`approval/decided` 對著這裡判過的紀錄看。對不上只記一行，行照收照寫。
//!
//! - 判成 `ask` 或 `refuse` 記一格（工具名、`callId`）。`recheck`（人核准之後的補判）又判成 `ask` 不記：不會再問一次。
//! - `approval/asked` 用掉一格工具名與 `callId` 都相同的，它的 `id` 從此開著；沒有這樣的格子就對不上。
//!   `request_sandbox_escalation` 不經閘門，不要格子。
//! - `approval/decided` 的 `id` 要開著，對上就結掉；結掉的 `id` 之後可以再開。
//! - `decided` 的結局是 `allowed-once` 時，那個 `id` 要先收過人的核准（監督行程轉來的 `approve`），沒收過就對不上、那個 `id` 也結掉。
//!   不論結局，`decided` 都用掉那個 `id` 收過的每一次核准；只有 `allowed-once` 要求收過。
//! - 三張表各留 256 筆，滿了丟最舊的；葉子斷線全丟。

use crate::approval::{decide, parse_rule_set, settle, Call, Channel, Policy, Refusal};
use crate::approval::{RuleSet, Settlement};
use crate::host_protocol::{CallError, ErrorCode};
use crate::json::Value;
use crate::pair::{Pair, SendError};
use serde_json::json;
use std::collections::{BTreeMap, VecDeque};

pub const METHOD_GATES: &str = "approval_gates";
pub const METHOD_JUDGE: &str = "approval_judge";
pub const METHODS: [&str; 2] = [METHOD_GATES, METHOD_JUDGE];

const MAX_CHAINS: usize = 32;
const MAX_PENDING: usize = 256;
const UNGATED_TOOL: &str = "request_sandbox_escalation";

struct Judged {
    name: String,
    call: Option<String>,
}

#[derive(Default)]
struct Ledger {
    judged: VecDeque<Judged>,
    open: VecDeque<String>,
    approved: VecDeque<String>,
}

impl Ledger {
    fn record(&mut self, line: &[u8]) -> Option<String> {
        let Ok(event) = parse_line(line) else {
            return Some("稽核行解不開".to_string());
        };
        let data = &event["data"];
        let kind = event["type"].as_str()?;
        let Some(id) = data["id"].as_str() else {
            return Some(format!("{kind} 沒有 id"));
        };
        match kind {
            "approval/asked" => {
                let name = data["toolName"].as_str().unwrap_or_default();
                let call = data["callId"].as_str();
                if name != UNGATED_TOOL {
                    let Some(at) = self
                        .judged
                        .iter()
                        .position(|slot| slot.name == name && slot.call.as_deref() == call)
                    else {
                        return Some(format!("{kind} {id}（{name:?}）沒有判過要問"));
                    };
                    self.judged.remove(at);
                }
                keep(&mut self.open, id.to_string());
                None
            }
            "approval/decided" => {
                let approved = self.approved.iter().any(|approved| approved == id);
                self.approved.retain(|approved| approved != id);
                if data["outcome"] == "allowed-once" && !approved {
                    self.open.retain(|open| open != id);
                    return Some(format!("{kind} {id} 是 allowed-once，但沒收過人的核准"));
                }
                let Some(at) = self.open.iter().position(|open| open == id) else {
                    return Some(format!("{kind} {id} 沒有開著的詢問"));
                };
                self.open.remove(at);
                None
            }
            _ => None,
        }
    }
}

/// `JSON.stringify` 把落單的代理對寫成 `\ud800` 這種跳脫，`serde_json` 不收：換成 U+FFFD 再解一次。
fn parse_line(line: &[u8]) -> serde_json::Result<serde_json::Value> {
    serde_json::from_slice(line)
        .or_else(|_| serde_json::from_slice(&without_surrogate_escapes(line)))
}

fn without_surrogate_escapes(line: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(line.len());
    let mut rest = line;
    while let Some((&byte, tail)) = rest.split_first() {
        let taken = match rest {
            [b'\\', b'u', b'd' | b'D', b'8' | b'9' | b'a'..=b'f' | b'A'..=b'F', _, _, ..] => {
                out.extend_from_slice(b"\\ufffd");
                6
            }
            [b'\\', escaped, ..] => {
                out.extend_from_slice(&[b'\\', *escaped]);
                2
            }
            _ => {
                out.push(byte);
                rest = tail;
                continue;
            }
        };
        rest = &rest[taken..];
    }
    out
}

fn keep<T>(queue: &mut VecDeque<T>, item: T) {
    if queue.len() >= MAX_PENDING {
        queue.pop_front();
    }
    queue.push_back(item);
}

#[derive(Default)]
pub struct ApprovalPort {
    chains: BTreeMap<u64, Vec<RuleSet>>,
    unsent: VecDeque<(u64, Result<Value, CallError>)>,
    ledger: Option<Ledger>,
}

impl ApprovalPort {
    pub fn with_ledger() -> ApprovalPort {
        ApprovalPort {
            ledger: Some(Ledger::default()),
            ..ApprovalPort::default()
        }
    }

    /// 監督行程轉來的：前台收到人核准了 `interrupt_id`。
    pub fn approved(&mut self, interrupt_id: &[u8]) {
        if let Some(ledger) = self.ledger.as_mut() {
            let id = String::from_utf8_lossy(interrupt_id).into_owned();
            keep(&mut ledger.approved, id);
        }
    }

    pub fn record(&mut self, line: &[u8]) {
        if let Some(why) = self.ledger.as_mut().and_then(|ledger| ledger.record(line)) {
            say!("核准對不上：{why}");
        }
    }

    pub fn call(&mut self, call: u64, method: &str, payload: &Value) {
        let outcome = match method {
            METHOD_GATES => self.gates(payload),
            METHOD_JUDGE => self.judge(payload),
            _ => Err(CallError {
                code: ErrorCode::UnknownMethod,
                message: format!("核准沒有 {method} 這個 method"),
            }),
        };
        self.unsent.push_back((call, outcome));
    }

    pub fn pump(&mut self, pair: &mut Pair) {
        while let Some((call, outcome)) = self.unsent.front() {
            if pair.finish(*call, outcome.clone()) == Err(SendError::Paused) {
                return;
            }
            self.unsent.pop_front();
        }
    }

    pub fn disconnected(&mut self) {
        self.chains.clear();
        self.unsent.clear();
        if let Some(ledger) = self.ledger.as_mut() {
            *ledger = Ledger::default();
        }
    }

    fn gates(&mut self, payload: &Value) -> Result<Value, CallError> {
        let chain = payload["chain"]
            .as_u64()
            .ok_or_else(|| bad("chain 要是非負整數"))?;
        let gates = payload["gates"]
            .as_array()
            .ok_or_else(|| bad("gates 要是陣列"))?
            .iter()
            .map(parse_rule_set)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| bad(error.0))?;
        if !self.chains.contains_key(&chain) && self.chains.len() >= MAX_CHAINS {
            self.chains.pop_first();
        }
        say!("收到核准閘門鏈 {chain}：{} 位", gates.len());
        self.chains.insert(chain, gates);
        Ok(Value::Null)
    }

    fn judge(&mut self, payload: &Value) -> Result<Value, CallError> {
        let chain = payload["chain"]
            .as_u64()
            .ok_or_else(|| bad("chain 要是非負整數"))?;
        let gates = self.chains.get(&chain).ok_or_else(|| bad("沒有這條鏈"))?;
        let name = payload["name"]
            .as_str()
            .ok_or_else(|| bad("name 要是字串"))?;
        let owner = match &payload["owner"] {
            Value::Null => None,
            Value::String(owner) => Some(owner.as_str()),
            _ => return Err(bad("owner 要是字串")),
        };
        let channel = match payload["channel"].as_str() {
            Some("human") => Channel::Human,
            Some("no-channel") => Channel::NoChannel,
            Some("policy-never") => Channel::PolicyNever,
            _ => return Err(bad("channel 不認得")),
        };
        let human_unavailable = payload["humanUnavailable"]
            .as_bool()
            .ok_or_else(|| bad("humanUnavailable 要是布林"))?;
        let policy = match payload["policy"].as_str() {
            Some("ask") => Policy::Ask,
            Some("never") => Policy::Never,
            _ => return Err(bad("policy 不認得")),
        };
        let call = match &payload["callId"] {
            Value::Null => None,
            Value::String(call) => Some(call.clone()),
            _ => return Err(bad("callId 要是字串")),
        };
        let recheck = match &payload["recheck"] {
            Value::Null => false,
            Value::Bool(recheck) => *recheck,
            _ => return Err(bad("recheck 要是布林")),
        };
        let decision = decide(gates, Call { name, owner });
        let settlement = settle(decision, channel, human_unavailable, policy);
        let audited = match settlement {
            Settlement::Ask { .. } => !recheck,
            Settlement::Refuse { .. } => true,
            Settlement::Run | Settlement::Deny { .. } => false,
        };
        if let Some(ledger) = self.ledger.as_mut().filter(|_| audited) {
            let name = name.to_string();
            keep(&mut ledger.judged, Judged { name, call });
        }
        Ok(encode(settlement))
    }
}

fn encode(settlement: Settlement) -> Value {
    match settlement {
        Settlement::Run => json!({ "kind": "run" }),
        Settlement::Ask { because } => json!({ "kind": "ask", "because": because }),
        Settlement::Deny { reason } => json!({ "kind": "deny", "reason": reason }),
        Settlement::Refuse { because, cause } => {
            let cause = match cause {
                Refusal::ChannelNever => "channel-never",
                Refusal::NoChannel => "no-channel",
                Refusal::PolicyNever => "policy-never",
            };
            json!({ "kind": "refuse", "because": because, "cause": cause })
        }
    }
}

fn bad(message: &str) -> CallError {
    CallError {
        code: ErrorCode::BadPayload,
        message: message.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn judged(port: &mut ApprovalPort, call: &str) {
        let ask = json!({
            "chain": 1, "name": "w", "callId": call, "channel": "human",
            "humanUnavailable": false, "policy": "ask"
        });
        port.call(2, METHOD_JUDGE, &ask);
    }

    fn asked(port: &mut ApprovalPort, call: &str) -> Option<String> {
        let line = json!({
            "type": "approval/asked",
            "data": { "id": call, "toolName": "w", "callId": call }
        });
        port.ledger
            .as_mut()
            .unwrap()
            .record(line.to_string().as_bytes())
    }

    fn asking_port() -> ApprovalPort {
        let mut port = ApprovalPort::with_ledger();
        let gates = json!({ "chain": 1, "gates": [{ "rules": [
            { "match": { "kind": "any" }, "decision": "ask", "reason": [] }
        ] }] });
        port.call(1, METHOD_GATES, &gates);
        port
    }

    #[test]
    fn a_port_without_a_ledger_keeps_no_approval() {
        let mut port = ApprovalPort::default();
        port.approved(b"a");
        assert!(port.ledger.is_none());
    }

    #[test]
    fn a_full_ledger_forgets_the_oldest_approval() {
        let mut port = asking_port();
        for n in 0..=MAX_PENDING {
            port.approved(format!("a{n}").as_bytes());
        }
        let line = br#"{"type":"approval/decided","data":{"id":"a0","outcome":"allowed-once"}}"#;
        assert_eq!(
            port.ledger.unwrap().record(line).as_deref(),
            Some("approval/decided a0 是 allowed-once，但沒收過人的核准")
        );
    }

    #[test]
    fn a_full_ledger_forgets_the_oldest_judgement() {
        let mut port = asking_port();
        for call in 0..=MAX_PENDING {
            judged(&mut port, &call.to_string());
        }
        assert!(asked(&mut port, "0").is_some());
        assert_eq!(asked(&mut port, "1"), None);
        assert_eq!(asked(&mut port, &MAX_PENDING.to_string()), None);
    }

    #[test]
    fn a_disconnected_leaf_takes_its_judgements_with_it() {
        let mut port = asking_port();
        judged(&mut port, "c");
        port.approved(b"a");
        port.disconnected();
        assert!(asked(&mut port, "c").is_some());
        let line = br#"{"type":"approval/decided","data":{"id":"a","outcome":"allowed-once"}}"#;
        assert_eq!(
            port.ledger.unwrap().record(line).as_deref(),
            Some("approval/decided a 是 allowed-once，但沒收過人的核准")
        );
    }

    #[test]
    fn a_lone_surrogate_in_a_line_does_not_hide_it() {
        let line = br#"{"type":"approval/asked","data":{"id":"a","toolName":"w","reason":"\\ud800 \udfff"}}"#;
        let why = Ledger::default().record(line);
        assert_eq!(
            why.as_deref(),
            Some("approval/asked a（\"w\"）沒有判過要問")
        );
        let broken = Ledger::default().record(b"{\"type\":");
        assert_eq!(broken.as_deref(), Some("稽核行解不開"));
    }

    #[test]
    fn an_audit_event_without_an_id_does_not_match() {
        let mut ledger = Ledger::default();
        let line = json!({ "type": "approval/decided", "data": {} }).to_string();
        let why = ledger.record(line.as_bytes());
        assert_eq!(why.as_deref(), Some("approval/decided 沒有 id"));
    }

    #[test]
    fn a_method_it_does_not_know_is_refused_not_judged() {
        let mut port = ApprovalPort::default();
        let ask = json!({
            "chain": 1, "name": "ls", "channel": "human",
            "humanUnavailable": false, "policy": "ask"
        });
        port.call(1, METHOD_GATES, &json!({ "chain": 1, "gates": [] }));
        port.call(2, "approval_other", &ask);
        port.call(3, METHOD_JUDGE, &ask);
        let outcomes: Vec<_> = port
            .unsent
            .into_iter()
            .map(|(_, outcome)| outcome.map_err(|error| error.code))
            .collect();
        assert_eq!(
            outcomes,
            [
                Ok(Value::Null),
                Err(ErrorCode::UnknownMethod),
                Ok(json!({ "kind": "run" })),
            ]
        );
    }
}
