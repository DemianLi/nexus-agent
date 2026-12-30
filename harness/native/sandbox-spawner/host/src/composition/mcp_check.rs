//! `mcp_call` 的核准檢查：要問的 `tools/call` 要有一顆人給的核准才轉給宿主。
//!
//! 只看三樣：啟動器給的核准設定（[`Approvals`]）、監督行程交來的回條（人核准了哪個中斷 `id`）、葉子寫進會話日誌的
//! `approval/asked` 與 `approval/decided`。葉子交的閘門規則與 `approval_judge` 的結果不看。
//!
//! - 回條與還沒等到回條的 asked 各留 [`MAX_PENDING`] 顆。回條滿了依序丟：不是 MCP 工具的（前台對所有核准都送回條，
//!   那些這裡永遠用不到）、用過的、最舊的。

use std::collections::{BTreeSet, VecDeque};

use ring::digest::{digest, SHA256};
use serde_json::Value;

use super::approval_port::{parse_line, MAX_PENDING};
use super::mcp_approval::Approvals;

const NEVER_ASKED: [&str; 3] = [
    "resources/list",
    "resources/templates/list",
    "resources/read",
];
/// 宿主解不成認得的 `tools/call` 時把整份 `params` 原樣上線，多出的鍵（例如 `NAME`）server 可能當成 `name` 收。
const CALL_KEYS: [&str; 4] = ["name", "arguments", "inputResponses", "requestState"];
const MAX_TOOL_NAME: usize = 64;
const FINGERPRINT: usize = 12;

#[derive(PartialEq, Eq)]
struct Asked {
    tool: String,
    call: Option<String>,
}

#[derive(PartialEq, Eq)]
struct Bound {
    name: String,
    arguments: Option<Vec<u8>>,
}

#[derive(Default)]
struct Entry {
    id: String,
    asked: Option<Asked>,
    void: bool,
    refused: bool,
    bound: Option<Bound>,
}

impl Entry {
    fn asked_non_mcp(&self) -> bool {
        self.asked
            .as_ref()
            .is_some_and(|asked| !asked.tool.starts_with("mcp__"))
    }

    fn expendable(&self) -> bool {
        self.refused || self.asked_non_mcp()
    }

    fn note(&mut self, asked: Asked) {
        match &self.asked {
            None => self.asked = Some(asked),
            Some(first) => self.void |= *first != asked,
        }
        self.refused = false;
    }
}

#[derive(Default)]
pub struct Check {
    receipts: VecDeque<Entry>,
    waiting: VecDeque<Entry>,
}

impl Check {
    pub fn approved(&mut self, id: &str) {
        if self.receipts.iter().any(|entry| entry.id == id) {
            return;
        }
        let mut entry = match self.waiting.iter().position(|entry| entry.id == id) {
            Some(at) => self.waiting.remove(at).unwrap_or_default(),
            None => Entry {
                id: id.to_string(),
                ..Entry::default()
            },
        };
        entry.void |= entry.refused;
        if self.receipts.len() >= MAX_PENDING {
            let spent = self
                .receipts
                .iter()
                .position(Entry::asked_non_mcp)
                .or_else(|| self.receipts.iter().position(|entry| entry.bound.is_some()));
            self.receipts.remove(spent.unwrap_or(0));
        }
        self.receipts.push_back(entry);
    }

    pub fn record(&mut self, line: &[u8]) {
        let Ok(event) = parse_line(line) else { return };
        let data = &event["data"];
        let Some(id) = data["id"].as_str() else {
            return;
        };
        if event["type"] == "approval/asked" {
            self.asked(id, data);
        } else if event["type"] == "approval/decided" && data["outcome"] != "allowed-once" {
            if let Some(entry) = self.waiting.iter_mut().find(|entry| entry.id == id) {
                entry.refused = true;
            }
        }
    }

    fn asked(&mut self, id: &str, data: &Value) {
        let Some(tool) = data["toolName"].as_str() else {
            return;
        };
        let asked = Asked {
            tool: tool.to_string(),
            call: data["callId"].as_str().map(str::to_owned),
        };
        let known = self
            .receipts
            .iter_mut()
            .chain(self.waiting.iter_mut())
            .find(|entry| entry.id == id);
        if let Some(entry) = known {
            entry.note(asked);
            return;
        }
        self.waiting.push_back(Entry {
            id: id.to_string(),
            asked: Some(asked),
            ..Entry::default()
        });
        if self.waiting.len() > MAX_PENDING {
            let spent = self.waiting.iter().position(Entry::expendable);
            self.waiting.remove(spent.unwrap_or(0));
        }
    }

    pub fn admit(
        &mut self,
        approvals: &Approvals,
        server: &str,
        method: &str,
        params: &str,
        call: Option<&str>,
    ) -> Result<(), &'static str> {
        if NEVER_ASKED.contains(&method) {
            return Ok(());
        }
        if method != "tools/call" {
            return Err("不認得的方法");
        }
        let settings = approvals.get(server);
        if settings.is_some_and(|server| server.allow) {
            return Ok(());
        }
        let (name, arguments) = tool_call(params)
            .ok_or("params 要有唯一的 name，arguments 有給要是物件，不能帶不認得的鍵")?;
        if settings.is_some_and(|server| server.exempt.contains(&name)) {
            return Ok(());
        }
        let call = call.ok_or("這次呼叫的識別碼沒送到，核准對不上")?;
        let wanted = Asked {
            tool: public_tool_name(server, &name),
            call: Some(call.to_string()),
        };
        let bound = Bound {
            name,
            arguments: arguments.map(|text| digest(&SHA256, text.as_bytes()).as_ref().to_vec()),
        };
        let matching = |entry: &Entry| !entry.void && entry.asked.as_ref() == Some(&wanted);
        if self
            .receipts
            .iter()
            .any(|entry| matching(entry) && entry.bound.as_ref() == Some(&bound))
        {
            return Ok(());
        }
        if let Some(entry) = self
            .receipts
            .iter_mut()
            .find(|entry| matching(entry) && entry.bound.is_none())
        {
            entry.bound = Some(bound);
            return Ok(());
        }
        Err(if self.receipts.iter().any(matching) {
            "這顆核准綁的是另一組工具與參數"
        } else {
            "沒有對得上的人工核准"
        })
    }
}

/// TS 那邊的長度與換字都以 UTF-16 單位算。
pub fn public_tool_name(server: &str, raw: &str) -> String {
    let candidate = format!("mcp__{server}__{raw}");
    let mut replaced = String::with_capacity(candidate.len());
    let mut changed = false;
    for unit in candidate.chars() {
        if unit.is_ascii_alphanumeric() || unit == '_' || unit == '-' {
            replaced.push(unit);
        } else {
            changed = true;
            replaced.extend(std::iter::repeat_n('_', unit.len_utf16()));
        }
    }
    if !changed && replaced.len() <= MAX_TOOL_NAME {
        return replaced;
    }
    let hash = digest(&SHA256, format!("{server} {raw}").as_bytes());
    let hex: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    replaced.truncate(MAX_TOOL_NAME - FINGERPRINT - 1);
    format!("{replaced}_{}", &hex[..FINGERPRINT])
}

fn tool_call(params: &str) -> Option<(String, Option<&str>)> {
    // 先整份解過：下面的掃描只走合法的 JSON，巢狀也就有了上限（`serde_json` 的，跟宿主解 `params` 用的同一個）。
    let value: Value = serde_json::from_str(params).ok()?;
    let object = value.as_object()?;
    if object.keys().any(|key| !CALL_KEYS.contains(&key.as_str())) {
        return None;
    }
    if object.get("arguments").is_some_and(|a| !a.is_object()) {
        return None;
    }
    let name = object.get("name")?.as_str()?.to_string();
    let mut scan = Scan {
        text: params,
        at: 0,
        arguments: None,
    };
    scan.value(0)?;
    Some((name, scan.arguments))
}

struct Scan<'a> {
    text: &'a str,
    at: usize,
    arguments: Option<&'a str>,
}

impl<'a> Scan<'a> {
    fn peek(&mut self) -> Option<u8> {
        let bytes = self.text.as_bytes();
        while bytes.get(self.at).is_some_and(u8::is_ascii_whitespace) {
            self.at += 1;
        }
        bytes.get(self.at).copied()
    }

    fn string(&mut self) -> Option<&'a str> {
        let start = self.at;
        self.at += 1;
        loop {
            match self.text.as_bytes().get(self.at)? {
                b'\\' => self.at += 2,
                b'"' => break,
                _ => self.at += 1,
            }
        }
        self.at += 1;
        self.text.get(start..self.at)
    }

    fn value(&mut self, depth: usize) -> Option<()> {
        match self.peek()? {
            b'"' => {
                self.string()?;
            }
            open @ (b'{' | b'[') => {
                self.at += 1;
                let close = if open == b'{' { b'}' } else { b']' };
                let mut keys = BTreeSet::new();
                while self.peek()? != close {
                    let mut key = None;
                    if open == b'{' {
                        let name: String = serde_json::from_str(self.string()?).ok()?;
                        self.peek()?;
                        self.at += 1;
                        if !keys.insert(name.clone()) {
                            return None;
                        }
                        key = Some(name);
                    }
                    self.peek()?;
                    let start = self.at;
                    self.value(depth + 1)?;
                    if depth == 0 && key.as_deref() == Some("arguments") {
                        self.arguments = self.text.get(start..self.at);
                    }
                    if self.peek()? == b',' {
                        self.at += 1;
                    }
                }
                self.at += 1;
            }
            _ => {
                let bytes = self.text.as_bytes();
                while bytes
                    .get(self.at)
                    .is_some_and(|b| !matches!(b, b',' | b'}' | b']'))
                {
                    self.at += 1;
                }
            }
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_public_names_are_the_ones_typescript_computes() {
        let vectors: Value =
            serde_json::from_str(include_str!("../../../mcp-tool-name-vectors.json")).unwrap();
        for case in vectors.as_array().unwrap() {
            let [server, raw, name] =
                ["server", "raw", "name"].map(|key| case[key].as_str().unwrap());
            assert_eq!(public_tool_name(server, raw), name, "{server} {raw}");
        }
    }

    fn asked(id: &str, call: &str) -> String {
        format!(
            "{{\"type\":\"approval/asked\",\"data\":{{\"id\":\"{id}\",\"toolName\":\"mcp__docs__write\",\"callId\":\"{call}\"}}}}"
        )
    }

    fn write(check: &mut Check, call: &str, item: u32) -> bool {
        let params = format!("{{\"name\":\"write\",\"arguments\":{{\"item\":{item}}}}}");
        check
            .admit(&Approvals::new(), "docs", "tools/call", &params, Some(call))
            .is_ok()
    }

    fn approve(check: &mut Check, n: usize) {
        check.record(asked(&format!("i{n}"), &format!("c{n}")).as_bytes());
        check.approved(&format!("i{n}"));
    }

    #[test]
    fn a_full_table_drops_a_used_receipt_before_the_oldest_unused_one() {
        let mut check = Check::default();
        for n in 0..MAX_PENDING {
            approve(&mut check, n);
        }
        assert!(write(&mut check, "c5", 1));
        approve(&mut check, MAX_PENDING);
        assert!(!write(&mut check, "c5", 1), "用過的先丟");
        assert!(write(&mut check, "c0", 1), "最舊但還沒用的留著");
    }

    #[test]
    fn approvals_of_other_tools_are_dropped_before_a_used_mcp_receipt() {
        let mut check = Check::default();
        check.approved("unknown");
        for n in 1000..1000 + MAX_PENDING - 2 {
            let line = asked(&format!("i{n}"), "x").replace("mcp__docs__write", "memory_write");
            check.record(line.as_bytes());
            check.approved(&format!("i{n}"));
        }
        approve(&mut check, 1);
        assert!(write(&mut check, "c1", 1));
        approve(&mut check, 2);
        assert!(write(&mut check, "c1", 1), "用過的 MCP 回條還在");
        check.record(asked("unknown", "c3").as_bytes());
        assert!(write(&mut check, "c3", 1), "還沒收到 asked 的回條還在");
    }

    #[test]
    fn a_full_table_with_nothing_used_drops_the_oldest() {
        let mut check = Check::default();
        for n in 0..=MAX_PENDING {
            approve(&mut check, n);
        }
        assert!(!write(&mut check, "c0", 1));
        assert!(write(&mut check, "c1", 1));
    }

    #[test]
    fn a_flood_of_asked_lines_cannot_push_out_a_receipt() {
        let mut check = Check::default();
        approve(&mut check, 0);
        for n in 0..MAX_PENDING * 2 {
            check.record(asked(&format!("flood{n}"), "x").as_bytes());
        }
        assert!(write(&mut check, "c0", 1));
    }

    #[test]
    fn asked_lines_waiting_for_a_receipt_are_capped_oldest_first() {
        let mut check = Check::default();
        for n in 0..=MAX_PENDING {
            check.record(asked(&format!("i{n}"), &format!("c{n}")).as_bytes());
        }
        check.approved("i0");
        check.approved("i1");
        assert!(!write(&mut check, "c0", 1));
        assert!(write(&mut check, "c1", 1));
    }

    #[test]
    fn approving_the_same_id_again_takes_no_more_room() {
        let mut check = Check::default();
        approve(&mut check, 0);
        for n in 0..MAX_PENDING * 2 {
            check.approved(if n % 2 == 0 { "dup-a" } else { "dup-b" });
        }
        assert!(write(&mut check, "c0", 1));
    }

    #[test]
    fn a_receipt_takes_the_asked_line_of_its_own_id() {
        let mut check = Check::default();
        check.record(asked("first", "c1").as_bytes());
        check.record(asked("second", "c2").as_bytes());
        check.approved("second");
        assert!(!write(&mut check, "c1", 1));
        assert!(write(&mut check, "c2", 1));
    }

    #[test]
    fn only_an_asked_line_counts_as_asked() {
        let mut check = Check::default();
        for kind in ["approval/decided", "tool/call", "approval/asked2"] {
            check.record(asked("i0", "c0").replace("approval/asked", kind).as_bytes());
        }
        check.approved("i0");
        assert!(!write(&mut check, "c0", 1));
    }

    #[test]
    fn only_the_top_level_arguments_are_bound() {
        let mut check = Check::default();
        approve(&mut check, 0);
        let mut call = |item: u32, state: u32| {
            let params = format!(
                "{{\"name\":\"write\",\"arguments\":{{\"item\":{item}}},\"requestState\":{{\"arguments\":{state}}}}}"
            );
            check
                .admit(&Approvals::new(), "docs", "tools/call", &params, Some("c0"))
                .is_ok()
        };
        assert!(call(1, 1));
        assert!(call(1, 2), "頂層以外的 arguments 不在綁定裡");
        assert!(!call(2, 2), "頂層換了就是換了");
    }

    fn decided(id: &str, outcome: &str) -> String {
        format!(
            "{{\"type\":\"approval/decided\",\"data\":{{\"id\":\"{id}\",\"outcome\":{outcome}}}}}"
        )
    }

    const ALLOWED: &str = "\"allowed-once\"";
    const REJECTED: &str = "\"rejected\"";

    fn refused_pair(check: &mut Check, id: &str) {
        check.record(asked(id, id).as_bytes());
        check.record(decided(id, REJECTED).as_bytes());
    }

    #[test]
    fn refused_asked_lines_give_up_their_place_before_a_pending_one() {
        for n in [MAX_PENDING, 1000] {
            let mut check = Check::default();
            check.record(asked("human", "c0").as_bytes());
            for i in 0..n {
                refused_pair(&mut check, &format!("auto{i}"));
            }
            assert!(check.waiting.len() <= MAX_PENDING);
            check.approved("human");
            assert!(write(&mut check, "c0", 1), "{n}");
        }
    }

    #[test]
    fn other_tools_asked_lines_take_no_place_from_mcp_ones() {
        for n in [MAX_PENDING, 1000] {
            let mut check = Check::default();
            check.record(asked("human", "c0").as_bytes());
            for i in 0..n {
                let line = asked(&format!("o{i}"), "x").replace("mcp__docs__write", "memory_write");
                check.record(line.as_bytes());
            }
            assert!(check.waiting.len() <= MAX_PENDING);
            check.approved("human");
            assert!(write(&mut check, "c0", 1), "{n}");
        }
    }

    #[test]
    fn a_flood_of_undecided_asked_lines_stays_capped_and_approves_nothing() {
        let mut check = Check::default();
        check.record(asked("human", "c0").as_bytes());
        for i in 0..1000 {
            check.record(asked(&format!("f{i}"), &format!("f{i}")).as_bytes());
        }
        assert_eq!(check.waiting.len(), MAX_PENDING);
        assert!(!write(&mut check, "f999", 1), "沒有回條");
        check.approved("human");
        assert!(!write(&mut check, "c0", 1), "被擠掉只會多擋");
    }

    #[test]
    fn an_allowed_once_that_beats_the_receipt_changes_nothing() {
        let mut check = Check::default();
        check.record(asked("i0", "c0").as_bytes());
        check.record(decided("i0", ALLOWED).as_bytes());
        assert!(!write(&mut check, "c0", 1), "decided 不是回條");
        check.approved("i0");
        assert!(write(&mut check, "c0", 1));
    }

    #[test]
    fn a_refused_asked_line_does_not_count_even_if_a_receipt_follows() {
        for outcome in [
            "\"rejected\"",
            "\"cancelled\"",
            "\"unavailable\"",
            "7",
            "null",
        ] {
            let mut check = Check::default();
            check.record(asked("i0", "c0").as_bytes());
            check.record(decided("i0", outcome).as_bytes());
            assert!(!write(&mut check, "c0", 1), "{outcome}");
            check.approved("i0");
            assert!(!write(&mut check, "c0", 1), "{outcome}");
        }
    }

    #[test]
    fn a_decided_after_the_receipt_changes_nothing() {
        for outcome in [ALLOWED, REJECTED] {
            let mut check = Check::default();
            approve(&mut check, 0);
            check.record(decided("i0", outcome).as_bytes());
            assert!(write(&mut check, "c0", 1), "{outcome}");
        }
    }

    #[test]
    fn a_decided_before_its_asked_line_is_ignored() {
        let mut check = Check::default();
        check.record(decided("i0", REJECTED).as_bytes());
        approve(&mut check, 0);
        assert!(write(&mut check, "c0", 1));
    }

    #[test]
    fn only_a_decided_line_refuses_an_asked_one() {
        let mut check = Check::default();
        check.record(asked("i0", "c0").as_bytes());
        let other = decided("i0", REJECTED).replace("approval/decided", "interrupt/raised");
        check.record(other.as_bytes());
        check.approved("i0");
        assert!(write(&mut check, "c0", 1));
    }

    #[test]
    fn contradicting_decisions_before_the_receipt_only_ever_block() {
        for order in [[ALLOWED, REJECTED], [REJECTED, ALLOWED]] {
            let mut check = Check::default();
            check.record(asked("i0", "c0").as_bytes());
            for outcome in order {
                check.record(decided("i0", outcome).as_bytes());
            }
            check.approved("i0");
            assert!(!write(&mut check, "c0", 1), "{order:?}");
        }
    }

    #[test]
    fn asking_the_same_id_again_after_a_refusal_waits_for_a_receipt_again() {
        let mut check = Check::default();
        refused_pair(&mut check, "i0");
        check.record(asked("i0", "i0").as_bytes());
        assert!(!write(&mut check, "i0", 1), "沒有回條");
        check.approved("i0");
        assert!(write(&mut check, "i0", 1));

        refused_pair(&mut check, "i1");
        check.record(asked("i1", "other").as_bytes());
        check.record(decided("i1", ALLOWED).as_bytes());
        check.approved("i1");
        assert!(!write(&mut check, "i1", 1));
        assert!(!write(&mut check, "other", 1), "兩次問的不一樣就作廢");
    }

    #[test]
    fn asking_the_same_id_again_takes_no_more_room() {
        let mut check = Check::default();
        check.record(asked("human", "c0").as_bytes());
        for _ in 0..=MAX_PENDING {
            check.record(asked("again", "c1").as_bytes());
        }
        check.approved("human");
        assert!(write(&mut check, "c0", 1), "同一個 id 只佔一格");
        check.approved("again");
        assert!(write(&mut check, "c1", 1));
    }

    #[test]
    fn answered_asked_lines_leave_the_waiting_table() {
        let mut check = Check::default();
        check.record(asked("human", "h").as_bytes());
        for n in 0..MAX_PENDING + 5 {
            approve(&mut check, n);
        }
        check.approved("human");
        assert!(write(&mut check, "h", 1));
    }

    #[test]
    fn an_approval_binds_the_tool_name_not_only_the_public_name() {
        let mut check = Check::default();
        let public = public_tool_name("docs", "x.y");
        let line = asked("i1", "c1").replace("mcp__docs__write", &public);
        check.record(line.as_bytes());
        check.approved("i1");
        let other = public.strip_prefix("mcp__docs__").unwrap();
        let mut call = |name: &str| {
            let params = format!("{{\"name\":\"{name}\",\"arguments\":{{}}}}");
            check
                .admit(&Approvals::new(), "docs", "tools/call", &params, Some("c1"))
                .is_ok()
        };
        assert!(call("x.y"));
        assert!(!call(other), "公開名相同的另一支工具");
    }
}
