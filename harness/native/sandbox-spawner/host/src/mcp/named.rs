//! 插件 `mcp` 的 `servers` 表：組合行程只送名字，宿主自己查表、自己讀受管憑證檔，沒有人能經 `open` 塞進任意的 command、網址或憑證。
//!
//! 一列長這樣（`servers` 是名字 → 一列的物件，名字照 `serverName` 的規則）：
//!
//! ```json
//! { "server": <一台 server 的範本>, "wrap": "sandbox" | "guard", "sandbox": { "readable": [...], "writable": [...] } }
//! ```
//!
//! - `server` 是 [`super::config::Server::parse`] 收的成品形狀，只差憑證：`connection.headers.<名字>` 與 `connection.env.<名字>` 的值可以寫成
//!   `{ "credential": <名字>, "prefix"?: <前綴> }`（`prefix` 只有 header 有）。範本裡不收 `credentialHeaders`／`credentialEnv`：哪幾個是憑證由代入決定，不由送的人說。
//! - `wrap` 標出這一列要包的是沙箱還是守衛；`sandbox` 只跟 `wrap: "sandbox"` 一起，是宣告的讀根寫根。宿主在 `open` 當下包（[`super::wrap`]），包不了沙箱列時 `open` 回指名原因的錯，不連線。
//! - `wrap`／`sandbox` 寫錯、http 的列帶 `wrap`、範本照形狀驗不過的列是 [`Entry::Unavailable`]：建表時印一行警告，插件照常起來，其餘的列照常可用。
//!
//! 憑證在 `open` 當下才代入，值取自受管憑證檔（[`crate::credentials::Store`]），不取環境變數：換了憑證或改了檔，下一次 `open` 就生效。
//! 代入的結果是一份成品，交給**同一個** [`super::config::Server::parse`]：遮蔽器收哪些秘密、形狀檢查與池的鍵只有那一處，沒有第二套解析器。

use std::collections::BTreeMap;

use super::config::{header_names, same_header_twice, Server, AUTHORIZATION_HEADERS};
use super::redact::{check_value, Use, MIN_VALUE_CODE_POINTS};
use super::wrap::{parse_wrap, Wrap};
use crate::json::{Map, Value};

/// 表裡的一列。
#[derive(Debug, Clone)]
pub enum Entry {
    /// 可以連：範本（憑證還沒代入）與要怎麼包。
    Ready(Value, Option<Wrap>),
    /// 不能連，帶原因（給人看，不含憑證值）。
    Unavailable(String),
}

/// 建表時代入範本的假憑證值：夠長、可見字元，過得了 [`check_value`]，用來在啟動時驗範本的形狀。
const PROBE: &str = "probe-credential-value";

/// 名字 → 一列。`BTreeMap` 讓警告與測試的順序固定。
pub type Table = BTreeMap<String, Entry>;

/// 解 `servers`。整份形狀不對（不是物件、名字不合規則）整份拒絕；單一列不對只標那一列。回表與要印的警告。
pub fn parse_table(value: &Value) -> Result<(Table, Vec<String>), String> {
    let Value::Object(rows) = value else {
        return Err("servers 要是物件（名字 → 一列）".into());
    };
    let mut table = Table::new();
    let mut warnings = Vec::new();
    for (name, row) in rows {
        if !valid_name(name) {
            return Err(format!(
                "servers 的名字 {name} 只能是 1 到 32 個 [A-Za-z0-9_-]"
            ));
        }
        let entry = match entry(row) {
            Ok(entry) => entry,
            Err(reason) => Entry::Unavailable(reason),
        };
        if let Entry::Unavailable(reason) = &entry {
            warnings.push(format!("servers.{name} 不能用：{reason}"));
        }
        table.insert(name.clone(), entry);
    }
    Ok((table, warnings))
}

fn valid_name(name: &str) -> bool {
    (1..=32).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn entry(row: &Value) -> Result<Entry, String> {
    let Value::Object(fields) = row else {
        return Err("要是物件".into());
    };
    for key in fields.keys() {
        if !["server", "wrap", "sandbox"].contains(&key.as_str()) {
            return Err(format!("不認得的欄位 {key}"));
        }
    }
    let Some(template) = fields.get("server") else {
        return Err("缺少 server".into());
    };
    // 先驗形狀（不論有沒有 `wrap`）：範本壞了時，原因講範本，不講包裝。
    resolve(template, &mut |_| Some(PROBE.to_string()))?;
    let wrap = parse_wrap(fields.get("wrap"), fields.get("sandbox"))?;
    let stdio = template["connection"]["transport"] == "stdio";
    if wrap.is_some() && !stdio {
        return Err("wrap 只給 stdio 的 server".into());
    }
    Ok(Entry::Ready(template.clone(), wrap))
}

/// 把範本代入成 [`Server::parse`] 收的成品，並交給它解。`lookup` 依名字給受管憑證檔裡的值；沒有的名字是 `None`。
/// 錯誤訊息只講欄位與憑證的名字，不帶值。
pub fn resolve(
    template: &Value,
    lookup: &mut dyn FnMut(&str) -> Option<String>,
) -> Result<Server, String> {
    let finished = render(template, lookup)?;
    Server::parse(&finished)
}

/// 範本 → 成品。成品與 TS 的 `mcpHostRow` 交出來的是同一個形狀（`headers` 是字串、`credentialHeaders`、`env` 是字串、`credentialEnv`）。
fn render(
    template: &Value,
    lookup: &mut dyn FnMut(&str) -> Option<String>,
) -> Result<Value, String> {
    let Value::Object(server) = template else {
        return Err("server 要是物件".into());
    };
    let mut out = server.clone();
    let Some(Value::Object(connection)) = server.get("connection") else {
        return Err("connection 要是物件".into());
    };
    for key in ["credentialHeaders", "credentialEnv"] {
        if connection.contains_key(key) {
            return Err(format!(
                "範本的 connection 不收 {key}：哪幾個是憑證由 {{ \"credential\": 名字 }} 決定"
            ));
        }
    }
    let mut connection = connection.clone();
    match connection.get("transport").and_then(Value::as_str) {
        Some("http") => {
            let names = header_names(&connection, "headers")?;
            if let Some(headers) = connection.get("headers").cloned() {
                let Value::Object(headers) = headers else {
                    return Err("connection.headers 要是物件".into());
                };
                // 在代入之前查：不必等憑證查得到，訊息也先講重複。兩個都是一般字面值的照收。
                for (value, name) in headers.values().zip(&names) {
                    if !value.is_object() && !AUTHORIZATION_HEADERS.contains(&name.as_str()) {
                        continue;
                    }
                    let mut same = headers.keys().zip(&names).filter(|(_, n)| *n == name);
                    if let (Some((first, _)), Some((second, _))) = (same.next(), same.next()) {
                        return Err(same_header_twice(first, second));
                    }
                }
                let mut texts = Map::new();
                let mut credential_headers = Map::new();
                for (name, value) in &headers {
                    match value {
                        Value::Object(reference) => {
                            let (credential, prefix) = header_reference(name, reference)?;
                            let raw = lookup(credential).ok_or_else(|| {
                                format!("憑證 {credential} 不在受管憑證檔裡（宿主只讀受管檔，不讀環境變數）")
                            })?;
                            let checked = check_value(&raw, Use::Header).map_err(|rejection| {
                                rejection.message(&format!("憑證 {credential}"))
                            })?;
                            texts.insert(name.clone(), format!("{prefix}{checked}").into());
                            credential_headers.insert(name.clone(), prefix.into());
                        }
                        other => {
                            // 在這裡擋，訊息才講得出範本收的寫法；`Server::parse` 的那一句是給成品的。
                            if other.is_string()
                                && AUTHORIZATION_HEADERS
                                    .iter()
                                    .any(|h| name.eq_ignore_ascii_case(h))
                            {
                                return Err(format!(
                                    "connection.headers.{name} 是授權用的 header，不能直接寫成字串。{}",
                                    authorization_reference_advice(name)
                                ));
                            }
                            texts.insert(name.clone(), other.clone());
                        }
                    }
                }
                connection.insert("headers".into(), Value::Object(texts));
                connection.insert(
                    "credentialHeaders".into(),
                    Value::Object(credential_headers),
                );
            }
        }
        Some("stdio") => {
            let Some(Value::Object(env)) = connection.get("env").cloned() else {
                return Err("stdio 的 connection.env 要是物件".into());
            };
            let mut texts = Map::new();
            let mut credential_env: Vec<Value> = Vec::new();
            for (name, value) in &env {
                match value {
                    Value::Object(reference) => {
                        let credential = env_reference(name, reference)?;
                        let raw = lookup(credential).ok_or_else(|| {
                            format!("憑證 {credential} 不在受管憑證檔裡（宿主只讀受管檔，不讀環境變數）")
                        })?;
                        let checked = check_value(&raw, Use::Env).map_err(|rejection| {
                            rejection.message(&format!("憑證 {credential}"))
                        })?;
                        texts.insert(name.clone(), checked.into());
                        credential_env.push(name.clone().into());
                    }
                    other => {
                        texts.insert(name.clone(), other.clone());
                    }
                }
            }
            connection.insert("env".into(), Value::Object(texts));
            connection.insert("credentialEnv".into(), Value::Array(credential_env));
        }
        _ => return Err("connection.transport 要是 http 或 stdio".into()),
    }
    out.insert("connection".into(), Value::Object(connection));
    Ok(Value::Object(out))
}

/// 授權 header 寫成字串時教的改法：出貨預設只收憑證引用。與 TS 的 `authorizationReferenceAdvice`（`harness/packages/nexus-mcp-pool/src/credentials.ts`）同一句，
/// 兩邊對 `credentials-vectors.json` 的 `authorizationReferenceAdvice`。
fn authorization_reference_advice(name: &str) -> String {
    format!(
        "把 token（至少 {MIN_VALUE_CODE_POINTS} 個字元）放進受管憑證檔，改寫成 {name}: {{ credential: <名字>, prefix: 'Bearer ' }}（prefix 是值裡 token 前面那一段）"
    )
}

fn header_reference<'a>(
    header: &str,
    reference: &'a Map<String, Value>,
) -> Result<(&'a str, &'a str), String> {
    for key in reference.keys() {
        if !["credential", "prefix"].contains(&key.as_str()) {
            return Err(format!(
                "connection.headers.{header} 的憑證引用不認得的欄位 {key}"
            ));
        }
    }
    let credential = reference
        .get("credential")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| format!("connection.headers.{header}.credential 要是非空字串"))?;
    let prefix = match reference.get("prefix") {
        None => "",
        Some(Value::String(prefix)) => prefix,
        Some(_) => return Err(format!("connection.headers.{header}.prefix 要是字串")),
    };
    Ok((credential, prefix))
}

fn env_reference<'a>(name: &str, reference: &'a Map<String, Value>) -> Result<&'a str, String> {
    for key in reference.keys() {
        if key != "credential" {
            return Err(format!(
                "connection.env.{name} 的憑證引用不認得的欄位 {key}"
            ));
        }
    }
    reference
        .get("credential")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| format!("connection.env.{name}.credential 要是非空字串"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(json: &str) -> Value {
        serde_json::from_str(json).expect("JSON")
    }

    fn http_template() -> Value {
        value(
            r#"{"serverName":"docs","connection":{"transport":"http","url":"https://example.test/mcp","headers":{"Authorization":{"credential":"DOCS_TOKEN","prefix":"Bearer "},"X-Team":"core"}}}"#,
        )
    }

    fn stdio_template() -> Value {
        value(
            r#"{"serverName":"files","connection":{"transport":"stdio","command":"/usr/bin/files","args":[],"env":{"PATH":"/usr/bin","FILES_KEY":{"credential":"FILES_KEY"}}}}"#,
        )
    }

    #[test]
    fn a_header_reference_becomes_a_finished_header_with_its_prefix_listed() {
        let server = resolve(&http_template(), &mut |name| {
            (name == "DOCS_TOKEN").then(|| "  token-0123456789  ".to_string())
        })
        .expect("解得開");
        let super::super::config::Connection::Http {
            headers,
            credential_headers,
            ..
        } = &server.connection
        else {
            panic!("要是 http");
        };
        let authorization = headers
            .iter()
            .find(|(n, _)| n.as_str() == "authorization")
            .expect("授權 header");
        assert_eq!(authorization.1.to_str().unwrap(), "Bearer token-0123456789");
        assert_eq!(credential_headers.len(), 1);
        assert_eq!(credential_headers[0].1, "Bearer ");
    }

    #[test]
    fn an_env_reference_is_trimmed_and_listed_as_a_credential() {
        let server = resolve(&stdio_template(), &mut |_| {
            Some("\nfiles-key-0123456789\n".to_string())
        })
        .expect("解得開");
        let super::super::config::Connection::Stdio(stdio) = &server.connection else {
            panic!("要是 stdio");
        };
        assert_eq!(stdio.credential_env, vec!["FILES_KEY".to_string()]);
        assert!(stdio
            .env
            .iter()
            .any(|(n, v)| n == "FILES_KEY" && v == "files-key-0123456789"));
    }

    #[test]
    fn a_missing_credential_names_the_credential_and_never_a_value() {
        let error = resolve(&http_template(), &mut |_| None).expect_err("沒憑證");
        assert!(error.contains("DOCS_TOKEN"), "{error}");
        assert!(error.contains("受管憑證檔"), "{error}");
    }

    #[test]
    fn a_too_short_credential_is_refused_by_the_shared_value_check() {
        let error = resolve(&http_template(), &mut |_| Some("short".into())).expect_err("太短");
        assert!(error.contains("DOCS_TOKEN"), "{error}");
        assert!(!error.contains("short"), "{error}");
    }

    #[test]
    fn a_too_short_credential_is_told_to_become_a_literal_only_in_env() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../credentials-vectors.json");
        let vectors = value(&std::fs::read_to_string(path).expect("讀樣本檔"));
        for (using, template, credential) in [
            ("env", stdio_template(), "FILES_KEY"),
            ("header", http_template(), "DOCS_TOKEN"),
        ] {
            let shared = vectors["mcpValue"]
                .as_array()
                .expect("mcpValue")
                .iter()
                .find(|v| v["use"] == using && v["message"].is_string())
                .expect("有全文的樣本");
            let error = resolve(&template, &mut |_| {
                shared["value"].as_str().map(String::from)
            })
            .expect_err("太短");
            let message = shared["message"].as_str().expect("字串");
            assert_eq!(error, format!("憑證 {credential}{message}"));
        }
    }

    #[test]
    fn a_template_may_not_declare_which_values_are_credentials_itself() {
        let template = value(
            r#"{"serverName":"x","connection":{"transport":"http","url":"https://example.test/mcp","credentialHeaders":{}}}"#,
        );
        let error = resolve(&template, &mut |_| None).expect_err("拒絕");
        assert!(error.contains("credentialHeaders"), "{error}");
    }

    #[test]
    fn a_literal_authorization_header_is_refused_with_the_form_the_template_accepts() {
        for header in ["Authorization", "Proxy-Authorization", "AUTHORIZATION"] {
            let row = format!(
                r#"{{"server":{{"serverName":"x","connection":{{"transport":"http","url":"https://example.test/mcp","headers":{{"{header}":"Bearer literal-token-0123"}}}}}}}}"#
            );
            let (table, warnings) =
                parse_table(&value(&format!(r#"{{"docs":{row}}}"#))).expect("表");
            let Entry::Unavailable(reason) = &table["docs"] else {
                panic!("{header} 寫成字串要拒絕");
            };
            let form = format!("{header}: {{ credential: <名字>, prefix: 'Bearer ' }}");
            assert!(reason.contains(&form), "{reason}");
            for text in [reason, &warnings[0]] {
                assert!(!text.contains("credentialHeaders"), "{text}");
                assert!(!text.contains("literal-token"), "{text}");
            }
        }
    }

    #[test]
    fn the_authorization_advice_is_the_shared_sentence() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../credentials-vectors.json");
        let vectors = value(&std::fs::read_to_string(path).expect("讀樣本檔"));
        let shared = vectors["authorizationReferenceAdvice"]
            .as_str()
            .expect("字串");
        assert_eq!(
            authorization_reference_advice("Proxy-Authorization"),
            shared.replace("{name}", "Proxy-Authorization")
        );
    }

    #[test]
    fn one_header_written_in_two_cases_is_called_a_repeat_before_any_credential_is_looked_up() {
        let reference = r#"{"credential":"DOCS_TOKEN","prefix":"Bearer "}"#;
        let literal = r#""Bearer literal-token-0123""#;
        for (first, a, second, b) in [
            ("Authorization", reference, "authorization", reference),
            ("Authorization", literal, "AUTHORIZATION", literal),
            (
                "Proxy-Authorization",
                literal,
                "proxy-authorization",
                literal,
            ),
            ("X-Key", literal, "x-key", reference),
        ] {
            let template = value(&format!(
                r#"{{"serverName":"x","connection":{{"transport":"http","url":"https://example.test/mcp","headers":{{"X-Team":"core","{first}":{a},"{second}":{b}}}}}}}"#
            ));
            let error = resolve(&template, &mut |_| None).expect_err("拒絕");
            assert_eq!(
                error,
                format!("connection.headers 的 {first} 與 {second} 是同一個 header 寫了兩次（名稱不分大小寫），請只留一個")
            );
        }
        let literals = value(
            r#"{"serverName":"x","connection":{"transport":"http","url":"https://example.test/mcp","headers":{"X-Key":"a","x-key":"b"}}}"#,
        );
        resolve(&literals, &mut |_| None).expect("兩個都是一般字面值照收");
    }

    #[test]
    fn a_non_string_authorization_header_is_not_told_to_stop_writing_a_string() {
        let template = value(
            r#"{"serverName":"x","connection":{"transport":"http","url":"https://example.test/mcp","headers":{"Authorization":5}}}"#,
        );
        let error = resolve(&template, &mut |_| None).expect_err("拒絕");
        assert!(error.contains("要是字串"), "{error}");
    }

    #[test]
    fn a_finished_row_that_left_out_the_listing_is_called_an_internal_error() {
        for connection in [
            r#""headers":{"Authorization":"Bearer literal-token-0123"},"credentialHeaders":{}"#,
            r#""headers":{"Authorization":"Bearer literal-token-0123"}"#,
        ] {
            let error = Server::parse(&value(&format!(
                r#"{{"serverName":"x","connection":{{"transport":"http","url":"https://example.test/mcp",{connection}}}}}"#
            )))
            .expect_err("拒絕");
            assert!(error.starts_with("內部錯誤："), "{error}");
            assert!(error.contains("credentialHeaders"), "{error}");
            assert!(!error.contains("literal-token"), "{error}");
        }
    }

    #[test]
    fn a_wrapped_row_keeps_how_to_wrap_it_and_a_bad_wrap_is_unavailable() {
        let (table, warnings) = parse_table(&value(&format!(
            r#"{{"docs":{{"server":{},"wrap":"sandbox","sandbox":{{"readable":["/d"]}}}},"bad":{{"server":{},"wrap":"jail"}}}}"#,
            stdio_template(),
            stdio_template()
        )))
        .expect("表");
        assert!(matches!(
            &table["docs"],
            Entry::Ready(_, Some(Wrap::Sandbox { readable, .. })) if readable.as_slice() == ["/d"]
        ));
        assert!(matches!(table["bad"], Entry::Unavailable(_)));
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].starts_with("servers.bad"));
    }

    #[test]
    fn wrap_on_an_http_row_is_unavailable() {
        let (table, warnings) = parse_table(&value(&format!(
            r#"{{"web":{{"server":{},"wrap":"guard"}}}}"#,
            http_template()
        )))
        .expect("表");
        assert!(matches!(table["web"], Entry::Unavailable(_)));
        assert!(warnings[0].contains("stdio"), "{warnings:?}");
    }

    #[test]
    fn a_malformed_row_is_unavailable_and_the_others_still_work() {
        let (table, warnings) = parse_table(&value(&format!(
            r#"{{"bad":{{"server":{{"serverName":"bad","connection":{{"transport":"http","url":"ftp://x"}}}}}},"good":{{"server":{}}}}}"#,
            http_template()
        )))
        .expect("表");
        assert!(matches!(table["bad"], Entry::Unavailable(_)));
        assert!(matches!(table["good"], Entry::Ready(..)));
        assert_eq!(warnings.len(), 1);
    }

    #[test]
    fn the_table_itself_must_be_an_object_with_valid_names() {
        assert!(parse_table(&value("[]")).is_err());
        assert!(parse_table(&value(r#"{"has space":{}}"#)).is_err());
    }
}
