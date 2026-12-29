//! 呼叫時先重連、確定沒執行的重做一次、失敗是哪一種（[`Failure`]）：經橋對本機的假 HTTP server 與假 stdio server。
//! 「server 執行了幾次」一律數 server 那一側收到的 `tools/call`。

mod common;

use std::io::BufReader;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use common::fake_mcp::{handler, FakeMcp, Sessions};
use common::{client, read_request, Handler, Request, Response};
use nexus_host::mcp::bridge::{Action, Bridge, Command, Failure, Opened, Outcome, Report};
use nexus_host::mcp::config::Server;
use nexus_host::mcp::wait::Wait;
use serde_json::{json, Value};

type Requests = Arc<Mutex<Vec<Request>>>;

/// 同一個埠上停得掉、再起得來的純 HTTP server。停了之後連它被拒。
struct Restartable {
    port: u16,
    handler: Handler,
    running: Option<(Arc<AtomicBool>, thread::JoinHandle<()>)>,
}

impl Restartable {
    fn start(handler: Handler) -> Restartable {
        let listener = TcpListener::bind("127.0.0.1:0").expect("綁埠");
        let mut server = Restartable {
            port: listener.local_addr().expect("位址").port(),
            handler,
            running: None,
        };
        server.serve(listener);
        server
    }

    fn serve(&mut self, listener: TcpListener) {
        let stop = Arc::new(AtomicBool::new(false));
        let (seen, handler) = (Arc::clone(&stop), Arc::clone(&self.handler));
        let accepting = thread::spawn(move || {
            for stream in listener.incoming() {
                if seen.load(Ordering::SeqCst) {
                    return;
                }
                let Ok(stream) = stream else { continue };
                let handler = Arc::clone(&handler);
                thread::spawn(move || {
                    let mut reader = BufReader::new(stream);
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
    }

    fn restart(&mut self) {
        let listener = TcpListener::bind(("127.0.0.1", self.port)).expect("同一個埠再綁一次");
        self.serve(listener);
    }

    /// 埠還有人聽，但排隊的位子滿了：連它不會被拒，也永遠連不上。丟掉回傳值就放開。
    fn black_hole(&self) -> (TcpListener, Vec<TcpStream>) {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .build()
            .expect("runtime");
        let address = SocketAddr::from(([127, 0, 0, 1], self.port));
        let listener = runtime.block_on(async {
            let socket = tokio::net::TcpSocket::new_v4().expect("socket");
            socket.set_reuseaddr(true).expect("reuse");
            socket.bind(address).expect("同一個埠再綁一次");
            socket.listen(0).expect("listen").into_std().expect("std")
        });
        let mut waiting = Vec::new();
        while let Ok(stream) = TcpStream::connect_timeout(&address, Duration::from_millis(200)) {
            waiting.push(stream);
            assert!(waiting.len() < 64, "排隊的位子一直不滿");
        }
        (listener, waiting)
    }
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

    fn open_as(&mut self, open: u64, config: &Value, must_connect: bool) -> Result<Opened, String> {
        self.bridge.send(Command::Open {
            open,
            server: Box::new(Server::parse(config).expect("設定")),
            elicitation: false,
            must_connect,
        });
        match self.wait(|o| matches!(o, Outcome::Opened { open: n, .. } if *n == open)) {
            Outcome::Opened { result, .. } => result,
            _ => unreachable!(),
        }
    }

    fn open(&mut self, open: u64, config: &Value) {
        let opened = self.open_as(open, config, false).expect("綁得到");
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
    rig.open(1, &config(server.port, json!({})));
    server.stop();
    // 先讓連線判斷線：還不知道斷了的話，第一次會帶著舊 session 送過去、收到 404。
    failed(&rig.call(9, (1, 0)), Failure::Unreachable);
    server.handler = after;
    server.restart();
    failed(&rig.call(10, (2, 5000)), Failure::ToolGone);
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

/// 斷線與放棄時開的新對話馬上拿到上次的清單；要真的連上的那一種（測試連線）仍說失敗，server 回來就成功。
#[test]
fn 手上有清單就不等連線_要真的連上的仍說失敗() {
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
        let listed = rig.open_as(2, &config, false).expect("綁得到");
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
        refused(rig.open_as(3, &config, true).map(|opened| opened.warning));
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

/// 重做那一次只拿剩下的執行時限：兩次各自都不超過，加起來超過。
#[test]
fn 兩次送出共用同一個執行時限() {
    let times = AtomicUsize::new(0);
    let (handler, _, _) = fake(&["echo"], move |_| {
        thread::sleep(Duration::from_millis(1000));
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
