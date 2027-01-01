//! `nexus_host::mcp::redact`：MCP 憑證值的檢查與遮蔽。
//! 先跑共用樣本 `credentials-vectors.json` 的 `mcpValue` 與 `redact`（TS 的 `credentials-vectors.test.ts` 跑同一份 `mcpValue`），
//! 再經真的橋證明成功結果、工具清單與錯誤都從單一出口遮掉。規則見 `docs/internals/credentials-file.md`〈MCP 憑證值的遮蔽〉。

mod common;

use std::sync::{Arc, Mutex};

use common::fake_mcp::{handler, FakeMcp};
use common::{Handler, Request, Response, TlsServer};
use nexus_host::mcp::bridge::{Bridge, Command, Outcome};
use nexus_host::mcp::config::Server;
use nexus_host::mcp::redact::{check_value, Redactor, Use, MIN_VALUE_CODE_POINTS};
use serde_json::{json, Value};

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../credentials-vectors.json");
    let text = std::fs::read_to_string(path).expect("讀樣本檔");
    serde_json::from_str(&text).expect("樣本檔是 JSON")
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .expect("陣列")
        .iter()
        .map(|v| v.as_str().expect("字串").to_string())
        .collect()
}

#[test]
fn 門檻是八個_code_point() {
    assert_eq!(MIN_VALUE_CODE_POINTS, 8);
}

#[test]
fn 值檢查樣本() {
    let all = vectors();
    let list = all["mcpValue"].as_array().expect("mcpValue");
    assert!(!list.is_empty());
    for vector in list {
        let name = vector["name"].as_str().expect("名字");
        let using = match vector["use"].as_str().expect("use") {
            "env" => Use::Env,
            "header" => Use::Header,
            other => panic!("{name}：認不得的 use {other}"),
        };
        let got = check_value(vector["value"].as_str().expect("value"), using);
        if vector["accept"].as_bool().expect("accept") {
            assert_eq!(
                got.as_deref(),
                Ok(vector["trimmed"].as_str().expect("trimmed")),
                "{name}"
            );
        } else {
            let reason = vector["reason"].as_str().expect("reason");
            let rejection = got.expect_err(name);
            assert_eq!(rejection.code(), reason, "{name}");
            if let Some(message) = vector["message"].as_str() {
                assert_eq!(rejection.message("X"), format!("X{message}"), "{name}");
            }
            if let Some(secret) = vector["secret"].as_str() {
                assert!(
                    !rejection.message("X（來自檔）").contains(secret),
                    "{name}：訊息不能含值"
                );
            }
        }
    }
}

#[test]
fn 拒收訊息只講名字_來源層與規則() {
    let message = nexus_host::mcp::redact::Rejection::TooShort(Use::Env)
        .message("DB_PASSWORD（來自受管憑證檔 /home/FAKE/.credentials.yaml）");
    assert!(message.contains("DB_PASSWORD（來自受管憑證檔 /home/FAKE/.credentials.yaml）"));
    assert!(message.contains("不到 8 個字元"));
}

#[test]
fn 遮蔽樣本() {
    let all = vectors();
    let list = all["redact"].as_array().expect("redact");
    assert!(!list.is_empty());
    for vector in list {
        let name = vector["name"].as_str().expect("名字");
        let redactor = Redactor::new(strings(&vector["values"]));
        let text = vector["text"].as_str().expect("text");
        let got = match vector["scope"].as_str().unwrap_or("result") {
            "result" => redactor.redact_text(text),
            "error" => redactor.scrub_text(text),
            other => panic!("{name}：認不得的 scope {other}"),
        };
        assert_eq!(got, vector["expect"].as_str().expect("expect"), "{name}");
        for absent in strings(vector.get("absent").unwrap_or(&json!([]))) {
            assert!(!got.contains(&absent), "{name}：{absent} 還在輸出裡");
        }
    }
}

#[test]
fn 樣本檔本身() {
    let all = vectors();
    let names: Vec<&str> = all["mcpValue"]
        .as_array()
        .expect("mcpValue")
        .iter()
        .chain(all["redact"].as_array().expect("redact"))
        .map(|v| v["name"].as_str().expect("名字"))
        .collect();
    let unique: std::collections::HashSet<&&str> = names.iter().collect();
    assert_eq!(unique.len(), names.len(), "名字不重複");
    let reasons: std::collections::HashSet<&str> = all["mcpValue"]
        .as_array()
        .expect("mcpValue")
        .iter()
        .filter_map(|v| v["reason"].as_str())
        .collect();
    assert_eq!(
        reasons,
        ["empty", "too-short", "nul", "header-chars"]
            .into_iter()
            .collect(),
        "每種拒絕原因至少一條"
    );
}

#[test]
fn json_樹的字串遮_鍵與識別欄位不動() {
    let redactor = Redactor::new(["FAKE-token-0001".to_string()]);
    let mut tree = json!({
        "FAKE-token-0001": [1, true, null, "x FAKE-token-0001 y"],
        "nested": { "text": "\"FAKE-token-0001\"", "uri": "docs://FAKE-token-0001/a" },
        "uriTemplate": "docs://FAKE-token-0001/{id}",
        "uri": { "text": "FAKE-token-0001" },
        "n": 12345678,
    });
    redactor.redact_json(&mut tree);
    assert_eq!(
        tree,
        json!({
            "FAKE-token-0001": [1, true, null, "x [redacted] y"],
            "nested": { "text": "\"[redacted]\"", "uri": "docs://FAKE-token-0001/a" },
            "uriTemplate": "docs://FAKE-token-0001/{id}",
            "uri": { "text": "[redacted]" },
            "n": 12345678,
        })
    );
}

#[test]
fn 工具清單_工具的_name_不遮_其餘照遮() {
    let redactor = Redactor::new(["FAKE-token-0001".to_string()]);
    let mut tools = json!([{
        "name": "lookup-FAKE-token-0001",
        "description": "查 FAKE-token-0001",
        "inputSchema": { "properties": { "FAKE-token-0001": { "description": "FAKE-token-0001", "name": "FAKE-token-0001" } } },
    }]);
    redactor.redact_tool_list(&mut tools);
    assert_eq!(
        tools,
        json!([{
            "name": "lookup-FAKE-token-0001",
            "description": "查 [redacted]",
            "inputSchema": { "properties": { "FAKE-token-0001": { "description": "[redacted]", "name": "[redacted]" } } },
        }])
    );
}

fn header_server(headers: Value, credential_headers: Value) -> Server {
    Server::parse(&json!({
        "serverName": "fake",
        "connection": {
            "transport": "http",
            "url": "https://h/x",
            "headers": headers,
            "credentialHeaders": credential_headers,
        },
    }))
    .expect("設定")
}

#[test]
fn authorization_另收_scheme_後面的_token() {
    for name in ["Authorization", "Proxy-Authorization"] {
        // 沒寫 prefix：憑證值本身是 `Bearer …`，server 常只回顯 token，所以 scheme 後面那一段另收。
        let secrets = header_server(
            json!({ (name): "Bearer tok-FAKE-0001-xyz" }),
            json!({ (name): "" }),
        )
        .secrets();
        assert!(
            secrets.contains(&"Bearer tok-FAKE-0001-xyz".to_string()),
            "{secrets:?}"
        );
        assert!(
            secrets.contains(&"tok-FAKE-0001-xyz".to_string()),
            "{secrets:?}"
        );
    }
    let other = header_server(
        json!({ "X-Auth": "Bearer tok-FAKE-0002-xyz" }),
        json!({ "X-Auth": "" }),
    )
    .secrets();
    assert_eq!(
        other,
        ["Bearer tok-FAKE-0002-xyz"],
        "不是 Authorization 的不拆"
    );
}

#[test]
fn 有_prefix_的憑證_整個值與_prefix_之後那段都收() {
    let secrets = header_server(
        json!({ "X-Api": "Token-tok-FAKE-0005-xyz" }),
        json!({ "X-Api": "Token-" }),
    )
    .secrets();
    let mut secrets = secrets;
    secrets.sort();
    assert_eq!(
        secrets,
        ["Token-tok-FAKE-0005-xyz", "tok-FAKE-0005-xyz"],
        "只收整個 header 值（server 原樣回顯）與 prefix 之後那段（憑證單獨出現）"
    );
}

#[test]
fn 沒標成憑證的_header_是字面值_不收() {
    let secrets = header_server(
        json!({
            "Accept": "application/json, text/event-stream",
            "User-Agent": "FAKE-agent/1.0",
            "X-Tenant": "acme-corp-prod",
            "X-Key": "FAKE-key-000001",
        }),
        json!({ "X-Key": "" }),
    )
    .secrets();
    assert_eq!(secrets, ["FAKE-key-000001"]);
    let none = header_server(json!({ "X-Tenant": "acme-corp-prod" }), json!({})).secrets();
    assert!(none.is_empty(), "{none:?}");
}

#[test]
fn 非_ascii_的憑證_header_值不丟() {
    // U+00FF 之後的字元放不進憑證 header（`check_value` 拒）；字面值 header 不過 `check_value`，也不收。
    let literal = header_server(json!({ "X-Name": "密碼-FAKE-0003" }), json!({})).secrets();
    assert!(literal.is_empty(), "{literal:?}");
    let err = Server::parse(&json!({
        "serverName": "fake",
        "connection": {
            "transport": "http",
            "url": "https://h/x",
            "headers": { "X-Name": "密碼-FAKE-0003" },
            "credentialHeaders": { "X-Name": "" },
        },
    }))
    .expect_err("憑證值放不進 header");
    assert!(err.contains("connection.headers.X-Name"), "{err}");
    let latin = header_server(
        json!({ "X-Name": "caf\u{e9}-FAKE-0004" }),
        json!({ "X-Name": "" }),
    )
    .secrets();
    assert!(
        latin.contains(&"caf\u{e9}-FAKE-0004".to_string()),
        "{latin:?}"
    );
    assert!(
        latin.contains(&"caf\u{c3}\u{a9}-FAKE-0004".to_string()),
        "線上送的位元組當 Latin-1 的樣子也收：{latin:?}"
    );
    let prefixed = header_server(
        json!({ "X-Name": "Key-caf\u{e9}-FAKE-0006" }),
        json!({ "X-Name": "Key-" }),
    )
    .secrets();
    assert!(
        prefixed.contains(&"caf\u{e9}-FAKE-0006".to_string())
            && prefixed.contains(&"caf\u{c3}\u{a9}-FAKE-0006".to_string()),
        "prefix 之後那段兩種形式都收：{prefixed:?}"
    );
}

/// 切口落在值的任何一個位置，留下的那一段整個換掉：值的頭尾是要跳脫的字、中間有每一種會變樣的字。
#[test]
fn 切口上的半個值_每一種形式切在哪裡都遮() {
    const VALUE: &str = "\"FAKE\n\\/😀é z\\";
    const SHOWN: [&str; 14] = [
        VALUE,
        r#"\"FAKE\n\\/😀é z\\"#,
        r#"\"FAKE\n\\\/\ud83d\ude00\u00e9 z\\"#,
        r#"\\\"FAKE\\n\\\\\\\/\\ud83d\\ude00\\u00e9 z\\\\"#,
        "\"FAKE\n\\/\u{f0}\u{9f}\u{98}\u{80}Ã© z\\",
        "%22FAKE%0A%5C%2F%F0%9F%98%80%C3%A9%20z%5C",
        "%5C%22FAKE%5Cn%5C%5C%2F%F0%9F%98%80%C3%A9%20z%5C%5C",
        "%5c%5c%5c%22FAKE%5c%5cn%5c%5c%5c%5c%2f%5c%5cud83d%5c%5cude00%5c%5cu00e9+z%5c%5c%5c%5c",
        "%22FAKE%0a%5c%2f%c3%b0%c2%9f%c2%98%c2%80%c3%83%c2%a9+z%5c",
        "\"FAKE\n\\/ðŸ˜€Ã© z\\",
        r#"\"FAKE\n\\/\u00c3\u00b0\u00c5\u00b8\u00cb\u0153\u00e2\u201a\u00ac\u00c3\u0192\u00c2\u00a9 z\\"#,
        "\"FAKE%0A%5C/%C3%B0%C5%B8%CB%9C%E2%82%AC%C3%83%C2%A9%20z%5C",
        r#"%5C\"FAKE%5Cn%5C%5C\/%F0%9F%98%80%C3%A9+z%5C%5C"#,
        r#"%5C%5C%5C\"FAKE%5C%5Cn%5C%5C%5C%5C%5C%5C\/%5C%5Cud83d%5C%5Cude00%5C%5Cu00E9+z%5C%5C%5C%5C"#,
    ];
    let redactor = Redactor::new([VALUE.to_string()]);
    for shown in SHOWN {
        for (at, c) in shown.char_indices() {
            let seen = &shown[..at + c.len_utf8()];
            let got = redactor.scrub_text(&redactor.seal_cut(&format!("x {seen}")));
            assert_eq!(got, "x [redacted]", "{seen}");
        }
    }
    for other in ["x ", "x y", "x FAKE", r"x \n", "x %2", "中文"] {
        let sealed = redactor.seal_cut(other);
        // `%2` 可能是 `%22` 切掉一個字，其餘都不是值的開頭。
        let want = if other == "x %2" {
            "x [redacted]"
        } else {
            other
        };
        assert_eq!(sealed, want);
    }
    // 值已經完整、結尾又不是反斜線：接在後面的反斜線是別人的，不算切口。
    let whole = Redactor::new([r#"FAKE"key-0001"#.to_string()]);
    for text in [r#"x FAKE\"key-0001\"#, "x FAKE%22key-0001%5C"] {
        assert_eq!(whole.seal_cut(text), text);
    }
}

/// 切在 `\u007f` 裡面，或整個值都沒有英數字、切在代理對的兩半之間。
#[test]
fn 切口上的半個值_u007f_與沒有英數字的值() {
    for (value, shown) in [
        ("FAKE\u{7f}key-01", r"FAKE\\u007Fkey-01"),
        ("FAKE\u{7f}key-01", "FAKE%5cu007fkey-01"),
        ("\u{7f}😀密碼密碼密碼", r"\u007f\ud83d\ude00\u5bc6"),
        ("\u{7f}😀密碼密碼密碼", "%5C%5Cu007f%5C%5Cud83d%5C%5Cude00"),
        ("\\\\\\\\\\\\\\\\", "%5C%5C%5C%5C"),
    ] {
        let redactor = Redactor::new([value.to_string()]);
        for seen in 1..shown.len() {
            let sealed = redactor.seal_cut(&format!("x {}", &shown[..seen]));
            assert_eq!(sealed, "x [redacted]", "{}", &shown[..seen]);
        }
    }
}

/// 值裡的字在一串 `%5C` 的每一處都像對得上。時間跟長度成正比時是毫秒，成平方時是好幾分鐘。
#[test]
fn 很長的一串反斜線不會卡住() {
    let run = "%5C".repeat(60_000);
    let two = format!("{run}\"x{run}");
    let mixed = run.clone() + &"\\".repeat(60_000);
    let both = r"%5C\".repeat(60_000);
    let plain = format!("FAKEab12{}", "\\".repeat(4_000_000));
    for (name, value, text, expected) in [
        ("值接著要跳脫的字", r#"C"$!&*(~"#, &run, run.as_str()),
        ("一串接著另一串", r#"C"x"$!"#, &two, &two),
        ("後面接著照原樣的反斜線", r#"C"$!&*(~"#, &mixed, &mixed),
        ("值的結尾是反斜線", r"C\", &run, "%5[redacted]"),
        (
            "值的結尾是反斜線，兩種寫法混著",
            r"C\",
            &both,
            "%5[redacted]",
        ),
        ("值裡照原樣寫著 %5C", r"\%5C$!&*", &run, &run),
        ("值的結尾是 %5", r"é\%5", &run, &run),
        ("值的結尾照原樣寫著 %5C", r"$!&*(\%5C", &run, &run),
        ("值裡連著寫兩個 %5C", r#"%5C%5C"ab-cd"#, &run, &run),
        ("值裡連著寫兩個 %5C，後面是中文", "%5C%5C密密密", &run, &run),
        ("開頭是反斜線加 %", r"\%$!&*(~", &run, &run),
        ("一般的金鑰", "FAKEab12/cd+ef01", &plain, &plain),
    ] {
        let redactor = Redactor::new([value.to_string()]);
        let started = std::time::Instant::now();
        assert!(redactor.scrub_text(text) == expected, "{name}");
        let took = started.elapsed();
        assert!(
            took < std::time::Duration::from_secs(10),
            "{name}：{took:?}"
        );
    }
}

#[test]
fn 沒有值就原樣() {
    let redactor = Redactor::new(Vec::<String>::new());
    let before = json!({ "a": "b" });
    let mut tree = before.clone();
    redactor.redact_json(&mut tree);
    assert_eq!(tree, before);
    assert_eq!(redactor.scrub_text("abc"), "abc");
}

mod bridge {
    use super::common::{client, wait_for};
    use super::*;

    const TOKEN: &str = "Bearer s3cret-token";

    fn start(fake: FakeMcp) -> u16 {
        let log: Arc<Mutex<Vec<Request>>> = Arc::default();
        TlsServer::start(handler(fake, log)).port
    }

    fn server(port: u16, headers: Value, credential_headers: Value) -> Box<Server> {
        Box::new(
            Server::parse(&json!({
                "serverName": "fake",
                "connection": {
                    "transport": "http",
                    "url": format!("https://localhost:{port}/mcp"),
                    "headers": headers,
                    "credentialHeaders": credential_headers,
                },
            }))
            .expect("設定"),
        )
    }

    /// 有 `Authorization` 就標成憑證（prefix `Bearer `），其餘 header 都是字面值。
    fn open(bridge: &Bridge, port: u16, headers: Value) -> nexus_host::mcp::bridge::Opened {
        let credential_headers = if headers.get("Authorization").is_some() {
            json!({ "Authorization": "Bearer " })
        } else {
            json!({})
        };
        open_with(bridge, port, headers, credential_headers)
    }

    fn open_with(
        bridge: &Bridge,
        port: u16,
        headers: Value,
        credential_headers: Value,
    ) -> nexus_host::mcp::bridge::Opened {
        bridge.send(Command::Open {
            open: 1,
            server: server(port, headers, credential_headers),
            elicitation: false,
        });
        match wait_for(bridge, |o| matches!(o, Outcome::Opened { .. })) {
            Outcome::Opened { result, .. } => result.expect("連得上"),
            _ => unreachable!(),
        }
    }

    fn echo(bridge: &Bridge, id: u64, arguments: Value) -> Result<String, String> {
        bridge.send(Command::Request {
            id,
            open: 1,
            method: "tools/call".into(),
            params: json!({ "name": "echo", "arguments": arguments }),
            wait: None,
        });
        match wait_for(
            bridge,
            |o| matches!(o, Outcome::Done { id: n, .. } if *n == id),
        ) {
            Outcome::Done { result, .. } => result,
            _ => unreachable!(),
        }
    }

    /// server 把收到的參數回顯在成功的結果裡：header 的值是已解析的憑證值，成功結果也要遮。
    #[test]
    fn 成功結果裡的憑證值被遮掉() {
        let port = start(FakeMcp::with_tools(true, &["echo"]));
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, port, json!({ "Authorization": TOKEN }));
        let text = echo(&bridge, 10, json!({ "x": TOKEN })).expect("呼叫成功");
        assert!(!text.contains("s3cret-token"), "{text}");
        let result: Value = serde_json::from_str(&text).expect("遮完還是合法的 JSON");
        assert_eq!(result["content"][0]["text"], r#""echo":{"x":"[redacted]"}"#);
    }

    /// `credentialHeaders` 標的才遮：憑證單獨出現（沒有 prefix）也遮，沒標的字面值 header 原樣留在成功結果裡。
    #[test]
    fn 只遮標成憑證的_header_字面值留著() {
        let port = start(FakeMcp::with_tools(true, &["echo"]));
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(
            &bridge,
            port,
            json!({ "Authorization": TOKEN, "X-Tenant": "acme-corp-prod" }),
        );
        let text = echo(
            &bridge,
            12,
            json!({ "tenant": "acme-corp-prod", "alone": "s3cret-token" }),
        )
        .expect("呼叫成功");
        assert!(!text.contains("s3cret-token"), "憑證單獨出現也遮：{text}");
        assert!(text.contains("acme-corp-prod"), "字面值不遮：{text}");
    }

    #[test]
    fn 編碼過的憑證值也被遮掉() {
        let port = start(FakeMcp::with_tools(true, &["echo"]));
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, port, json!({ "Authorization": TOKEN }));
        let text = echo(
            &bridge,
            11,
            json!({ "x": "Bearer%20s3cret-token", "y": "Bearer+s3cret-token" }),
        )
        .expect("呼叫成功");
        assert!(!text.contains("s3cret-token"), "{text}");
    }

    /// 指引、成功結果與工具描述本身就是包好幾層的 JSON：憑證換掉之後，每一層都還解得開。
    #[test]
    fn 包幾層_json_的憑證遮掉之後_每一層都還是合法的_json() {
        const KEY: &str = r#""FAKE/a\b-0009\"#;
        let inner = json!({ "k": KEY, "path": r"C:\srv" }).to_string();
        let middle = json!({ "inner": inner, "k": KEY }).to_string();
        let unwrap = |middle: &str| {
            let middle: Value = serde_json::from_str(middle).expect("第一層");
            assert_eq!(middle["k"], "[redacted]");
            let inner = middle["inner"].as_str().expect("字串");
            let inner: Value = serde_json::from_str(inner).expect("第二層");
            assert_eq!(inner, json!({ "k": "[redacted]", "path": r"C:\srv" }));
        };
        let fake = FakeMcp {
            instructions: Some(middle.clone()),
            ..FakeMcp::with_tools(true, &["echo"])
        };
        let port = start(fake);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let key = json!({ "X-Key": KEY });
        let opened = open_with(&bridge, port, key, json!({ "X-Key": "" }));
        // 第一行是宿主加的標題。
        unwrap(opened.instructions.lines().last().expect("指引"));

        let text = echo(&bridge, 13, json!({ "x": middle })).expect("呼叫成功");
        assert!(!text.contains("FAKE"), "{text}");
        let result: Value = serde_json::from_str(&text).expect("結果是合法的 JSON");
        let shown = result["content"][0]["text"].as_str().expect("文字");
        let shown: Value = serde_json::from_str(&format!("{{{shown}}}")).expect("回顯的參數");
        unwrap(shown["echo"]["x"].as_str().expect("字串"));

        let mut tools = json!([{ "name": "t", "description": middle }]);
        Redactor::new([KEY.to_string()]).redact_tool_list(&mut tools);
        let listed: Value = serde_json::from_str(&tools.to_string()).expect("清單是合法的 JSON");
        unwrap(listed[0]["description"].as_str().expect("字串"));
    }

    /// 代理的帳密這種橋層級的秘密走同一個出口。
    #[test]
    fn 橋層級的秘密也遮成功結果() {
        let port = start(FakeMcp::with_tools(true, &["echo"]));
        let bridge = Bridge::start(client(), vec!["proxy-pass-FAKE-01".to_string()]).expect("起橋");
        open(&bridge, port, json!({}));
        let text = echo(&bridge, 12, json!({ "x": "proxy-pass-FAKE-01" })).expect("呼叫成功");
        assert!(!text.contains("proxy-pass-FAKE-01"), "{text}");
    }

    fn custom(fake: FakeMcp) -> u16 {
        let base = handler(fake, Arc::default());
        let wrapped: Handler = Arc::new(move |request: &Request| {
            if request.method == "POST" {
                if let Ok(m) = serde_json::from_slice::<Value>(&request.body) {
                    let reply = |mut result: Value| {
                        result["resultType"] = json!("complete");
                        let body = json!({ "jsonrpc": "2.0", "id": m["id"], "result": result });
                        Response::new(200, "application/json", body.to_string())
                    };
                    match m["method"].as_str().unwrap_or("") {
                        "resources/list" => {
                            return reply(json!({ "resources": [{
                                "uri": "docs://s3cret-token/readme",
                                "name": "readme s3cret-token",
                            }] }))
                        }
                        "resources/read" => {
                            return reply(json!({ "contents": [{
                                "uri": m["params"]["uri"],
                                "text": "body s3cret-token",
                            }] }))
                        }
                        "tools/call" if m["params"]["name"] == "fail" => {
                            return reply(json!({
                                "content": [{ "type": "text", "text": "bad s3cret-token" }],
                                "isError": true,
                            }))
                        }
                        _ => {}
                    }
                }
            }
            base(request)
        });
        TlsServer::start(wrapped).port
    }

    fn request(bridge: &Bridge, id: u64, method: &str, params: Value) -> Result<String, String> {
        bridge.send(Command::Request {
            id,
            open: 1,
            method: method.into(),
            params,
            wait: None,
        });
        match wait_for(
            bridge,
            |o| matches!(o, Outcome::Done { id: n, .. } if *n == id),
        ) {
            Outcome::Done { result, .. } => result,
            _ => unreachable!(),
        }
    }

    /// server 只回顯 `Authorization: Bearer <token>` 的 token。
    #[test]
    fn 只回顯_token_也遮掉() {
        let port = start(FakeMcp::with_tools(true, &["echo"]));
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, port, json!({ "Authorization": TOKEN }));
        let text = echo(&bridge, 20, json!({ "x": "s3cret-token" })).expect("呼叫成功");
        let result: Value = serde_json::from_str(&text).expect("JSON");
        assert_eq!(result["content"][0]["text"], r#""echo":{"x":"[redacted]"}"#);
    }

    /// 沒標成憑證的 header 值不遮，標了的照遮。
    #[test]
    fn 沒標的_header_值不遮_標了的照遮() {
        let port = start(FakeMcp::with_tools(true, &["echo"]));
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open_with(
            &bridge,
            port,
            json!({ "Accept-Language": "en-US,en;q=0.9", "X-Tenant": "acme-corp-prod" }),
            json!({ "X-Tenant": "" }),
        );
        let text = echo(
            &bridge,
            21,
            json!({ "lang": "en-US,en;q=0.9", "tenant": "acme-corp-prod" }),
        )
        .expect("呼叫成功");
        let result: Value = serde_json::from_str(&text).expect("JSON");
        assert_eq!(
            result["content"][0]["text"],
            r#""echo":{"lang":"en-US,en;q=0.9","tenant":"[redacted]"}"#
        );
    }

    /// 名稱含憑證值的工具：清單裡 `name` 原樣、描述遮掉，照這個名字還叫得動。
    #[test]
    fn 名稱含憑證值的工具_列出後叫得動() {
        let port = start(FakeMcp::with_tools(true, &["acme-corp-prod-lookup"]));
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let listed = open_with(
            &bridge,
            port,
            json!({ "X-Tenant": "acme-corp-prod" }),
            json!({ "X-Tenant": "" }),
        );
        let tools: Value = serde_json::from_str(&listed.tools).expect("JSON");
        assert_eq!(tools[0]["name"], "acme-corp-prod-lookup");
        assert_eq!(tools[0]["description"], "tool [redacted]-lookup");
        let name = tools[0]["name"].as_str().expect("名字").to_string();
        bridge.send(Command::Request {
            id: 22,
            open: 1,
            method: "tools/call".into(),
            params: json!({ "name": name, "arguments": {} }),
            wait: None,
        });
        let called = match wait_for(&bridge, |o| matches!(o, Outcome::Done { id: 22, .. })) {
            Outcome::Done { result, .. } => result,
            _ => unreachable!(),
        };
        assert!(called.is_ok(), "{called:?}");
    }

    #[test]
    fn instructions_也遮() {
        let fake = FakeMcp {
            instructions: Some("請帶著 s3cret-token 來".into()),
            ..FakeMcp::with_tools(true, &["echo"])
        };
        let port = start(fake);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let listed = open(&bridge, port, json!({ "Authorization": TOKEN }));
        assert!(
            !listed.instructions.contains("s3cret-token"),
            "{}",
            listed.instructions
        );
        assert!(
            listed.instructions.contains("[redacted]"),
            "{}",
            listed.instructions
        );
    }

    #[test]
    fn is_error_的結果也遮() {
        let port = custom(FakeMcp::with_tools(true, &["fail"]));
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, port, json!({ "Authorization": TOKEN }));
        let text = request(
            &bridge,
            23,
            "tools/call",
            json!({ "name": "fail", "arguments": {} }),
        )
        .expect("isError 也是成功的回應");
        let result: Value = serde_json::from_str(&text).expect("JSON");
        assert_eq!(result["isError"], true);
        assert_eq!(result["content"][0]["text"], "bad [redacted]");
    }

    /// resources：內容與名稱遮，`uri` 原樣（之後 `resources/read` 要用它）。
    #[test]
    fn resources_的內容遮_uri_不動() {
        let port = custom(FakeMcp::with_tools(true, &["echo"]));
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, port, json!({ "Authorization": TOKEN }));
        let listed = request(&bridge, 24, "resources/list", json!({})).expect("列得到");
        let listed: Value = serde_json::from_str(&listed).expect("JSON");
        assert_eq!(listed["resources"][0]["uri"], "docs://s3cret-token/readme");
        assert_eq!(listed["resources"][0]["name"], "readme [redacted]");
        let uri = listed["resources"][0]["uri"]
            .as_str()
            .expect("uri")
            .to_string();
        let read = request(&bridge, 25, "resources/read", json!({ "uri": uri })).expect("讀得到");
        let read: Value = serde_json::from_str(&read).expect("JSON");
        assert_eq!(read["contents"][0]["uri"], "docs://s3cret-token/readme");
        assert_eq!(read["contents"][0]["text"], "body [redacted]");
    }
}
