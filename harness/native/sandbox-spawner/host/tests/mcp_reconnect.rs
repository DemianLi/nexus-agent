//! 呼叫時先重連、確定沒執行的重做一次、失敗是哪一種（[`Failure`]）：經橋對本機的假 HTTP server 與假 stdio server。
//! 「server 執行了幾次」一律數 server 那一側收到的 `tools/call`。

mod common;

use std::io::BufReader;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

use common::fake_mcp::{handler, stall_initialize, FakeMcp, Sessions};
use common::{client, read_request, Handler, PlainServer, RefusedPort, Request, Response};
use nexus_host::mcp::bridge::{Action, Bridge, Command, Failure, Opened, Outcome, Report};
use nexus_host::mcp::config::Server;
use nexus_host::mcp::wait::Wait;
use serde_json::{json, Value};

type Requests = Arc<Mutex<Vec<Request>>>;

/// 同一個埠上停得掉、再起得來的純 HTTP server。停了之後連它被拒；埠照樣綁著不 listen，平行的測試才配不到它（見 [`RefusedPort`]）。
struct Restartable {
    port: u16,
    held: Option<tokio::net::TcpSocket>,
    handler: Handler,
    running: Option<(Arc<AtomicBool>, thread::JoinHandle<()>)>,
    accepted: Arc<Mutex<Vec<Weak<TcpStream>>>>,
}

impl Restartable {
    fn start(handler: Handler) -> Restartable {
        let listener = TcpListener::bind("127.0.0.1:0").expect("綁埠");
        let mut server = Restartable {
            port: listener.local_addr().expect("位址").port(),
            held: None,
            handler,
            running: None,
            accepted: Arc::default(),
        };
        server.serve(listener);
        server
    }

    fn serve(&mut self, listener: TcpListener) {
        let stop = Arc::new(AtomicBool::new(false));
        let (seen, handler) = (Arc::clone(&stop), Arc::clone(&self.handler));
        let accepted = Arc::clone(&self.accepted);
        let accepting = thread::spawn(move || {
            for stream in listener.incoming() {
                if seen.load(Ordering::SeqCst) {
                    return;
                }
                let Ok(stream) = stream else { continue };
                let stream = Arc::new(stream);
                accepted.lock().expect("鎖").push(Arc::downgrade(&stream));
                let handler = Arc::clone(&handler);
                thread::spawn(move || {
                    let mut reader = BufReader::new(&*stream);
                    while let Some(request) = read_request(&mut reader) {
                        let response = handler(&request);
                        // 狀態 0：讀完請求就斷，一個字都不回。
                        if response.status == 0 || response.write(reader.get_mut()).is_err() {
                            return;
                        }
                    }
                });
            }
        });
        self.running = Some((stop, accepting));
    }

    fn stop(&mut self) {
        let (stop, accepting) = self.running.take().expect("在跑");
        stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        accepting.join().expect("停得下來");
        self.held = Some(self.bind());
    }

    /// 行程死掉：不再收新的，已經接起來的也全部斷。
    fn kill(&mut self) {
        self.stop();
        for stream in self.accepted.lock().expect("鎖").drain(..) {
            if let Some(stream) = stream.upgrade() {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
        }
    }

    fn bind(&self) -> tokio::net::TcpSocket {
        let socket = tokio::net::TcpSocket::new_v4().expect("socket");
        socket.set_reuseaddr(true).expect("reuse");
        socket
            .bind(SocketAddr::from(([127, 0, 0, 1], self.port)))
            .expect("同一個埠再綁一次");
        socket
    }

    fn restart(&mut self) {
        let listener = listen(self.held.take().expect("停著"), 128);
        listener.set_nonblocking(false).expect("blocking");
        self.serve(listener);
    }

    /// 埠還有人聽，但排隊的位子滿了：連它不會被拒，也永遠連不上。丟掉回傳值就放開。
    fn black_hole(&self) -> (TcpListener, Vec<TcpStream>) {
        let address = SocketAddr::from(([127, 0, 0, 1], self.port));
        let listener = listen(self.bind(), 0);
        let mut waiting = Vec::new();
        while let Ok(stream) = TcpStream::connect_timeout(&address, Duration::from_millis(200)) {
            waiting.push(stream);
            assert!(waiting.len() < 64, "排隊的位子一直不滿");
        }
        (listener, waiting)
    }
}

fn listen(socket: tokio::net::TcpSocket, backlog: u32) -> TcpListener {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()
        .expect("runtime");
    runtime.block_on(async {
        socket
            .listen(backlog)
            .expect("listen")
            .into_std()
            .expect("std")
    })
}

/// 舊協定、有 session 帳、列得出 `tools` 的假 server；`answer` 先看每一次 `tools/call`，回 `None` 就照常回。
fn fake(
    tools: &[&str],
    answer: impl Fn(&Value) -> Option<Response> + Send + Sync + 'static,
) -> (Handler, Requests, Arc<Sessions>) {
    let (log, sessions): (Requests, Arc<Sessions>) = Default::default();
    let mut fake = FakeMcp::with_tools(false, tools);
    fake.sessions = Some(Arc::clone(&sessions));
    let inner = handler(fake, Arc::clone(&log));
    let handler: Handler = Arc::new(move |request: &Request| {
        let message = body(request);
        let own = (message["method"] == "tools/call")
            .then(|| answer(&message))
            .flatten();
        // 自己回的也要進紀錄；`inner` 會記它收到的。
        let response = inner(request);
        own.unwrap_or(response)
    });
    (handler, log, sessions)
}

fn body(request: &Request) -> Value {
    serde_json::from_slice(&request.body).unwrap_or_default()
}

fn count(log: &Requests, method: &str) -> usize {
    let log = log.lock().expect("鎖");
    log.iter().filter(|r| body(r)["method"] == method).count()
}

/// 退避調到一分鐘：在測試的時間裡連得回來，就只可能是呼叫叫起來的。
fn config(port: u16, extra: Value) -> Value {
    let mut config = json!({
        "serverName": "fake",
        "connection": { "transport": "http", "url": format!("http://127.0.0.1:{port}/mcp") },
        "reconnect": { "initialDelayMs": 60_000, "maxDelayMs": 60_000 },
    });
    for (key, value) in extra.as_object().expect("物件") {
        config[key] = value.clone();
    }
    config
}

type Ended = (Result<String, String>, Report);

struct Rig {
    bridge: Bridge,
    seen: Vec<Outcome>,
}

impl Rig {
    fn start() -> Rig {
        Rig {
            bridge: Bridge::start(client(), Vec::new()).expect("起橋"),
            seen: Vec::new(),
        }
    }

    fn wait(&mut self, want: impl Fn(&Outcome) -> bool) -> Outcome {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            self.seen.extend(self.bridge.take());
            if let Some(at) = self.seen.iter().position(&want) {
                return self.seen.remove(at);
            }
            assert!(Instant::now() < deadline, "等不到，手上有 {:?}", self.seen);
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn open_as(&mut self, open: u64, config: &Value) -> Result<Opened, String> {
        self.bridge.send(Command::Open {
            open,
            server: Box::new(Server::parse(config).expect("設定")),
            elicitation: false,
        });
        match self.wait(|o| matches!(o, Outcome::Opened { open: n, .. } if *n == open)) {
            Outcome::Opened { result, .. } => result,
            _ => unreachable!(),
        }
    }

    fn open(&mut self, open: u64, config: &Value) {
        let opened = self.open_as(open, config).expect("綁得到");
        assert_eq!(opened.warning, None);
    }

    /// 第 `turn` 句，還能等 `ms` 毫秒。
    fn send(&self, id: u64, open: u64, params: Value, (turn, ms): (u64, u64)) {
        self.bridge.send(Command::Request {
            id,
            open,
            method: "tools/call".into(),
            params,
            wait: Some(Wait {
                turn,
                left: Duration::from_millis(ms),
            }),
        });
    }

    fn ended(&mut self, id: u64) -> Ended {
        match self.wait(|o| matches!(o, Outcome::Done { id: n, .. } if *n == id)) {
            Outcome::Done { result, report, .. } => (result, report),
            _ => unreachable!(),
        }
    }

    fn call(&mut self, id: u64, wait: (u64, u64)) -> Ended {
        self.send(id, 1, echo(), wait);
        self.ended(id)
    }

    fn control(&mut self, id: u64, action: Action) -> String {
        self.bridge.send(Command::Control {
            id,
            server: "fake".into(),
            action,
        });
        self.ended(id).0.expect("收下")
    }
}

fn echo() -> Value {
    json!({ "name": "echo", "arguments": {} })
}

fn succeeded(ended: &Ended) {
    assert!(ended.0.is_ok() && ended.1.failure.is_none(), "{ended:?}");
}

fn waited(ended: &Ended) -> Duration {
    ended.1.spent.expect("帶了額度").waited
}

#[track_caller]
fn failed(ended: &Ended, failure: Failure) {
    assert!(ended.0.is_err(), "{ended:?}");
    assert_eq!(ended.1.failure, Some(failure), "{ended:?}");
}

/// server 重啟、忘掉 session：第一次呼叫自己重連、重做，成功；server 只執行一次。
#[test]
fn 重啟後回_404_第一次呼叫直接成功_只執行一次() {
    let (handler, log, sessions) = fake(&["echo"], |_| None);
    let server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({})));
    sessions.forget();
    let ended = rig.call(10, (1, 5000));
    succeeded(&ended);
    // 回 404 的那一次沒有執行；記到兩次請求，只有第二次帶著新的 session。
    assert_eq!(count(&log, "tools/call"), 2);
    assert_eq!(count(&log, "initialize"), 2);
}

/// 一直 404 的 server：重做只有一次，不會繞圈。
#[test]
fn 重做之後又回_404_就算連不上_不再試() {
    let (handler, log, sessions) = fake(&["echo"], |_| None);
    let server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({})));
    let calls = Arc::new(AtomicUsize::new(0));
    // 握手與列工具照收，只有 `tools/call` 一直 404。
    let (inner, seen) = (Arc::clone(&server.handler), Arc::clone(&calls));
    let mut server = server;
    server.stop();
    server.handler = Arc::new(move |request: &Request| {
        if body(request)["method"] == "tools/call" {
            seen.fetch_add(1, Ordering::SeqCst);
            return Response::empty(404);
        }
        inner(request)
    });
    sessions.forget();
    server.restart();
    failed(&rig.call(10, (1, 5000)), Failure::Unreachable);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(count(&log, "tools/call"), 0);
}

/// 連線被拒：等到 server 回來就執行，退避還有一分鐘也不等。
#[test]
fn 連線被拒_server_在期限內回來_那次呼叫成功_只執行一次() {
    let (handler, log, _) = fake(&["echo"], |_| None);
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({})));
    server.stop();
    rig.send(10, 1, echo(), (1, 8000));
    thread::sleep(Duration::from_millis(1500));
    server.restart();
    let ended = rig.ended(10);
    succeeded(&ended);
    assert!(waited(&ended) >= Duration::from_millis(1000), "{ended:?}");
    assert_eq!(count(&log, "tools/call"), 1);
}

#[test]
fn server_一直壞著_同一句只等一次_新的一句重新等_之後連上照常執行() {
    let (handler, log, _) = fake(&["echo"], |_| None);
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({})));
    server.stop();
    let timed = |rig: &mut Rig, id, turn| {
        let started = Instant::now();
        let ended = rig.call(id, (turn, 1500));
        failed(&ended, Failure::Unreachable);
        assert_eq!(ended.1.spent.expect("帶了額度").left, Duration::ZERO);
        assert!(!waited(&ended).is_zero());
        started.elapsed()
    };
    let first = timed(&mut rig, 10, 1);
    assert!(
        (1400..2500).contains(&(first.as_millis() as u64)),
        "{first:?}"
    );
    let again = timed(&mut rig, 11, 1);
    assert!(
        again < Duration::from_millis(500),
        "同一句不再等：{again:?}"
    );
    let next = timed(&mut rig, 12, 2);
    assert!(
        (1400..2500).contains(&(next.as_millis() as u64)),
        "{next:?}"
    );
    assert_eq!(count(&log, "tools/call"), 0);

    server.restart();
    rig.control(20, Action::Reconnect);
    let connected = |rig: &mut Rig| {
        (21..200).any(|id| {
            thread::sleep(Duration::from_millis(20));
            rig.control(id, Action::Status).contains("\"connected\"")
        })
    };
    assert!(connected(&mut rig), "連得回來");
    succeeded(&rig.call(300, (2, 0)));
}

/// 兩份綁定（兩條對話）同時叫：等的是同一次重連。
#[test]
fn 兩條對話同時呼叫_只握手一次() {
    let (handler, log, _) = fake(&["echo"], |_| None);
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    let config = config(server.port, json!({}));
    rig.open(1, &config);
    rig.open(2, &config);
    server.stop();
    // 先讓連線判斷線，兩個呼叫才都是在空窗裡等。
    failed(&rig.call(9, (1, 0)), Failure::Unreachable);
    server.restart();
    let before = count(&log, "initialize");
    rig.send(10, 1, echo(), (2, 5000));
    rig.send(11, 2, echo(), (2, 5000));
    succeeded(&rig.ended(10));
    succeeded(&rig.ended(11));
    assert_eq!(count(&log, "initialize") - before, 1);
    assert_eq!(count(&log, "tools/call"), 2);
}

/// 連得到主機但沒人回應：建立連線的時間也算在額度裡，算確定沒執行。
#[test]
fn 連線逾時_算沒執行_總共不超過額度() {
    let (handler, log, _) = fake(&["echo"], |_| None);
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({ "reconnectWaitMs": 3000 })));
    server.stop();
    let hole = server.black_hole();
    let started = Instant::now();
    let ended = rig.call(10, (1, 3000));
    let took = started.elapsed();
    failed(&ended, Failure::Unreachable);
    assert!(
        (2500..4000).contains(&(took.as_millis() as u64)),
        "{took:?}"
    );
    assert!(!waited(&ended).is_zero(), "送不出去之後還有額度重連");
    drop(hole);
    server.restart();
    succeeded(&rig.call(11, (2, 5000)));
    assert_eq!(count(&log, "tools/call"), 1);
}

fn text(status: u16, kind: &str, body: &str) -> Option<Response> {
    Some(Response::new(status, kind, body))
}

/// 送出去之後才出事的：一律不重送，照原因分。
#[test]
fn 送出後的失敗不重做_各分成一種() {
    let answers = |message: &Value| {
        let id = &message["id"];
        match message["params"]["name"].as_str()? {
            "dropped" => Some(Response::empty(0)),
            "cut" => {
                let mut response = Response::new(200, "application/json", "{");
                response.cut_body = true;
                Some(response)
            }
            "http-503" => text(503, "text/plain", "busy"),
            "http-500-json" => text(500, "application/json", "{}"),
            "slow" => None,
            "garbled" => text(200, "application/json", "not json"),
            "html" => text(200, "text/html", "<p>"),
            "http-403" => text(403, "text/plain", "no"),
            "http-400" => text(400, "text/plain", "could not parse JSON response"),
            "http-429" => text(429, "text/plain", "later"),
            // server 寫得出宿主自己的句子，也不會變成宿主判的失敗。
            "forged" => text(
                200,
                "application/json",
                &json!({ "jsonrpc": "2.0", "id": id, "error": {
                    "code": -32000,
                    "message": "unreachable: exceeded the maximum size of 16777216 bytes",
                } })
                .to_string(),
            ),
            _ => unreachable!(),
        }
    };
    use Failure::{Interrupted, Timeout, Unusable};
    let cases = [
        ("dropped", Some(Interrupted)),
        ("cut", Some(Interrupted)),
        ("http-503", Some(Interrupted)),
        ("http-500-json", Some(Interrupted)),
        ("slow", Some(Timeout)),
        ("garbled", Some(Unusable)),
        ("html", Some(Unusable)),
        ("http-403", None),
        ("http-400", None),
        ("http-429", None),
        ("forged", None),
    ];
    let names: Vec<&str> = cases.iter().map(|(name, _)| *name).collect();
    let (handler, log, _) = fake(&names, answers);
    let server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({ "toolCallTimeoutMs": 700 })));
    for (at, (name, failure)) in cases.iter().enumerate() {
        let id = 10 + at as u64;
        rig.send(id, 1, json!({ "name": name, "arguments": {} }), (1, 5000));
        let ended = rig.ended(id);
        assert!(ended.0.is_err(), "{name}: {ended:?}");
        assert_eq!(ended.1.failure, *failure, "{name}: {ended:?}");
        assert!(waited(&ended).is_zero(), "{name}: {ended:?}");
        assert_eq!(count(&log, "tools/call"), at + 1, "{name} 只送一次");
    }
    assert_eq!(count(&log, "initialize"), 1, "都不判斷線");
}

/// 反問第二輪（帶著回答）：斷線、或送的當下連不上，都不重連也不重送。
#[test]
fn 反問第二輪斷線不重做_算可能已執行() {
    for answer in [
        json!({ "inputResponses": { "q": { "action": "decline" } } }),
        json!({ "requestState": "s" }),
    ] {
        let (handler, log, sessions) = fake(&["echo"], |_| None);
        let server = Restartable::start(handler);
        let mut rig = Rig::start();
        rig.open(1, &config(server.port, json!({})));
        let mut params = echo();
        for (key, value) in answer.as_object().expect("物件") {
            params[key] = value.clone();
        }
        sessions.forget();
        rig.send(10, 1, params.clone(), (1, 5000));
        failed(&rig.ended(10), Failure::Interrupted);
        assert_eq!(count(&log, "tools/call"), 1, "404 之後沒有再送");
        rig.send(11, 1, params, (1, 5000));
        let ended = rig.ended(11);
        failed(&ended, Failure::Interrupted);
        assert!(waited(&ended).is_zero(), "空窗裡也不等：{ended:?}");
        assert_eq!(count(&log, "tools/call"), 1);
    }
}

#[test]
fn 等重連時按停止_馬上停_server_回來也不執行() {
    let (handler, log, _) = fake(&["echo"], |_| None);
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({})));
    server.stop();
    rig.send(10, 1, echo(), (1, 8000));
    thread::sleep(Duration::from_millis(300));
    let started = Instant::now();
    rig.bridge.send(Command::Cancel { id: 10 });
    let ended = rig.ended(10);
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(ended.0, Err("cancelled".into()));
    assert_eq!(ended.1.failure, None);
    server.restart();
    thread::sleep(Duration::from_millis(1500));
    assert_eq!(count(&log, "initialize"), 2, "背景照樣連回來");
    assert_eq!(count(&log, "tools/call"), 0);
}

#[test]
fn 等重連時被停用_馬上回停用() {
    let (handler, _, _) = fake(&["echo"], |_| None);
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({})));
    server.stop();
    rig.send(10, 1, echo(), (1, 8000));
    thread::sleep(Duration::from_millis(300));
    let started = Instant::now();
    rig.control(20, Action::Disable);
    failed(&rig.ended(10), Failure::Disabled);
    assert!(started.elapsed() < Duration::from_secs(1));
    failed(&rig.call(11, (2, 8000)), Failure::Disabled);
}

#[test]
fn 重連後工具已經不在_不送() {
    let (before, _, _) = fake(&["echo"], |_| None);
    let (after, log, _) = fake(&["other"], |_| None);
    let mut server = Restartable::start(before);
    let mut rig = Rig::start();
    let mut config = config(server.port, json!({}));
    config["connection"]["headers"] = json!({ "X-Token": "tok-secret-1" });
    config["connection"]["credentialHeaders"] = json!({ "X-Token": "" });
    rig.open(1, &config);
    server.stop();
    // 先讓連線判斷線：還不知道斷了的話，第一次會帶著舊 session 送過去、收到 404。
    failed(&rig.call(9, (1, 0)), Failure::Unreachable);
    server.handler = after;
    server.restart();
    failed(&rig.call(10, (2, 5000)), Failure::ToolGone);
    // 不在清單上的名字是呼叫端給的，照樣遮。
    rig.send(11, 1, json!({ "name": "get-tok-secret-1" }), (2, 5000));
    let ended = rig.ended(11);
    failed(&ended, Failure::ToolGone);
    let text = ended.0.expect_err("失敗");
    assert!(text.contains("get-[redacted]"), "{text}");
    assert_eq!(count(&log, "initialize"), 1);
    assert_eq!(count(&log, "tools/call"), 0);
}

/// 重連的時間不算進執行時限：兩段各自都不超過，加起來超過。
#[test]
fn 重連與執行加起來超過執行時限_仍然成功() {
    let (handler, _, _) = fake(&["echo"], |_| {
        thread::sleep(Duration::from_millis(1000));
        None
    });
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(
        1,
        &config(server.port, json!({ "toolCallTimeoutMs": 1500 })),
    );
    server.stop();
    rig.send(10, 1, echo(), (1, 8000));
    thread::sleep(Duration::from_millis(1500));
    server.restart();
    let started = Instant::now();
    succeeded(&rig.ended(10));
    assert!(
        started.elapsed() >= Duration::from_millis(900),
        "真的執行了那麼久"
    );
}

/// 斷線與放棄時開的新對話馬上拿到上次的清單；試連仍說失敗，server 回來就成功。
#[test]
fn 手上有清單就不等連線_試連仍說失敗() {
    for fail_on_startup_error in [false, true] {
        let (handler, _, _) = fake(&["echo"], |_| None);
        let mut server = Restartable::start(handler);
        let mut rig = Rig::start();
        let config = config(
            server.port,
            json!({ "failOnStartupError": fail_on_startup_error }),
        );
        rig.open(1, &config);
        server.stop();
        failed(&rig.call(10, (1, 0)), Failure::Unreachable);

        let started = Instant::now();
        let listed = rig.open_as(2, &config).expect("綁得到");
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!((listed.warning, listed.hidden), (None, false));
        assert!(listed.tools.contains("echo"), "{}", listed.tools);

        let refused = |outcome: Result<Option<String>, String>| {
            let why = match outcome {
                Ok(warning) if !fail_on_startup_error => warning.expect("帶原因"),
                Err(why) if fail_on_startup_error => why,
                other => panic!("{other:?}"),
            };
            assert!(why.contains("Failed to connect"), "{why}");
        };
        let probe = |rig: &mut Rig, id| {
            rig.bridge.send(Command::Probe {
                id,
                server: Box::new(Server::parse(&config).expect("設定")),
                elicitation: false,
            });
            rig.ended(id).0.map(|text| {
                let value: Value = serde_json::from_str(&text).expect("JSON");
                value["warning"].as_str().map(str::to_string)
            })
        };
        refused(probe(&mut rig, 20));
        server.restart();
        assert_eq!(probe(&mut rig, 21), Ok(None));
    }
}

/// 起得慢的 stdio server：每次呼叫都等不到，但起的是同一個行程，沒有被收掉重來，最後連得上。
#[test]
fn 起得慢的_stdio_server_幾次呼叫只起一個行程_最後連得上() {
    const SLOW_SERVER: &str = r#"
[ -e "$STARTS" ] && slow=1
echo $$ >> "$STARTS"
[ -n "$slow" ] && sleep 4
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"server/discover"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Method not found"}}\n' "$id";;
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"fake","version":"0"}}}\n' "$id";;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object"}},{"name":"die","inputSchema":{"type":"object"}}]}}\n' "$id";;
    *'"name":"die"'*) exit 1;;
    *'"method":"tools/call"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"ok"}],"isError":false}}\n' "$id";;
  esac
done
"#;
    let starts = format!(
        "{}/nexus-host-slow-{}.starts",
        std::env::temp_dir().display(),
        std::process::id()
    );
    let _ = std::fs::remove_file(&starts);
    let started = || {
        let text = std::fs::read_to_string(&starts).unwrap_or_default();
        text.lines().count()
    };
    let config = json!({
        "serverName": "fake",
        "connection": {
            "transport": "stdio",
            "command": "/bin/sh",
            "args": ["-c", SLOW_SERVER],
            "env": { "PATH": "/usr/bin:/bin", "STARTS": starts },
            "credentialEnv": [],
        },
        "reconnect": { "initialDelayMs": 60_000, "maxDelayMs": 60_000 },
    });
    let mut rig = Rig::start();
    rig.open(1, &config);
    rig.open(2, &config);
    rig.send(9, 1, json!({ "name": "die", "arguments": {} }), (1, 5000));
    failed(&rig.ended(9), Failure::Interrupted);
    assert_eq!(started(), 1, "執行到一半死掉的不重做");
    for (id, open) in [(10, 1), (11, 2), (12, 1)] {
        rig.send(id, open, echo(), (id, 700));
        failed(&rig.ended(id), Failure::Unreachable);
    }
    rig.send(20, 1, echo(), (20, 10_000));
    rig.send(21, 2, echo(), (20, 10_000));
    succeeded(&rig.ended(20));
    succeeded(&rig.ended(21));
    assert_eq!(started(), 2, "斷線之後只起過一個行程");
    let _ = std::fs::remove_file(&starts);
}

/// 監督者停了、定時再試還要一分鐘：呼叫叫得起來。
#[test]
fn 放棄之後_呼叫不等定時就重連() {
    let (handler, log, _) = fake(&["echo"], |_| None);
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    let reconnect = json!({ "initialDelayMs": 20, "maxDelayMs": 60_000, "maxAttempts": 1 });
    rig.open(1, &config(server.port, json!({ "reconnect": reconnect })));
    server.stop();
    failed(&rig.call(10, (1, 500)), Failure::Unreachable);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !rig.control(20, Action::Status).contains("gave-up") {
        assert!(Instant::now() < deadline, "沒有放棄");
        thread::sleep(Duration::from_millis(50));
    }
    server.restart();
    succeeded(&rig.call(11, (2, 5000)));
    assert_eq!(count(&log, "tools/call"), 1);
}

/// 重做那一次只拿剩下的執行時限：兩次各自都不超過，加起來超過（送一次另有一秒給建立連線）。
#[test]
fn 兩次送出共用同一個執行時限() {
    let times = AtomicUsize::new(0);
    let (handler, _, _) = fake(&["echo"], move |_| {
        thread::sleep(Duration::from_millis(1500));
        (times.fetch_add(1, Ordering::SeqCst) == 0)
            .then(|| Response::new(404, "text/plain", "session gone"))
    });
    let server = Restartable::start(handler);
    let mut rig = Rig::start();
    let limit = json!({ "toolCallTimeoutMs": 1600 });
    rig.open(1, &config(server.port, limit));
    failed(&rig.call(10, (1, 8000)), Failure::Timeout);
}

/// 沒開重連的，連不上一次不判斷線：判了就沒有人會再連，server 回來也用不到。
#[test]
fn 沒開重連_連不上算沒執行也不等_server_回來照常執行() {
    let (handler, log, _) = fake(&["echo"], |_| None);
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    let off = json!({ "reconnect": { "enabled": false } });
    rig.open(1, &config(server.port, off));
    server.stop();
    let ended = rig.call(10, (1, 5000));
    failed(&ended, Failure::Unreachable);
    assert!(waited(&ended).is_zero(), "{ended:?}");
    server.restart();
    succeeded(&rig.call(11, (2, 5000)));
    assert_eq!(count(&log, "tools/call"), 1);
}

/// 帶著的 `tools/call` 參數，用來分辨是哪一次呼叫。
fn numbered(n: u64) -> Value {
    json!({ "name": "echo", "arguments": { "n": n } })
}

/// `inner` 真的執行（沒回 404）的 `tools/call`，照 `arguments.n` 記。
fn executions(inner: Handler) -> (Handler, Arc<Mutex<Vec<u64>>>) {
    let executed: Arc<Mutex<Vec<u64>>> = Arc::default();
    let seen = Arc::clone(&executed);
    let handler: Handler = Arc::new(move |request: &Request| {
        let response = inner(request);
        let message = body(request);
        if message["method"] == "tools/call" && response.status == 200 {
            let n = message["params"]["arguments"]["n"].as_u64();
            seen.lock().expect("鎖").push(n.expect("帶了編號"));
        }
        response
    });
    (handler, executed)
}

/// 成功的 `tools/call` 回應，不看 session。
fn done(message: &Value) -> Response {
    let result = json!({ "content": [{ "type": "text", "text": "done" }], "isError": false });
    let reply = json!({ "jsonrpc": "2.0", "id": message["id"], "result": result });
    Response::new(200, "application/json", reply.to_string())
}

fn redirect(status: u16, to: &str) -> Response {
    let mut response = Response::empty(status);
    response.headers.push(("Location".into(), to.into()));
    response
}

fn is_call(request: &Request) -> bool {
    body(request)["method"] == "tools/call"
}

/// 第一站收下請求、轉走，轉去的地方連不上：第一站可能已經執行，不重送。
#[test]
fn 轉址之後連不上_算可能已執行_不重送() {
    let refused = RefusedPort::hold();
    for status in [301, 302, 303, 307, 308] {
        let to = format!("http://127.0.0.1:{}/next", refused.port);
        let (handler, log, _) = fake(&["echo"], move |_| Some(redirect(status, &to)));
        let server = Restartable::start(handler);
        let mut rig = Rig::start();
        rig.open(1, &config(server.port, json!({})));
        let ended = rig.call(10, (1, 5000));
        failed(&ended, Failure::Interrupted);
        assert!(waited(&ended).is_zero(), "{status}: {ended:?}");
        assert_eq!(count(&log, "tools/call"), 1, "{status}");
    }
}

/// `/mcp` 轉到 `/mcp/` 的 server：連得上、叫得動；重啟後回的 404 也照樣重做。
#[test]
fn 轉到結尾有斜線的網址_連得上_重啟後照樣重做() {
    for status in [307, 308] {
        let (inner, _, sessions) = fake(&["echo"], |_| None);
        let (inner, executed) = executions(inner);
        let server = Restartable::start(Arc::new(move |request: &Request| {
            match request.path.as_str() {
                "/mcp/" => inner(request),
                _ => redirect(status, "/mcp/"),
            }
        }));
        let mut rig = Rig::start();
        rig.open(1, &config(server.port, json!({})));
        rig.send(10, 1, numbered(1), (1, 5000));
        succeeded(&rig.ended(10));
        sessions.forget();
        rig.send(11, 1, numbered(2), (1, 5000));
        succeeded(&rig.ended(11));
        assert_eq!(*executed.lock().expect("鎖"), [1, 2], "{status}");
    }
}

/// 303 是「做完了，去別處看結果」：那一處回 404，不能當成 server 不認得 session。307 之後再 303 也一樣。
#[test]
fn 轉址改成_get_之後的_404_不重送() {
    for hops in [&[303][..], &[307, 303], &[303, 307]] {
        let calls = Arc::new(AtomicUsize::new(0));
        let (inner, _, _) = fake(&["echo"], |_| None);
        let seen = Arc::clone(&calls);
        let server = Restartable::start(Arc::new(move |request: &Request| {
            let hop = match request.path.strip_prefix("/hop/") {
                Some(at) => at.parse::<usize>().expect("第幾站"),
                None if is_call(request) => {
                    seen.fetch_add(1, Ordering::SeqCst);
                    0
                }
                None => return inner(request),
            };
            match hops.get(hop) {
                Some(status) => redirect(*status, &format!("/hop/{}", hop + 1)),
                None => Response::empty(404),
            }
        }));
        let mut rig = Rig::start();
        rig.open(1, &config(server.port, json!({})));
        failed(&rig.call(10, (1, 5000)), Failure::Interrupted);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "{hops:?}");
    }
}

/// 一直轉給自己的：跟到上限就停，不重送。
#[test]
fn 一直轉址_跟到上限就停() {
    let (handler, log, _) = fake(&["echo"], |_| Some(redirect(307, "/mcp")));
    let server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({})));
    failed(&rig.call(10, (1, 5000)), Failure::Interrupted);
    assert_eq!(count(&log, "tools/call"), 11, "第一站加十次轉址");
}

/// 同一代上幾個呼叫一起撞到 404：每個都看自己的回應，全部重做、成功，各執行一次。
#[test]
fn 幾個呼叫同時撞到_404_全部成功_各執行一次() {
    const TOGETHER: u64 = 5;
    let (inner, _, sessions) = fake(&["echo"], |_| None);
    let (handler, executed) = executions(inner);
    let server = Restartable::start(handler);
    let mut rig = Rig::start();
    let config = config(server.port, json!({}));
    for open in 1..=TOGETHER {
        rig.open(open, &config);
    }
    for round in 0..25 {
        // 一半的回合全在同一份綁定上（一條對話的幾個子代理），一半各在自己的（幾條對話）。
        let open = |n: u64| if round % 2 == 0 { 1 } else { n + 1 };
        sessions.forget();
        let ids: Vec<u64> = (0..TOGETHER).map(|n| 1000 + round * 10 + n).collect();
        for (n, id) in ids.iter().enumerate() {
            rig.send(*id, open(n as u64), numbered(*id), (round + 1, 5000));
        }
        for id in &ids {
            let ended = rig.ended(*id);
            assert!(ended.0.is_ok(), "第 {round} 輪：{ended:?}");
        }
        let mut executed = std::mem::take(&mut *executed.lock().expect("鎖"));
        executed.sort_unstable();
        assert_eq!(executed, ids, "第 {round} 輪");
    }
}

/// `running` 收到就開始執行，`release` 之後才照 `answer` 回；其餘的照 session 回。
struct Running {
    server: Restartable,
    rig: Rig,
    sessions: Arc<Sessions>,
    log: Requests,
    release: Arc<AtomicBool>,
}

/// 呼叫 10（`running`）正在 server 上執行，session 這時全忘掉。
fn running(extra: Value, answer: fn(&Value) -> Response) -> Running {
    let release = Arc::new(AtomicBool::new(false));
    let gate = Arc::clone(&release);
    let started = Arc::new(AtomicBool::new(false));
    let seen = Arc::clone(&started);
    let (handler, log, sessions) = fake(&["echo", "running"], move |message| {
        (message["params"]["name"] == "running").then(|| {
            seen.store(true, Ordering::SeqCst);
            while !gate.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(5));
            }
            answer(message)
        })
    });
    let server = Restartable::start(handler);
    let mut rig = Rig::start();
    let config = config(server.port, extra);
    rig.open(1, &config);
    rig.open(2, &config);
    let params = json!({ "name": "running", "arguments": {} });
    rig.send(10, 1, params, (1, 5000));
    while !started.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(5));
    }
    sessions.forget();
    Running {
        server,
        rig,
        sessions,
        log,
        release,
    }
}

fn ran(log: &Requests) -> usize {
    let log = log.lock().expect("鎖");
    let named = |r: &&Request| body(r)["params"]["name"] == "running";
    log.iter().filter(named).count()
}

/// 別的呼叫撞到 404，不代表正在執行的也沒執行：它等自己的回應，拿不到就寫可能已經執行，都不重送。別的呼叫也不必等它。
#[test]
fn 執行中的呼叫_別的撞到_404_各看自己的回應_不重送() {
    for (answer, failure) in [
        (done as fn(&Value) -> Response, None),
        (|_| Response::empty(0), Some(Failure::Interrupted)),
    ] {
        let mut at = running(json!({}), answer);
        let started = Instant::now();
        at.rig.send(11, 2, echo(), (1, 5000));
        succeeded(&at.rig.ended(11));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "重連不等執行中的那一個：{:?}",
            started.elapsed()
        );
        at.release.store(true, Ordering::SeqCst);
        let ended = at.rig.ended(10);
        assert_eq!(ended.1.failure, failure, "{ended:?}");
        assert_eq!(ended.0.is_ok(), failure.is_none(), "{ended:?}");
        assert_eq!(ran(&at.log), 1, "執行中的只送一次");
        assert_eq!(at.sessions.issued(), 2, "只換一次連線");
    }
}

/// 舊的那一代還在等執行中的呼叫：停用時馬上中斷它，丟掉整座橋也不等它。
#[test]
fn 還在等執行中的呼叫時_停用馬上中斷_關掉也不等() {
    let mut at = running(json!({}), done);
    at.rig.send(11, 2, echo(), (1, 5000));
    succeeded(&at.rig.ended(11));
    let started = Instant::now();
    at.rig.control(20, Action::Disable);
    failed(&at.rig.ended(10), Failure::Interrupted);
    assert!(started.elapsed() < Duration::from_secs(1));
    at.release.store(true, Ordering::SeqCst);

    let mut at = running(json!({}), done);
    at.rig.send(11, 2, echo(), (1, 5000));
    succeeded(&at.rig.ended(11));
    let started = Instant::now();
    drop(at.rig);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "{:?}",
        started.elapsed()
    );
    at.release.store(true, Ordering::SeqCst);
    at.server.stop();
}

/// 執行中的一直沒回：到它自己的時限算逾時，不是斷線。
#[test]
fn 還在等執行中的呼叫_到它自己的時限就算逾時() {
    let mut at = running(json!({ "toolCallTimeoutMs": 1500 }), done);
    at.rig.send(11, 2, echo(), (1, 5000));
    succeeded(&at.rig.ended(11));
    failed(&at.rig.ended(10), Failure::Timeout);
    at.release.store(true, Ordering::SeqCst);
}

/// 主機沒回應時先後送的兩個呼叫：前一個先逾時、判了斷線，後一個照樣等到自己的連線逾時，兩個都算沒執行。
#[test]
fn 先後兩個呼叫都連線逾時_都算沒執行() {
    let (handler, log, _) = fake(&["echo"], |_| None);
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(1, &config(server.port, json!({ "reconnectWaitMs": 3000 })));
    server.stop();
    let hole = server.black_hole();
    rig.send(10, 1, echo(), (1, 3000));
    thread::sleep(Duration::from_millis(300));
    rig.send(11, 1, echo(), (1, 3000));
    failed(&rig.ended(10), Failure::Unreachable);
    failed(&rig.ended(11), Failure::Unreachable);
    assert_eq!(count(&log, "tools/call"), 0);
    drop(hole);
}

/// 工具時限比建立連線的期限短，主機又沒回應：照樣算沒執行，也重連過。
#[test]
fn 工具時限很短_連線逾時照樣算沒執行_也重連() {
    for limit in [3000, 1000, 200] {
        let (handler, log, _) = fake(&["echo"], |_| None);
        let mut server = Restartable::start(handler);
        let mut rig = Rig::start();
        rig.open(
            1,
            &config(server.port, json!({ "toolCallTimeoutMs": limit })),
        );
        server.stop();
        let hole = server.black_hole();
        rig.send(10, 1, echo(), (1, 6000));
        // 第一次送不出去之後才回來：成功就一定是重連過。
        thread::sleep(Duration::from_millis(2500));
        drop(hole);
        server.restart();
        let ended = rig.ended(10);
        succeeded(&ended);
        assert!(!waited(&ended).is_zero(), "{limit}: {ended:?}");
        assert_eq!(count(&log, "tools/call"), 1, "{limit}");
    }
}

/// 建立連線花掉的時間不算執行：兩段各自都不超過時限，加起來超過。
#[test]
fn 建立連線與執行加起來超過執行時限_仍然成功() {
    let (handler, log, _) = fake(&["echo"], |_| {
        thread::sleep(Duration::from_millis(2400));
        None
    });
    let mut server = Restartable::start(handler);
    let mut rig = Rig::start();
    rig.open(
        1,
        &config(server.port, json!({ "toolCallTimeoutMs": 3000 })),
    );
    server.stop();
    let hole = server.black_hole();
    let started = Instant::now();
    rig.send(10, 1, echo(), (1, 8000));
    // 核心重送 SYN 之前就回來：同一次連線在一秒左右連上，不經重連。
    thread::sleep(Duration::from_millis(400));
    drop(hole);
    server.restart();
    let ended = rig.ended(10);
    succeeded(&ended);
    assert!(started.elapsed() > Duration::from_millis(3000));
    assert!(waited(&ended).is_zero(), "沒有重連：{ended:?}");
    assert_eq!(count(&log, "tools/call"), 1);
}

/// server 要求登入、權限不夠：照它的回答，不算斷線。
#[test]
fn 要求登入與權限不夠_照原文_不重送() {
    for status in [401, 403] {
        let (handler, log, _) = fake(&["echo"], move |_| {
            let mut response = Response::empty(status);
            let challenge = "Bearer scope=\"files:read\"";
            response
                .headers
                .push(("WWW-Authenticate".into(), challenge.into()));
            Some(response)
        });
        let server = Restartable::start(handler);
        let mut rig = Rig::start();
        rig.open(1, &config(server.port, json!({})));
        let ended = rig.call(10, (1, 5000));
        assert!(ended.0.is_err(), "{ended:?}");
        assert_eq!(ended.1.failure, None, "{status}: {ended:?}");
        assert_eq!(count(&log, "tools/call"), 1, "{status}");
    }
}

/// 包住 `inner`，數收到幾次 `initialize`（不回的那幾次也算）。
fn arrivals(inner: Handler) -> (Handler, Arc<AtomicUsize>) {
    let seen = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&seen);
    let handler: Handler = Arc::new(move |request: &Request| {
        if body(request)["method"] == "initialize" {
            counter.fetch_add(1, Ordering::SeqCst);
        }
        inner(request)
    });
    (handler, seen)
}

/// 第一次 `open` 等到取用的上限，沒有工具；寫了 `failOnStartupError` 的回錯，沒寫的帶原因。
fn opens_without_tools(rig: &mut Rig, open: u64, config: &Value, fail_on_startup_error: bool) {
    let why = match rig.open_as(open, config) {
        Ok(opened) => {
            assert!(!fail_on_startup_error);
            assert!(!opened.tools.contains("echo"), "{}", opened.tools);
            opened.warning.expect("帶原因")
        }
        Err(why) => {
            assert!(fail_on_startup_error);
            why
        }
    };
    assert!(why.contains("still connecting"), "{why}");
}

/// 等到橋回報的狀態裡有 `want` 這一段 JSON。
fn until_status(rig: &mut Rig, want: &str) {
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut id = 1_000;
    loop {
        let report = rig.control(id, Action::Status);
        if report.contains(want) {
            return;
        }
        assert!(Instant::now() < deadline, "等不到 {want}：{report}");
        thread::sleep(Duration::from_millis(5));
        id += 1;
    }
}

/// server 行程沒重起、卡住的那個 `initialize` 永遠不回、只回新的請求：到期之後的下一次 `open` 一回來就有工具，不必按重連。
/// 沒寫 `failOnStartupError` 的到期就自己重送，不等下一次 `open`。
#[test]
fn 舊的_initialize_永遠不回_下一次_open_就有工具_不必重連() {
    for fail_on_startup_error in [false, true] {
        let stuck = Arc::new(AtomicBool::new(true));
        let (inner, _, _) = fake(&["echo"], |_| None);
        let (handler, seen) = arrivals(stall_initialize(inner, Arc::clone(&stuck), false));
        let server = PlainServer::start(handler);
        let mut rig = Rig::start();
        let config = config(
            server.port,
            json!({
                "failOnStartupError": fail_on_startup_error,
                "connectTimeoutMs": 6_000,
                "reconnect": { "initialDelayMs": 20, "maxDelayMs": 40 },
            }),
        );
        opens_without_tools(&mut rig, 1, &config, fail_on_startup_error);
        assert_eq!(seen.load(Ordering::SeqCst), 1, "還在等第一個");
        stuck.store(false, Ordering::SeqCst);
        let (status, sent) = if fail_on_startup_error {
            (r#""gave-up""#, 1)
        } else {
            (r#""connected""#, 2)
        };
        until_status(&mut rig, status);
        assert_eq!(seen.load(Ordering::SeqCst), sent);
        let opened = rig.open_as(2, &config).expect("綁得到");
        assert_eq!(opened.warning, None);
        assert!(opened.tools.contains("echo"), "{}", opened.tools);
        assert_eq!(seen.load(Ordering::SeqCst), 2, "工具來自重送的那一次");
    }
}

/// 握手卡住時 server 行程重起：下一次 `open` 就有工具，不必按重連。
#[test]
fn 握手卡住時_server_行程重起_下一次_open_就有工具_不必重連() {
    for fail_on_startup_error in [false, true] {
        let stuck = Arc::new(AtomicBool::new(true));
        let (inner, _, _) = fake(&["echo"], |_| None);
        let (handler, seen) = arrivals(stall_initialize(inner, Arc::clone(&stuck), false));
        let mut server = Restartable::start(handler);
        let mut rig = Rig::start();
        let config = config(
            server.port,
            json!({ "failOnStartupError": fail_on_startup_error }),
        );
        opens_without_tools(&mut rig, 1, &config, fail_on_startup_error);
        server.kill();
        // 橋還沒看到斷線時開的，等的是舊的那一次，拿到的是它的失敗。沒放棄的那一種在等第一次重試。
        until_status(
            &mut rig,
            if fail_on_startup_error {
                r#""gave-up""#
            } else {
                r#""attempt":1"#
            },
        );
        stuck.store(false, Ordering::SeqCst);
        server.restart();
        let opened = rig.open_as(2, &config).expect("綁得到");
        assert_eq!(opened.warning, None);
        assert!(opened.tools.contains("echo"), "{}", opened.tools);
        assert_eq!(seen.load(Ordering::SeqCst), 2);
    }
}

/// 握手要 65 秒的 server：`connectTimeoutMs` 調長就連得上。等的時候再開對話、再試連都不打斷它，`initialize` 只送一次。
#[test]
fn 握手要_65_秒的_server_期限調長就連得上_只送一次_initialize() {
    let (inner, _, _) = fake(&["echo"], |_| None);
    let slow: Handler = Arc::new(move |request: &Request| {
        if body(request)["method"] == "initialize" {
            thread::sleep(Duration::from_secs(65));
        }
        inner(request)
    });
    let (handler, seen) = arrivals(slow);
    let server = PlainServer::start(handler);
    let mut rig = Rig::start();
    let config = config(server.port, json!({ "connectTimeoutMs": 90_000 }));
    let started = Instant::now();
    opens_without_tools(&mut rig, 1, &config, false);
    rig.bridge.send(Command::Probe {
        id: 10,
        server: Box::new(Server::parse(&config).expect("設定")),
        elicitation: false,
    });
    assert!(rig.ended(10).0.expect("回").contains("still connecting"));
    opens_without_tools(&mut rig, 2, &config, false);
    let mut id = 11;
    while !rig.control(id, Action::Status).contains("\"connected\"") {
        assert!(started.elapsed() < Duration::from_secs(85), "連不上");
        thread::sleep(Duration::from_millis(200));
        id += 1;
    }
    assert!(started.elapsed() >= Duration::from_secs(65));
    let opened = rig.open_as(3, &config).expect("綁得到");
    assert_eq!(opened.warning, None);
    assert!(opened.tools.contains("echo"), "{}", opened.tools);
    assert_eq!(seen.load(Ordering::SeqCst), 1);
}
