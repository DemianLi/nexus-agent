//! 核准的判斷（#2572）：宣告式閘門規則、管道與政策，一次呼叫收成放行、拒絕、不問人就收掉、或要問人。還沒有接線，沒有呼叫端。
//!
//! 跟 TS 的 `gate-rules.ts`、`approval.ts`（`settleApproval`）判同一件事，兩邊讀同一份 `approval-vectors.json`。
//! 規則是葉子交來的外來資料：[`parse_rule_set`] 認不得的形狀整組不收，判斷本身不遞迴、不 panic。

use crate::json::Value;

pub const TOOL_DENIED_BY_LISTENER: &str = "TOOL_DENIED_BY_LISTENER";
pub const APPROVAL_POLICY_NEVER: &str = "APPROVAL_POLICY_NEVER";
pub const APPROVAL_NO_CHANNEL: &str = "APPROVAL_NO_CHANNEL";

#[derive(Debug, Clone, PartialEq, Eq)]
enum Match {
    Names(Vec<String>),
    Prefix(String),
    Owner(String),
    Any,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Part {
    Text(String),
    Name,
    AfterPrefix,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Outcome {
    Pass,
    Ask(Vec<Part>),
    Deny(Vec<Part>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Rule {
    when: Match,
    outcome: Outcome,
}

/// 一位規則閘門。只由 [`parse_rule_set`] 造得出來。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuleSet {
    rules: Vec<Rule>,
    tighten_only: bool,
}

/// 規則看得到的一次呼叫。
#[derive(Debug, Clone, Copy)]
pub struct Call<'a> {
    pub name: &'a str,
    /// 登記這個工具的插件名；沒有這個工具是 `None`。
    pub owner: Option<&'a str>,
}

/// 閘門鏈的答案。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Ask(String),
    Deny(String),
}

impl Decision {
    fn strictness(&self) -> u8 {
        match self {
            Decision::Allow => 0,
            Decision::Ask(_) => 1,
            Decision::Deny(_) => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    Human,
    NoChannel,
    PolicyNever,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    Ask,
    Never,
}

/// 沒有問人就收掉的原因，依判斷順序。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    ChannelNever,
    NoChannel,
    PolicyNever,
}

impl Refusal {
    /// 拒絕碼。
    pub fn code(self) -> &'static str {
        match self {
            Refusal::ChannelNever | Refusal::PolicyNever => APPROVAL_POLICY_NEVER,
            Refusal::NoChannel => APPROVAL_NO_CHANNEL,
        }
    }

    /// 稽核裡記的結局。
    pub fn audit(self) -> &'static str {
        match self {
            Refusal::ChannelNever | Refusal::PolicyNever => "rejected",
            Refusal::NoChannel => "unavailable",
        }
    }
}

/// 問人之前判出來的結果。拒絕碼：[`Settlement::Deny`] 是 [`TOOL_DENIED_BY_LISTENER`]，[`Settlement::Refuse`] 是 [`Refusal::code`]。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Settlement {
    Run,
    Ask { because: String },
    Deny { reason: String },
    Refuse { because: String, cause: Refusal },
}

/// 規則的形狀不對。字串說是哪一格。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuleError(pub &'static str);

/// 從 `{ rules, tightenOnly? }` 讀一位規則閘門。`tightenOnly` 只有 `true` 算開；多的欄位不看。
pub fn parse_rule_set(value: &Value) -> Result<RuleSet, RuleError> {
    let rules = value
        .get("rules")
        .and_then(Value::as_array)
        .ok_or(RuleError("rules 要是陣列"))?
        .iter()
        .map(parse_rule)
        .collect::<Result<_, _>>()?;
    Ok(RuleSet {
        rules,
        tighten_only: value.get("tightenOnly") == Some(&Value::Bool(true)),
    })
}

fn parse_rule(value: &Value) -> Result<Rule, RuleError> {
    let matcher = value.get("match").ok_or(RuleError("缺 match"))?;
    let text = |field: &str| matcher.get(field).and_then(Value::as_str).map(String::from);
    let when = match matcher.get("kind").and_then(Value::as_str) {
        Some("names") => Match::Names(
            matcher
                .get("names")
                .and_then(Value::as_array)
                .ok_or(RuleError("names 要是陣列"))?
                .iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect(),
        ),
        Some("prefix") => Match::Prefix(text("prefix").ok_or(RuleError("prefix 要是字串"))?),
        Some("owner") => Match::Owner(text("owner").ok_or(RuleError("owner 要是字串"))?),
        Some("any") => Match::Any,
        _ => return Err(RuleError("比對不認得")),
    };
    let reason = || {
        let after_prefix = matches!(when, Match::Prefix(_));
        value
            .get("reason")
            .and_then(Value::as_array)
            .ok_or(RuleError("reason 要是陣列"))?
            .iter()
            .map(|part| {
                if let Some(text) = part.as_str() {
                    return Ok(Part::Text(text.to_string()));
                }
                match part.get("slot").and_then(Value::as_str) {
                    Some("name") => Ok(Part::Name),
                    Some("after-prefix") if after_prefix => Ok(Part::AfterPrefix),
                    _ => Err(RuleError("理由代不進去")),
                }
            })
            .collect::<Result<Vec<_>, _>>()
    };
    let outcome = match value.get("decision").and_then(Value::as_str) {
        Some("pass") => Outcome::Pass,
        Some("ask") => Outcome::Ask(reason()?),
        Some("deny") => Outcome::Deny(reason()?),
        _ => return Err(RuleError("決定不認得")),
    };
    Ok(Rule { when, outcome })
}

impl RuleSet {
    /// 這一位對這次呼叫的答案：第一條比到的規則定案；沒比到或比到 `pass` 是 `None`（交給下一位）。
    fn answer(&self, call: Call<'_>) -> Option<Decision> {
        let rule = self.rules.iter().find(|rule| match &rule.when {
            Match::Names(names) => names.iter().any(|name| name == call.name),
            Match::Prefix(prefix) => call.name.starts_with(prefix.as_str()),
            Match::Owner(owner) => call.owner == Some(owner.as_str()),
            Match::Any => true,
        })?;
        let render = |parts: &[Part]| {
            let rest = match &rule.when {
                Match::Prefix(prefix) => call.name.strip_prefix(prefix.as_str()),
                _ => None,
            }
            .unwrap_or(call.name);
            parts
                .iter()
                .map(|part| match part {
                    Part::Text(text) => text.as_str(),
                    Part::Name => call.name,
                    Part::AfterPrefix => rest,
                })
                .collect::<String>()
        };
        match &rule.outcome {
            Outcome::Pass => None,
            Outcome::Ask(parts) => Some(Decision::Ask(render(parts))),
            Outcome::Deny(parts) => Some(Decision::Deny(render(parts))),
        }
    }
}

/// 照登記順序走一遍閘門，鏈底放行。`tightenOnly` 的閘門不短路後面的：兩邊取較嚴的（deny > ask > allow），一樣嚴取後面的。
pub fn decide(gates: &[RuleSet], call: Call<'_>) -> Decision {
    let mut held = Decision::Allow;
    for gate in gates {
        let Some(own) = gate.answer(call) else {
            continue;
        };
        if !gate.tighten_only {
            return stricter(held, own);
        }
        held = stricter(held, own);
    }
    held
}

fn stricter(earlier: Decision, later: Decision) -> Decision {
    if earlier.strictness() > later.strictness() {
        earlier
    } else {
        later
    }
}

/// 閘門的答案、管道與政策合起來怎麼收。管道在政策之前判：入口沒有人在是更根本的原因。
///
/// `human_unavailable` 是組裝的管道是 `human`、但這一顆呼叫問不到人。
pub fn settle(
    decision: Decision,
    channel: Channel,
    human_unavailable: bool,
    policy: Policy,
) -> Settlement {
    let because = match decision {
        Decision::Allow => return Settlement::Run,
        Decision::Deny(reason) => return Settlement::Deny { reason },
        Decision::Ask(because) => because,
    };
    let cause = match channel {
        Channel::PolicyNever => Refusal::ChannelNever,
        Channel::NoChannel => Refusal::NoChannel,
        Channel::Human if human_unavailable => Refusal::NoChannel,
        Channel::Human if policy == Policy::Never => Refusal::PolicyNever,
        Channel::Human => return Settlement::Ask { because },
    };
    Settlement::Refuse { because, cause }
}
