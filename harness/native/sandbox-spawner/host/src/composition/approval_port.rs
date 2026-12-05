//! 核准的判斷在組合行程裡的那一層：葉子經橋交閘門鏈、逐次問，這裡用 [`crate::approval`] 判。
//!
//! | method | 方向 | payload | 結果 |
//! | --- | --- | --- | --- |
//! | `approval_gates` | 葉子 → 組合行程 | `{chain, gates: [{rules, tightenOnly?}]}` | `null`（收下了） |
//! | `approval_judge` | 葉子 → 組合行程 | `{chain, name, owner?, channel, humanUnavailable, policy}` | `{kind}`，見下 |
//!
//! - `chain` 是葉子自己編的號，越晚的越大；同一號再送一次是整份換掉。鏈只屬於送它的那條連線，葉子斷線就全丟。
//! - 最多留 [`MAX_CHAINS`] 條，滿了丟號最小的那條；問到被丟掉的回錯，葉子換新號重送。
//! - `channel` 是 `human`、`no-channel` 或 `policy-never`；`policy` 是 `ask` 或 `never`。
//! - 結果的 `kind`：`run`；`ask` 帶 `because`；`deny` 帶 `reason`；`refuse` 帶 `because` 與 `cause`
//!   （`channel-never`、`no-channel`、`policy-never`）。
//! - 規則形狀不對、鏈沒收過、payload 不合：回錯。葉子把回錯當成「沒判出來」，那次呼叫不執行。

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

#[derive(Default)]
pub struct ApprovalPort {
    chains: BTreeMap<u64, Vec<RuleSet>>,
    unsent: VecDeque<(u64, Result<Value, CallError>)>,
}

impl ApprovalPort {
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

    fn judge(&self, payload: &Value) -> Result<Value, CallError> {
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
        let decision = decide(gates, Call { name, owner });
        Ok(encode(settle(decision, channel, human_unavailable, policy)))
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
