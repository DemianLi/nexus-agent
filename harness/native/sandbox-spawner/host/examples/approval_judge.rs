//! 單次核准判斷的時間：拿 `approval-vectors.json` 的每一筆重複判，規則先解好，量的是 `decide` 加 `settle`。
//!
//! `cargo run --release -p nexus-host --example approval_judge`

use std::hint::black_box;
use std::time::Instant;

use nexus_host::approval::{decide, parse_rule_set, settle, Call, Channel, Policy, RuleSet};
use nexus_host::json::{self, Value};

const VECTORS: &str = include_str!("../../approval-vectors.json");
const ROUNDS: u32 = 200_000;

fn main() {
    let vectors = json::parse(VECTORS.as_bytes()).unwrap();
    let cases: Vec<(Vec<RuleSet>, &Value)> = vectors["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| {
            let gates = case["gates"].as_array().unwrap();
            let gates = gates.iter().map(|set| parse_rule_set(set).unwrap());
            (gates.collect(), case)
        })
        .collect();
    let mcp_tools: Vec<Value> = (0..100)
        .map(|i| {
            serde_json::json!({
                "match": { "kind": "names", "names": [format!("mcp__crm__t{i}")] },
                "decision": "ask",
                "reason": ["要先讓人看過"]
            })
        })
        .collect();
    let mcp = [parse_rule_set(&serde_json::json!({ "rules": mcp_tools })).unwrap()];

    let started = Instant::now();
    for _ in 0..ROUNDS {
        for (gates, case) in &cases {
            let call = Call {
                name: case["call"]["name"].as_str().unwrap(),
                owner: case["call"]["owner"].as_str(),
            };
            let decision = decide(black_box(gates), black_box(call));
            black_box(settle(decision, Channel::Human, false, Policy::Ask));
        }
    }
    let per = started.elapsed().as_nanos() as f64 / f64::from(ROUNDS) / cases.len() as f64;
    println!("rust vectors cases={} ns_per_judge={per:.0}", cases.len());

    for name in ["mcp__crm__t0", "mcp__crm__t99", "ls"] {
        let started = Instant::now();
        for _ in 0..ROUNDS {
            let call = Call { name, owner: None };
            let decision = decide(black_box(&mcp), black_box(call));
            black_box(settle(decision, Channel::Human, false, Policy::Ask));
        }
        let per = started.elapsed().as_nanos() as f64 / f64::from(ROUNDS);
        println!("rust mcp100 name={name} ns_per_judge={per:.0}");
    }
}
