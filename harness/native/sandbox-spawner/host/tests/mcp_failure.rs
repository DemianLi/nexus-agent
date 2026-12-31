//! 管理者查狀態時拿到的失敗原因：經橋對真的（本機）server 與指令，一種錯一個固定的代碼，錯誤的原文不出現在回報裡。

mod common;

use std::io::BufReader;
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use common::fake_mcp::{handler, stall_initialize, FakeMcp};
use common::{
    client, read_request, wait_for, Handler, PlainServer, RefusedPort, Request, Response,
};
use nexus_host::mcp::bridge::{Action, Bridge, Command, Outcome};
use nexus_host::mcp::config::{Connection, Server};
use serde_json::{json, Value};

/// 假的憑證：放在標頭與網址裡，server 再把它寫進錯誤。
const SECRET: &str = "FAKE-secret-0001";
/// server 自己寫的話。
const SERVER_WORDS: &str = "the-server-says-no";

fn http(url: String, extra: Value) -> Value {
    let mut config = json!({
        "serverName": "fake",
        "connection": {
            "transport": "http",
            "url": format!("{url}?token={SECRET}"),
            "headers": { "X-Key": SECRET },
            "credentialHeaders": { "X-Key": "" },
        },
        "reconnect": { "initialDelayMs": 60_000, "maxDelayMs": 60_000 },
    });
    for (key, value) in extra.as_object().expect("物件") {
        config[key] = value.clone();
    }
    config
}

fn now() -> u64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH).expect("時鐘");
    u64::try_from(since.as_millis()).expect("放得下")
}

fn status(bridge: &Bridge, id: u64) -> String {
    bridge.send(Command::Control {
        id,
        server: "fake".into(),
        action: Action::Status,
    });
    match wait_for(
        bridge,
        |o| matches!(o, Outcome::Done { id: n, .. } if *n == id),
    ) {
        Outcome::Done { result, .. } => result.expect("查得到"),
        _ => unreachable!(),
    }
}

/// 開一次、第一次連線失敗之後查狀態：回報的全文，與拿掉時間的 `failure`。時間要落在這次嘗試裡。
fn failure_of(config: &Value) -> (String, Value) {
    first_failure(Server::parse(config).expect("設定"))
}

fn first_failure(server: Server) -> (String, Value) {
    let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
    let before = now();
    bridge.send(Command::Open {
        open: 1,
        server: Box::new(server),
        elicitation: false,
    });
    wait_for(&bridge, |o| matches!(o, Outcome::Opened { open: 1, .. }));
    let text = status(&bridge, 1);
    let after = now();
    bridge.send(Command::Shutdown);
    wait_for(&bridge, |o| *o == Outcome::Closed);
    let mut report: Value = serde_json::from_str(&text).expect("JSON");
    let mut failure = report[0]["failure"].take();
    let at = failure
        .as_object_mut()
        .expect("帶著原因")
        .remove("at")
        .and_then(|at| at.as_u64())
        .expect("帶著時間");
    assert!((before..=after).contains(&at), "{before} {at} {after}");
    (text, failure)
}

/// 每個請求都回 `status`，主體寫著憑證與 server 自己的話。
fn answering(status: u16, challenge: bool, content_type: &'static str, filler: usize) -> Handler {
    Arc::new(move |_: &Request| {
        let body = format!(
            "HTTP 999 {SERVER_WORDS} {SECRET} ECONNREFUSED{}",
            "x".repeat(filler)
        );
        let mut response = Response::new(status, content_type, body);
        if challenge {
            let value = format!("Bearer realm=\"{SERVER_WORDS} {SECRET}\"");
            response.headers.push(("WWW-Authenticate".into(), value));
        }
        response
    })
}

/// 舊協定的 server：不認得 `server/discover`，`initialize` 時回 `status`。
fn legacy_then(status: u16) -> Handler {
    let inner = handler(FakeMcp::with_tools(false, &["a"]), Arc::default());
    Arc::new(move |request: &Request| {
        let initialize = serde_json::from_slice::<Value>(&request.body)
            .is_ok_and(|message| message["method"] == "initialize");
        if initialize {
            return Response::new(status, "text/plain", SERVER_WORDS);
        }
        inner(request)
    })
}

fn assert_failure(what: &str, config: &Value, expected: &Value) -> String {
    let (text, failure) = failure_of(config);
    assert_eq!(failure, *expected, "{what}");
    for leaked in [SECRET, SERVER_WORDS, "ECONNREFUSED", "HTTP 999", "Failed"] {
        assert!(!text.contains(leaked), "{what}：回報帶著 {leaked}：{text}");
    }
    text
}

fn against(what: &str, answer: Handler, expected: &Value) -> String {
    let server = PlainServer::start(answer);
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    assert_failure(what, &http(url, json!({})), expected)
}

#[test]
fn http_狀態碼_認證與其他錯誤分開_不帶原文() {
    for (status, code) in [(401, "auth"), (403, "auth"), (404, "http"), (503, "http")] {
        for challenge in [false, true] {
            against(
                &format!("{status} challenge={challenge}"),
                answering(status, challenge, "text/plain", 0),
                &json!({ "code": code, "httpStatus": status }),
            );
        }
    }
}

/// rmcp 把前後兩次失敗包成一句「discover and legacy initialize both failed」；原因要看後一次。
#[test]
fn 只支援舊協定的_server_看退回之後那一次的錯() {
    for (status, code) in [(401, "auth"), (403, "auth"), (404, "http"), (503, "http")] {
        against(
            &format!("舊協定 {status}"),
            legacy_then(status),
            &json!({ "code": code, "httpStatus": status }),
        );
    }
}

#[test]
fn 一_mb_的錯誤_回報的大小不變() {
    let small = against(
        "一般的 503",
        answering(503, false, "text/plain", 0),
        &json!({ "code": "http", "httpStatus": 503 }),
    );
    let large = against(
        "1 MB 的 503",
        answering(503, false, "text/plain", 1024 * 1024),
        &json!({ "code": "http", "httpStatus": 503 }),
    );
    assert_eq!(small.len(), large.len());
    // 4xx 的主體超過 rmcp 自己的上限：狀態碼沒留下來。
    let unknown = against(
        "1 MB 的 401",
        answering(401, false, "text/plain", 1024 * 1024),
        &json!({ "code": "http" }),
    );
    assert!(unknown.len() < small.len());
}

#[test]
fn 對方有回但內容不能用() {
    let unusable = json!({ "code": "protocol" });
    // 狀態碼 0：不是合法的 HTTP。
    let not_http: Handler = Arc::new(|_: &Request| Response::empty(0));
    against("不是 HTTP", not_http, &unusable);
    against(
        "2xx 而不是 JSON-RPC",
        answering(200, false, "application/json", 0),
        &unusable,
    );
    against(
        "2xx 而且不是認得的型別",
        answering(200, false, "text/html", 0),
        &unusable,
    );
    let rpc_error: Handler = Arc::new(|_: &Request| {
        let error = json!({ "code": -32000, "message": SERVER_WORDS });
        let body = json!({ "jsonrpc": "2.0", "id": null, "error": error });
        Response::new(500, "application/json", body.to_string())
    });
    against(
        "5xx 帶著 JSON-RPC 錯誤，狀態碼沒留下來",
        rpc_error,
        &unusable,
    );
    let mut fake = FakeMcp::with_tools(false, &["a"]);
    fake.list_fails = true;
    against("列工具回錯", handler(fake, Arc::default()), &unusable);
    let mut wordy = FakeMcp::with_tools(false, &["a"]);
    wordy.instructions = Some(SERVER_WORDS.repeat(4096));
    against("指引太長", handler(wordy, Arc::default()), &unusable);
}

#[test]
fn 連線被拒_轉址之後被拒也是() {
    let refused = RefusedPort::hold();
    let url = format!("http://127.0.0.1:{}/mcp", refused.port);
    let expected = json!({ "code": "refused" });
    assert_failure("被拒", &http(url.clone(), json!({})), &expected);
    let redirect: Handler = Arc::new(move |_: &Request| {
        let mut response = Response::empty(307);
        response.headers.push(("Location".into(), url.clone()));
        response
    });
    against("轉址之後被拒", redirect, &expected);
}

#[test]
fn 主機名解不到與_tls_不對_算建立連線失敗() {
    let expected = json!({ "code": "unreachable" });
    let url = "http://no-such-host.invalid/mcp".to_string();
    assert_failure("解不到", &http(url, json!({})), &expected);
    // 對純 HTTP 的埠講 TLS。
    let plain = PlainServer::start(answering(200, false, "text/plain", 0));
    let url = format!("https://127.0.0.1:{}/mcp", plain.port);
    assert_failure("TLS", &http(url, json!({})), &expected);
}

#[test]
fn 握手到期限算逾時() {
    let stuck = Arc::new(AtomicBool::new(true));
    let inner = handler(FakeMcp::with_tools(false, &["a"]), Arc::default());
    let server = PlainServer::start(stall_initialize(inner, Arc::clone(&stuck), true));
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    assert_failure(
        "握手逾時",
        &http(url, json!({ "connectTimeoutMs": 200 })),
        &json!({ "code": "timeout" }),
    );
    stuck.store(false, Ordering::SeqCst);
}

#[test]
fn 握手中途斷線() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("綁埠");
    let url = format!("http://{}/mcp", listener.local_addr().expect("位址"));
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            // 讀完請求就斷，一個字都不回。
            let _ = read_request(&mut BufReader::new(stream));
        }
    });
    assert_failure("斷線", &http(url, json!({})), &json!({ "code": "closed" }));
}

fn stdio(command: &str, args: &[&str], extra: Value) -> Value {
    let mut connection = json!({
        "transport": "stdio",
        "command": command,
        "args": args,
        "env": { "PATH": "/usr/bin:/bin", "FAKE_SECRET": SECRET },
        "credentialEnv": ["FAKE_SECRET"],
    });
    for (key, value) in extra.as_object().expect("物件") {
        connection[key] = value.clone();
    }
    json!({
        "serverName": "fake",
        "connection": connection,
        "reconnect": { "initialDelayMs": 60_000, "maxDelayMs": 60_000 },
    })
}

#[test]
fn stdio_起不來與握手前退出() {
    let missing = json!({ "code": "command-not-found" });
    let absent = format!("/nonexistent/{SERVER_WORDS}");
    assert_failure("指令不存在", &stdio(&absent, &[], json!({})), &missing);
    let cwd = json!({ "cwd": "/nonexistent" });
    assert_failure("工作目錄不存在", &stdio("/bin/true", &[], cwd), &missing);
    assert_failure(
        "不能執行",
        &stdio("/etc/passwd", &[], json!({})),
        &json!({ "code": "spawn-failed" }),
    );
    assert_failure(
        "起來就退出",
        &stdio(
            "/bin/sh",
            &["-c", "echo \"the-server-says-no $FAKE_SECRET\" >&2; exit 3"],
            json!({}),
        ),
        &json!({ "code": "closed" }),
    );
    let silent = stdio("/bin/sleep", &["30"], json!({}));
    let mut silent = Server::parse(&silent).expect("設定");
    let Connection::Stdio(spec) = &mut silent.connection else {
        unreachable!()
    };
    spec.startup_timeout = Duration::from_millis(200);
    assert_eq!(first_failure(silent).1, json!({ "code": "timeout" }));
}

/// 沒有失敗過的，回報跟沒有這兩個欄位時一樣；同名的幾份照開的順序。
#[test]
fn 連著的不帶原因_同名的照建立順序() {
    let server = PlainServer::start(handler(
        FakeMcp::with_tools(false, &["a"]),
        Arc::new(Mutex::default()),
    ));
    let url = format!("http://127.0.0.1:{}/mcp", server.port);
    let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
    let attempts = [7, 3, 9, 1, 8, 2, 6, 4, 5];
    for (open, max) in (1..).zip(attempts) {
        let extra = json!({ "reconnect": { "maxAttempts": max } });
        bridge.send(Command::Open {
            open,
            server: Box::new(Server::parse(&http(url.clone(), extra)).expect("設定")),
            elicitation: false,
        });
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    let expected: Vec<Value> = attempts
        .iter()
        .map(|max| {
            json!({
                "label": "mcp-client(fake)",
                "status": "connected",
                "attempt": null,
                "maxAttempts": max,
            })
        })
        .collect();
    for id in 1.. {
        let report: Value = serde_json::from_str(&status(&bridge, id)).expect("JSON");
        if report == Value::from(expected.clone()) {
            break;
        }
        assert!(Instant::now() < deadline, "{report}");
        std::thread::sleep(Duration::from_millis(20));
    }
    bridge.send(Command::Shutdown);
    wait_for(&bridge, |o| *o == Outcome::Closed);
}
