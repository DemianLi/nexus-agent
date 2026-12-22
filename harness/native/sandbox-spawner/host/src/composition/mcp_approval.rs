//! 啟動器給的每台 MCP server 的核准設定（`--mcp-approval <JSON>`）：`{ "<server>": { "default": "ask" | "allow", "exempt": ["<server 的原工具名>"] } }`。
//! 走 argv，葉子改不到；沒寫到的欄位照 `ask`、沒有豁免。解不開或形狀不對整份拒收，行程不起來：留一半讀下去會變成少問。

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ServerApproval {
    pub allow: bool,
    pub exempt: BTreeSet<String>,
}

pub type Approvals = BTreeMap<String, ServerApproval>;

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
