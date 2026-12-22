//! 和 TS 共用的表：`session-log-spec.json` 由 TS 生成，那一側有沒過期的測試。

use std::sync::OnceLock;

use serde_json::Value;

const SPEC: &str = include_str!("../../../session-log-spec.json");

pub(super) struct Spec {
    pub format_version: f64,
    pub first_generation_format_version: f64,
    pub max_depth: usize,
    pub known_event_types: Vec<String>,
    pub turn_closers: Vec<String>,
    pub envelope_keys: Vec<String>,
    pub required_header_keys: Vec<String>,
    pub header_keys: Vec<String>,
    pub approval_policies: Vec<String>,
    pub sandbox_modes: Vec<String>,
    pub outcome_unknown: CloserResult,
    pub not_started: CloserResult,
}

/// 補結的一顆錯誤結果用的句子與錯誤資訊。
pub(super) struct CloserResult {
    pub text: String,
    pub name: String,
    pub code: String,
}

pub(super) fn spec() -> &'static Spec {
    static PARSED: OnceLock<Spec> = OnceLock::new();
    PARSED.get_or_init(|| {
        let value: Value = serde_json::from_str(SPEC).expect("session-log-spec.json 是 JSON");
        let number = |key: &str| value[key].as_u64().expect("spec 的數字格");
        let strings = |key: &str| -> Vec<String> {
            value[key]
                .as_array()
                .expect("spec 的陣列格")
                .iter()
                .map(|item| item.as_str().expect("spec 的字串").to_owned())
                .collect()
        };
        let closer = |key: &str| {
            let field = |name: &str| {
                value["closers"][key][name]
                    .as_str()
                    .expect("spec 的補結格")
                    .to_owned()
            };
            CloserResult {
                text: field("text"),
                name: field("name"),
                code: field("code"),
            }
        };
        Spec {
            format_version: number("formatVersion") as f64,
            first_generation_format_version: number("firstGenerationFormatVersion") as f64,
            max_depth: number("maxDepth") as usize,
            known_event_types: strings("knownEventTypes"),
            turn_closers: strings("turnClosers"),
            envelope_keys: strings("envelopeKeys"),
            required_header_keys: strings("requiredHeaderKeys"),
            header_keys: strings("headerKeys"),
            approval_policies: strings("approvalPolicies"),
            sandbox_modes: strings("sandboxModes"),
            outcome_unknown: closer("outcomeUnknown"),
            not_started: closer("notStarted"),
        }
    })
}

pub fn format_version() -> u64 {
    spec().format_version as u64
}

pub fn is_approval_policy(value: &str) -> bool {
    spec()
        .approval_policies
        .iter()
        .any(|policy| policy == value)
}

pub fn is_sandbox_mode(value: &str) -> bool {
    spec().sandbox_modes.iter().any(|mode| mode == value)
}
