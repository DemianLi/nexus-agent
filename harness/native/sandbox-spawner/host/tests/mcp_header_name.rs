//! `connection.headers` 的名稱不合法：訊息只寫欄位與原因，不印名稱，也不寫第幾個。整列（`Server::parse`）與名字表的範本（`named`）都查，
//! 查在其他會印出名稱的檢查之前。名稱的規則與 TS 對同一份樣本（`credentials-vectors.json` 的 `headerNames`）。

use nexus_host::mcp::config::Server;
use nexus_host::mcp::named::{parse_table, resolve, Entry};
use serde_json::{json, Value};

const LEFT: &str = "Left-part";
const RIGHT: &str = "Right-part";
const REASON: &str = "有不合法的名稱：不能是空的，也不能有空格、冒號、換行或非 ASCII 字元（只收英數字與 !#$%&'*+-.^_`|~，最長 65535 個字元）";

/// 每個不合法的名稱都由 `LEFT` 與 `RIGHT` 組成（空字串除外）。
fn bad_names() -> Vec<String> {
    let mut names: Vec<String> = [" ", ":", "\n", "名"]
        .iter()
        .map(|between| format!("{LEFT}{between}{RIGHT}"))
        .collect();
    names.push(String::new());
    names
}

fn assert_hidden(text: &str) {
    let lower = text.to_lowercase();
    for part in [LEFT, RIGHT] {
        assert!(!lower.contains(&part.to_lowercase()), "印出了名稱：{text}");
    }
    assert!(!text.contains('第'), "寫了第幾個：{text}");
}

fn server(headers: Value, credential_headers: Option<Value>) -> Value {
    let mut connection =
        json!({ "transport": "http", "url": "http://127.0.0.1:1/mcp", "headers": headers });
    if let Some(listed) = credential_headers {
        connection["credentialHeaders"] = listed;
    }
    json!({ "serverName": "srv", "connection": connection })
}

fn error_of(server: &Value) -> String {
    Server::parse(server).expect_err("名稱不合法要拒絕")
}

#[test]
fn 整列的名稱不合法_只寫欄位與原因() {
    for name in bad_names() {
        let values = [
            json!("literal-value"),
            json!(""),
            json!(null),
            json!({ "credential": "DOCS_TOKEN" }),
            json!("bad\nvalue"),
        ];
        for value in values {
            for listed in [None, Some(json!({})), Some(json!({ name.as_str(): 7 }))] {
                let headers = json!({ "X-One": "1", name.as_str(): value, "X-Three": "3" });
                let error = error_of(&server(headers, listed));
                assert!(
                    error.contains(&format!("connection.headers {REASON}")),
                    "{error}"
                );
                assert_hidden(&error);
            }
        }
    }
}

#[test]
fn 前一個值不對時_先講名稱() {
    let headers = json!({ "X-One": 7, "Left-part Right-part": "v" });
    let error = error_of(&server(headers, None));
    assert!(
        error.contains(&format!("connection.headers {REASON}")),
        "{error}"
    );
}

#[test]
fn credential_headers_的名稱不合法_只寫欄位與原因() {
    for name in bad_names() {
        for prefix in [json!(""), json!(7)] {
            let listed = json!({ "X-One": "", name.as_str(): prefix });
            let error = error_of(&server(
                json!({ "X-One": "credential-value" }),
                Some(listed),
            ));
            assert!(
                error.contains(&format!("connection.credentialHeaders {REASON}")),
                "{error}"
            );
            assert_hidden(&error);
        }
    }
}

#[test]
fn 範本的名稱不合法_警告與_open_的錯只寫欄位與原因_其他列照常() {
    let values = [
        json!("literal-value"),
        json!(""),
        json!(null),
        json!({ "credential": "DOCS_TOKEN" }),
        json!({ "credential": "" }),
        json!({ "credential": "DOCS_TOKEN", "extra": 1 }),
        json!({ "credential": "DOCS_TOKEN", "prefix": 7 }),
    ];
    for name in bad_names() {
        for value in &values {
            let headers = json!({ "X-One": "1", name.as_str(): value, "X-Three": "3" });
            let template = server(headers, None);
            let error = resolve(&template, &mut |_| None).expect_err("拒絕");
            assert!(
                error.contains(&format!("connection.headers {REASON}")),
                "{error}"
            );
            assert_hidden(&error);
            let (table, warnings) = parse_table(&json!({
                "srv": { "server": template },
                "fine": { "server": server(json!({ "X-One": "1" }), None) },
            }))
            .expect("一列寫錯不拒絕整張表");
            let Entry::Unavailable(reason) = &table["srv"] else {
                panic!("這一列要標成不能用");
            };
            assert!(matches!(table["fine"], Entry::Ready(..)));
            assert_eq!(warnings.len(), 1);
            for text in [reason, &warnings[0]] {
                assert!(
                    text.contains(&format!("connection.headers {REASON}")),
                    "{text}"
                );
                assert_hidden(text);
            }
            assert!(warnings[0].starts_with("servers.srv "), "{}", warnings[0]);
        }
    }
}

#[test]
fn 名稱合法_別的地方錯_照樣寫出名稱() {
    let error = error_of(&server(json!({ "X-Two": 7 }), None));
    assert!(error.contains("connection.headers.X-Two "), "{error}");
    let template = server(json!({ "X-Two": { "credential": "" } }), None);
    let error = resolve(&template, &mut |_| None).expect_err("拒絕");
    assert!(error.contains("connection.headers.X-Two."), "{error}");
}

/// TS 的 `header-name.test.ts` 跑同一份，另外對照 Node 的 `Headers`。
#[test]
fn 樣本_名稱的規則與_ts_一致() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../credentials-vectors.json");
    let doc: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("讀樣本檔")).expect("JSON");
    let sample = &doc["headerNames"];
    let accepted =
        |name: &str| Server::parse(&server(json!({ name: "v" }), Some(json!({})))).is_ok();
    let allowed = sample["allowedCharacters"].as_str().expect("字串");
    for code in 0..=0x17f_u32 {
        let c = char::from_u32(code).expect("字元");
        assert_eq!(accepted(&format!("X{c}Y")), allowed.contains(c), "{c:?}");
    }
    for (list, want) in [("accept", true), ("reject", false)] {
        for name in sample[list].as_array().expect("陣列") {
            let name = name.as_str().expect("字串");
            assert_eq!(accepted(name), want, "{name:?}");
        }
    }
    let max = sample["maxLength"].as_u64().expect("數字") as usize;
    assert!(accepted(&"x".repeat(max)));
    assert!(!accepted(&"x".repeat(max + 1)));
}
