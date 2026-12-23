//! `mcp_call` 的核准檢查：要問的 `tools/call` 要有一顆人給的核准才轉給宿主。
//!
//! 只看三樣：啟動器給的核准設定（[`Approvals`]）、監督行程交來的回條（人核准了哪個中斷 `id`）、葉子寫進會話日誌的
//! `approval/asked`。葉子交的閘門規則與 `approval_judge` 的結果不看。
//!
//! - 回條與 asked 同 `id`，而 asked 的工具名（公開名）與 `callId` 都跟這次呼叫相同，才算對上。順序不拘。
//! - 一顆核准綁住第一次用它的原工具名與 `arguments` 原文；之後同一組照放，換了就拒。
//! - 同一個 `id` 的兩行 asked 對不起來：那顆作廢。
//! - 回條與還沒等到回條的 asked 各留 [`MAX_PENDING`] 顆。回條滿了依序丟：不是 MCP 工具的（前台對所有核准都送回條，
//!   那些這裡永遠用不到）、用過的、最舊的。

use std::collections::{BTreeSet, VecDeque};

use ring::digest::{digest, SHA256};
use serde_json::Value;

use super::approval_port::{keep, parse_line, MAX_PENDING};
use super::mcp_approval::Approvals;

/// 不帶工具呼叫、不問人的方法。
const UNCHECKED: [&str; 3] = [
    "resources/list",
    "resources/templates/list",
    "resources/read",
];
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
    bound: Option<Bound>,
}

impl Entry {
    /// asked 的工具名說它不是 MCP 工具。還沒收到 asked 的不算。
    fn not_mcp(&self) -> bool {
        self.asked
            .as_ref()
            .is_some_and(|asked| !asked.tool.starts_with("mcp__"))
    }

    fn note(&mut self, asked: Asked) {
        match &self.asked {
            None => self.asked = Some(asked),
            Some(first) => self.void |= *first != asked,
        }
    }
}

#[derive(Default)]
pub struct Check {
    receipts: VecDeque<Entry>,
    waiting: VecDeque<Entry>,
}

impl Check {
    /// 人核准了 `id`。
    pub fn approved(&mut self, id: &str) {
        if self.receipts.iter().any(|entry| entry.id == id) {
            return;
        }
        let entry = match self.waiting.iter().position(|entry| entry.id == id) {
            Some(at) => self.waiting.remove(at).unwrap_or_default(),
            None => Entry {
                id: id.to_string(),
                ..Entry::default()
            },
        };
        if self.receipts.len() >= MAX_PENDING {
            let spent = self
                .receipts
                .iter()
                .position(Entry::not_mcp)
                .or_else(|| self.receipts.iter().position(|entry| entry.bound.is_some()));
            self.receipts.remove(spent.unwrap_or(0));
        }
        self.receipts.push_back(entry);
    }

    /// 會話日誌收到的一行。不是 `approval/asked` 的不看。
    pub fn record(&mut self, line: &[u8]) {
        let Ok(event) = parse_line(line) else { return };
        if event["type"] != "approval/asked" {
            return;
        }
        let data = &event["data"];
        let (Some(id), Some(tool)) = (data["id"].as_str(), data["toolName"].as_str()) else {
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
        match known {
            Some(entry) => entry.note(asked),
            None => keep(
                &mut self.waiting,
                Entry {
                    id: id.to_string(),
                    asked: Some(asked),
                    ..Entry::default()
                },
            ),
        }
    }

    /// 這一次呼叫能不能轉給宿主；不能時回給人看的原因（不含參數內容）。
    pub fn admit(
        &mut self,
        approvals: &Approvals,
        server: &str,
        method: &str,
        params: &str,
        call: Option<&str>,
    ) -> Result<(), &'static str> {
        if UNCHECKED.contains(&method) {
            return Ok(());
        }
        if method != "tools/call" {
            return Err("不認得的方法");
        }
        let settings = approvals.get(server);
        if settings.is_some_and(|server| server.allow) {
            return Ok(());
        }
        let (name, arguments) = tool_call(params).ok_or("params 讀不出唯一的工具名與參數")?;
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

/// 模型面的工具名，跟 `@nexus/plugin-mcp` 的 `publicToolName` 同一條規則（向量檔 `mcp-tool-name-vectors.json`）。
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

/// `tools/call` 的 `params`：工具名，與 `arguments` 的原文（沒有就是 `None`）。不是物件、沒有字串 `name`、
/// 任何一層有重複的鍵都回 `None`。
fn tool_call(params: &str) -> Option<(String, Option<&str>)> {
    // 先整份解過：下面的掃描只走合法的 JSON，巢狀也就有了上限（`serde_json` 的，跟宿主解 `params` 用的同一個）。
    let value: Value = serde_json::from_str(params).ok()?;
    let name = value.as_object()?.get("name")?.as_str()?.to_string();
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

    /// 從開頭的引號走到結尾的引號之後，回含引號的原文。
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

    /// 走過一個值；物件裡有重複的鍵（解掉跳脫之後比）回 `None`。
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
                    .is_some_and(|b| !matches!(b, b',' | b'}' | b']') && !b.is_ascii_whitespace())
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
        // asked 還沒到的那一顆不知道是誰的，不當成別的工具；放在最舊的位置。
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
        let mut call = |item: u32, meta: u32| {
            let params = format!(
                "{{\"name\":\"write\",\"arguments\":{{\"item\":{item}}},\"_meta\":{{\"arguments\":{meta}}}}}"
            );
            check
                .admit(&Approvals::new(), "docs", "tools/call", &params, Some("c0"))
                .is_ok()
        };
        assert!(call(1, 1));
        assert!(call(1, 2), "頂層以外的 arguments 不在綁定裡");
        assert!(!call(2, 2), "頂層換了就是換了");
    }
}
