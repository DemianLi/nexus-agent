//! 啟動器給的每台 MCP server 的核准設定（`--mcp-approval <路徑>` 指的檔）：`{ "<server>": { "default": "ask" | "allow", "exempt": ["<server 的原工具名>"] } }`。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde_json::Value;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ServerApproval {
    pub allow: bool,
    pub exempt: BTreeSet<String>,
}

pub type Approvals = BTreeMap<String, ServerApproval>;

/// 讀 `--mcp-approval` 指的檔。檔名要是 `mcp-approval-<內容的 SHA-256>.json`：路徑走 argv，所以檔被改寫就起不來。
pub fn load(path: &Path) -> Result<Approvals, String> {
    let text = std::fs::read_to_string(path)
        .map_err(|err| format!("--mcp-approval 讀不到 {}：{err}", path.display()))?;
    let digest = ring::digest::digest(&ring::digest::SHA256, text.as_bytes());
    let hex: String = digest
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if path.file_name() != Some(format!("mcp-approval-{hex}.json").as_ref()) {
        return Err(format!(
            "--mcp-approval 的內容跟檔名的雜湊對不上：{}",
            path.display()
        ));
    }
    parse(&text)
}

pub fn parse(text: &str) -> Result<Approvals, String> {
    let document: Value =
        serde_json::from_str(text).map_err(|error| format!("--mcp-approval 解不開：{error}"))?;
    let servers = document
        .as_object()
        .ok_or("--mcp-approval 要是 server 名對設定的物件")?;
    servers
        .iter()
        .map(|(name, entry)| {
            server(entry)
                .map(|approval| (name.clone(), approval))
                .ok_or_else(|| format!("--mcp-approval 的 {name} 形狀不對"))
        })
        .collect()
}

fn server(entry: &Value) -> Option<ServerApproval> {
    let fields = entry.as_object()?;
    if fields.keys().any(|key| key != "default" && key != "exempt") {
        return None;
    }
    let allow = match fields.get("default").map(Value::as_str) {
        None | Some(Some("ask")) => false,
        Some(Some("allow")) => true,
        Some(_) => return None,
    };
    let exempt = match fields.get("exempt") {
        None => BTreeSet::new(),
        Some(names) => names
            .as_array()?
            .iter()
            .map(|name| name.as_str().map(str::to_owned))
            .collect::<Option<_>>()?,
    };
    Some(ServerApproval { allow, exempt })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_absent_default_asks_and_exempt_names_are_kept() {
        let parsed = parse(r#"{"a":{},"b":{"default":"allow"},"c":{"exempt":["x","y"]}}"#).unwrap();
        assert_eq!(parsed["a"], ServerApproval::default());
        assert!(parsed["b"].allow);
        assert!(!parsed["c"].allow);
        let exempt: Vec<&str> = parsed["c"].exempt.iter().map(String::as_str).collect();
        assert_eq!(exempt, ["x", "y"]);
    }

    #[test]
    fn a_shape_it_does_not_know_is_refused_whole() {
        for text in [
            "",
            "[]",
            r#"{"a":1}"#,
            r#"{"a":{"default":"never"}}"#,
            r#"{"a":{"default":true}}"#,
            r#"{"a":{"exempt":"x"}}"#,
            r#"{"a":{"exempt":[1]}}"#,
            r#"{"a":{"other":1}}"#,
            r#"{"a":{},"b":{"default":"x"}}"#,
        ] {
            assert!(parse(text).is_err(), "{text}");
        }
    }
}
