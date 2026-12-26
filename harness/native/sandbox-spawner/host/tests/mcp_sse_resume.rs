//! HTTP MCP 的 SSE 續傳（`GET` 帶 `Last-Event-ID`）有次數上限（`nexus_host::mcp::connection`）：假 server 給過 event id 之後一直讓串流斷掉。

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use common::fake_mcp::{handler, FakeMcp, Sessions};
use common::{client, wait_for, Request, Response, TlsServer};
use nexus_host::mcp::bridge::{Bridge, Command, Outcome};
use nexus_host::mcp::config::Server;
use serde_json::{json, Value};

/// `connection.rs` 的 `MAX_RESUMES`。
const MAX_RESUMES: usize = 10;
const CUT_CALL: &str = "mcp-client(fake): response stream closed before its final response";

/// 續傳請求接了之後怎麼收。
#[derive(Clone, Copy, Debug)]
enum Resume {
    /// 主體中途斷線。
    Cut,
    /// 送一個新的 event id 再斷線。
    NewIdThenCut,
    /// 正常收尾，但要客戶端立刻再來（`retry: 0`）。
    AskAgain,
    /// 前兩次同 [`Resume::AskAgain`]，第三次送回最後的回應。
    AnswerThird,
}

fn events(body: String, cut: bool) -> Response {
    let mut response = Response::new(200, "text/event-stream", body);
    response.cut_body = cut;
    response
}

/// `tools/call` 回一個帶 event id 的事件就斷線；續傳的 `GET` 照 `resume`。回記下的 `Last-Event-ID`（每個續傳一項）。
fn server_that_drops(modern: bool, resume: Resume) -> (TlsServer, Arc<Mutex<Vec<Option<String>>>>) {
    let inner = handler(FakeMcp::with_tools(modern, &["x"]), Arc::default());
    let gets: Arc<Mutex<Vec<Option<String>>>> = Arc::default();
    let seen = Arc::clone(&gets);
    let call_id: Mutex<Value> = Mutex::new(Value::Null);
    let count = AtomicUsize::new(0);
    let tls = TlsServer::start(Arc::new(move |request: &Request| {
        if request.method == "GET" {
            let last = request.header("last-event-id").map(str::to_string);
            // 舊協定另開的那條沒有對應請求的串流（不帶 id）不在這裡量。
            if last.is_none() {
                return Response::empty(405);
            }
            seen.lock().expect("鎖").push(last);
            let n = count.fetch_add(1, Ordering::SeqCst);
            return match resume {
                Resume::Cut => events(String::new(), true),
                Resume::NewIdThenCut => events(format!("id: next-{n}\ndata: \n\n"), true),
                Resume::AnswerThird if n == 2 => {
                    let mut result = json!({ "content": [{ "type": "text", "text": "done" }] });
                    if modern {
                        result["resultType"] = json!("complete");
                    }
                    let id = call_id.lock().expect("鎖").clone();
                    let message = json!({ "jsonrpc": "2.0", "id": id, "result": result });
                    events(format!("data: {message}\n\n"), false)
                }
                Resume::AskAgain | Resume::AnswerThird => events("retry: 0\n\n".into(), false),
            };
        }
        let message = serde_json::from_slice::<Value>(&request.body).unwrap_or_default();
        if message["method"] == "tools/call" {
            *call_id.lock().expect("鎖") = message["id"].clone();
            let cut = matches!(resume, Resume::Cut | Resume::NewIdThenCut);
            return events("id: a:7\nretry: 0\ndata: \n\n".into(), cut);
        }
        inner(request)
    }));
    (tls, gets)
}

fn open(tls: &TlsServer) -> Bridge {
    let config = json!({
        "serverName": "fake",
        "connection": { "transport": "http", "url": format!("https://localhost:{}/mcp", tls.port) },
    });
    let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
    bridge.send(Command::Open {
        open: 1,
        server: Box::new(Server::parse(&config).expect("設定")),
        elicitation: false,
    });
    match wait_for(&bridge, |o| matches!(o, Outcome::Opened { .. })) {
        Outcome::Opened { result, .. } => assert_eq!(result.expect("綁定").warning, None),
        _ => unreachable!(),
    }
    bridge
}

fn call(bridge: &Bridge) -> Result<String, String> {
    bridge.send(Command::Request {
        id: 1,
        open: 1,
        method: "tools/call".into(),
        params: json!({ "name": "x" }),
    });
    match wait_for(bridge, |o| matches!(o, Outcome::Done { .. })) {
        Outcome::Done { result, .. } => result,
        _ => unreachable!(),
    }
}

/// 呼叫以斷線的錯收尾，續傳剛好 [`MAX_RESUMES`] 次，之後不再有。
fn assert_gives_up(modern: bool, resume: Resume) -> Vec<Option<String>> {
    let (tls, gets) = server_that_drops(modern, resume);
    let bridge = open(&tls);
    let started = Instant::now();
    assert_eq!(call(&bridge), Err(CUT_CALL.into()), "{resume:?}");
    // 第一次續傳不等，之後每次至少隔 1 秒。
    let waited = started.elapsed();
    assert!(
        waited >= Duration::from_secs(MAX_RESUMES as u64 - 1),
        "{waited:?}"
    );
    thread::sleep(Duration::from_millis(1500));
    let gets = gets.lock().expect("鎖").clone();
    assert_eq!(gets.len(), MAX_RESUMES, "{resume:?} {gets:?}");
    gets
}

#[test]
fn 續傳一接就斷_到上限就讓呼叫失敗() {
    for modern in [true, false] {
        let gets = assert_gives_up(modern, Resume::Cut);
        // server 收到的是它自己給的 id，原樣。
        assert!(
            gets.iter().all(|id| id.as_deref() == Some("a:7")),
            "{gets:?}"
        );
    }
}

#[test]
fn 續傳每次給新_id_再斷_次數照算() {
    let gets = assert_gives_up(false, Resume::NewIdThenCut);
    assert_eq!(gets[1].as_deref(), Some("next-0"));
}

#[test]
fn server_一直要客戶端再來_次數照算() {
    assert_gives_up(false, Resume::AskAgain);
}

#[test]
fn 上限之內接得回來的續傳照收() {
    for modern in [true, false] {
        let (tls, gets) = server_that_drops(modern, Resume::AnswerThird);
        let bridge = open(&tls);
        let result = call(&bridge).expect("接得回來");
        assert!(result.contains("done"), "{result}");
        assert_eq!(gets.lock().expect("鎖").len(), 3);
    }
}

/// 舊協定有 session 時另外開的那條 `GET`（沒有對應的請求、沒有 event id）斷線也照同一個上限。
#[test]
fn 沒有對應請求的串流一直斷_重開有上限() {
    let fake = FakeMcp {
        sessions: Some(Arc::new(Sessions::default())),
        ..FakeMcp::with_tools(false, &["x"])
    };
    let inner = handler(fake, Arc::default());
    let gets = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&gets);
    let tls = TlsServer::start(Arc::new(move |request: &Request| {
        if request.method == "GET" {
            seen.fetch_add(1, Ordering::SeqCst);
            return events(String::new(), true);
        }
        inner(request)
    }));
    let _bridge = open(&tls);
    let most = 1 + MAX_RESUMES;
    let deadline = Instant::now() + Duration::from_secs(20);
    while gets.load(Ordering::SeqCst) < most {
        assert!(Instant::now() < deadline, "{}", gets.load(Ordering::SeqCst));
        thread::sleep(Duration::from_millis(50));
    }
    thread::sleep(Duration::from_millis(1500));
    assert_eq!(gets.load(Ordering::SeqCst), most);
}
