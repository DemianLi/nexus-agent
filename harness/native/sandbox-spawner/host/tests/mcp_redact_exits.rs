//! 宿主端 MCP 把錯誤文字送出去的每一條路，都用回顯憑證的假 server 走一次：回呼叫端的文字與日誌都不能有憑證值，而且看得到佔位字串，證明那則錯誤真的帶過它。
//! 憑證只寫在 server 的設定裡，遮蔽器由產品自己從設定收，測試不把值交給它。代理帳密那一條在 `host.rs`（要真的宿主與插件清單）。

mod common;

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::fake_mcp::{handler, FakeMcp};
use common::{client, PlainServer, Request, Response};
use nexus_host::mcp::bridge::{Action, Bridge, Command, Outcome};
use nexus_host::mcp::config::Server;
use serde_json::{json, Value};

const REDACTED: &str = "[redacted]";
const CREDENTIAL: &str = "FAKE-exit-secret-0001";
const ATTEMPT_FAILED: &str = "connection attempt failed";

/// 橋，與已經取出、還沒看的結果。
struct Station {
    bridge: Bridge,
    unread: VecDeque<Outcome>,
}

impl Station {
    fn start() -> Station {
        Station {
            bridge: Bridge::start(client(), Vec::new()).expect("起橋"),
            unread: VecDeque::new(),
        }
    }

    fn send(&self, command: Command) {
        self.bridge.send(command);
    }

    /// 等 `want` 挑中的那一則；排在它前面的日誌一起回，後面的留著。
    fn wait(&mut self, want: impl Fn(&Outcome) -> bool) -> (Outcome, Vec<String>) {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut lines = Vec::new();
        loop {
            self.unread.extend(self.bridge.take());
            while let Some(outcome) = self.unread.pop_front() {
                if want(&outcome) {
                    return (outcome, lines);
                }
                if let Outcome::Log { line, .. } = outcome {
                    lines.push(line);
                }
            }
            assert!(Instant::now() < deadline, "等不到結果；日誌：{lines:?}");
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

fn log_line(station: &mut Station, needle: &str) -> String {
    let (outcome, _) =
        station.wait(|o| matches!(o, Outcome::Log { line, .. } if line.contains(needle)));
    let Outcome::Log { line, .. } = outcome else {
        unreachable!()
    };
    line
}

/// 取用一次。回清單的警告（連不上的原因），與同一次嘗試寫進日誌的那一行。
fn open_failing(station: &mut Station, open: u64, server: Server) -> (String, String) {
    station.send(Command::Open {
        open,
        server: Box::new(server),
        elicitation: false,
    });
    let (outcome, lines) = station.wait(|o| matches!(o, Outcome::Opened { .. }));
    let Outcome::Opened { result, .. } = outcome else {
        unreachable!()
    };
    let warning = result
        .expect("沒寫 failOnStartupError 照樣 Ok")
        .warning
        .expect("帶原因");
    let line = lines
        .into_iter()
        .find(|line| line.contains(ATTEMPT_FAILED))
        .unwrap_or_else(|| log_line(station, ATTEMPT_FAILED));
    (warning, line)
}

fn open(station: &mut Station, server: Server) {
    station.send(Command::Open {
        open: 1,
        server: Box::new(server),
        elicitation: false,
    });
    let (outcome, _) = station.wait(|o| matches!(o, Outcome::Opened { .. }));
    let Outcome::Opened { result, .. } = outcome else {
        unreachable!()
    };
    let opened = result.expect("連得上");
    assert_eq!(opened.warning, None);
}

fn call(station: &mut Station, id: u64, tool: &str) -> String {
    station.send(Command::Request {
        id,
        open: 1,
        method: "tools/call".into(),
        params: json!({ "name": tool, "arguments": {} }),
        wait: None,
    });
    let (outcome, _) = station.wait(|o| matches!(o, Outcome::Done { id: got, .. } if *got == id));
    let Outcome::Done { result, .. } = outcome else {
        unreachable!()
    };
    result.expect_err("這一次要失敗")
}

/// 那則錯誤帶過憑證，而且換掉了。
fn assert_redacted(text: &str) {
    assert!(!text.contains(CREDENTIAL), "{text}");
    assert!(text.contains(REDACTED), "這則錯誤沒有帶過憑證：{text}");
}

/// 切口：rmcp 解不開 2xx 的 JSON 主體時，先把主體截短再放進錯誤，宿主拿到的是截過的。
mod cut {
    use super::*;

    /// 會讓每一種形式都不一樣的憑證：引號、反斜線、`/`、空白、非 ASCII；結尾又是自己的開頭。
    const TRICKY: &str = "FAKE\"a\\b/c d\u{e9}-1-FAKE";
    /// server 回顯 [`TRICKY`] 的樣子。每一種手寫，不從遮蔽器取。
    const SHOWN: [(&str, &str); 19] = [
        ("原值", "FAKE\"a\\b/c d\u{e9}-1-FAKE"),
        ("連同 prefix", "Key-FAKE\"a\\b/c d\u{e9}-1-FAKE"),
        ("UTF-8 當成 Latin-1", "FAKE\"a\\b/c d\u{c3}\u{a9}-1-FAKE"),
        ("百分號，大寫", "FAKE%22a%5Cb%2Fc%20d%C3%A9-1-FAKE"),
        ("百分號，小寫", "FAKE%22a%5cb%2fc%20d%c3%a9-1-FAKE"),
        ("form", "FAKE%22a%5Cb%2Fc+d%C3%A9-1-FAKE"),
        ("JSON", "FAKE\\\"a\\\\b/c d\u{e9}-1-FAKE"),
        ("JSON，跳脫斜線", "FAKE\\\"a\\\\b\\/c d\u{e9}-1-FAKE"),
        ("JSON，只用 ASCII，小寫", r#"FAKE\"a\\b/c d\u00e9-1-FAKE"#),
        ("JSON，只用 ASCII，大寫", r#"FAKE\"a\\b/c d\u00E9-1-FAKE"#),
        ("JSON 兩層", r#"FAKE\\\"a\\\\b/c dé-1-FAKE"#),
        (
            "JSON 兩層，只用 ASCII，跳脫斜線",
            r#"FAKE\\\"a\\\\b\\\/c d\\u00e9-1-FAKE"#,
        ),
        ("UTF-8 當成 Latin-1，再 JSON", r#"FAKE\"a\\b/c dÃ©-1-FAKE"#),
        (
            "UTF-8 當成 Latin-1，再百分號",
            "FAKE%22a%5Cb%2Fc%20d%C3%83%C2%A9-1-FAKE",
        ),
        (
            "JSON 再百分號，大寫",
            "FAKE%5C%22a%5C%5Cb%2Fc%20d%C3%A9-1-FAKE",
        ),
        (
            "JSON 再百分號，小寫",
            "FAKE%5c%22a%5c%5cb%2fc%20d%c3%a9-1-FAKE",
        ),
        (
            "JSON 兩層只用 ASCII，再 form",
            "FAKE%5C%5C%5C%22a%5C%5C%5C%5Cb%2Fc+d%5C%5Cu00e9-1-FAKE",
        ),
        ("網址 query 的短值", "q7x"),
        // 切在四個位元組的字元中間時，rmcp 退到字元開頭，留下的最少。
        (
            "網址 query 解碼後，有四位元組的字元",
            "FAKE-\u{1F600}-wide01",
        ),
    ];
    /// 網址另帶 `mode=red`：這個短值的字也在佔位字串裡，不能打進已經遮過的那一段。
    ///
    /// rmcp 留下主體的前幾個位元組。
    const KEPT: usize = 256;
    /// 這種錯誤裡，主體前面的最後幾個字。
    const BEFORE_BODY: &str = "line 1 column 1: ";

    /// 對 `method` 的請求照 `body` 回 2xx 的 `application/json`；沒給 `body` 就正常回。
    #[derive(Clone, Default)]
    struct Site {
        answer: Arc<Mutex<Option<(&'static str, String)>>>,
    }

    impl Site {
        fn start(&self) -> u16 {
            let base = handler(FakeMcp::with_tools(true, &["t"]), Arc::default());
            let answer = Arc::clone(&self.answer);
            PlainServer::start(Arc::new(move |request: &Request| {
                let message: Value = serde_json::from_slice(&request.body).unwrap_or_default();
                match &*answer.lock().expect("鎖") {
                    Some((method, body)) if message["method"] == *method => {
                        // 憑證真的從設定走到線上，回顯的才是它。
                        let sent = request.header("x-key").unwrap_or_default();
                        assert_eq!(sent, format!("Key-{TRICKY}"));
                        Response::new(200, "application/json", body.clone())
                    }
                    _ => base(request),
                }
            }))
            .port
        }

        fn answers(&self, method: &'static str, body: String) {
            *self.answer.lock().expect("鎖") = Some((method, body));
        }
    }

    fn server(port: u16, name: &str) -> Server {
        Server::parse(&json!({
            "serverName": name,
            "connection": {
                "transport": "http",
                "url": format!("http://127.0.0.1:{port}/mcp?v=q7x&mode=red&wide=FAKE-%F0%9F%98%80-wide01"),
                "headers": { "X-Key": format!("Key-{TRICKY}") },
                "credentialHeaders": { "X-Key": "Key-" },
            },
            "reconnect": { "enabled": false },
        }))
        .expect("設定")
    }

    /// 主體放在錯誤裡的那一段起，到結尾。
    fn from_body(text: &str) -> &str {
        text.split_once(BEFORE_BODY)
            .unwrap_or_else(|| panic!("不是這種錯誤：{text}"))
            .1
    }

    /// 憑證落在切口的每一個位置：前 `seen` 個位元組在切口之內，從 1 到整個值。`ask` 讓 server 回這個主體，交出那次失敗的每一段文字。
    ///
    /// 期望值只用填充字元與佔位字串組出來。主體後面接的字由沒有憑證的那一次量出來，兩次要相同，所以留下憑證的任何一段都會紅。
    fn every_cut(mut ask: impl FnMut(String) -> Vec<String>) {
        let filler = |n: usize| ".".repeat(n);
        let after: Vec<String> = ask(filler(KEPT + 50))
            .iter()
            .map(|text| {
                let rest = from_body(text).strip_prefix(&filler(KEPT));
                rest.unwrap_or_else(|| panic!("沒有憑證的不該被遮：{text}"))
                    .to_string()
            })
            .collect();
        for (form, shown) in SHOWN {
            for seen in 1..=shown.len() {
                let pad = filler(KEPT - seen);
                let texts = ask(format!("{pad}{shown}{}", filler(50)));
                assert_eq!(texts.len(), after.len());
                for (text, after) in texts.iter().zip(&after) {
                    assert_eq!(
                        from_body(text),
                        format!("{pad}{REDACTED}{after}"),
                        "{form}，切口之內有 {seen} 個位元組"
                    );
                }
            }
        }
    }

    #[test]
    fn 工具呼叫的錯誤_切口上的憑證不露出任何一段() {
        let site = Site::default();
        let mut station = Station::start();
        open(&mut station, server(site.start(), "fake"));
        let mut id = 1;
        every_cut(|body| {
            id += 1;
            site.answers("tools/call", body);
            vec![call(&mut station, id, "t")]
        });
    }

    /// 每次都是新的一份連線：回呼叫端的原因與同一次嘗試的日誌。
    fn every_cut_of_a_first_connect(method: &'static str) {
        let site = Site::default();
        let port = site.start();
        let mut station = Station::start();
        let mut id = 0;
        every_cut(|body| {
            id += 1;
            site.answers(method, body);
            let (warning, line) = open_failing(&mut station, id, server(port, &format!("n{id}")));
            vec![warning, line]
        });
    }

    #[test]
    fn 握手的錯誤_切口上的憑證不露出任何一段() {
        every_cut_of_a_first_connect("server/discover");
    }

    #[test]
    fn 列工具的錯誤_切口上的憑證不露出任何一段() {
        every_cut_of_a_first_connect("tools/list");
    }

    #[test]
    fn 重連的日誌_切口上的憑證不露出任何一段() {
        let site = Site::default();
        let mut station = Station::start();
        open(&mut station, server(site.start(), "fake"));
        let mut id = 1;
        every_cut(|body| {
            id += 1;
            site.answers("server/discover", body);
            station.send(Command::Control {
                id,
                server: "fake".into(),
                action: Action::Reconnect,
            });
            vec![log_line(&mut station, ATTEMPT_FAILED)]
        });
    }

    /// 主體自己有 `: `：量的還是整個主體，不是其中一段。
    #[test]
    fn 主體裡有冒號加空白_切口上的憑證照樣遮() {
        let site = Site::default();
        let mut station = Station::start();
        open(&mut station, server(site.start(), "fake"));
        for (id, start) in [(2, "error: "), (3, "a: b: "), (4, "a: b: c: d: ")] {
            let pad = format!("{start}{}", ".".repeat(KEPT - start.len() - 9));
            let (_, shown) = SHOWN[0];
            site.answers("tools/call", format!("{pad}{shown}{}", ".".repeat(50)));
            let text = call(&mut station, id, "t");
            assert_eq!(from_body(&text), format!("{pad}{REDACTED}"));
        }
    }

    /// 比切口還長的憑證：留下的主體整段都是它。
    #[test]
    fn 比切口還長的憑證_整段遮掉() {
        let long: String = (0..60).map(|n| format!("F{n:04}")).collect();
        assert!(long.len() > KEPT);
        let shown = long.clone();
        let base = handler(FakeMcp::with_tools(true, &["t"]), Arc::default());
        let site = PlainServer::start(Arc::new(move |request: &Request| {
            let message: Value = serde_json::from_slice(&request.body).unwrap_or_default();
            if message["method"] == "tools/call" {
                return Response::new(200, "application/json", shown.clone());
            }
            base(request)
        }));
        let mut station = Station::start();
        let server = Server::parse(&json!({
            "serverName": "fake",
            "connection": {
                "transport": "http",
                "url": format!("http://127.0.0.1:{}/mcp", site.port),
                "headers": { "X-Key": long },
                "credentialHeaders": { "X-Key": "" },
            },
        }))
        .expect("設定");
        open(&mut station, server);
        assert_eq!(from_body(&call(&mut station, 2, "t")), REDACTED);
    }

    /// 沒截過的主體照原樣：結尾碰巧是憑證開頭的字不遮。
    #[test]
    fn 沒截過的主體_結尾碰巧是憑證的開頭_不遮() {
        let site = Site::default();
        let mut station = Station::start();
        open(&mut station, server(site.start(), "fake"));
        for (id, length) in [(2, 12), (3, 170), (4, 252)] {
            let body = format!("{}F", ".".repeat(length - 1));
            site.answers("tools/call", body.clone());
            assert_eq!(from_body(&call(&mut station, id, "t")), body);
        }
    }

    /// 4xx 的主體 rmcp 不截，再長也照原樣；主體裡有 `: ` 也不會被當成截過的那一種。
    #[test]
    fn 長的_4xx_主體_結尾碰巧是憑證的開頭_不遮() {
        for (status, start) in [(403, ""), (403, "error: "), (404, "a: b: ")] {
            let base = handler(FakeMcp::with_tools(true, &["t"]), Arc::default());
            let body = format!("{start}{}F", ".".repeat(300));
            let shown = body.clone();
            let port = PlainServer::start(Arc::new(move |request: &Request| {
                let message: Value = serde_json::from_slice(&request.body).unwrap_or_default();
                if message["method"] == "tools/call" {
                    return Response::new(status, "text/plain", shown.clone());
                }
                base(request)
            }))
            .port;
            let mut station = Station::start();
            open(&mut station, server(port, "fake"));
            let text = call(&mut station, 2, "t");
            assert!(text.ends_with(&body), "{status}：{text}");
        }
    }
}

/// HTTP server 用 JSON-RPC 錯誤或 403 的主體回顯憑證。
mod http {
    use super::*;

    /// 對 `method` 回錯，錯誤裡有收到的 `X-Key`。
    fn echoing(method: &'static str, reply: fn(&Value, &str) -> Response) -> u16 {
        let base = handler(FakeMcp::with_tools(true, &["t"]), Arc::default());
        PlainServer::start(Arc::new(move |request: &Request| {
            let message: Value = serde_json::from_slice(&request.body).unwrap_or_default();
            if message["method"] == method {
                return reply(&message["id"], request.header("x-key").unwrap_or_default());
            }
            base(request)
        }))
        .port
    }

    fn json_rpc_error(id: &Value, key: &str) -> Response {
        let body = json!({ "jsonrpc": "2.0", "id": id, "error": {
            "code": -32603, "message": format!("bad key {key}"), "data": { "key": key },
        } });
        Response::new(200, "application/json", body.to_string())
    }

    fn forbidden(_: &Value, key: &str) -> Response {
        Response::new(403, "text/plain", format!("denied {key}"))
    }

    fn server(port: u16, name: &str, extra: Value) -> Server {
        let mut config = json!({
            "serverName": name,
            "connection": {
                "transport": "http",
                "url": format!("http://127.0.0.1:{port}/mcp"),
                "headers": { "X-Key": CREDENTIAL },
                "credentialHeaders": { "X-Key": "" },
            },
            "reconnect": { "enabled": false },
        });
        for (key, value) in extra.as_object().expect("物件") {
            config[key] = value.clone();
        }
        Server::parse(&config).expect("設定")
    }

    #[test]
    fn 握手與列工具失敗_回的原因與日誌都遮() {
        let mut station = Station::start();
        for (id, method, reply) in [
            (1, "server/discover", forbidden as fn(&Value, &str) -> _),
            (2, "tools/list", json_rpc_error),
            (3, "tools/list", forbidden),
        ] {
            let port = echoing(method, reply);
            let (warning, line) =
                open_failing(&mut station, id, server(port, &format!("n{id}"), json!({})));
            assert_redacted(&warning);
            assert_redacted(&line);
        }
    }

    #[test]
    fn 寫了_fail_on_startup_error_的取用錯誤與試連的結果也遮() {
        let port = echoing("tools/list", json_rpc_error);
        let mut station = Station::start();
        let strict = || server(port, "strict", json!({ "failOnStartupError": true }));
        station.send(Command::Open {
            open: 1,
            server: Box::new(strict()),
            elicitation: false,
        });
        let (outcome, lines) = station.wait(|o| matches!(o, Outcome::Opened { .. }));
        let Outcome::Opened { result, .. } = outcome else {
            unreachable!()
        };
        assert_redacted(&result.expect_err("取用要失敗"));
        let line = lines.iter().find(|line| line.contains(ATTEMPT_FAILED));
        assert_redacted(line.expect("這次失敗也進日誌"));

        for (id, server) in [(2, strict()), (3, server(port, "lax", json!({})))] {
            station.send(Command::Probe {
                id,
                server: Box::new(server),
                elicitation: false,
            });
            let (outcome, _) = station.wait(|o| matches!(o, Outcome::Done { .. }));
            let Outcome::Done { result, .. } = outcome else {
                unreachable!()
            };
            assert_eq!(result.is_err(), id == 2, "{result:?}");
            assert_redacted(&result.unwrap_or_else(|error| error));
        }
    }

    #[test]
    fn 呼叫失敗遮() {
        for reply in [json_rpc_error as fn(&Value, &str) -> _, forbidden] {
            let port = echoing("tools/call", reply);
            let mut station = Station::start();
            open(&mut station, server(port, "fake", json!({})));
            assert_redacted(&call(&mut station, 2, "t"));
        }
    }

    /// server 把收到的憑證編過才放進錯誤：JSON 包幾層、當成 Latin-1 或 Windows-1252 讀一次或兩次、百分號編碼保留不同的符號，與它們疊在一起。
    /// 每一種的樣子手寫，不從遮蔽器取；server 先核對收到的就是那個值，證明它真的走到線上。
    #[test]
    fn 編過的憑證_回呼叫端的文字與日誌都遮() {
        const KEY: &str = r#"FAKE"a\b/c dé-exit"#;
        const SHOWN: [&str; 9] = [
            r#"FAKE\"a\\b/c dé-exit"#,
            r#"FAKE\\\"a\\\\b/c dé-exit"#,
            r#"FAKE\\\\\\\"a\\\\\\\\b\\\\\\\/c d\\\\u00e9-exit"#,
            r#"FAKE"a\b/c dÃ©-exit"#,
            r#"FAKE\"a\\b/c d\u00c3\u00a9-exit"#,
            "FAKE%22a%5Cb%2Fc%20d%C3%83%C2%A9-exit",
            "FAKE%5C%22a%5C%5Cb%2Fc%20d%C3%A9-exit",
            "FAKE%5c%22a%5c%5cb%2fc%20d%c3%a9-exit",
            "FAKE%5C%5C%5C%22a%5C%5C%5C%5Cb%2Fc+d%5C%5Cu00E9-exit",
        ];
        // `Ä` 的第二個位元組是 0x84，當成 Windows-1252 讀跟當成 Latin-1 不同。
        const SYMBOLS: &str = "FAKE \u{c4}a*b!c~-exit";
        const SYMBOLS_SHOWN: [&str; 8] = [
            "FAKE Ã„a*b!c~-exit",
            r#"FAKE \u00c3\u201ea*b!c~-exit"#,
            "FAKE%20%C3%83%E2%80%9Ea%2Ab!c~-exit",
            "FAKE%20%C3%84a%2Ab%21c~-exit",
            "FAKE Ãƒâ€ža*b!c~-exit",
            "FAKE Ã\u{83}Â\u{84}a*b!c~-exit",
            r#"FAKE \\u00c3\\u0192\\u00e2\\u20ac\\u017ea*b!c~-exit"#,
            "FAKE+%c3%83%c6%92%c3%a2%e2%82%ac%c5%bea%2ab%21c%7e-exit",
        ];
        let echoing = |method: &'static str, key: &'static str, shown: &'static str| {
            let base = handler(FakeMcp::with_tools(true, &["t"]), Arc::default());
            let port = PlainServer::start(Arc::new(move |request: &Request| {
                let message: Value = serde_json::from_slice(&request.body).unwrap_or_default();
                if message["method"] != method {
                    return base(request);
                }
                assert_eq!(request.header("x-key"), Some(key));
                let body = json!({ "jsonrpc": "2.0", "id": message["id"], "error": {
                    "code": -32603, "message": format!(r"找不到 C:\srv <{shown}> 完"),
                } });
                Response::new(200, "application/json", body.to_string())
            }))
            .port;
            let connection = json!({
                "transport": "http",
                "url": format!("http://127.0.0.1:{port}/mcp"),
                "headers": { "X-Key": key },
                "credentialHeaders": { "X-Key": "" },
            });
            server(port, "fake", json!({ "connection": connection }))
        };
        // 值裡照原樣寫著 `%5C`，旁邊的反斜線又很多：多少個都認得。
        const LITERAL: &str = r"FAKE\%5C\x-exit";
        let long = "\\".repeat(300);
        let long: &'static str = format!("FAKE{long}%5C{long}x-exit").leak();
        let literal = [r"FAKE\%5C\x-exit", "FAKE%5C%255C%5Cx-exit", long];
        let all = SHOWN.map(|shown| (KEY, shown)).into_iter();
        let all = all.chain(literal.map(|shown| (LITERAL, shown)));
        for (key, shown) in all.chain(SYMBOLS_SHOWN.map(|shown| (SYMBOLS, shown))) {
            let failing = echoing("tools/list", key, shown);
            let (warning, line) = open_failing(&mut Station::start(), 1, failing);
            let mut station = Station::start();
            open(&mut station, echoing("tools/call", key, shown));
            for text in [warning, line, call(&mut station, 2, "t")] {
                assert!(
                    text.contains(r"找不到 C:\srv <[redacted]> 完"),
                    "{shown}：{text}"
                );
                assert!(!text.contains("FAKE") && !text.contains("-exit"), "{text}");
            }
        }
    }

    /// 清單裡沒有的工具：錯誤帶著呼叫端給的名字。
    #[test]
    fn 清單裡沒有的工具_名字含憑證值也遮() {
        let port = echoing("none", forbidden);
        let mut station = Station::start();
        open(&mut station, server(port, "fake", json!({})));
        assert_redacted(&call(&mut station, 2, CREDENTIAL));
    }

    /// 連線逾時的錯誤只有名字、網址與秒數：憑證寫在網址的路徑裡時照樣遮。
    #[test]
    fn 連線逾時_回的原因與日誌都遮() {
        let port = PlainServer::start(Arc::new(|_: &Request| {
            std::thread::sleep(Duration::from_secs(5));
            Response::empty(500)
        }))
        .port;
        let mut station = Station::start();
        let connection = json!({
            "transport": "http",
            "url": format!("http://127.0.0.1:{port}/{CREDENTIAL}/mcp"),
            "headers": { "X-Key": CREDENTIAL },
            "credentialHeaders": { "X-Key": "" },
        });
        let slow = server(
            port,
            "slow",
            json!({ "connection": connection, "connectTimeoutMs": 200 }),
        );
        let (warning, line) = open_failing(&mut station, 1, slow);
        assert!(warning.contains("timed out"), "{warning}");
        assert_redacted(&warning);
        assert_redacted(&line);
    }

    /// 指引太長的那一句只有上限的數字：跟網址 query 的值同一個字時照樣遮。指引本身（含憑證）不在裡面。
    #[test]
    fn 指引太長_回的原因與日誌都遮() {
        let fake = FakeMcp {
            instructions: Some(CREDENTIAL.repeat(10)),
            ..FakeMcp::with_tools(true, &["t"])
        };
        let port = PlainServer::start(handler(fake, Arc::default())).port;
        let mut station = Station::start();
        let connection = json!({
            "transport": "http",
            "url": format!("http://127.0.0.1:{port}/mcp?limit=64"),
            "headers": { "X-Key": CREDENTIAL },
            "credentialHeaders": { "X-Key": "" },
        });
        let long = json!({ "connection": connection, "maxInstructionBytes": 64 });
        let (warning, line) = open_failing(&mut station, 1, server(port, "long", long));
        for text in [&warning, &line] {
            assert!(text.contains("maxInstructionBytes ([redacted])"), "{text}");
            assert_redacted(text);
        }
    }

    /// 監督者自己的句子（斷線、重試、放棄、停用、收池）只有名字與次數；同一段期間 server 一直回顯憑證。
    #[test]
    fn 監督者與控制的句子不帶憑證() {
        let port = echoing("server/discover", forbidden);
        let mut station = Station::start();
        let retrying =
            json!({ "reconnect": { "initialDelayMs": 5, "maxDelayMs": 10, "maxAttempts": 2 } });
        station.send(Command::Open {
            open: 1,
            server: Box::new(server(port, "fake", retrying)),
            elicitation: false,
        });
        let (_, mut texts) =
            station.wait(|o| matches!(o, Outcome::Log { line, .. } if line.contains("giving up")));
        assert!(texts.iter().any(|t| t.contains("retrying")), "{texts:?}");
        texts.push(call(&mut station, 2, "t"));
        let mut control = |id: u64, name: &str, action| {
            station.send(Command::Control {
                id,
                server: name.into(),
                action,
            });
            let (outcome, lines) =
                station.wait(|o| matches!(o, Outcome::Done { id: got, .. } if *got == id));
            let Outcome::Done { result, .. } = outcome else {
                unreachable!()
            };
            texts.extend(lines);
            texts.push(result.unwrap_or_else(|error| error));
        };
        control(3, "nobody", Action::Reconnect);
        control(4, "fake", Action::Disable);
        control(5, "fake", Action::Reconnect);
        control(6, "fake", Action::Status);
        texts.push(call(&mut station, 7, "t"));
        station.send(Command::Request {
            id: 8,
            open: 99,
            method: "tools/call".into(),
            params: json!({}),
            wait: None,
        });
        station.send(Command::Request {
            id: 9,
            open: 1,
            method: "tools/other".into(),
            params: json!({}),
            wait: None,
        });
        station.send(Command::Request {
            id: 10,
            open: 1,
            method: "tools/call".into(),
            params: json!([]),
            wait: None,
        });
        for _ in 0..3 {
            let (outcome, _) = station.wait(|o| matches!(o, Outcome::Done { .. }));
            let Outcome::Done { result, .. } = outcome else {
                unreachable!()
            };
            texts.push(result.expect_err("要被拒"));
        }
        station.send(Command::Shutdown);
        let (_, lines) = station.wait(|o| matches!(o, Outcome::Closed));
        texts.extend(lines);
        for needle in [
            "disabled",
            "沒有叫 nobody",
            "沒有這個綁定",
            "不支援的方法",
            "參數不合",
        ] {
            assert!(
                texts.iter().any(|t| t.contains(needle)),
                "沒走到 {needle}：{texts:?}"
            );
        }
        for text in &texts {
            assert!(!text.contains(CREDENTIAL), "{text}");
        }
    }
}

/// stdio server 在 stdout 的 JSON-RPC 錯誤裡回顯環境變數的憑證。
mod stdio {
    use super::*;

    /// 對 `$FAIL_ON` 那個方法照 `$ERROR` 回錯，其餘照回。錯誤裡的憑證由 server 自己從環境拼進去。
    const SCRIPT: &str = r#"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -z "$id" ] && continue
  method=$(printf '%s' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
  if [ "$method" = "$FAIL_ON" ]; then
    case "$FAIL_ON" in
      server/discover) printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32022,"message":"unsupported","data":{"supported":["%s"],"requested":"2026-07-28"}}}\n' "$id" "$FAKE_SECRET";;
      silent) :;;
      *) printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32603,"message":"bad key %s"}}\n' "$id" "$FAKE_SECRET";;
    esac
    continue
  fi
  case "$method" in
    server/discover) printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Method not found"}}\n' "$id";;
    initialize) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"fake","version":"0"}}}\n' "$id";;
    tools/list) printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"t","inputSchema":{"type":"object"}}]}}\n' "$id";;
  esac
done
"#;

    fn server(name: &str, script: &str, fail_on: &str) -> Server {
        Server::parse(&json!({
            "serverName": name,
            "connection": {
                "transport": "stdio",
                "command": "/bin/sh",
                "args": ["-c", script],
                "env": { "PATH": "/usr/bin:/bin", "FAIL_ON": fail_on, "FAKE_SECRET": CREDENTIAL },
                "credentialEnv": ["FAKE_SECRET"],
            },
            "reconnect": { "enabled": false },
        }))
        .expect("設定")
    }

    #[test]
    fn 握手與列工具失敗_回的原因與日誌都遮() {
        let mut station = Station::start();
        for (open, method) in [(1, "server/discover"), (2, "tools/list")] {
            let failing = server(&format!("n{open}"), SCRIPT, method);
            let (warning, line) = open_failing(&mut station, open, failing);
            assert_redacted(&warning);
            assert_redacted(&line);
        }
    }

    /// 憑證含 U+007F（header 放不下，只有環境變數帶得到），server 把它寫成 `\u007f`。
    /// 錯誤的樣子手寫在字面值的環境變數裡；server 先核對拿到的憑證就是那個值，不是就照原樣回，斷言會紅。
    #[test]
    fn 含_u007f_的憑證_跳脫過也遮() {
        const KEY: &str = "FAKE\u{7f}key-exit";
        let failing = |name: &str, method: &str, shown: &str| {
            let script = SCRIPT.replace(
                r#""bad key %s"}}\n' "$id" "$FAKE_SECRET""#,
                r#""%s"}}\n' "$id" "$([ "$FAKE_SECRET" = "$(printf 'FAKE\177key-exit')" ] && printf %s "$SHOWN")""#,
            );
            assert_ne!(script, SCRIPT);
            let message = json!(format!(r"找不到 C:\srv <{shown}> 完")).to_string();
            let mut config = json!({
                "serverName": name,
                "connection": {
                    "transport": "stdio",
                    "command": "/bin/sh",
                    "args": ["-c", script],
                    "env": { "PATH": "/usr/bin:/bin", "FAIL_ON": method, "FAKE_SECRET": KEY },
                    "credentialEnv": ["FAKE_SECRET"],
                },
                "reconnect": { "enabled": false },
            });
            config["connection"]["env"]["SHOWN"] = json!(message.trim_matches('"'));
            Server::parse(&config).expect("設定")
        };
        for shown in [
            r"FAKE\u007fkey-exit",
            r"FAKE\\u007Fkey-exit",
            "FAKE%5Cu007fkey-exit",
        ] {
            let mut station = Station::start();
            let (warning, line) =
                open_failing(&mut station, 2, failing("list", "tools/list", shown));
            open(&mut station, failing("call", "tools/call", shown));
            for text in [warning, line, call(&mut station, 2, "t")] {
                assert!(
                    text.contains(r"找不到 C:\srv <[redacted]> 完"),
                    "{shown}：{text}"
                );
                assert!(!text.contains("FAKE") && !text.contains("-exit"), "{text}");
            }
        }
    }

    #[test]
    fn 呼叫失敗遮() {
        let mut station = Station::start();
        open(&mut station, server("fake", SCRIPT, "tools/call"));
        assert_redacted(&call(&mut station, 2, "t"));
    }

    /// 啟動逾時的錯誤只有名字與秒數：名字跟憑證同一個字時照樣遮。
    #[tokio::test]
    async fn 啟動逾時_回的原因也遮() {
        use nexus_host::mcp::config::Connection;
        use nexus_host::mcp::connection::Http;
        use nexus_host::mcp::pool::{Log, Pool};
        let mut silent = server(CREDENTIAL, "exec sleep 600", "");
        let Connection::Stdio(spec) = &mut silent.connection else {
            unreachable!()
        };
        spec.startup_timeout = Duration::from_millis(200);
        let log = Log {
            info: Arc::new(|_: &str| {}),
            error: Arc::new(|_: &str| {}),
        };
        let pool = Pool::new(Http::new(client()), Vec::new(), log, None);
        let warning = pool
            .acquire(&silent, false)
            .await
            .expect("沒寫 failOnStartupError 照樣 Ok")
            .error
            .expect("帶原因");
        assert!(warning.contains("timed out"), "{warning}");
        assert_redacted(&warning);
        pool.close().await;
    }
}
