//! 核准的判斷：跑 TS 也在跑的 `approval-vectors.json`（`harness/packages/nexus-core/src/gate-rules.test.ts`）。

use nexus_host::approval::{
    decide, parse_rule_set, settle, Call, Channel, Policy, RuleSet, Settlement,
    TOOL_DENIED_BY_LISTENER,
};
use nexus_host::json::{self, Value};
use serde_json::json;

const VECTORS: &str = include_str!("../../approval-vectors.json");

fn vectors(key: &str) -> Vec<Value> {
    json::parse(VECTORS.as_bytes()).unwrap()[key]
        .as_array()
        .unwrap()
        .clone()
}

fn judge(vector: &Value) -> Value {
    let gates: Vec<RuleSet> = vector["gates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|set| parse_rule_set(set).unwrap())
        .collect();
    let call = Call {
        name: vector["call"]["name"].as_str().unwrap(),
        owner: vector["call"]["owner"].as_str(),
    };
    let channel = match vector["channel"].as_str().unwrap() {
        "human" => Channel::Human,
        "no-channel" => Channel::NoChannel,
        "policy-never" => Channel::PolicyNever,
        other => panic!("不認得的管道 {other}"),
    };
    let policy = match vector["policy"].as_str().unwrap() {
        "ask" => Policy::Ask,
        "never" => Policy::Never,
        other => panic!("不認得的政策 {other}"),
    };
    match settle(decide(&gates, call), channel, false, policy) {
        Settlement::Run => json!({ "kind": "run" }),
        Settlement::Ask { because } => json!({ "kind": "ask", "because": because }),
        Settlement::Deny { reason } => {
            json!({ "kind": "deny", "code": TOOL_DENIED_BY_LISTENER, "reason": reason })
        }
        Settlement::Refuse { because, cause } => json!({
            "kind": "refuse", "code": cause.code(), "audit": cause.audit(), "because": because
        }),
    }
}

#[test]
fn shared_cases() {
    let cases = vectors("cases");
    assert!(cases.len() >= 20, "讀到 {} 筆", cases.len());
    for case in cases {
        assert_eq!(judge(&case), case["expect"], "{}", case["name"]);
    }
}

#[test]
fn shared_invalid_rule_sets() {
    let invalid = vectors("invalid");
    assert!(invalid.len() >= 4, "讀到 {} 筆", invalid.len());
    for case in invalid {
        assert!(parse_rule_set(&case["gate"]).is_err(), "{}", case["name"]);
    }
}

#[test]
fn a_human_channel_that_cannot_reach_anyone_is_no_channel() {
    let gate =
        json!({ "rules": [{ "match": { "kind": "any" }, "decision": "ask", "reason": ["r"] }] });
    let gates = [parse_rule_set(&gate).unwrap()];
    let call = Call {
        name: "x",
        owner: None,
    };
    for policy in [Policy::Ask, Policy::Never] {
        let Settlement::Refuse { cause, .. } =
            settle(decide(&gates, call), Channel::Human, true, policy)
        else {
            panic!("該不問人就收掉");
        };
        assert_eq!(cause.code(), "APPROVAL_NO_CHANNEL");
    }
}

#[test]
fn a_long_chain_of_gates_does_not_grow_the_stack() {
    let gate = json!({
        "tightenOnly": true,
        "rules": [{ "match": { "kind": "any" }, "decision": "ask", "reason": [{ "slot": "name" }] }]
    });
    let gates = vec![parse_rule_set(&gate).unwrap(); 200_000];
    let call = Call {
        name: "x",
        owner: None,
    };
    assert_eq!(
        settle(decide(&gates, call), Channel::Human, false, Policy::Ask),
        Settlement::Ask {
            because: "x".to_string()
        }
    );
}
