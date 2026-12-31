//! HTTP MCP 的 SSE 續傳（`GET` 帶 `Last-Event-ID`）有次數上限（`nexus_host::mcp::connection`）：假 server 給過 event id 之後一直讓串流斷掉。

mod common;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
        wait: None,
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
    // 第一次之後每次至少隔 1 秒（第一次不等由 `續傳的間隔_中途斷線` 守）。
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
        // 中間收到的事件沒帶 id，不能把原本的 id 蓋掉。
        let gets = gets.lock().expect("鎖").clone();
        assert_eq!(gets, vec![Some("a:7".to_string()); 3]);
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
    let with_id = Arc::new(AtomicUsize::new(0));
    let sent_id = Arc::clone(&with_id);
    let tls = TlsServer::start(Arc::new(move |request: &Request| {
        if request.method == "GET" {
            seen.fetch_add(1, Ordering::SeqCst);
            if request.header("last-event-id").is_some() {
                sent_id.fetch_add(1, Ordering::SeqCst);
            }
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
    // server 沒給過 event id，重開就不帶 `Last-Event-ID`，空的也不帶。
    assert_eq!(with_id.load(Ordering::SeqCst), 0);
}

/// 呼叫的 `POST` 回應串流沒給過 event id 就斷線：呼叫直接失敗，不為它送 `GET`，呼叫也不重送。
/// 不帶 `Last-Event-ID` 的 `GET` 也算：宿主自己先交一個空的 id 時，送出去的就是那一種。
#[test]
fn post_回應串流沒給過_event_id_就斷_不續傳() {
    for modern in [true, false] {
        // 一個事件都沒有；有一個沒帶 id 的事件。
        for body in ["", "retry: 0\ndata: \n\n"] {
            let inner = handler(FakeMcp::with_tools(modern, &["x"]), Arc::default());
            let gets = Arc::new(AtomicUsize::new(0));
            let calls = Arc::new(AtomicUsize::new(0));
            let (got, called) = (Arc::clone(&gets), Arc::clone(&calls));
            let tls = TlsServer::start(Arc::new(move |request: &Request| {
                if request.method == "GET" {
                    got.fetch_add(1, Ordering::SeqCst);
                    return Response::empty(405);
                }
                let message = serde_json::from_slice::<Value>(&request.body).unwrap_or_default();
                if message["method"] == "tools/call" {
                    called.fetch_add(1, Ordering::SeqCst);
                    return events(body.into(), true);
                }
                inner(request)
            }));
            let bridge = open(&tls);
            // 舊協定連上時另開的那條串流先送一次 `GET`，等它到了再呼叫。
            let on_open = usize::from(!modern);
            let deadline = Instant::now() + Duration::from_secs(20);
            while gets.load(Ordering::SeqCst) < on_open {
                assert!(Instant::now() < deadline, "另開的串流沒有來");
                thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(call(&bridge), Err(CUT_CALL.into()), "{modern} {body:?}");
            assert_eq!(gets.load(Ordering::SeqCst), on_open, "{modern} {body:?}");
            assert_eq!(calls.load(Ordering::SeqCst), 1, "{modern} {body:?}");
        }
    }
}

/// `tools/call` 與續傳的每一段都給 `retry: <retry_ms>`，第 3 次續傳回最後的回應。回相鄰兩次請求之間隔幾秒。
fn resume_gaps(cut: bool, retry_ms: u64) -> Vec<f64> {
    let inner = handler(FakeMcp::with_tools(false, &["x"]), Arc::default());
    let at: Arc<Mutex<Vec<Instant>>> = Arc::default();
    let seen = Arc::clone(&at);
    let call_id: Mutex<Value> = Mutex::new(Value::Null);
    let tls = TlsServer::start(Arc::new(move |request: &Request| {
        let message = serde_json::from_slice::<Value>(&request.body).unwrap_or_default();
        let resume = request.header("last-event-id").is_some();
        if !resume && message["method"] != "tools/call" {
            return inner(request);
        }
        let mut at = seen.lock().expect("鎖");
        at.push(Instant::now());
        if !resume {
            *call_id.lock().expect("鎖") = message["id"].clone();
        } else if at.len() == 4 {
            let result = json!({ "content": [{ "type": "text", "text": "done" }] });
            let id = call_id.lock().expect("鎖").clone();
            let message = json!({ "jsonrpc": "2.0", "id": id, "result": result });
            return events(format!("data: {message}\n\n"), false);
        }
        events(format!("id: a\nretry: {retry_ms}\ndata: \n\n"), cut)
    }));
    let bridge = open(&tls);
    call(&bridge).expect("接得回來");
    let at = at.lock().expect("鎖").clone();
    at.windows(2).map(|w| (w[1] - w[0]).as_secs_f64()).collect()
}

/// 中途斷線不看 `retry:`（這裡給 3 秒）：第一次立刻接，之後隔 1 秒。
#[test]
fn 續傳的間隔_中途斷線() {
    let gaps = resume_gaps(true, 3000);
    assert!(gaps[0] < 0.9, "{gaps:?}");
    assert!(
        gaps[1..].iter().all(|gap| (0.9..2.5).contains(gap)),
        "{gaps:?}"
    );
}

/// 正常收尾先等 `retry:`（這裡給 1.5 秒），第二次起再多等 1 秒。
#[test]
fn 續傳的間隔_正常收尾() {
    let gaps = resume_gaps(false, 1500);
    assert!((1.4..2.3).contains(&gaps[0]), "{gaps:?}");
    assert!(gaps[1..].iter().all(|gap| *gap >= 2.4), "{gaps:?}");
}

/// 沒有請求 id 的 `POST`（client 回 server 的 ping）收到 SSE 回應，斷線後的續傳照同一個上限。
#[test]
fn 沒有請求編號的_post_回應串流_續傳有上限() {
    let fake = FakeMcp {
        sessions: Some(Arc::new(Sessions::default())),
        ..FakeMcp::with_tools(false, &["x"])
    };
    let inner = handler(fake, Arc::default());
    let gets = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&gets);
    let pinged = AtomicBool::new(false);
    let tls = TlsServer::start(Arc::new(move |request: &Request| {
        if request.method == "GET" {
            if request.header("last-event-id").is_some() {
                seen.fetch_add(1, Ordering::SeqCst);
                return events(String::new(), true);
            }
            if pinged.swap(true, Ordering::SeqCst) {
                return Response::empty(405);
            }
            let ping = json!({ "jsonrpc": "2.0", "id": 99, "method": "ping" });
            return events(format!("data: {ping}\n\n"), false);
        }
        let message = serde_json::from_slice::<Value>(&request.body).unwrap_or_default();
        if message["id"] == 99 && message["method"].is_null() {
            return events("id: p\ndata: \n\n".into(), true);
        }
        inner(request)
    }));
    let _bridge = open(&tls);
    let deadline = Instant::now() + Duration::from_secs(20);
    while gets.load(Ordering::SeqCst) < MAX_RESUMES {
        assert!(Instant::now() < deadline, "{}", gets.load(Ordering::SeqCst));
        thread::sleep(Duration::from_millis(50));
    }
    thread::sleep(Duration::from_millis(1500));
    assert_eq!(gets.load(Ordering::SeqCst), MAX_RESUMES);
}
