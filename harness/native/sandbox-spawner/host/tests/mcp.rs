//! `nexus_host::mcp::config`：一台 HTTP server 的設定解析，與錯誤訊息裡的秘密遮蔽；
//! `nexus_host::mcp::pool`：一份設定共用一份連線，一代怎麼連換成記憶體裡的假 [`Connector`](nexus_host::mcp::pool::Connector)；
//! `nexus_host::mcp::connection`：對本機 HTTPS 假 server（新、舊兩種協定）連一代，與經池的冒煙測試。

mod common;

use std::time::Duration;

use nexus_host::mcp::config::{scrub, Server};
use serde_json::json;

#[test]
fn 設定_預設與拒絕() {
    let s = Server::parse(&json!({
        "serverName": "ok_1-x",
        "connection": { "transport": "http", "url": "http://mcp.nexus.test/x" },
        "livenessTimeoutMs": 10,
    }))
    .expect("最少的設定");
    assert_eq!(s.tool_call_timeout, Duration::from_secs(60));
    assert_eq!(s.connect_timeout, Duration::from_secs(30));
    assert_eq!(s.max_instruction_bytes, 32_768);
    assert!(!s.fail_on_startup_error);
    assert!(s.elicitation);
    assert_eq!(s.label(), "mcp-client(ok_1-x)");

    let base =
        json!({ "serverName": "a", "connection": { "transport": "http", "url": "https://h/" } });
    let reject = |patch: serde_json::Value, expect: &str| {
        let mut config = base.clone();
        for (k, v) in patch.as_object().expect("物件") {
            config[k] = v.clone();
        }
        let err = Server::parse(&config).expect_err("要拒絕");
        assert!(err.contains(expect), "{err} 不含 {expect}");
    };
    reject(json!({ "serverName": "bad name" }), "serverName");
    reject(json!({ "serverName": "x".repeat(33) }), "serverName");
    reject(json!({ "approval": {} }), "不認得的欄位 approval");
    reject(
        json!({ "connection": { "transport": "stdio", "command": "x" } }),
        "connection.command",
    );
    reject(
        json!({ "connection": { "transport": "http", "url": "ftp://h/" } }),
        "connection.url",
    );
    reject(
        json!({ "connection": { "transport": "http", "url": "https://h/", "headers": { "A": { "credential": "c" } } } }),
        "要是 TS 代入之後的字串",
    );
    reject(
        json!({ "connection": { "transport": "http", "url": "https://h/", "headers": { "A": "line\nbreak-secret" } } }),
        "connection.headers.A",
    );
    reject(json!({ "toolCallTimeoutMs": 0 }), "toolCallTimeoutMs");
    reject(json!({ "elicitation": "yes" }), "elicitation");
    reject(json!({ "reconnect": { "maxAttempts": 0 } }), "maxAttempts");
    reject(json!({ "livenessTimeoutMs": -1 }), "livenessTimeoutMs");
    reject(json!({ "toolCallTimeoutMs": 1.5 }), "toolCallTimeoutMs");
    reject(json!({ "connectTimeoutMs": 0 }), "connectTimeoutMs");
    // stdio 不用這一格，型別照樣核。
    let mut stdio = base.clone();
    stdio["connection"] =
        json!({ "transport": "stdio", "command": "/bin/true", "env": {}, "credentialEnv": [] });
    Server::parse(&stdio).expect("stdio 的設定");
    stdio["connectTimeoutMs"] = json!(0);
    let err = Server::parse(&stdio).expect_err("stdio 也拒絕");
    assert!(err.contains("connectTimeoutMs"), "{err}");
    reject(
        json!({ "connectTimeoutMs": 2_147_483_648_u64 }),
        "connectTimeoutMs",
    );

    // 整數欄位的上限同 zod：`int()` 只收安全整數，`livenessTimeoutMs` 另有 2^31−1。
    let safe = (1_u64 << 53) - 1;
    for field in ["toolCallTimeoutMs", "maxInstructionBytes"] {
        reject(json!({ field: safe + 1 }), field);
        let mut config = base.clone();
        config[field] = json!(safe);
        Server::parse(&config).unwrap_or_else(|e| panic!("{field} 收 2^53−1：{e}"));
    }
    reject(
        json!({ "livenessTimeoutMs": 2_147_483_648_u64 }),
        "livenessTimeoutMs",
    );
    // 等重連的額度：預設 10 秒，建立連線取一半、最少 1 秒。
    assert_eq!(s.reconnect_wait, Duration::from_secs(10));
    assert_eq!(s.dial_timeout(), Duration::from_secs(5));
    for (wait, dial) in [(500, 1000), (3000, 1500), (60_000_u64, 30_000)] {
        let mut config = base.clone();
        config["reconnectWaitMs"] = json!(wait);
        let s = Server::parse(&config).expect("收");
        assert_eq!(s.reconnect_wait, Duration::from_millis(wait));
        assert_eq!(s.dial_timeout(), Duration::from_millis(dial));
    }
    // 工具時限比較短就照它取一半；等回應的期限把建立連線那一段加上去，只有 HTTP 有。
    for (limit, dial) in [(200, 1000), (3000, 1500), (60_000_u64, 5000)] {
        let mut config = base.clone();
        config["toolCallTimeoutMs"] = json!(limit);
        let s = Server::parse(&config).expect("收");
        assert_eq!(s.dial_timeout(), Duration::from_millis(dial));
        let left = Duration::from_millis(100);
        assert_eq!(s.reply_timeout(left), Duration::from_millis(100 + dial));
        config["connection"] =
            json!({ "transport": "stdio", "command": "/bin/true", "env": {}, "credentialEnv": [] });
        let s = Server::parse(&config).expect("收");
        assert_eq!(s.reply_timeout(left), left);
    }
    for wait in [json!(0), json!(1.5), json!(2_147_483_648_u64)] {
        reject(json!({ "reconnectWaitMs": wait }), "reconnectWaitMs");
    }
    let mut config = base.clone();
    config["livenessTimeoutMs"] = json!(2_147_483_647);
    Server::parse(&config).expect("livenessTimeoutMs 收 2^31−1");

    let err = Server::parse(&json!({
        "serverName": "a",
        "connection": { "transport": "http", "url": "https://h/", "headers": { "A": "line\nbreak-secret" } },
    }))
    .expect_err("要拒絕");
    assert!(!err.contains("break-secret"), "錯誤不帶 header 值：{err}");
}

#[test]
fn 池的鍵_預設值與數字寫法不分() {
    let key = |config: serde_json::Value| Server::parse(&config).expect("設定").pool_key(true);
    let minimal = key(json!({
        "serverName": "a",
        "connection": { "transport": "http", "url": "https://h/" },
    }));
    let explicit = key(json!({
        "elicitation": true,
        "reconnect": { "maxAttempts": 10.0, "initialDelayMs": 500.0, "enabled": true, "maxDelayMs": 30000 },
        "maxInstructionBytes": 32768.0,
        "failOnStartupError": false,
        "livenessTimeoutMs": 15000.0,
        "toolCallTimeoutMs": 60000.0,
        "connectTimeoutMs": 30000.0,
        "reconnectWaitMs": 10000.0,
        "connection": { "url": "https://h/", "transport": "http" },
        "serverName": "a",
    }));
    assert_eq!(
        minimal, explicit,
        "省略跟寫出預設值、500 跟 500.0、鍵的順序，都是同一份"
    );
    let partial = key(json!({
        "serverName": "a",
        "connection": { "transport": "http", "url": "https://h/" },
        "reconnect": { "initialDelayMs": 500 },
    }));
    assert_eq!(minimal, partial, "reconnect 只寫一部分，其餘照預設");

    let base =
        json!({ "serverName": "a", "connection": { "transport": "http", "url": "https://h/" } });
    for (field, value) in [
        ("toolCallTimeoutMs", json!(60001)),
        ("connectTimeoutMs", json!(30001)),
        ("reconnectWaitMs", json!(10001)),
        ("livenessTimeoutMs", json!(15001)),
        ("maxInstructionBytes", json!(1)),
        ("failOnStartupError", json!(true)),
        ("elicitation", json!(false)),
        ("reconnect", json!({ "maxAttempts": 3 })),
    ] {
        let mut config = base.clone();
        config[field] = value;
        assert_ne!(minimal, key(config), "{field} 不同就是另一份");
    }
    let mut with_headers = base.clone();
    with_headers["connection"]["headers"] = json!({});
    assert_ne!(
        minimal,
        key(with_headers),
        "headers 寫了空物件跟沒寫不同，同 zod 的 optional"
    );
    assert_ne!(
        Server::parse(&base).expect("設定").pool_key(false),
        minimal,
        "elicitation 旗標不同就是另一份"
    );
}

#[test]
fn 遮蔽先換長的() {
    let secrets = vec!["ab".to_string(), "abcd".to_string(), String::new()];
    assert_eq!(scrub("x abcd y ab", &secrets), "x [redacted] y [redacted]");
}

#[test]
fn 帶帳密的網址拒絕_訊息不帶帳密() {
    for (url, secrets) in [
        ("https://alice:pw-9f2@h/x", &["alice", "pw-9f2"][..]),
        ("https://bob-31@h/x", &["bob-31"][..]),
        ("https://:pw-42@h/x", &["pw-42"][..]),
        (
            "https://al%69ce:p%77-9f2@h/x",
            &["al%69ce", "alice", "p%77-9f2", "pw-9f2"][..],
        ),
    ] {
        let err = Server::parse(&json!({
            "serverName": "a",
            "connection": { "transport": "http", "url": url },
        }))
        .expect_err(url);
        assert_eq!(err, "connection.url 不能帶帳號或密碼");
        for secret in secrets {
            assert!(!err.contains(secret), "{err}");
        }
    }
}

#[test]
fn debug_不印秘密() {
    let s = Server::parse(&json!({
        "serverName": "a",
        "connection": {
            "transport": "http",
            "url": "https://h/x?k=q-77",
            "headers": { "Authorization": "Bearer hdr-88" },
            "credentialHeaders": { "Authorization": "" },
        },
    }))
    .expect("設定");
    let shown = format!("{s:?}");
    for secret in ["q-77", "hdr-88"] {
        assert!(!shown.contains(secret), "{shown}");
    }
    assert!(shown.contains("authorization"), "{shown}");
    assert!(shown.contains("connect_timeout: 30s"), "{shown}");
}

mod pool {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use super::*;
    use nexus_host::mcp::failure::{ConnectError, Reason};
    use nexus_host::mcp::pool::{
        Acquired, Connector, Generation, Log, Pool, Retry, Shared, Status, FIRST_CONNECT_WAIT,
    };
    use nexus_host::mcp::supervisor::{State, GENERATION_CLOSE_TIMEOUT};
    use tokio::sync::Notify;

    /// `'static` 的一個工具清單：`&["a"][..]` 是對暫存陣列取切片，不會被提升成 `'static`。
    const ONE_TOOL: &[&str] = &["a"];

    /// 假連線每一次嘗試怎麼結束。
    enum Step {
        Up(&'static [&'static str]),
        /// 等 `Notify` 叫了才連上。
        UpAfter(Arc<Notify>, &'static [&'static str]),
        Fail(&'static str),
        /// 照指定的原因失敗。
        FailAs(Reason, &'static str),
        /// 失敗之前兩個級別的日誌各寫一行。
        FailLoudly(&'static str),
        /// 像 `FailLoudly`，但錯誤級先多寫一行跟失敗原因無關的（前者）。
        FailLoudlyBeside(&'static str, &'static str),
        /// 等 `Notify` 叫了才失敗。
        FailAfter(Arc<Notify>, &'static str),
        /// 等 `Notify` 叫了才像 `FailLoudly` 那樣失敗。
        FailLoudlyAfter(Arc<Notify>, &'static str),
        /// 失敗，之後 `Notify` 叫了才在錯誤級寫一行 `late`。
        FailThenLog(Arc<Notify>, &'static str),
        /// 錯誤級先寫一行才連上；之後 `Notify` 叫了再寫一行 `late`。
        UpLoudly(Arc<Notify>, &'static str),
        /// 錯誤級先寫一行，再像 `Hang`。
        HangLoudly(&'static str),
        /// 握手卡住，直到被丟下。
        Hang,
        /// 連得上，但 `close` 永遠不回。
        HangOnClose,
    }

    /// 照腳本一步一步回的假連線；腳本用完就一律連上、列出 `a`。
    #[derive(Clone, Default)]
    struct Fake {
        steps: Arc<Mutex<VecDeque<Step>>>,
        /// 每次嘗試收到的 `secrets`。
        attempts: Arc<Mutex<Vec<Vec<String>>>>,
        alive: Arc<Mutex<AliveCount>>,
    }

    /// 一次嘗試到它那一代被丟掉為止算一個。
    struct Alive(Arc<Mutex<AliveCount>>);

    #[derive(Default)]
    struct AliveCount {
        now: usize,
        most: usize,
    }

    impl Alive {
        fn new(count: &Arc<Mutex<AliveCount>>) -> Alive {
            let mut now = count.lock().expect("鎖");
            now.now += 1;
            now.most = now.most.max(now.now);
            Alive(Arc::clone(count))
        }
    }

    impl Drop for Alive {
        fn drop(&mut self) {
            self.0.lock().expect("鎖").now -= 1;
        }
    }

    impl Fake {
        fn new(steps: impl IntoIterator<Item = Step>) -> Fake {
            Fake {
                steps: Arc::new(Mutex::new(steps.into_iter().collect())),
                ..Fake::default()
            }
        }

        fn attempts(&self) -> usize {
            self.attempts.lock().expect("鎖").len()
        }

        fn alive(&self) -> usize {
            self.alive.lock().expect("鎖").now
        }

        fn most_alive(&self) -> usize {
            self.alive.lock().expect("鎖").most
        }
    }

    struct FakeGeneration {
        attempt: usize,
        tools: Vec<String>,
        lost: Arc<Notify>,
        hang_close: bool,
        _alive: Alive,
    }

    fn log_late(gate: Arc<Notify>, log: &Log) {
        let log = log.clone();
        tokio::spawn(async move {
            gate.notified().await;
            (log.error)("late");
        });
    }

    impl Connector for Fake {
        type Generation = FakeGeneration;

        async fn connect(
            &self,
            _: &Server,
            secrets: &[String],
            log: &Log,
        ) -> Result<FakeGeneration, ConnectError> {
            let attempt = {
                let mut attempts = self.attempts.lock().expect("鎖");
                attempts.push(secrets.to_vec());
                attempts.len()
            };
            let alive = Alive::new(&self.alive);
            let step = self.steps.lock().expect("鎖").pop_front();
            let mut hang_close = false;
            let tools = match step.unwrap_or(Step::Up(&["a"])) {
                Step::Up(tools) => tools,
                Step::HangOnClose => {
                    hang_close = true;
                    ONE_TOOL
                }
                Step::UpAfter(gate, tools) => {
                    gate.notified().await;
                    tools
                }
                Step::Fail(error) => return Err(ConnectError::new(Reason::Other, error)),
                Step::FailAs(reason, error) => return Err(ConnectError::new(reason, error)),
                Step::FailLoudly(error) => {
                    (log.info)(error);
                    (log.error)(error);
                    return Err(ConnectError::new(Reason::Other, error));
                }
                Step::FailLoudlyBeside(beside, error) => {
                    (log.error)(beside);
                    (log.info)(error);
                    (log.error)(error);
                    return Err(ConnectError::new(Reason::Other, error));
                }
                Step::FailAfter(gate, error) => {
                    gate.notified().await;
                    return Err(ConnectError::new(Reason::Other, error));
                }
                Step::FailLoudlyAfter(gate, error) => {
                    gate.notified().await;
                    (log.info)(error);
                    (log.error)(error);
                    return Err(ConnectError::new(Reason::Other, error));
                }
                Step::FailThenLog(gate, error) => {
                    log_late(gate, log);
                    return Err(ConnectError::new(Reason::Other, error));
                }
                Step::UpLoudly(gate, error) => {
                    (log.error)(error);
                    log_late(gate, log);
                    ONE_TOOL
                }
                Step::HangLoudly(error) => {
                    (log.error)(error);
                    std::future::pending().await
                }
                Step::Hang => std::future::pending().await,
            };
            Ok(FakeGeneration {
                attempt,
                tools: tools.iter().map(|t| t.to_string()).collect(),
                lost: Arc::default(),
                hang_close,
                _alive: alive,
            })
        }
    }

    impl Generation for FakeGeneration {
        type Peer = usize;
        type Listed = Vec<String>;

        fn peer(&self) -> usize {
            self.attempt
        }

        fn listed(&self) -> Vec<String> {
            self.tools.clone()
        }

        fn lost_signal(&self) -> Arc<Notify> {
            Arc::clone(&self.lost)
        }

        async fn down(&self) {
            self.lost.notified().await;
        }

        async fn close(self) {
            if self.hang_close {
                std::future::pending::<()>().await;
            }
            // 收線要花時間：下一代搶在收完之前起，就會被 `most_alive` 看到。
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    fn logs() -> (Log, Arc<Mutex<Vec<String>>>) {
        let lines: Arc<Mutex<Vec<String>>> = Arc::default();
        let (a, b) = (Arc::clone(&lines), Arc::clone(&lines));
        let log = Log {
            info: Arc::new(move |m: &str| a.lock().expect("鎖").push(m.to_string())),
            error: Arc::new(move |m: &str| b.lock().expect("鎖").push(format!("ERROR {m}"))),
        };
        (log, lines)
    }

    fn pool(fake: &Fake) -> (Pool<Fake>, Arc<Mutex<Vec<String>>>) {
        let (log, lines) = logs();
        (Pool::new(fake.clone(), Vec::new(), log, None), lines)
    }

    fn server(extra: serde_json::Value) -> Server {
        let mut config = json!({
            "serverName": "fake",
            "connection": {
                "transport": "http",
                "url": "https://mcp.nexus.test/mcp",
                "headers": { "Authorization": "Bearer s3cret-token" },
                "credentialHeaders": { "Authorization": "Bearer " },
            },
        });
        for (k, v) in extra.as_object().expect("物件") {
            config[k] = v.clone();
        }
        Server::parse(&config).expect("設定")
    }

    type Pending = tokio::task::JoinHandle<Result<Acquired<FakeGeneration>, String>>;

    fn spawn_acquire(pool: &Arc<Pool<Fake>>, s: &Server) -> Pending {
        let (pool, s) = (Arc::clone(pool), s.clone());
        tokio::spawn(async move { pool.acquire(&s, true).await })
    }

    /// 起第一個取用，等它的第一次連線開始，再起三個同一份設定的取用，回這四個（建立者在第一個）。
    /// 呼叫端的假連線要讓第一次連線停在半路（`UpAfter`／`FailAfter` 的 gate，或 `Hang`）；這裡斷言四個都還在等、只連過一次。
    async fn four_waiting_on_first_connect(
        pool: &Arc<Pool<Fake>>,
        fake: &Fake,
        s: &Server,
    ) -> Vec<Pending> {
        let mut all = vec![spawn_acquire(pool, s)];
        until("第一次連線開始", || fake.attempts() == 1).await;
        all.extend((0..3).map(|_| spawn_acquire(pool, s)));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            all.iter().all(|h| !h.is_finished()),
            "第一次連線還沒落定，取用都該等著"
        );
        assert_eq!(fake.attempts(), 1, "連線還在半路，後到的不該再連");
        all
    }

    async fn until(what: &str, mut done: impl FnMut() -> bool) {
        for _ in 0..400 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("等不到：{what}");
    }

    /// 一份的 `close` 永遠不回：監督者的 5 秒是它自己的上限，池外層的上限要先到，並記是哪一份。
    /// 沒有外層上限時這條要等滿監督者的 5 秒才回，超過下面的 2 秒。
    #[tokio::test]
    async fn 關池_某一份收不完_外層逾時放手並記是哪一份() {
        let fake = Fake::new([Step::HangOnClose]);
        let (pool, lines) = pool(&fake);
        let s = server(json!({}));
        pool.acquire(&s, false).await.expect("取得到");
        let started = std::time::Instant::now();
        pool.close_within(Duration::from_millis(100)).await;
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "外層上限沒有生效：{:?}",
            started.elapsed()
        );
        let lines = lines.lock().expect("鎖");
        let error = lines
            .iter()
            .find(|l| l.starts_with("ERROR MCP 連線池關閉時有 1 份沒在 100ms 內收完"))
            .unwrap_or_else(|| panic!("沒有記沒收完的那一份：{lines:?}"));
        assert!(error.contains(&s.label()), "{error}");
    }

    /// 兩份收不完、一份正常：並行收所以耗時約一個上限（依序收會是兩個）；訊息只數收不完的、只帶它們的 label。
    #[tokio::test]
    async fn 關池_三份連線_兩份收不完_並行收且只記收不完的() {
        let fake = Fake::new([Step::HangOnClose, Step::HangOnClose, Step::Up(&["a"])]);
        let (pool, lines) = pool(&fake);
        let servers: Vec<Server> = ["stuck1", "stuck2", "fine"]
            .iter()
            .map(|name| server(json!({ "serverName": name })))
            .collect();
        for s in &servers {
            pool.acquire(s, false).await.expect("取得到");
        }
        let limit = Duration::from_millis(500);
        let started = std::time::Instant::now();
        pool.close_within(limit).await;
        let took = started.elapsed();
        assert!(took >= limit, "沒收完的兩份應該等滿上限：{took:?}");
        assert!(
            took < limit * 2,
            "收線不是並行的（依序至少兩個上限）：{took:?}"
        );
        let lines = lines.lock().expect("鎖");
        let error = lines
            .iter()
            .find(|l| l.starts_with("ERROR MCP 連線池關閉時有 2 份沒在 500ms 內收完"))
            .unwrap_or_else(|| panic!("沒有記「2 份」：{lines:?}"));
        assert!(error.contains(&servers[0].label()), "{error}");
        assert!(error.contains(&servers[1].label()), "{error}");
        assert!(
            !error.contains(&servers[2].label()),
            "正常收完的也被記了：{error}"
        );
    }

    /// 判卡死只對當下那一代有效：對已經換掉的一代呼叫 `stalled` 不記日誌、不動新的一代；對當下這一代呼叫才記一句並換代。
    #[tokio::test]
    async fn 判卡死_已換掉的一代不理_當下這一代才收掉重連() {
        let fake = Fake::default();
        let (pool, lines) = pool(&fake);
        let s = server(json!({ "reconnect": { "initialDelayMs": 5 } }));
        let shared = pool.acquire(&s, false).await.expect("取得到").shared;
        let stalls = || {
            let lines = lines.lock().expect("鎖");
            lines
                .iter()
                .filter(|l| l.ends_with("server stopped responding; restarting it"))
                .count()
        };
        let old = shared.current().expect("第一代");
        old.lost();
        until("第二代連上", || {
            shared.current().is_some_and(|now| now.peer == 2)
        })
        .await;

        shared.stalled(&old);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(stalls(), 0, "換掉的一代不該記卡死");
        assert_eq!(fake.attempts(), 2, "新的一代不該被收掉");

        let now = shared.current().expect("第二代");
        shared.stalled(&now);
        assert_eq!(stalls(), 1, "當下這一代要記一句");
        until("第三代連上", || {
            shared.current().is_some_and(|now| now.peer == 3)
        })
        .await;
    }

    #[tokio::test]
    async fn 同一份設定共用一條_旗標不同就分開() {
        let fake = Fake::default();
        let (log, _) = logs();
        let pool = Pool::new(fake.clone(), vec!["proxy-pw".into()], log, None);
        let s = server(json!({}));
        let (one, two) = tokio::join!(pool.acquire(&s, true), pool.acquire(&s, true));
        let (one, two) = (one.expect("取得到"), two.expect("取得到"));
        assert!(Arc::ptr_eq(&one.shared, &two.shared));
        assert!(one.error.is_none() && two.error.is_none());
        assert_eq!(fake.attempts(), 1, "同時取用只連一次");
        assert_eq!(
            fake.attempts.lock().expect("鎖")[0][..2],
            ["proxy-pw", "Bearer s3cret-token"],
            "池的秘密加上這份設定的"
        );
        let three = pool.acquire(&s, false).await.expect("取得到");
        assert!(!Arc::ptr_eq(&one.shared, &three.shared));
        assert_eq!(fake.attempts(), 2);
        assert_eq!(*one.shared.listed().expect("有清單"), ["a"]);
        // 同一份設定、鍵的順序不同，還是同一份連線。
        let reordered: serde_json::Value = serde_json::from_str(
            r#"{"connection":{"credentialHeaders":{"Authorization":"Bearer "},"headers":{"Authorization":"Bearer s3cret-token"},"url":"https://mcp.nexus.test/mcp","transport":"http"},"serverName":"fake"}"#,
        )
        .expect("JSON");
        let reordered = Server::parse(&reordered).expect("設定");
        let four = pool.acquire(&reordered, true).await.expect("取得到");
        assert!(Arc::ptr_eq(&one.shared, &four.shared));
        assert_eq!(fake.attempts(), 2);
        pool.close().await;
        assert!(pool
            .acquire(&s, true)
            .await
            .is_err_and(|e| e == "MCP 連線池已經關了"));
    }

    /// 後到的取用在第一次連線已經開始、卡在半路時進來：確認它們真的在等、不另連，放行之後都拿到同一份。
    /// `同一份設定共用一條_旗標不同就分開` 的兩個取用在同一次 poll 裡進來，那時連線還沒開始跑，也看不到後到的那個停著。
    #[tokio::test]
    async fn 第一次連線還沒落定時並行取用_只連一次_都拿到同一份() {
        let gate = Arc::new(Notify::new());
        let fake = Fake::new([Step::UpAfter(Arc::clone(&gate), ONE_TOOL)]);
        let (pool, _) = pool(&fake);
        let pool = Arc::new(pool);
        let s = server(json!({}));
        let waiting = four_waiting_on_first_connect(&pool, &fake, &s).await;
        gate.notify_one();
        let mut got = Vec::new();
        for handle in waiting {
            got.push(handle.await.expect("任務").expect("取得到"));
        }
        for one in &got {
            assert!(Arc::ptr_eq(&one.shared, &got[0].shared), "要是同一份");
            assert!(one.error.is_none(), "{:?}", one.error);
        }
        assert_eq!(fake.attempts(), 1);
        pool.close().await;
    }

    /// 第一次連線失敗：等著它的每一個取用拿到同一句錯，只連過那一次。寫了 `failOnStartupError` 都回錯；沒寫都照樣回、錯放在 `error`。
    #[tokio::test]
    async fn 第一次連線失敗_並行的等待者都拿到同一個錯() {
        for fail_on_startup in [true, false] {
            let gate = Arc::new(Notify::new());
            let fake = Fake::new([Step::FailAfter(Arc::clone(&gate), "refused")]);
            let (pool, _) = pool(&fake);
            let pool = Arc::new(pool);
            let s = server(json!({
                "failOnStartupError": fail_on_startup,
                "reconnect": { "enabled": false },
            }));
            let waiting = four_waiting_on_first_connect(&pool, &fake, &s).await;
            gate.notify_one();
            for handle in waiting {
                let got = handle.await.expect("任務");
                let error = match got {
                    Err(error) if fail_on_startup => error,
                    Ok(acquired) if !fail_on_startup => acquired.error.expect("要帶錯"),
                    Err(error) => panic!("沒寫 failOnStartupError 要照樣回：{error}"),
                    Ok(_) => panic!("寫了 failOnStartupError 要回錯"),
                };
                assert_eq!(error, "refused", "failOnStartupError={fail_on_startup}");
            }
            assert_eq!(fake.attempts(), 1, "failOnStartupError={fail_on_startup}");
            pool.close().await;
        }
    }

    /// 第一次連線還在半路就關池：等著的取用都回來，`error` 帶 `disposed before the first connection settled`；關池之後的取用回錯、不再連。
    #[tokio::test]
    async fn 第一次連線還沒落定就關池_等著的取用都回來_之後不再建() {
        let fake = Fake::new([Step::Hang]);
        let (pool, _) = pool(&fake);
        let pool = Arc::new(pool);
        let s = server(json!({}));
        let waiting = four_waiting_on_first_connect(&pool, &fake, &s).await;
        tokio::time::timeout(Duration::from_secs(2), pool.close())
            .await
            .expect("關池不等卡住的握手");
        for handle in waiting {
            let got = tokio::time::timeout(Duration::from_secs(2), handle)
                .await
                .expect("關池之後等著的取用要回來")
                .expect("任務")
                .expect("沒寫 failOnStartupError 照樣回");
            assert_eq!(
                got.error.as_deref(),
                Some("mcp-client(fake): disposed before the first connection settled")
            );
        }
        assert!(pool
            .acquire(&s, true)
            .await
            .is_err_and(|e| e == "MCP 連線池已經關了"));
        assert_eq!(fake.attempts(), 1);
    }

    #[tokio::test]
    async fn 掉線之後重連_空窗裡清單照留() {
        let gate = Arc::new(Notify::new());
        let fake = Fake::new([Step::Up(&["a"]), Step::UpAfter(Arc::clone(&gate), &["b"])]);
        let (pool, lines) = pool(&fake);
        let s = server(json!({ "reconnect": { "initialDelayMs": 20, "maxDelayMs": 40 } }));
        let got = pool.acquire(&s, true).await.expect("取得到");
        let live = got.shared.current().expect("連著");
        assert_eq!((live.generation, live.peer), (1, 1));
        live.lost();
        until("第二次嘗試開始", || fake.attempts() == 2).await;
        assert!(got.shared.current().is_none(), "空窗裡沒有活著的一代");
        assert_eq!(*got.shared.listed().expect("空窗裡清單照留"), ["a"]);
        gate.notify_one();
        until("第二代連上", || {
            got.shared.state() == State::Up { generation: 2 }
        })
        .await;
        assert_eq!(got.shared.current().expect("連著").generation, 2);
        assert_eq!(*got.shared.listed().expect("有清單"), ["b"]);
        let lines = lines.lock().expect("鎖").clone();
        assert!(
            lines.contains(
                &"mcp-client(fake): connection lost; reconnecting in 20ms (attempt 1/10)"
                    .to_string()
            ),
            "{lines:?}"
        );
        pool.close().await;
    }

    #[tokio::test]
    async fn 第一次就失敗而且要求失敗就回錯_池裡不留() {
        let fake = Fake::new([Step::Fail("refused"), Step::Fail("refused again")]);
        let (pool, _) = pool(&fake);
        let s = server(json!({ "failOnStartupError": true }));
        let err = pool.acquire(&s, true).await.err().expect("要失敗");
        assert_eq!(err, "refused");
        let again = pool
            .acquire(&s, true)
            .await
            .err()
            .expect("再取用重新連一次");
        assert_eq!(again, "refused again");
        assert_eq!(fake.attempts(), 2);
        pool.close().await;
    }

    /// 日誌裡「連線失敗」那一行，與帶尾段的錯誤那一行，各有幾行。
    fn refusals(lines: &Mutex<Vec<String>>) -> [usize; 2] {
        let lines = lines.lock().expect("鎖");
        let count = |mark| {
            let of_level = lines.iter().filter(|line| line.contains(mark));
            of_level.filter(|line| line.contains("refused")).count()
        };
        [count("connection attempt failed: "), count("ERROR ")]
    }

    #[tokio::test]
    async fn 反覆取用連不上而且要求失敗的_同一個原因隔一段時間才再記_換了原因就照記() {
        let loud = Step::FailLoudly;
        let fake = Fake::new([
            loud("refused"),
            // 這次真的寫出去的是別的行：`refused` 的時刻不能跟著往後推。
            Step::FailLoudlyBeside("connection lost", "refused"),
            loud("not refused"),
            loud("not refused"),
            loud("refused"),
            loud("refused"),
            loud("refused"),
        ]);
        let (pool, lines) = pool(&fake);
        let pool = pool.repeating_logs_after(Duration::from_secs(1));
        let s = server(json!({ "failOnStartupError": true }));
        for (step, wait, expected) in [
            ("第一次", 0, [1, 1]),
            ("同一個原因", 600, [0, 0]),
            ("換了原因", 0, [1, 1]),
            ("換了的那個原因", 0, [0, 0]),
            ("又換回來，剛才記過", 0, [0, 0]),
            ("離第一次過了間隔，離上一次還沒", 600, [1, 1]),
            ("重新記過之後", 0, [0, 0]),
        ] {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            assert!(pool.acquire(&s, true).await.is_err(), "{step}");
            assert_eq!(refusals(&lines), expected, "{step}");
            lines.lock().expect("鎖").clear();
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn 取用先到期那一份後來才失敗的_同一個原因也只記一次_沒要求失敗的照舊每次記() {
        for (required, expected) in [(true, 1), (false, 3)] {
            let gate = Arc::new(Notify::new());
            let slow = || Step::FailLoudlyAfter(Arc::clone(&gate), "refused");
            let fake = Fake::new([slow(), slow(), slow()]);
            let (log, lines) = logs();
            let wait = Some(Duration::from_millis(20));
            let pool = Pool::new(fake.clone(), Vec::new(), log, wait);
            let s = server(json!({
                "failOnStartupError": required,
                "reconnect": { "initialDelayMs": 5, "maxDelayMs": 600_000, "maxAttempts": 2 },
            }));
            for round in 1..=3 {
                let error = match pool.acquire(&s, true).await {
                    Ok(acquired) => acquired.error,
                    Err(error) => Some(error),
                };
                if round == 1 {
                    let error = error.expect("取用先到期");
                    assert!(error.contains("still connecting"), "{error}");
                }
                until("起了這一次", || fake.attempts() == round).await;
                gate.notify_one();
                until("這一次失敗了", || {
                    let lines = lines.lock().expect("鎖");
                    lines.iter().filter(|line| *line == "refused").count() == round
                })
                .await;
                if required {
                    until("放棄了", || {
                        pool.connections()[0].status() == Status::GaveUp
                    })
                    .await;
                }
            }
            assert_eq!(
                refusals(&lines),
                [expected; 2],
                "要求失敗：{required}，{lines:?}"
            );
            pool.close().await;
        }
    }

    #[tokio::test]
    async fn 放棄後的再試不寫日誌也不算記過_過了間隔的取用照記() {
        let interval = Duration::from_millis(500);
        let loud = (0..20).map(|_| Step::FailLoudly("refused"));
        let fake = Fake::new([Step::Up(&["a"])].into_iter().chain(loud));
        let (pool, lines) = pool(&fake);
        let pool = pool.repeating_logs_after(interval);
        let s = server(quick(json!({ "failOnStartupError": true })));
        let errors = || {
            let lines = lines.lock().expect("鎖");
            lines.iter().filter(|line| *line == "ERROR refused").count()
        };
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        let _in_use = held.hold();
        held.current().expect("連著").lost();
        until("放棄", || held.status() == Status::GaveUp).await;
        let (logged, attempts, gave_up) = (errors(), fake.attempts(), std::time::Instant::now());
        assert!(logged >= 1, "放棄之前記過");
        until("放棄之後再試了一次", || {
            fake.attempts() == attempts + 1
        })
        .await;
        // 再試最快隔一秒，所以這次失敗時，放棄之前記的已經過期。
        assert!(gave_up.elapsed() > interval);
        assert_eq!(errors(), logged, "再試不寫");
        assert!(pool.acquire(&s, true).await.is_err());
        assert_eq!(errors(), logged + 1, "取用照記");
        pool.close().await;
    }

    #[tokio::test]
    async fn 第一次失敗沒寫進日誌的不算記過_同一個原因之後寫了才算() {
        let loud = || Step::FailLoudly("refused");
        let fake = Fake::new([Step::Fail("refused"), loud(), loud()]);
        let (pool, lines) = pool(&fake);
        let s = server(json!({ "failOnStartupError": true }));
        // 第一次只寫了「連線失敗」那一行，帶尾段的那一行不能跟著算記過。
        for expected in [[1, 0], [1, 1], [1, 1]] {
            assert!(pool.acquire(&s, true).await.is_err());
            assert_eq!(refusals(&lines), expected, "{lines:?}");
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn 反覆取用連不上而且要求失敗的_連上之後再斷_同一個原因照記() {
        let loud = Step::FailLoudly;
        let fake = Fake::new([loud("refused"), Step::Up(&["a"]), loud("refused")]);
        let (pool, lines) = pool(&fake);
        let s = server(json!({
            "failOnStartupError": true,
            "reconnect": { "initialDelayMs": 5, "maxDelayMs": 5 },
        }));
        assert!(pool.acquire(&s, true).await.is_err());
        lines.lock().expect("鎖").clear();
        let got = pool.acquire(&s, true).await.expect("連上了");
        got.shared.current().expect("活著").lost();
        until("斷線之後又連上", || fake.attempts() == 4).await;
        let lines = lines.lock().expect("鎖").clone();
        assert!(lines.contains(&"ERROR refused".to_string()), "{lines:?}");
        pool.close().await;
    }

    fn count(lines: &Mutex<Vec<String>>, line: &str) -> usize {
        let lines = lines.lock().expect("鎖");
        lines.iter().filter(|logged| *logged == line).count()
    }

    #[tokio::test]
    async fn 要求失敗的_新原因以舊原因開頭_兩行都照記_帶尾段的在前() {
        let fake = Fake::new([
            Step::FailLoudly("refused"),
            Step::FailLoudly("refused: too"),
        ]);
        let (pool, lines) = pool(&fake);
        let s = server(json!({ "failOnStartupError": true }));
        for why in ["refused", "refused: too"] {
            assert!(pool.acquire(&s, true).await.is_err());
            assert_eq!(
                std::mem::take(&mut *lines.lock().expect("鎖")),
                [
                    why.to_string(),
                    format!("ERROR {why}"),
                    format!("mcp-client(fake): connection attempt failed: {why}"),
                ]
            );
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn 要求失敗的_失敗之後才到的錯誤行_跟那一次一起記或一起省() {
        let gates = [(); 2].map(|()| Arc::new(Notify::new()));
        let [first, second] = gates.clone();
        let fake = Fake::new([
            Step::FailThenLog(first, "refused"),
            Step::FailThenLog(second, "refused"),
            Step::FailLoudly("refused"),
        ]);
        let (pool, lines) = pool(&fake);
        let s = server(json!({ "failOnStartupError": true }));
        for (gate, step) in gates.iter().zip(["照記", "省掉"]) {
            assert!(pool.acquire(&s, true).await.is_err());
            gate.notify_one();
            sleep_ms(50).await;
            assert_eq!(count(&lines, "ERROR late"), 1, "{step}");
        }
        assert!(pool.acquire(&s, true).await.is_err());
        assert_eq!(refusals(&lines), [1, 0], "晚到的那一行也算記過");
        pool.close().await;
    }

    #[tokio::test]
    async fn 要求失敗的_連上的那一次_錯誤行都照記_跟記過的原因相同也一樣() {
        let fail_first = server(json!({ "failOnStartupError": true }));
        let retried = server(quick(json!({ "failOnStartupError": true })));
        for after_giving_up in [false, true] {
            let gate = Arc::new(Notify::new());
            let up = Step::UpLoudly(Arc::clone(&gate), "refused");
            let (pool, lines, _held) = if after_giving_up {
                let (_, pool, lines, held) = given_up(&retried, [up]).await;
                let in_use = held.hold();
                until("再試連上", || held.status() == Status::Connected).await;
                (pool, lines, Some(in_use))
            } else {
                let fake = Fake::new([Step::FailLoudly("refused"), up]);
                let (pool, lines) = pool(&fake);
                assert!(pool.acquire(&fail_first, true).await.is_err());
                lines.lock().expect("鎖").clear();
                pool.acquire(&fail_first, true).await.expect("連上了");
                (Arc::new(pool), lines, None)
            };
            assert_eq!(
                count(&lines, "ERROR refused"),
                1,
                "放棄之後：{after_giving_up}"
            );
            gate.notify_one();
            until("之後的那一行", || count(&lines, "ERROR late") == 1).await;
            pool.close().await;
        }
    }

    #[tokio::test]
    async fn 要求失敗的_嘗試進行中停用_stdio_之後才失敗的照記一次_http_被丟下的不記() {
        let policy = json!({ "initialDelayMs": 5, "maxDelayMs": 600_000, "maxAttempts": 1 });
        let http = server(json!({ "failOnStartupError": true, "reconnect": policy }));
        let mut stdio = http.clone();
        stdio.connection = stdio_server().connection;
        let gate = Arc::new(Notify::new());
        let slow = Step::FailLoudlyAfter(Arc::clone(&gate), "refused");
        for (s, step, expected) in [
            (stdio, slow, [1, 1]),
            (http, Step::HangLoudly("refused"), [0, 1]),
        ] {
            let fake = Fake::new([Step::Up(&["a"]), step, Step::FailLoudly("refused")]);
            let (pool, lines) = pool(&fake);
            let held = pool.acquire(&s, true).await.expect("取得到").shared;
            held.current().expect("連著").lost();
            until("正在重連", || fake.attempts() == 2).await;
            held.disable().expect("停用");
            sleep_ms(50).await;
            gate.notify_one();
            sleep_ms(50).await;
            assert_eq!(count(&lines, "ERROR refused"), expected[0], "停用之後");
            held.enable().expect("啟用");
            until("同一個原因又失敗", || fake.attempts() == 3).await;
            sleep_ms(50).await;
            assert_eq!(count(&lines, "ERROR refused"), expected[1], "啟用之後");
            pool.close().await;
        }
    }

    #[tokio::test]
    async fn 要求失敗的_取用搭上靜默再試不記_下一次自己起的照記() {
        let mut s = server(quick(json!({ "failOnStartupError": true })));
        s.connection = stdio_server().connection;
        let gate = Arc::new(Notify::new());
        let steps = [
            Step::FailLoudlyAfter(Arc::clone(&gate), "still refused"),
            Step::FailLoudly("still refused"),
        ];
        let (fake, pool, lines, held) = given_up(&s, steps).await;
        let _in_use = held.hold();
        lines.lock().expect("鎖").clear();
        until("再試", || fake.attempts() == 4).await;
        let waiting = spawn_acquire(&pool, &s);
        sleep_ms(50).await;
        gate.notify_one();
        assert!(waiting.await.expect("任務").is_err());
        assert_eq!(refusals(&lines), [0, 0], "搭上的那一次");
        assert!(pool.acquire(&s, true).await.is_err());
        assert_eq!(fake.attempts(), 5, "自己起的");
        assert_eq!(refusals(&lines), [1, 1]);
        pool.close().await;
    }

    #[tokio::test]
    async fn 反覆取用連不上而且要求失敗的_池不留著每一份() {
        let fake = Fake::new((0..20).map(|_| Step::Fail("refused")));
        let (log, _) = logs();
        // 池裡每一份都握著一份日誌。
        let held = Arc::clone(&log.error);
        let pool = Pool::new(fake.clone(), Vec::new(), log, None);
        let empty = Arc::strong_count(&held);
        let s = server(json!({ "failOnStartupError": true }));
        for _ in 0..20 {
            assert!(pool.acquire(&s, true).await.is_err());
        }
        assert_eq!(fake.attempts(), 20);
        assert_eq!(Arc::strong_count(&held), empty);
        pool.close().await;
    }

    #[tokio::test]
    async fn 第一次失敗之後自己重連上_之後的取用不帶第一次的錯() {
        let fake = Fake::new([Step::Fail("refused")]);
        let (pool, _) = pool(&fake);
        let s = server(json!({ "reconnect": { "initialDelayMs": 5 } }));
        let first = pool.acquire(&s, true).await.expect("沒要求失敗就照樣回");
        assert_eq!(first.error.as_deref(), Some("refused"));
        until("自己重連上", || {
            first.shared.status() == Status::Connected
        })
        .await;
        let later = pool.acquire(&s, true).await.expect("取得到");
        assert!(Arc::ptr_eq(&first.shared, &later.shared));
        assert_eq!(later.error, None, "連著的那一份不該帶第一次的錯");
        assert_eq!(fake.attempts(), 2);
        pool.close().await;
    }

    #[tokio::test]
    async fn 放棄之後下一次取用在同一份上重起() {
        let fake = Fake::new([Step::Fail("refused")]);
        let (pool, lines) = pool(&fake);
        let s = server(json!({ "reconnect": { "enabled": false } }));
        let first = pool.acquire(&s, true).await.expect("沒要求失敗就照樣回");
        assert!(first.error.is_some());
        until("放棄", || first.shared.state() == State::Stopped).await;
        let second = pool.acquire(&s, true).await.expect("重開");
        assert!(
            Arc::ptr_eq(&first.shared, &second.shared),
            "先前取到的那一份要跟著恢復"
        );
        assert!(second.error.is_none(), "重起的監督者連上了");
        assert!(first.shared.current().is_some());
        assert_eq!(fake.attempts(), 2);
        let lines = lines.lock().expect("鎖").clone();
        assert!(
            lines.iter().any(|l| l.contains("reconnect is disabled")),
            "{lines:?}"
        );
        pool.close().await;
    }

    /// 正在重試、還沒放棄時的取用不另起一輪，次數不歸零。
    #[tokio::test]
    async fn 重試中的取用不重起監督者() {
        let fake = Fake::new([Step::Fail("refused"), Step::Fail("refused"), Step::Hang]);
        let (pool, _) = pool(&fake);
        let s = server(json!({ "reconnect": { "initialDelayMs": 5, "maxDelayMs": 10 } }));
        let first = pool.acquire(&s, true).await.expect("取得到");
        until("第三次嘗試", || fake.attempts() == 3).await;
        let again = pool.acquire(&s, true).await.expect("取得到");
        assert!(Arc::ptr_eq(&first.shared, &again.shared));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(fake.attempts(), 3, "取用沒有另起監督者");
        assert_eq!(again.shared.status(), Status::Connecting { attempt: 2 });
        pool.close().await;
    }

    fn quick(extra: serde_json::Value) -> serde_json::Value {
        let mut config =
            json!({ "reconnect": { "initialDelayMs": 5, "maxDelayMs": 10, "maxAttempts": 2 } });
        for (k, v) in extra.as_object().expect("物件") {
            config[k] = v.clone();
        }
        config
    }

    fn stdio_server() -> Server {
        Server::parse(&json!({
            "serverName": "fake",
            "connection": { "transport": "stdio", "command": "/bin/true", "env": {}, "credentialEnv": [] },
        }))
        .expect("設定")
    }

    #[tokio::test]
    async fn 放棄之後手動重連_同一份恢復_預算重新起算() {
        let fail = || Step::Fail("refused");
        // 連上一代；掉線後兩次都失敗就放棄；手動重連的頭兩次再失敗，新的預算撐到第三次。
        let fake = Fake::new([Step::Up(&["a"]), fail(), fail(), fail(), fail()]);
        let (pool, lines) = pool(&fake);
        let s = server(quick(json!({})));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        assert_eq!(held.status(), Status::Connected);
        assert!(!held.hidden());
        held.current().expect("連著").lost();
        until("放棄", || held.status() == Status::GaveUp).await;
        assert_eq!(fake.attempts(), 3);
        assert!(!held.hidden(), "放棄不藏，呼叫時會重連");

        held.reconnect().expect("放棄之後可以重連");
        until("連回來", || held.status() == Status::Connected).await;
        assert!(!held.hidden());
        assert!(held.current().is_some(), "握著的這一份叫得動");
        assert_eq!(fake.attempts(), 6);
        assert_eq!(fake.most_alive(), 1);
        let lines = lines.lock().expect("鎖").clone();
        assert!(
            lines
                .iter()
                .any(|l| l == "mcp-client(fake): reconnected (attempt 2/2)"),
            "{lines:?}"
        );
        pool.close().await;
    }

    /// 監督者被換掉或池在收，都不算停止重連：工具照樣給模型看。
    #[tokio::test]
    async fn 連著時手動重連與關池_工具都不藏() {
        let gate = Arc::new(Notify::new());
        let fake = Fake::new([Step::Up(&["a"]), Step::UpAfter(Arc::clone(&gate), &["a"])]);
        let (pool, _) = pool(&fake);
        let s = server(quick(json!({})));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        held.reconnect().expect("收下");
        until("起下一個", || fake.attempts() == 2).await;
        assert!(!held.hidden(), "重連的空窗不藏");
        gate.notify_one();
        until("連上", || held.status() == Status::Connected).await;
        pool.close().await;
        assert_eq!(fake.alive(), 0);
        assert!(!held.hidden(), "關池不藏");
    }

    /// 連上一代、掉線、兩次重試都失敗而放棄的那一份；之後的嘗試照 `after`。
    async fn given_up(
        s: &Server,
        after: impl IntoIterator<Item = Step>,
    ) -> (
        Fake,
        Arc<Pool<Fake>>,
        Arc<Mutex<Vec<String>>>,
        Arc<Shared<FakeGeneration>>,
    ) {
        let fail = || Step::Fail("refused");
        let fake = Fake::new([Step::Up(&["a"]), fail(), fail()].into_iter().chain(after));
        let (pool, lines) = pool(&fake);
        let held = pool.acquire(s, true).await.expect("取得到").shared;
        assert!(lines.lock().expect("鎖").is_empty(), "第一次就連上不記");
        held.current().expect("連著").lost();
        until("放棄", || held.status() == Status::GaveUp).await;
        assert_eq!(fake.attempts(), 3);
        (fake, Arc::new(pool), lines, held)
    }

    async fn sleep_ms(ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }

    #[tokio::test]
    async fn 放棄之後有綁定握著就再試_連上之前狀態不變也不記日誌() {
        let gate = Arc::new(Notify::new());
        let s = server(quick(json!({})));
        let up = Step::UpAfter(Arc::clone(&gate), &["b"]);
        // 從放棄之前算起：機器再慢，也不會量到比真正的間隔短。
        let since = std::time::Instant::now();
        let (fake, pool, lines, held) = given_up(&s, [Step::FailLoudly("refused"), up]).await;
        let _in_use = held.hold();
        let logged = lines.lock().expect("鎖").len();
        until("第一次再試", || fake.attempts() == 4).await;
        assert!(
            since.elapsed() >= Duration::from_secs(1),
            "`maxDelayMs` 是 10，至少也要隔一秒：{:?}",
            since.elapsed()
        );
        assert_eq!(held.status(), Status::GaveUp);
        until("第二次再試", || fake.attempts() == 5).await;
        assert_eq!(held.status(), Status::GaveUp, "試的期間也是放棄");
        assert!(held.gave_up() && !held.hidden());
        assert_eq!(lines.lock().expect("鎖").len(), logged, "失敗不記");

        gate.notify_one();
        until("連上", || held.status() == Status::Connected).await;
        assert!(!held.hidden());
        assert_eq!(*held.listed().expect("清單"), ["b"]);
        held.current().expect("連著").lost();
        until("掉線後照常重連", || {
            fake.attempts() == 6 && held.status() == Status::Connected
        })
        .await;
        let lines = lines.lock().expect("鎖")[logged..].to_vec();
        assert_eq!(
            lines,
            [
                "mcp-client(fake): reconnected",
                "mcp-client(fake): connection lost; reconnecting in 5ms (attempt 1/2)",
                "mcp-client(fake): reconnected (attempt 1/2)"
            ]
        );
        assert_eq!(fake.most_alive(), 1);
        pool.close().await;
    }

    #[tokio::test]
    async fn 再試的次數不隨綁定數變多_最後一個放掉就不再試() {
        let s = server(quick(json!({})));
        let (fake, pool, _, held) = given_up(&s, (0..20).map(|_| Step::Fail("refused"))).await;
        let mut in_use: Vec<_> = (0..5).map(|_| held.hold()).collect();
        sleep_ms(2500).await;
        let tried = fake.attempts() - 3;
        assert!((1..=2).contains(&tried), "2.5 秒試了 {tried} 次");
        in_use.truncate(1);
        let before = fake.attempts();
        until("還有一個綁定，照試", || fake.attempts() > before).await;
        in_use.clear();
        let released = fake.attempts();
        sleep_ms(1500).await;
        assert_eq!(fake.attempts(), released, "沒有人用就不再連");
        let _again = held.hold();
        until("又有人用，接著試", || fake.attempts() > released).await;
        pool.close().await;
    }

    fn reason(held: &Shared<FakeGeneration>) -> Option<Reason> {
        held.failure().map(|failure| failure.reason)
    }

    #[tokio::test]
    async fn 失敗的原因_最後一次的為準_連上就清掉_停用中不給() {
        let fake = Fake::new([
            Step::FailAs(Reason::Refused, "one"),
            Step::FailAs(Reason::Auth(Some(401)), "two"),
        ]);
        let (pool, _) = pool(&fake);
        let s = server(json!({ "reconnect": { "initialDelayMs": 300 } }));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        assert_eq!(reason(&held), Some(Reason::Refused));
        let first = held.failure().expect("有原因").at;
        until("第二次失敗", || {
            reason(&held) == Some(Reason::Auth(Some(401)))
        })
        .await;
        assert!(held.failure().expect("有原因").at > first, "時間跟著換");
        assert!(matches!(held.status(), Status::Connecting { .. }));
        assert_eq!(held.retry(), None, "還沒放棄就不說會不會再試");
        held.disable().expect("停用");
        assert_eq!(held.failure(), None);
        held.enable().expect("啟用");
        until("連上", || held.status() == Status::Connected).await;
        assert_eq!((held.failure(), held.retry()), (None, None));
        pool.close().await;
    }

    #[tokio::test]
    async fn 連上之後斷線_重試還沒起就有原因_給取用的錯誤文字照舊是空的() {
        let fake = Fake::default();
        let (pool, _) = pool(&fake);
        let s = server(json!({ "reconnect": { "initialDelayMs": 60_000, "maxDelayMs": 60_000 } }));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        held.current().expect("連著").lost();
        until("斷線", || {
            matches!(held.status(), Status::Reconnecting { attempt: 1 })
        })
        .await;
        assert_eq!(reason(&held), Some(Reason::Lost));
        assert_eq!(fake.attempts(), 1);
        assert_eq!(held.last_failure(), None);
        pool.close().await;
    }

    #[tokio::test]
    async fn 管理者按重連與停用而正常收掉的_不算斷線() {
        let gate = Arc::new(Notify::new());
        let up = || Step::UpAfter(Arc::clone(&gate), ONE_TOOL);
        let fake = Fake::new([Step::Up(ONE_TOOL), up(), up()]);
        let (pool, _) = pool(&fake);
        let held = pool
            .acquire(&server(json!({})), true)
            .await
            .expect("取得到")
            .shared;
        held.reconnect().expect("重連");
        until("收掉、重起", || fake.attempts() == 2).await;
        assert_eq!(held.failure(), None);
        gate.notify_one();
        until("連上", || held.status() == Status::Connected).await;
        held.disable().expect("停用");
        until("收掉", || fake.alive() == 0).await;
        held.enable().expect("啟用");
        until("重起", || fake.attempts() == 3).await;
        assert_eq!(held.failure(), None);
        pool.close().await;
    }

    #[tokio::test]
    async fn 收不乾淨的原因是沒關乾淨_不管是斷線還是管理者按的() {
        let lost = async {
            let (pool, _) = pool(&Fake::new([Step::HangOnClose]));
            let held = pool
                .acquire(&server(json!({})), true)
                .await
                .expect("取得到")
                .shared;
            held.current().expect("連著").lost();
            until("斷線", || reason(&held) == Some(Reason::Lost)).await;
            (pool, held)
        };
        let pressed = async {
            let (pool, _) = pool(&Fake::new([Step::HangOnClose]));
            let held = pool
                .acquire(&server(json!({})), true)
                .await
                .expect("取得到")
                .shared;
            held.reconnect().expect("重連");
            (pool, held)
        };
        let (lost, pressed) = tokio::join!(lost, pressed);
        sleep_ms(GENERATION_CLOSE_TIMEOUT.as_millis() as u64 + 500).await;
        for (pool, held) in [lost, pressed] {
            assert_eq!(held.status(), Status::Unclosed);
            assert_eq!(reason(&held), Some(Reason::Unclosed));
            assert_eq!(held.retry(), None);
            pool.close().await;
        }
    }

    /// 三種說法各數一次宿主有沒有再連。
    #[tokio::test]
    async fn 放棄之後會不會再試_說的跟做的一樣() {
        let s = server(quick(json!({})));
        let (fake, pool, _, held) = given_up(&s, (0..20).map(|_| Step::Fail("refused"))).await;
        assert_eq!(held.retry(), Some(Retry::OnDemand));
        sleep_ms(1500).await;
        assert_eq!(fake.attempts(), 3, "沒有人用就不連");

        let in_use = held.hold();
        assert_eq!(held.retry(), Some(Retry::Scheduled));
        until("有人用就再連", || fake.attempts() > 3).await;
        assert_eq!(held.retry(), Some(Retry::Scheduled), "再試的期間也一樣");
        drop(in_use);
        assert_eq!(held.retry(), Some(Retry::OnDemand), "最後一個放掉");
        let released = fake.attempts();
        sleep_ms(1500).await;
        assert!(fake.attempts() <= released + 1, "最多是正在試的那一次");

        let waiting = {
            let held = Arc::clone(&held);
            tokio::spawn(async move { held.reconnected(within(5000)).await.is_some() })
        };
        until("有人在等", || held.retry() == Some(Retry::Scheduled)).await;
        let asked = fake.attempts();
        until("有人在等就再連", || fake.attempts() > asked).await;
        waiting.abort();
        pool.close().await;

        let fake = Fake::default();
        let (pool, _) = self::pool(&fake);
        let s = server(
            json!({ "reconnect": { "enabled": false, "initialDelayMs": 5, "maxDelayMs": 10 } }),
        );
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        let _in_use = held.hold();
        held.current().expect("連著").lost();
        until("停下", || held.status() == Status::GaveUp).await;
        assert_eq!(held.retry(), Some(Retry::Stopped));
        assert_eq!(reason(&held), Some(Reason::Lost));
        sleep_ms(1500).await;
        assert_eq!(fake.attempts(), 1, "沒開重連就不連");
        pool.close().await;
    }

    #[tokio::test]
    async fn 放棄之後原因換了記一行_同一種不再記() {
        let s = server(quick(json!({})));
        let auth = |status| Step::FailAs(Reason::Auth(Some(status)), "denied");
        let (fake, pool, lines, held) = given_up(&s, [auth(401), auth(403), Step::Hang]).await;
        let _in_use = held.hold();
        let logged = lines.lock().expect("鎖").len();
        until("第一次再試失敗了", || fake.attempts() == 5).await;
        until("第二次再試也失敗了", || fake.attempts() == 6).await;
        assert_eq!(
            lines.lock().expect("鎖")[logged..],
            ["mcp-client(fake): connection attempt failed: denied"]
        );
        assert_eq!(held.last_failure().as_deref(), Some("denied"));
        pool.close().await;
    }

    #[tokio::test]
    async fn fail_on_startup_error_第一次就失敗_同一個原因隔一段時間才再記一行() {
        let steps = ["refused", "refused", "refused too", "refused"];
        let fake = Fake::new(steps.map(Step::Fail));
        let (pool, lines) = pool(&fake);
        let pool = pool.repeating_logs_after(Duration::from_secs(1));
        let s = server(json!({ "failOnStartupError": true }));
        for (wait, expected) in [
            (0, vec!["refused"]),
            (0, vec![]),
            (0, vec!["refused too"]),
            (1000, vec!["refused"]),
        ] {
            sleep_ms(wait).await;
            assert!(pool.acquire(&s, true).await.is_err());
            let logged = std::mem::take(&mut *lines.lock().expect("鎖"));
            let expected = expected
                .iter()
                .map(|why| format!("mcp-client(fake): connection attempt failed: {why}"));
            assert_eq!(logged, expected.collect::<Vec<_>>());
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn fail_on_startup_error_同一份留著_記過的不再記_過了間隔照記_原因照樣更新() {
        let interval = Duration::from_secs(2);
        let fails = (0..20).map(|_| Step::Fail("refused"));
        let fake = Fake::new([Step::Up(&["a"])].into_iter().chain(fails));
        let (pool, lines) = pool(&fake);
        let pool = pool.repeating_logs_after(interval);
        // 放棄之後不會自己再試，下面每一次失敗都是取用起的。
        let s = server(json!({
            "failOnStartupError": true,
            "reconnect": { "initialDelayMs": 5, "maxDelayMs": 600_000, "maxAttempts": 1 },
        }));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        held.current().expect("連著").lost();
        until("放棄", || held.status() == Status::GaveUp).await;
        assert_eq!(refusals(&lines), [1, 0], "照退避重試的那一次");
        let failed_at = || held.failure().expect("有原因").at;
        for (wait, expected) in [(5, [1, 0]), (2000, [2, 0]), (5, [2, 0])] {
            let before = failed_at();
            sleep_ms(wait).await;
            assert!(pool.acquire(&s, true).await.is_err());
            assert_eq!(refusals(&lines), expected);
            assert!(failed_at() > before, "沒寫日誌也更新");
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn fail_on_startup_error_放棄之後再試_原因換回記過的不再記() {
        let s = server(quick(json!({ "failOnStartupError": true })));
        let auth = || Step::FailAs(Reason::Auth(Some(401)), "denied");
        let refused = || Step::FailAs(Reason::Refused, "refused");
        let steps = [auth(), refused(), auth(), Step::Hang];
        let (fake, pool, lines, held) = given_up(&s, steps).await;
        let _in_use = held.hold();
        let logged = lines.lock().expect("鎖").len();
        for attempts in 4..=7 {
            until("再試了一次", || fake.attempts() == attempts).await;
        }
        // `refused` 在放棄之前照退避重試時記過。
        assert_eq!(
            lines.lock().expect("鎖")[logged..],
            ["mcp-client(fake): connection attempt failed: denied"]
        );
        pool.close().await;
    }

    #[tokio::test]
    async fn 停用_沒開重連_收不乾淨的不再試() {
        let disabled = async {
            let s = server(quick(json!({})));
            let (fake, pool, _, held) = given_up(&s, []).await;
            let _in_use = held.hold();
            held.disable().expect("停用");
            sleep_ms(1500).await;
            assert_eq!(fake.attempts(), 3, "停用中不試");
            pool.close().await;
        };
        let reconnect_off = async {
            let fake = Fake::default();
            let (pool, _) = pool(&fake);
            let s = server(
                json!({ "reconnect": { "enabled": false, "initialDelayMs": 5, "maxDelayMs": 10 } }),
            );
            let held = pool.acquire(&s, true).await.expect("取得到").shared;
            let _in_use = held.hold();
            held.current().expect("連著").lost();
            until("停下", || {
                held.status() == Status::GaveUp && held.hidden()
            })
            .await;
            sleep_ms(1500).await;
            assert_eq!(fake.attempts(), 1, "沒開重連不試");
            pool.close().await;
        };
        let unclosed = async {
            let fake = Fake::new([Step::HangOnClose]);
            let (pool, _) = pool(&fake);
            let s = server(quick(json!({})));
            let held = pool.acquire(&s, true).await.expect("取得到").shared;
            let _in_use = held.hold();
            held.current().expect("連著").lost();
            sleep_ms(GENERATION_CLOSE_TIMEOUT.as_millis() as u64 + 1500).await;
            assert_eq!(held.status(), Status::Unclosed);
            assert_eq!(fake.attempts(), 1, "收不乾淨的不試");
            assert!(!held.reconnects(), "呼叫時也不重連");
            let started = std::time::Instant::now();
            assert!(held.reconnected(within(8000)).await.is_none());
            assert!(started.elapsed() < Duration::from_secs(1), "不等滿額度");
            pool.close().await;
        };
        tokio::join!(disabled, reconnect_off, unclosed);
    }

    /// 停用時再試的計時還在跑：到期後不試，也不能一直回頭等那個已經到期的計時器。
    /// 看的是執行緒閒不閒得下來：有任務空轉時，單執行緒的執行環境一次都不會停下來等。
    #[test]
    fn 放棄之後停用_計時到期不空轉() {
        let parked = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&parked);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .on_thread_park(move || {
                count.fetch_add(1, Ordering::Relaxed);
            })
            .build()
            .expect("執行環境");
        runtime.block_on(async {
            let s = server(quick(json!({})));
            let (fake, pool, _, held) = given_up(&s, []).await;
            let _in_use = held.hold();
            held.disable().expect("停用");
            sleep_ms(1500).await;
            let expired = parked.load(Ordering::Relaxed);
            sleep_ms(200).await;
            assert!(parked.load(Ordering::Relaxed) > expired, "到期之後一直空轉");
            assert_eq!(fake.attempts(), 3, "停用中不試");
            pool.close().await;
        });
    }

    #[tokio::test]
    async fn 再試的間隔照_max_delay_ms_還沒到就不試() {
        let s = server(
            json!({ "reconnect": { "initialDelayMs": 5, "maxDelayMs": 2500, "maxAttempts": 2 } }),
        );
        let (fake, pool, _, held) = given_up(&s, []).await;
        let _in_use = held.hold();
        sleep_ms(1800).await;
        assert_eq!(fake.attempts(), 3, "還沒到 `maxDelayMs` 就再試了");
        until("到了就試", || fake.attempts() == 4).await;
        pool.close().await;
    }

    /// `enable` 對啟用中的那一份什麼都不改，但會叫醒它的任務。被叫醒不重算，也不提早試。
    #[tokio::test]
    async fn 再試的時間不因別的變動重算() {
        let s = server(quick(json!({})));
        let since = std::time::Instant::now();
        let (fake, pool, _, held) = given_up(&s, []).await;
        let _in_use = held.hold();
        until("一直被叫醒也照時間試", || {
            held.enable().expect("不動");
            fake.attempts() == 4
        })
        .await;
        assert!(
            since.elapsed() >= Duration::from_secs(1),
            "被叫醒就提早試了：{:?}",
            since.elapsed()
        );
        pool.close().await;
    }

    #[tokio::test]
    async fn stdio_正在再試時取用_等那一次_不收掉() {
        let quick_stdio = || {
            let mut s = stdio_server();
            s.reconnect = server(quick(json!({}))).reconnect;
            s
        };
        let up = async {
            let gate = Arc::new(Notify::new());
            let s = quick_stdio();
            let (fake, pool, _, held) =
                given_up(&s, [Step::UpAfter(Arc::clone(&gate), &["a"])]).await;
            let _in_use = held.hold();
            until("再試", || fake.attempts() == 4).await;
            let waiting = spawn_acquire(&pool, &s);
            sleep_ms(100).await;
            assert!(!waiting.is_finished(), "要等那一次落定");
            gate.notify_one();
            let got = waiting.await.expect("任務").expect("取得到");
            assert_eq!(got.error, None);
            assert!(Arc::ptr_eq(&got.shared, &held));
            assert_eq!(held.status(), Status::Connected);
            assert_eq!(fake.attempts(), 4, "用的是正在試的那一次");
            pool.close().await;
        };
        let failed = async {
            let gate = Arc::new(Notify::new());
            let s = quick_stdio();
            let (fake, pool, _, held) =
                given_up(&s, [Step::FailAfter(Arc::clone(&gate), "still down")]).await;
            let _in_use = held.hold();
            until("再試", || fake.attempts() == 4).await;
            let waiting = spawn_acquire(&pool, &s);
            sleep_ms(100).await;
            gate.notify_one();
            let got = waiting.await.expect("任務").expect("照樣回");
            assert_eq!(got.error.as_deref(), Some("still down"));
            sleep_ms(200).await;
            assert_eq!(fake.attempts(), 4, "不另起一輪");
            // 那一次已經落定：這時才來的取用立刻重起，不必等下一次再試。
            let again = tokio::time::timeout(Duration::from_millis(500), pool.acquire(&s, true))
                .await
                .expect("立刻重起")
                .expect("取得到");
            assert_eq!(again.error, None);
            assert_eq!(held.status(), Status::Connected);
            pool.close().await;
        };
        let hung = async {
            let s = quick_stdio();
            let (fake, pool, _, held) = given_up(&s, [Step::Hang]).await;
            let _in_use = held.hold();
            until("再試", || fake.attempts() == 4).await;
            let got = tokio::time::timeout(FIRST_CONNECT_WAIT * 2, pool.acquire(&s, true))
                .await
                .expect("最多等五秒")
                .expect("照樣回");
            assert!(
                got.error
                    .as_deref()
                    .is_some_and(|e| e.contains("still connecting after 5000ms")),
                "{:?}",
                got.error
            );
            assert_eq!(fake.attempts(), 4);
            pool.close().await;
        };
        tokio::join!(up, failed, hung);
    }

    /// 沒有綁定握著，所以之後的嘗試只可能來自取用重起的那一輪。
    #[tokio::test]
    async fn 放棄之後取用重起的那一輪_第一次失敗要不要再試看_fail_on_startup_error() {
        for fail_on_startup_error in [false, true] {
            let s = server(quick(
                json!({ "failOnStartupError": fail_on_startup_error }),
            ));
            let (fake, pool, _, held) = given_up(&s, [Step::Fail("refused")]).await;
            let got = pool.acquire(&s, true).await;
            assert_eq!(got.is_err(), fail_on_startup_error);
            if fail_on_startup_error {
                sleep_ms(200).await;
                assert_eq!(fake.attempts(), 4, "第一次失敗就停");
                assert_eq!(held.status(), Status::GaveUp);
            } else {
                until("照退避連上", || held.status() == Status::Connected).await;
                assert_eq!(fake.attempts(), 5);
            }
            pool.close().await;
        }
    }

    #[tokio::test]
    async fn 正在再試時_http_的取用與手動重連都立刻重起一輪() {
        for manual in [false, true] {
            let s = server(quick(json!({})));
            let (fake, pool, _, held) = given_up(&s, [Step::Hang, Step::Fail("refused")]).await;
            let _in_use = held.hold();
            until("再試", || fake.attempts() == 4).await;
            if manual {
                held.reconnect().expect("重連");
                assert_eq!(held.status(), Status::Connecting { attempt: 0 });
            } else {
                let got = pool.acquire(&s, true).await.expect("照樣回");
                assert_eq!(got.error.as_deref(), Some("refused"));
            }
            until("照退避連上", || held.status() == Status::Connected).await;
            assert_eq!(fake.attempts(), 6, "manual={manual}");
            assert_eq!(fake.most_alive(), 1);
            pool.close().await;
        }
    }

    fn within(ms: u64) -> tokio::time::Instant {
        tokio::time::Instant::now() + Duration::from_millis(ms)
    }

    /// 退避還有一分鐘：有人要連線就立刻試，之後每次隔至少一秒；次數接著算，連上才歸零。同時要的等同一次。
    #[tokio::test]
    async fn 有人要連線就不等退避_每次隔一秒_次數接著算() {
        let fail = || Step::Fail("refused");
        let fake = Fake::new([Step::Up(&["a"]), fail(), fail()]);
        let (pool, lines) = pool(&fake);
        let s = server(
            json!({ "reconnect": { "initialDelayMs": 60_000, "maxDelayMs": 60_000, "maxAttempts": 10 } }),
        );
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        sleep_ms(1100).await;
        held.current().expect("連著").lost();
        assert!(held.current().is_none(), "判了斷線就不再交出去");
        let started = std::time::Instant::now();
        let (first, second) = tokio::join!(
            held.reconnected(within(8000)),
            held.reconnected(within(8000))
        );
        let took = started.elapsed();
        let (first, second) = (first.expect("連回來"), second.expect("連回來"));
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(fake.attempts(), 4, "兩次失敗、一次連上，沒有各連各的");
        assert!(
            (2000..3500).contains(&(took.as_millis() as u64)),
            "第一次立刻、之後各隔一秒：{took:?}"
        );
        let lines = lines.lock().expect("鎖").clone();
        assert!(
            lines
                .iter()
                .any(|l| l == "mcp-client(fake): reconnected (attempt 3/10)"),
            "{lines:?}"
        );
        assert_eq!(held.last_failure(), None, "連上就清掉");
        pool.close().await;
    }

    /// 從沒連上過、退避要等很久：開對話的取用催一次。成功就帶清單回；失敗就回那一次的原因，不等下一次。
    #[tokio::test]
    async fn 從沒連上過_開對話的取用催一次_成敗都馬上回() {
        let fake = Fake::new([
            Step::Fail("old"),
            Step::Fail("still down"),
            Step::Up(&["a"]),
        ]);
        let (pool, _) = pool(&fake);
        let s = server(slow_backoff());
        assert_eq!(first_error(&pool, &s).await, "old");
        let started = std::time::Instant::now();
        let again = pool.acquire_or_listed(&s, true).await.expect("取得到");
        assert_eq!(again.error.as_deref(), Some("still down"));
        assert!(started.elapsed() < Duration::from_millis(1800), "失敗就回");
        assert_eq!(fake.attempts(), 2);
        sleep_ms(1300).await;
        assert_eq!(fake.attempts(), 2, "只催一次，之後照退避");
        let up = pool.acquire_or_listed(&s, true).await.expect("取得到");
        assert_eq!(up.error, None);
        assert_eq!(*up.shared.listed().expect("有清單"), vec!["a".to_string()]);
        assert_eq!(fake.attempts(), 3);
        pool.close().await;
    }

    /// 正在跑的那一次算數：等它，不另外再連。
    #[tokio::test]
    async fn 從沒連上過_正在連的那一次算數() {
        let gate = Arc::new(Notify::new());
        let fake = Fake::new([Step::Fail("old"), Step::UpAfter(Arc::clone(&gate), &["a"])]);
        let (pool, _) = pool(&fake);
        let pool = Arc::new(pool);
        let s = server(json!({ "reconnect": { "initialDelayMs": 5, "maxDelayMs": 60_000 } }));
        assert_eq!(first_error(&pool, &s).await, "old");
        until("第二次開始連", || fake.attempts() == 2).await;
        let (opening, wanted) = (Arc::clone(&pool), s.clone());
        let open = tokio::spawn(async move { opening.acquire_or_listed(&wanted, true).await });
        sleep_ms(50).await;
        assert!(!open.is_finished());
        gate.notify_one();
        let got = open.await.expect("沒有崩").expect("取得到");
        assert_eq!(got.error, None);
        assert_eq!(fake.attempts(), 2);
        pool.close().await;
    }

    /// 那一次一直沒回應：最多等 [`FIRST_CONNECT_WAIT`]。
    #[tokio::test]
    async fn 從沒連上過_催的那一次沒回應_等到上限() {
        let fake = Fake::new([Step::Fail("old"), Step::Hang]);
        let (pool, _) = pool(&fake);
        let s = server(slow_backoff());
        assert_eq!(first_error(&pool, &s).await, "old");
        let started = std::time::Instant::now();
        let got = pool.acquire_or_listed(&s, true).await.expect("取得到");
        assert!(got.error.expect("沒連上").contains("still connecting"));
        assert!(started.elapsed() >= FIRST_CONNECT_WAIT - Duration::from_millis(50));
        assert!(started.elapsed() < FIRST_CONNECT_WAIT + Duration::from_secs(1));
        pool.close().await;
    }

    /// 催的那一次還沒落定就停用：馬上回，不等滿上限。
    #[tokio::test]
    async fn 從沒連上過_等的途中停用_馬上回() {
        let fake = Fake::new([Step::Fail("old"), Step::Hang]);
        let (pool, _) = pool(&fake);
        let s = server(slow_backoff());
        assert_eq!(first_error(&pool, &s).await, "old");
        let held = pool.connections().pop().expect("留著");
        let started = std::time::Instant::now();
        let (got, ()) = tokio::join!(pool.acquire_or_listed(&s, true), async {
            until("催的那一次開始連", || fake.attempts() == 2).await;
            held.disable().expect("停用");
        });
        assert!(got.expect("取得到").error.is_some());
        assert!(started.elapsed() < Duration::from_secs(3));
        pool.close().await;
    }

    /// 已經有呼叫在等連線、要等得更久：催的這一次不縮短它。
    #[tokio::test]
    async fn 從沒連上過_催一次不縮短別人等的() {
        let fake = Fake::new([
            Step::Fail("old"),
            Step::Fail("still down"),
            Step::Fail("still down"),
            Step::Up(&["a"]),
        ]);
        let (pool, _) = pool(&fake);
        let s = server(slow_backoff());
        assert_eq!(first_error(&pool, &s).await, "old");
        let held = pool.connections().pop().expect("留著");
        let (called, opened) = tokio::join!(
            held.reconnected(within(8000)),
            pool.acquire_or_listed(&s, true)
        );
        assert!(called.is_some(), "呼叫照樣等到連上");
        assert_eq!(
            opened.expect("取得到").error.as_deref(),
            Some("still down"),
            "開對話的只等一次"
        );
        pool.close().await;
    }

    /// 停用中、`failOnStartupError`、不是開對話的取用：不催，馬上回原本那個錯。
    #[tokio::test]
    async fn 不該催的取用照舊馬上回() {
        let fake = Fake::new([Step::Fail("old")]);
        let (pool, _) = pool(&fake);
        let s = server(slow_backoff());
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        sleep_ms(1100).await;
        assert_eq!(first_error(&pool, &s).await, "old");
        held.disable().expect("停用");
        let off = pool.acquire_or_listed(&s, true).await.expect("取得到");
        assert!(off.error.expect("停用中").contains("server is disabled"));
        assert_eq!(fake.attempts(), 1);

        // 第一次還在連就到期的那一份留在池裡；手動重連之後失敗，才會是「要失敗就回錯、又在退避」。
        let mut strict = slow_backoff();
        strict["failOnStartupError"] = json!(true);
        let strict = server(strict);
        let fake = Fake::new([Step::Hang, Step::Fail("refused")]);
        let (log, _) = logs();
        let pool_b = Pool::new(
            fake.clone(),
            Vec::new(),
            log,
            Some(Duration::from_millis(50)),
        );
        assert!(pool_b.acquire_or_listed(&strict, true).await.is_err());
        let kept = pool_b.connections().pop().expect("留著");
        kept.reconnect().expect("重連");
        until("手動重連那一次落定", || {
            kept.last_failure().is_some()
        })
        .await;
        sleep_ms(1100).await;
        let error = pool_b.acquire_or_listed(&strict, true).await.err();
        assert_eq!(error.as_deref(), Some("refused"));
        assert_eq!(fake.attempts(), 2);
        pool.close().await;
        pool_b.close().await;
    }

    fn slow_backoff() -> serde_json::Value {
        json!({ "reconnect": { "initialDelayMs": 60_000, "maxDelayMs": 60_000 } })
    }

    async fn first_error(pool: &Pool<Fake>, s: &Server) -> String {
        let got = pool.acquire(s, true).await.expect("照樣回");
        got.error.expect("沒連上")
    }

    /// 已經放棄：不等定時、也不必有綁定握著。等到期限沒連上，之後沒有人要就不再試。
    #[tokio::test]
    async fn 放棄之後有人要連線就試_期限到了就停() {
        let s = server(quick(json!({})));
        let (fake, pool, _, held) = given_up(&s, (0..20).map(|_| Step::Fail("still down"))).await;
        assert!(held.reconnected(within(2500)).await.is_none());
        let tried = fake.attempts() - 3;
        assert!((2..=3).contains(&tried), "2.5 秒試了 {tried} 次");
        assert_eq!(held.last_failure().as_deref(), Some("still down"));
        assert_eq!(held.status(), Status::GaveUp);
        let after = fake.attempts();
        sleep_ms(1500).await;
        assert_eq!(fake.attempts(), after, "沒有人要，也沒有綁定");
        pool.close().await;
    }

    /// 正在跑的嘗試不收掉：等不到的人走了，它照跑到連上。
    #[tokio::test]
    async fn 有人要連線時_正在跑的那一次不動() {
        let gate = Arc::new(Notify::new());
        let fake = Fake::new([Step::Up(&["a"]), Step::UpAfter(Arc::clone(&gate), &["a"])]);
        let (pool, _) = pool(&fake);
        let held = pool
            .acquire(&server(quick(json!({}))), true)
            .await
            .expect("取得到")
            .shared;
        held.current().expect("連著").lost();
        until("第二次嘗試", || fake.attempts() == 2).await;
        for _ in 0..2 {
            assert!(held.reconnected(within(1200)).await.is_none());
        }
        assert_eq!(fake.attempts(), 2);
        gate.notify_one();
        assert!(held.reconnected(within(1000)).await.is_some());
        assert_eq!(fake.attempts(), 2);
        pool.close().await;
    }

    /// 不會再連的不等滿期限：停用（等的途中也算）、沒開重連。
    #[tokio::test]
    async fn 有人要連線但不會重連的_馬上回() {
        let quickly = |started: std::time::Instant| {
            assert!(started.elapsed() < Duration::from_millis(1000));
        };
        let fake = Fake::new([Step::Up(&["a"]), Step::Hang]);
        let (pool_a, _) = pool(&fake);
        let held = pool_a
            .acquire(&server(quick(json!({}))), true)
            .await
            .expect("取得到")
            .shared;
        held.current().expect("連著").lost();
        let started = std::time::Instant::now();
        let (got, ()) = tokio::join!(held.reconnected(within(8000)), async {
            sleep_ms(50).await;
            held.disable().expect("停用");
        });
        assert!(got.is_none());
        quickly(started);
        pool_a.close().await;

        let (pool_b, _) = pool(&Fake::default());
        let off = server(json!({ "reconnect": { "enabled": false } }));
        let held = pool_b.acquire(&off, true).await.expect("取得到").shared;
        held.current().expect("連著").lost();
        let started = std::time::Instant::now();
        assert!(held.reconnected(within(8000)).await.is_none());
        quickly(started);
        // 沒開重連：手上有清單也照舊等連上。
        until("停下", || held.gave_up()).await;
        let again = pool_b.acquire_or_listed(&off, true).await.expect("重開");
        assert!(again.shared.current().is_some(), "回來時已經連上");
        pool_b.close().await;
    }

    /// 等重連的時候池收了：馬上回，不等滿期限。
    #[tokio::test]
    async fn 有人要連線時關池_馬上回() {
        let fake = Fake::new([Step::Up(&["a"]), Step::Hang]);
        let (pool, _) = pool(&fake);
        let s = server(quick(json!({})));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        held.current().expect("連著").lost();
        let started = std::time::Instant::now();
        let (got, ()) = tokio::join!(held.reconnected(within(8000)), async {
            sleep_ms(50).await;
            pool.close().await;
        });
        assert!(got.is_none());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    /// 連上之後那一次的「有人要連線」就結束了：再斷線時沒有人在等，照退避。
    #[tokio::test]
    async fn 連上之後又斷_沒有人要連線就照退避() {
        let fake = Fake::default();
        let (pool, _) = pool(&fake);
        let s = server(json!({ "reconnect": { "initialDelayMs": 60_000, "maxDelayMs": 60_000 } }));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        held.current().expect("連著").lost();
        assert!(held.reconnected(within(8000)).await.is_some());
        held.current().expect("連著").lost();
        sleep_ms(1500).await;
        assert_eq!(fake.attempts(), 2);
        pool.close().await;
    }

    /// 晚來的等得比較短：先來的那個照樣試到它自己的期限。
    #[tokio::test]
    async fn 同時有人要連線_以等得久的為準() {
        let fail = || Step::Fail("refused");
        let fake = Fake::new([Step::Up(&["a"]), fail(), fail()]);
        let (pool, _) = pool(&fake);
        let s = server(json!({ "reconnect": { "initialDelayMs": 60_000, "maxDelayMs": 60_000 } }));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        held.current().expect("連著").lost();
        let (long, short) = tokio::join!(held.reconnected(within(8000)), async {
            sleep_ms(50).await;
            held.reconnected(within(100)).await
        });
        assert!(long.is_some());
        assert!(short.is_none());
        pool.close().await;
    }

    /// 沒開重連的，啟用之後要等連上，工具才回來：呼叫時不會重連，先放回來也叫不動。
    #[tokio::test]
    async fn 沒開重連的_啟用後連上了工具才回來() {
        let gate = Arc::new(Notify::new());
        let fake = Fake::new([Step::Up(&["a"]), Step::UpAfter(Arc::clone(&gate), &["a"])]);
        let (pool, _) = pool(&fake);
        let s = server(json!({ "reconnect": { "enabled": false } }));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        held.disable().expect("停用");
        held.enable().expect("啟用");
        until("起下一個", || fake.attempts() == 2).await;
        assert!(held.hidden(), "還沒連上");
        gate.notify_one();
        until("連上", || held.status() == Status::Connected).await;
        assert!(!held.hidden());
        pool.close().await;
    }

    /// 判了斷線而手上還有呼叫：重連不等它，那一代等到它有結論才收。
    #[tokio::test]
    async fn 判了斷線_還有呼叫沒結論_那一代晚點收_重連不等() {
        let fake = Fake::default();
        let (pool, _) = pool(&fake);
        let s = server(quick(json!({})));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        let old = held.current().expect("連著");
        let (first, second) = (old.calling(), old.calling());
        old.lost();
        assert!(held.current().is_none(), "不再收新的呼叫");
        until("重連", || {
            held.status() == Status::Connected && fake.attempts() == 2
        })
        .await;
        drop(first);
        sleep_ms(100).await;
        assert_eq!(fake.alive(), 2, "還有一個沒結論");
        drop(second);
        until("收掉", || fake.alive() == 1).await;
        pool.close().await;
    }

    /// 呼叫一直沒有結論：等一次呼叫的期限（100 毫秒、建立連線 1 秒）再加 1 秒就收。
    #[tokio::test]
    async fn 判了斷線_呼叫一直沒結論_到上限就收() {
        let fake = Fake::default();
        let (pool, _) = pool(&fake);
        let s = server(quick(json!({ "toolCallTimeoutMs": 100 })));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        let old = held.current().expect("連著");
        let _calling = old.calling();
        old.lost();
        sleep_ms(1500).await;
        assert_eq!(fake.alive(), 2, "還沒到上限");
        sleep_ms(1500).await;
        assert_eq!(fake.alive(), 1);
        pool.close().await;
    }

    /// 停用與關池都不等手上的呼叫；關池要等它收完。
    #[tokio::test]
    async fn 判了斷線_還有呼叫沒結論_停用與關池馬上收() {
        for disable in [true, false] {
            // 第二次連線卡住：沒有別的一代要收，關池等的就只有舊的那一代。
            let fake = Fake::new([Step::Up(&["a"]), Step::Hang]);
            let (pool, _) = pool(&fake);
            let s = server(quick(json!({})));
            let held = pool.acquire(&s, true).await.expect("取得到").shared;
            let old = held.current().expect("連著");
            let _calling = old.calling();
            old.lost();
            until("重連", || fake.alive() == 2).await;
            if disable {
                held.disable().expect("停用");
                until("兩代都收掉", || fake.alive() == 0).await;
            }
            pool.close().await;
            assert_eq!(fake.alive(), 0);
        }
    }

    /// stdio 的新舊兩個行程不能同時在；管理者按重連換掉的不是判了斷線：都不等手上的呼叫。
    #[tokio::test]
    async fn 手上有呼叫_stdio_與手動重連照樣先收再起() {
        for stdio in [true, false] {
            let fake = Fake::default();
            let (pool, _) = pool(&fake);
            let s = if stdio {
                stdio_server()
            } else {
                server(json!({}))
            };
            let held = pool.acquire(&s, true).await.expect("取得到").shared;
            let old = held.current().expect("連著");
            let _calling = old.calling();
            if stdio {
                old.lost();
            } else {
                held.reconnect().expect("重連");
            }
            until("重連", || {
                held.status() == Status::Connected && fake.attempts() == 2
            })
            .await;
            assert_eq!(fake.most_alive(), 1, "stdio：{stdio}");
            pool.close().await;
        }
    }

    /// 晚點收的那一代收不掉：記一句，不影響已經連上的新一代。
    #[tokio::test]
    async fn 判了斷線_晚點收的那一代收不掉_只記一句() {
        let fake = Fake::new([Step::HangOnClose]);
        let (pool, lines) = pool(&fake);
        let s = server(quick(json!({})));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        let old = held.current().expect("連著");
        let calling = old.calling();
        old.lost();
        until("重連", || {
            held.status() == Status::Connected && fake.attempts() == 2
        })
        .await;
        drop(calling);
        sleep_ms(GENERATION_CLOSE_TIMEOUT.as_millis() as u64 + 200).await;
        assert_eq!(held.status(), Status::Connected);
        let errors = lines.lock().expect("鎖").clone();
        assert_eq!(
            errors.iter().filter(|l| l.starts_with("ERROR")).count(),
            1,
            "{errors:?}"
        );
        assert_eq!(fake.alive(), 1, "放手了");
        pool.close().await;
    }

    #[tokio::test]
    async fn max_delay_ms_極大時不崩潰() {
        let s = server(
            json!({ "reconnect": { "initialDelayMs": 5, "maxDelayMs": 1e308, "maxAttempts": 2 } }),
        );
        let (fake, pool, _, held) = given_up(&s, []).await;
        let _in_use = held.hold();
        sleep_ms(100).await;
        assert_eq!(fake.attempts(), 3);
        let got = tokio::time::timeout(Duration::from_secs(5), pool.acquire(&s, true))
            .await
            .expect("那一份的任務還在")
            .expect("取得到");
        assert_eq!(got.error, None);
        pool.close().await;
    }

    #[tokio::test]
    async fn 停用收掉那一代並藏起來_啟用就放回來() {
        let gate = Arc::new(Notify::new());
        let fake = Fake::new([Step::Up(&["a"]), Step::UpAfter(Arc::clone(&gate), &["a"])]);
        let (pool, _) = pool(&fake);
        let s = server(json!({}));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;

        held.disable().expect("停得掉");
        assert_eq!(held.status(), Status::Disabled, "回來時已經停用");
        assert!(held.current().is_none(), "停用之後沒有可呼叫的一代");
        assert!(held.hidden());
        assert!(!held.gave_up(), "停用不是放棄");
        until("那一代收掉", || fake.alive() == 0).await;
        held.disable().expect("停兩次一樣");
        assert!(held.reconnect().is_err(), "停用中不能重連");

        let again = pool.acquire(&s, true).await.expect("停用中照樣交出清單");
        assert!(Arc::ptr_eq(&again.shared, &held));
        assert_eq!(again.error, None);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(fake.attempts(), 1, "取用不啟用它");

        held.enable().expect("啟得動");
        assert!(!held.hidden(), "手上有清單，不等連上");
        until("第二次嘗試", || fake.attempts() == 2).await;
        assert_eq!(held.status(), Status::Connecting { attempt: 0 });
        gate.notify_one();
        until("連上", || held.status() == Status::Connected).await;
        assert!(!held.hidden());
        assert_eq!(fake.most_alive(), 1);
        pool.close().await;
    }

    #[tokio::test]
    async fn 同時亂打重連_停用_啟用_取用_同一時間最多一代() {
        let fake = Fake::default();
        let (pool, _) = pool(&fake);
        let pool = Arc::new(pool);
        let s = server(quick(json!({})));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        let tasks: Vec<_> = (0..4)
            .map(|task| {
                let (pool, s, held) = (Arc::clone(&pool), s.clone(), Arc::clone(&held));
                tokio::spawn(async move {
                    for step in 0..200 {
                        match (task + step) % 5 {
                            0 | 1 => drop(held.reconnect()),
                            2 => drop(held.disable()),
                            3 => drop(held.enable()),
                            _ => drop(pool.acquire(&s, true).await),
                        }
                        if step % 3 == 0 {
                            tokio::time::sleep(Duration::from_millis(1)).await;
                        }
                    }
                })
            })
            .collect();
        for task in tasks {
            task.await.expect("任務");
        }
        held.enable().expect("啟用");
        held.reconnect().expect("重連");
        until("最後連得上", || held.status() == Status::Connected).await;
        assert!(!held.hidden());
        until("只剩一代", || fake.alive() == 1).await;
        assert_eq!(fake.most_alive(), 1);
        assert!(fake.attempts() > 2, "中間真的換過代：{}", fake.attempts());
        pool.close().await;
    }

    #[tokio::test]
    async fn stdio_的嘗試還沒落定就重連_等它收完才起下一個() {
        let gate = Arc::new(Notify::new());
        let fake = Fake::new([Step::UpAfter(Arc::clone(&gate), &["a"])]);
        let (log, _) = logs();
        let pool = Pool::new(
            fake.clone(),
            Vec::new(),
            log,
            Some(Duration::from_millis(20)),
        );
        let held = pool
            .acquire(&stdio_server(), true)
            .await
            .expect("到期照樣回")
            .shared;
        held.reconnect().expect("重連");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(fake.attempts(), 1, "上一個嘗試還沒落定，不起下一個");
        gate.notify_one();
        until("下一個連上", || held.status() == Status::Connected).await;
        assert_eq!(fake.attempts(), 2);
        assert_eq!(fake.most_alive(), 1);
        pool.close().await;
    }

    #[tokio::test]
    async fn 收不乾淨的那一份_拒絕重連與啟用_取用另建一份() {
        let fake = Fake::new([Step::HangOnClose]);
        let (pool, _) = pool(&fake);
        let s = server(json!({}));
        let held = pool.acquire(&s, true).await.expect("取得到").shared;
        held.reconnect().expect("重連要求本身收下");
        tokio::time::timeout(GENERATION_CLOSE_TIMEOUT * 2, async {
            while held.status() != Status::Unclosed {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("收線期限到了要判成收不乾淨");
        assert!(held.hidden());
        assert_eq!(fake.attempts(), 1, "舊的一代沒確認收掉，不起下一個");
        assert!(held.reconnect().is_err());
        assert!(held.enable().is_err());
        let other = pool.acquire(&s, true).await.expect("另建一份").shared;
        assert!(!Arc::ptr_eq(&other, &held));
        pool.close().await;
    }

    #[tokio::test]
    async fn 寫了_fail_on_startup_error_的列_建立那一份也照上限回錯_留在池裡繼續連() {
        let gate = Arc::new(Notify::new());
        let fake = Fake::new([Step::UpAfter(Arc::clone(&gate), &["a"])]);
        let (log, _) = logs();
        let pool = Pool::new(
            fake.clone(),
            Vec::new(),
            log,
            Some(Duration::from_millis(100)),
        );
        let s = server(json!({ "failOnStartupError": true }));
        let got = tokio::time::timeout(Duration::from_secs(5), pool.acquire(&s, true))
            .await
            .expect("建立那一份照上限回");
        assert_eq!(
            got.map(|_| ()).expect_err("寫了 failOnStartupError 就回錯"),
            "mcp-client(fake): still connecting after 100ms — this assembly goes without its tools; the connection keeps trying in the background"
        );
        assert_eq!(pool.connections().len(), 1, "到期的那一份留在池裡");
        gate.notify_one();
        let shared = pool.connections().remove(0);
        until("背景那一次連上", || {
            shared.status() == Status::Connected
        })
        .await;
        let next = pool.acquire(&s, true).await.expect("下一次取用拿得到");
        assert_eq!(next.error, None);
        assert_eq!(fake.attempts(), 1, "用的是背景那一次，不重連");
        pool.close().await;
    }

    /// 放棄重連之後讓它重起的那次取用，跟建立那一份一樣套上限。
    #[tokio::test]
    async fn 讓放棄的那一份重起的取用也照上限回() {
        let fake = Fake::new([Step::Fail("連不上"), Step::Hang]);
        let (log, _) = logs();
        let pool = Pool::new(
            fake.clone(),
            Vec::new(),
            log,
            Some(Duration::from_millis(100)),
        );
        let s = server(json!({ "reconnect": { "enabled": false } }));
        let first = pool.acquire(&s, true).await.expect("照樣回");
        until("放棄", || first.shared.gave_up()).await;
        let got = tokio::time::timeout(Duration::from_secs(5), pool.acquire(&s, true))
            .await
            .expect("重起的那次取用要在上限內回")
            .expect("照樣回");
        assert!(
            got.error
                .as_deref()
                .is_some_and(|e| e.contains("still connecting after 100ms")),
            "{:?}",
            got.error
        );
        assert_eq!(fake.attempts(), 2);
        pool.close().await;
    }

    /// 放棄後重起的那一輪超過上限還沒落定時，之後才來的取用（開新對話）照樣等：那一輪一落定就回。
    #[tokio::test]
    async fn 重起超過上限之後的取用照舊等() {
        for fail_on_startup_error in [false, true] {
            let gate = Arc::new(Notify::new());
            let fake = Fake::new([
                Step::Fail("連不上"),
                Step::UpAfter(Arc::clone(&gate), &["a"]),
            ]);
            let (log, _) = logs();
            let pool = Arc::new(Pool::new(
                fake.clone(),
                Vec::new(),
                log,
                Some(Duration::from_millis(100)),
            ));
            // 建立那一份時不寫 `failOnStartupError`，才留得在池裡。
            let s = server(json!({ "reconnect": { "enabled": false } }));
            let first = pool.acquire(&s, true).await.expect("照樣回");
            until("放棄", || first.shared.gave_up()).await;
            let mut strict = s.clone();
            strict.fail_on_startup_error = fail_on_startup_error;
            let restarting = pool.acquire(&strict, true).await;
            assert_eq!(restarting.is_err(), fail_on_startup_error);
            tokio::time::sleep(FIRST_CONNECT_WAIT).await;
            let later = spawn_acquire(&pool, &s);
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert!(!later.is_finished(), "那一輪還沒落定，這一次要等著");
            gate.notify_one();
            let got = later.await.expect("task").expect("取得到");
            assert_eq!(got.error, None);
            pool.close().await;
        }
    }

    #[tokio::test]
    async fn 建立那一份的等待上限() {
        let fake = Fake::new([Step::Hang]);
        let (log, _) = logs();
        let pool = Pool::new(fake, Vec::new(), log, Some(Duration::from_millis(100)));
        let got = tokio::time::timeout(
            Duration::from_secs(5),
            pool.acquire(&server(json!({})), true),
        )
        .await
        .expect("建立那一份照上限回")
        .expect("照樣回");
        assert_eq!(
            got.error.as_deref(),
            Some("mcp-client(fake): still connecting after 100ms — this assembly goes without its tools; the connection keeps trying in the background")
        );
        tokio::time::timeout(Duration::from_secs(6), pool.close())
            .await
            .expect("關池不等卡住的握手");
    }
}

mod http {
    use std::io::{BufReader, Read as _, Write as _};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use super::common::fake_mcp::{handler, stall_initialize, FakeMcp, Sessions};
    use super::common::{client, read_request, wait_for};
    use super::common::{fixture, RefusedPort, Request, Response, TlsServer};
    use super::*;
    use nexus_host::mcp::connection::{
        call_meta, connect, instructions_of, list_all_tools, Http, MAX_RESPONSE_BYTES,
    };
    use nexus_host::mcp::failure::Reason;
    use nexus_host::mcp::pool::{Connector as _, Generation as _, Log, Pool, Status};
    use nexus_host::proxy::ProxyPolicy;
    use nexus_host::tls::{client_config, HttpClients};
    use rmcp::model::{CallToolRequestParams, RequestId};

    fn start(fake: FakeMcp) -> (u16, Arc<Mutex<Vec<Request>>>) {
        let log: Arc<Mutex<Vec<Request>>> = Arc::default();
        let server = TlsServer::start(handler(fake, Arc::clone(&log)));
        (server.port, log)
    }

    /// 握手卡住、而且那一個請求永遠不回：背景那次嘗試不會自己結束，管理者 `reconnect` 之後重新送的連得上。
    #[tokio::test]
    async fn 握手一直沒回_reconnect_之後重新送_連得上() {
        for fail_on_startup_error in [false, true] {
            let stuck = Arc::new(AtomicBool::new(true));
            let server_side = TlsServer::start(stall_initialize(
                handler(FakeMcp::with_tools(false, &["a"]), Arc::default()),
                Arc::clone(&stuck),
                false,
            ));
            let pool = Pool::new(
                Http::new(client()),
                Vec::new(),
                quiet(),
                Some(Duration::from_millis(300)),
            );
            let s = server(
                server_side.port,
                json!({ "failOnStartupError": fail_on_startup_error }),
            );
            match pool.acquire(&s, true).await {
                Ok(got) => assert!(got.error.is_some() && !fail_on_startup_error),
                Err(_) => assert!(fail_on_startup_error),
            }
            let shared = pool.connections().remove(0);
            stuck.store(false, Ordering::SeqCst);
            shared.reconnect().expect("重連");
            tokio::time::timeout(Duration::from_secs(10), async {
                while shared.status() != Status::Connected {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("重新送的要連得上");
            pool.close().await;
        }
    }

    /// 接了連線卻不回的三種樣子，加上只有 `initialize` 不回、握手完 `tools/list` 不回、回了標頭但本文不結束。
    #[derive(Clone, Copy, Debug)]
    enum Silence {
        NoResponse,
        JsonBodyUnfinished,
        SseBodyUnfinished,
        Initialize,
        ToolsList,
        ToolsListSseBodyUnfinished,
    }

    /// 丟掉時把開著的連線數減一。
    struct Counted(Arc<AtomicUsize>);

    impl Drop for Counted {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    /// 純 HTTP 的假 server：`stuck` 為真時，收到的請求照 `silence` 卡住、不再回，直到客戶端關掉那條連線。
    struct SilentServer {
        port: u16,
        stuck: Arc<AtomicBool>,
        /// 卡住過的請求數，與其中客戶端已經關掉連線的幾個。
        hung: Arc<AtomicUsize>,
        closed: Arc<AtomicUsize>,
        /// 現在開著的連線數。
        live: Arc<AtomicUsize>,
    }

    impl SilentServer {
        fn start(silence: Silence) -> SilentServer {
            let listener = TcpListener::bind("127.0.0.1:0").expect("綁埠");
            let port = listener.local_addr().expect("位址").port();
            let stuck = Arc::new(AtomicBool::new(true));
            let hung = Arc::new(AtomicUsize::new(0));
            let closed = Arc::new(AtomicUsize::new(0));
            let live = Arc::new(AtomicUsize::new(0));
            let live_count = Arc::clone(&live);
            let answer = handler(FakeMcp::with_tools(false, &["a"]), Arc::default());
            let (flag, hung_count, closed_count) =
                (Arc::clone(&stuck), Arc::clone(&hung), Arc::clone(&closed));
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(stream) = stream else { continue };
                    let (flag, hung, closed, answer) = (
                        Arc::clone(&flag),
                        Arc::clone(&hung_count),
                        Arc::clone(&closed_count),
                        Arc::clone(&answer),
                    );
                    live_count.fetch_add(1, Ordering::SeqCst);
                    let live = Arc::clone(&live_count);
                    std::thread::spawn(move || {
                        let _live = Counted(live);
                        let mut reader = BufReader::new(stream);
                        while let Some(request) = read_request(&mut reader) {
                            let message =
                                serde_json::from_slice::<serde_json::Value>(&request.body)
                                    .unwrap_or_default();
                            let silent = flag.load(Ordering::SeqCst)
                                && match silence {
                                    Silence::Initialize => message["method"] == "initialize",
                                    Silence::ToolsList | Silence::ToolsListSseBodyUnfinished => {
                                        message["method"] == "tools/list"
                                    }
                                    _ => true,
                                };
                            let out = reader.get_mut();
                            if !silent {
                                if answer(&request).write(out).is_err() {
                                    return;
                                }
                                continue;
                            }
                            hung.fetch_add(1, Ordering::SeqCst);
                            let head = |content_type: &str| {
                                format!("HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: 999999\r\n\r\n")
                            };
                            let partial = match silence {
                                Silence::JsonBodyUnfinished => head("application/json") + "{",
                                Silence::SseBodyUnfinished
                                | Silence::ToolsListSseBodyUnfinished => head("text/event-stream"),
                                Silence::NoResponse | Silence::Initialize | Silence::ToolsList => {
                                    String::new()
                                }
                            };
                            let _ = out.write_all(partial.as_bytes());
                            // 讀到 EOF 或錯誤：客戶端放掉了這條連線。
                            let mut byte = [0u8; 1];
                            while matches!(reader.read(&mut byte), Ok(n) if n > 0) {}
                            closed.fetch_add(1, Ordering::SeqCst);
                            return;
                        }
                    });
                }
            });
            SilentServer {
                port,
                stuck,
                hung,
                closed,
                live,
            }
        }

        fn server(&self, extra: serde_json::Value) -> Server {
            let mut config = json!({
                "serverName": "silent",
                "connection": { "transport": "http", "url": format!("http://127.0.0.1:{}/mcp", self.port) },
            });
            for (k, v) in extra.as_object().expect("物件") {
                config[k] = v.clone();
            }
            Server::parse(&config).expect("設定")
        }
    }

    /// 逾時的訊息跟別的連線錯誤一樣：網址不帶 query，秘密換掉（含出現在路徑裡的）。
    #[tokio::test]
    async fn 逾時的訊息不帶網址的_query_與秘密() {
        let server_side = SilentServer::start(Silence::NoResponse);
        let port = server_side.port;
        let s = Server::parse(&json!({
            "serverName": "silent",
            "connection": {
                "transport": "http",
                "url": format!("http://127.0.0.1:{port}/hdr-41a-fake/mcp?token=q-77secret"),
                "headers": { "X-Key": "hdr-41a-fake" },
                "credentialHeaders": { "X-Key": "" },
            },
            "connectTimeoutMs": 100,
        }))
        .expect("設定");
        let err = connect(&s, &client(), &s.secrets(), &quiet())
            .await
            .err()
            .expect("要逾時")
            .message;
        assert!(err.contains("timed out after"), "{err}");
        assert!(err.contains("/mcp\""), "網址不帶 query：{err}");
        for secret in ["q-77secret", "hdr-41a-fake"] {
            assert!(!err.contains(secret), "{err}");
        }
    }

    const SILENCES: [Silence; 6] = [
        Silence::NoResponse,
        Silence::JsonBodyUnfinished,
        Silence::SseBodyUnfinished,
        Silence::Initialize,
        Silence::ToolsList,
        Silence::ToolsListSseBodyUnfinished,
    ];

    async fn until_within(what: &str, mut done: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(8), async {
            while !done() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("等不到：{what}"));
    }

    #[tokio::test]
    async fn http_server_接了不回_到期限算失敗_退避重試_用完就放棄() {
        for silence in SILENCES {
            let server_side = SilentServer::start(silence);
            let pool = Pool::new(Http::new(client()), Vec::new(), quiet(), None);
            let s = server_side.server(json!({
                "connectTimeoutMs": 200,
                "reconnect": { "initialDelayMs": 10, "maxDelayMs": 20, "maxAttempts": 2 },
            }));
            let got = tokio::time::timeout(Duration::from_secs(8), pool.acquire(&s, true))
                .await
                .unwrap_or_else(|_| panic!("{silence:?}：第一次嘗試沒有期限"))
                .expect("沒寫 failOnStartupError");
            let error = got.error.expect("第一次嘗試失敗");
            assert!(error.contains("timed out after"), "{silence:?}：{error}");
            until_within(&format!("{silence:?} 放棄"), || {
                got.shared.status() == Status::GaveUp
            })
            .await;
            assert_eq!(server_side.hung.load(Ordering::SeqCst), 3, "{silence:?}");
            // 每一次放棄掉的嘗試都要把自己的連線放掉。
            until_within(&format!("{silence:?} 關連線"), || {
                server_side.closed.load(Ordering::SeqCst) == 3
            })
            .await;
            pool.close().await;
        }
    }

    #[tokio::test]
    async fn http_server_恢復正常_舊連線沒斷_不用重連就連上() {
        for silence in SILENCES {
            let server_side = SilentServer::start(silence);
            let pool = Pool::new(
                Http::new(client()),
                Vec::new(),
                quiet(),
                Some(Duration::from_millis(100)),
            );
            let s = server_side.server(json!({
                "connectTimeoutMs": 300,
                "reconnect": { "initialDelayMs": 10, "maxDelayMs": 20 },
            }));
            let got = pool.acquire(&s, true).await.expect("取用");
            until_within("第一個請求卡住", || {
                server_side.hung.load(Ordering::SeqCst) >= 1
            })
            .await;
            server_side.stuck.store(false, Ordering::SeqCst);
            until_within(&format!("{silence:?} 自己連上"), || {
                got.shared.status() == Status::Connected
            })
            .await;
            pool.close().await;
        }
    }

    /// `initialize` 永遠不回時，每按一次重連都收掉上一次那條連線，停用就全部收掉。
    #[tokio::test]
    async fn initialize_不回_按幾次重連都只剩一條連線_停用後歸零() {
        let server_side = SilentServer::start(Silence::Initialize);
        let pool = Pool::new(
            Http::new(client()),
            Vec::new(),
            quiet(),
            Some(Duration::from_millis(100)),
        );
        let s = server_side.server(json!({}));
        let shared = pool.acquire(&s, true).await.expect("取用").shared;
        for presses in 0..4 {
            until_within(&format!("第 {presses} 次重連之後剩一條"), || {
                server_side.hung.load(Ordering::SeqCst) == presses + 1
                    && server_side.live.load(Ordering::SeqCst) == 1
            })
            .await;
            shared.reconnect().expect("重連");
        }
        until_within("最後一次重連送到", || {
            server_side.hung.load(Ordering::SeqCst) == 5
        })
        .await;
        shared.disable().expect("停用");
        until_within("停用後歸零", || {
            server_side.live.load(Ordering::SeqCst) == 0
        })
        .await;
        assert_eq!(server_side.hung.load(Ordering::SeqCst), 5, "停用後不再連");
        pool.close().await;
    }

    /// `initialize` 永遠不回、一直到期重試：連線數不隨時間增加。
    #[tokio::test]
    async fn initialize_不回_到期重試不累積連線() {
        let server_side = SilentServer::start(Silence::Initialize);
        let pool = Pool::new(
            Http::new(client()),
            Vec::new(),
            quiet(),
            Some(Duration::from_millis(100)),
        );
        let s = server_side.server(json!({
            "connectTimeoutMs": 200,
            "reconnect": { "initialDelayMs": 10, "maxDelayMs": 20, "maxAttempts": 1000 },
        }));
        let shared = pool.acquire(&s, true).await.expect("取用").shared;
        until_within("試過六次以上，仍只有一條", || {
            server_side.hung.load(Ordering::SeqCst) >= 6
                && server_side.live.load(Ordering::SeqCst) == 1
        })
        .await;
        assert_ne!(shared.status(), Status::GaveUp);
        pool.close().await;
    }

    /// 慢但在期限內回的照收：期限調大就救得回來。
    #[tokio::test]
    async fn http_慢但在期限內的_server_照樣連得上() {
        let inner = handler(FakeMcp::with_tools(false, &["a"]), Arc::default());
        let slow: super::common::Handler = Arc::new(move |request: &Request| {
            std::thread::sleep(Duration::from_millis(150));
            inner(request)
        });
        let server_side = TlsServer::start(slow);
        for (limit, connects) in [(20_000, true), (200, false)] {
            let s = server(server_side.port, json!({ "connectTimeoutMs": limit }));
            let result = connect(&s, &client(), &s.secrets(), &quiet()).await;
            match result {
                Ok(generation) => {
                    assert!(connects, "期限 {limit} 不該連得上");
                    generation.close().await;
                }
                Err(error) => assert!(!connects, "期限 {limit}：{error}"),
            }
        }
    }

    fn server(port: u16, extra: serde_json::Value) -> Server {
        let mut config = json!({
            "serverName": "fake",
            "connection": {
                "transport": "http",
                "url": format!("https://localhost:{port}/mcp"),
                "headers": { "Authorization": "Bearer s3cret-token" },
                "credentialHeaders": { "Authorization": "Bearer " },
            },
        });
        for (k, v) in extra.as_object().expect("物件") {
            config[k] = v.clone();
        }
        Server::parse(&config).expect("設定")
    }

    fn names(tools: &[rmcp::model::Tool]) -> Vec<String> {
        tools.iter().map(|t| t.name.to_string()).collect()
    }

    /// 收到的 POST 裡，`method` 是 `name` 的有幾則。
    fn count(log: &Mutex<Vec<Request>>, name: &str) -> usize {
        log.lock()
            .expect("鎖")
            .iter()
            .filter(|r| r.method == "POST")
            .filter_map(|r| serde_json::from_slice::<serde_json::Value>(&r.body).ok())
            .filter(|m| m["method"] == name)
            .count()
    }

    /// 每個請求都回 403，主體照抄請求的路徑（含 query）與 `x-key` 標頭：server 把秘密反射回錯誤裡。
    fn echoing_forbidden() -> u16 {
        let server = TlsServer::start(Arc::new(|request: &Request| {
            let body = format!(
                "denied {} {}",
                request.path,
                request.header("x-key").unwrap_or("")
            );
            Response::new(403, "text/plain", body)
        }));
        server.port
    }

    fn quiet() -> Log {
        Log {
            info: Arc::new(|_: &str| {}),
            error: Arc::new(|_: &str| {}),
        }
    }

    #[tokio::test]
    async fn 舊協定_分頁走完並帶上設定的標頭() {
        let mut fake = FakeMcp::with_tools(false, &["a"]);
        fake.pages.insert(
            String::new(),
            (vec!["a".into(), String::new()], Some("p2".into())),
        );
        fake.pages
            .insert("p2".into(), (vec!["b".into()], Some("p2".into())));
        fake.instructions = Some("use me  \n\n".into());
        let (port, log) = start(fake);
        let s = server(port, json!({}));
        let generation = connect(&s, &client(), &s.secrets(), &quiet())
            .await
            .expect("連得上");
        assert!(!generation.caller.modern);
        assert_eq!(
            names(&generation.listed.tools),
            ["a", "b"],
            "空名略過、重複的 cursor 就停"
        );
        assert_eq!(
            generation.listed.instructions,
            "### MCP server: fake\n\nuse me"
        );
        assert!(
            call_meta(generation.caller.modern, true).is_none(),
            "舊協定不在每次呼叫帶能力"
        );
        let seen = log.lock().expect("鎖").clone();
        let posts: Vec<&Request> = seen.iter().filter(|r| r.method == "POST").collect();
        assert!(posts
            .iter()
            .all(|r| r.header("authorization") == Some("Bearer s3cret-token")));
        let messages: Vec<serde_json::Value> = posts
            .iter()
            .map(|r| serde_json::from_slice(&r.body).expect("JSON"))
            .collect();
        assert_eq!(messages[0]["method"], "server/discover", "先試新協定");
        let init = messages
            .iter()
            .find(|m| m["method"] == "initialize")
            .expect("再退回 initialize");
        assert_eq!(init["params"]["clientInfo"]["name"], "@nexus/plugin-mcp");
        assert_eq!(init["params"]["protocolVersion"], "2025-11-25");
        tokio::time::timeout(Duration::from_secs(5), generation.close())
            .await
            .expect("收得掉");
    }

    #[tokio::test]
    async fn 新協定_每次呼叫自己帶反問能力() {
        let (port, _log) = start(FakeMcp::with_tools(true, &["x", "y"]));
        let s = server(port, json!({}));
        let generation = connect(&s, &client(), &s.secrets(), &quiet())
            .await
            .expect("連得上");
        assert!(generation.caller.modern);
        assert_eq!(names(&generation.listed.tools), ["x", "y"]);
        assert_eq!(generation.listed.instructions, "");
        let meta = call_meta(generation.caller.modern, true).expect("新協定要帶");
        assert_eq!(
            serde_json::to_value(&meta).expect("編")["io.modelcontextprotocol/clientCapabilities"],
            json!({ "elicitation": { "form": {}, "url": {} } })
        );
        assert!(
            call_meta(generation.caller.modern, false).is_none(),
            "關了反問就不帶"
        );
        tokio::time::timeout(Duration::from_secs(5), generation.close())
            .await
            .expect("收得掉");
    }

    #[tokio::test]
    async fn 指引超過上限就連不上() {
        let mut fake = FakeMcp::with_tools(false, &["a"]);
        fake.instructions = Some("x".repeat(100));
        let (port, _log) = start(fake);
        let s = server(port, json!({ "maxInstructionBytes": 64 }));
        let err = connect(&s, &client(), &s.secrets(), &quiet())
            .await
            .err()
            .expect("要失敗")
            .message;
        assert_eq!(err, "server instructions exceed maxInstructionBytes (64)");
    }

    #[test]
    fn 指引_空白當沒有_剛好到上限照收() {
        let s = |max: u64| {
            Server::parse(&json!({
                "serverName": "ab",
                "connection": { "transport": "http", "url": "https://h/" },
                "maxInstructionBytes": max,
            }))
            .expect("設定")
        };
        assert_eq!(instructions_of(None, &s(64)), Ok(String::new()));
        assert_eq!(instructions_of(Some(" \n\t "), &s(64)), Ok(String::new()));
        // 標頭 `### MCP server: ab\n\n` 20 個位元組，加「中」3 個。
        assert_eq!(
            instructions_of(Some("中 \n"), &s(23)),
            Ok("### MCP server: ab\n\n中".to_string())
        );
        assert!(instructions_of(Some("中"), &s(22)).is_err());
    }

    #[tokio::test]
    async fn 超限的編號一代一份_重連後同編號不算() {
        let (port, _log) = start(FakeMcp::with_tools(true, &["x"]));
        let s = server(port, json!({}));
        let http = Http::new(client());
        let log = quiet();
        let connect = || http.connect(&s, &[], &log);
        let old = connect().await.expect("連得上");
        let id = RequestId::Number(7);
        old.caller.oversized.lock().expect("鎖").insert(id.clone());
        let new = connect().await.expect("再連得上");
        assert!(!new.caller.closed_for_size(&id), "新一代看得到舊一代的編號");
        assert!(old.caller.closed_for_size(&id));
    }

    #[tokio::test]
    async fn 列工具失敗的訊息照_ts() {
        let mut fake = FakeMcp::with_tools(true, &[]);
        fake.list_fails = true;
        let (port, _log) = start(fake);
        let s = server(port, json!({}));
        let err = connect(&s, &client(), &s.secrets(), &quiet())
            .await
            .err()
            .expect("要失敗")
            .message;
        assert!(
            err.starts_with("Failed to load tools from server \"fake\": "),
            "{err}"
        );
        assert!(err.contains("list exploded"), "{err}");
    }

    /// rmcp 交出一頁的回應後會再讀同一條串流約 50 ms，那時才超限也會記下編號。真的送 16 MiB 趕不趕得上看機器，所以由假 server
    /// 在第二頁失敗之前代記。
    #[tokio::test]
    async fn 列工具的後一頁失敗_只有那一頁自己超限才講太大() {
        #[derive(Clone, Copy, Debug, PartialEq)]
        enum Page2 {
            Cut,
            RpcError,
            RpcErrorThenOversize,
            Http500,
            NotAList,
            Oversize,
        }
        type Plan = Option<(Page2, nexus_host::mcp::connection::Oversized)>;
        let plan: Arc<Mutex<Plan>> = Arc::default();
        let mut fake = FakeMcp::with_tools(true, &[]);
        fake.sse = true;
        fake.pages
            .insert(String::new(), (vec!["a".into()], Some("p2".into())));
        fake.pages.insert("p2".into(), (vec!["b".into()], None));
        let inner = handler(fake, Arc::default());
        let (planned, page1) = (Arc::clone(&plan), Mutex::new(0));
        let tls = TlsServer::start(Arc::new(move |request: &Request| {
            let m = serde_json::from_slice::<serde_json::Value>(&request.body).unwrap_or_default();
            if m["method"] != "tools/list" {
                return inner(request);
            }
            let id = m["id"].as_i64().expect("編號");
            if m["params"]["cursor"] != "p2" {
                *page1.lock().expect("鎖") = id;
                return inner(request);
            }
            let Some((page2, oversized)) = planned.lock().expect("鎖").clone() else {
                return inner(request);
            };
            let record = |id| oversized.lock().expect("鎖").insert(RequestId::Number(id));
            assert!(record(*page1.lock().expect("鎖")), "第一頁的編號");
            let denied = json!({ "code": -32000, "message": "permission denied for page 2" });
            let event =
                |data: String| Response::new(200, "text/event-stream", format!("data: {data}\n\n"));
            match page2 {
                Page2::Cut => {
                    let mut cut = event("{".into());
                    cut.cut_body = true;
                    cut
                }
                Page2::RpcErrorThenOversize | Page2::RpcError => {
                    if page2 == Page2::RpcErrorThenOversize {
                        record(id);
                    }
                    event(json!({ "jsonrpc": "2.0", "id": id, "error": denied }).to_string())
                }
                Page2::Http500 => Response::new(500, "text/plain", "boom"),
                Page2::NotAList => {
                    let result = json!({ "resultType": "complete" });
                    event(json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string())
                }
                Page2::Oversize => event("x".repeat(MAX_RESPONSE_BYTES)),
            }
        }));
        let s = server(tls.port, json!({}));
        let generation = connect(&s, &client(), &s.secrets(), &quiet())
            .await
            .expect("連得上");
        assert_eq!(names(&generation.listed.tools), ["a", "b"]);

        for (page2, expected) in [
            (Page2::Cut, "Transport closed"),
            (Page2::RpcError, "permission denied for page 2"),
            (Page2::RpcErrorThenOversize, "permission denied for page 2"),
            (Page2::Http500, "HTTP 500"),
            (Page2::NotAList, "Unexpected response type"),
            (
                Page2::Oversize,
                "response exceeded the size limit of 16 MiB",
            ),
        ] {
            let oversized = Arc::clone(&generation.caller.oversized);
            *plan.lock().expect("鎖") = Some((page2, oversized));
            let err = list_all_tools(&generation.caller)
                .await
                .expect_err("第二頁失敗");
            assert!(err.message.contains(expected), "{page2:?}: {err}");
            assert_eq!(
                err.message.contains("size limit"),
                page2 == Page2::Oversize,
                "{err}"
            );
            assert!(!err.message.contains("OversizeRecordingClient"), "{err}");
            let expected = match page2 {
                Page2::Cut => Reason::Closed,
                Page2::Http500 => Reason::Http(Some(500)),
                _ => Reason::Protocol,
            };
            assert_eq!(err.reason, expected, "{page2:?}");
        }
    }

    /// 舊協定的假 server 會發 session：連線回錯的當下，那一代已經收掉、送過 session DELETE，不留給背景。
    #[tokio::test]
    async fn 握手之後失敗_回錯前先收掉那一代() {
        for case in ["列工具失敗", "指引超過上限"] {
            let mut fake = FakeMcp::with_tools(false, &["a"]);
            let mut extra = json!({});
            if case == "列工具失敗" {
                fake.list_fails = true;
            } else {
                fake.instructions = Some("x".repeat(100));
                extra = json!({ "maxInstructionBytes": 64 });
            }
            let (port, log) = start(fake);
            let s = server(port, extra);
            connect(&s, &client(), &s.secrets(), &quiet())
                .await
                .err()
                .expect("要失敗");
            let deletes = log
                .lock()
                .expect("鎖")
                .iter()
                .filter(|r| r.method == "DELETE")
                .count();
            assert_eq!(deletes, 1, "{case}");
        }
    }

    #[tokio::test]
    async fn 連不上的訊息照_ts_而且不帶秘密() {
        // `hold()` 自己起 runtime，在這條測試的 runtime 裡直接呼叫會 panic。
        let refused = tokio::task::spawn_blocking(RefusedPort::hold)
            .await
            .expect("拿埠");
        let port = refused.port;
        let config = json!({
            "serverName": "gone",
            "connection": {
                "transport": "http",
                "url": format!("https://127.0.0.1:{port}/mcp?token=q-77"),
                "headers": { "X-Key": "hdr-41a-fake" },
                "credentialHeaders": { "X-Key": "" },
            },
        });
        let s = Server::parse(&config).expect("設定");
        let err = connect(&s, &client(), &s.secrets(), &quiet())
            .await
            .err()
            .expect("要失敗")
            .message;
        let prefix = format!(
            "Failed to connect to streamable HTTP server \"gone, url: https://127.0.0.1:{port}/mcp\" in auto mode: "
        );
        assert!(err.starts_with(&prefix), "{err}");
        for secret in ["q-77", "hdr-41a-fake"] {
            assert!(!err.contains(secret), "{err}");
        }
    }

    #[tokio::test]
    async fn server_回非_2xx_錯誤不帶秘密() {
        let port = echoing_forbidden();
        let s = Server::parse(&json!({
            "serverName": "deny",
            "connection": {
                "transport": "http",
                "url": format!("https://localhost:{port}/mcp?token=q-77"),
                "headers": { "X-Key": "hdr-41a-fake" },
                "credentialHeaders": { "X-Key": "" },
            },
        }))
        .expect("設定");
        let err = connect(&s, &client(), &s.secrets(), &quiet())
            .await
            .err()
            .expect("要失敗")
            .message;
        assert!(
            err.starts_with("Failed to connect to streamable HTTP server \"deny, url: "),
            "{err}"
        );
        assert!(err.contains("[redacted]"), "反射回來的秘密要換掉：{err}");
        for secret in ["q-77", "hdr-41a-fake"] {
            assert!(!err.contains(secret), "{err}");
        }
    }

    #[tokio::test]
    async fn 只信設定的根() {
        let (port, _log) = start(FakeMcp::with_tools(false, &["a"]));
        let s = server(port, json!({}));
        let config = client_config(&fixture("ca-b.pem")).expect("根");
        let http = HttpClients::new(config, ProxyPolicy::direct());
        let err = connect(&s, &http, &s.secrets(), &quiet())
            .await
            .err()
            .expect("要失敗")
            .message;
        assert!(
            err.starts_with("Failed to connect to streamable HTTP server"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn 呼叫端判斷線就算掉線() {
        let (port, _log) = start(FakeMcp::with_tools(false, &["a"]));
        let s = server(port, json!({}));
        let generation = connect(&s, &client(), &s.secrets(), &quiet())
            .await
            .expect("連得上");
        let pending = tokio::time::timeout(Duration::from_millis(100), generation.down()).await;
        assert!(pending.is_err(), "還連著");
        generation.lost_signal().notify_one();
        tokio::time::timeout(Duration::from_secs(5), generation.down())
            .await
            .expect("判斷線之後 down 要完成");
        tokio::time::timeout(Duration::from_secs(5), generation.close())
            .await
            .expect("收得掉");
    }

    #[tokio::test]
    async fn 池經真連線_取用呼叫重連與關池() {
        let (port, log) = start(FakeMcp::with_tools(false, &["a"]));
        let pool = Pool::new(Http::new(client()), Vec::new(), quiet(), None);
        let s = server(
            port,
            json!({ "reconnect": { "initialDelayMs": 20, "maxDelayMs": 40 } }),
        );
        let (one, two) = tokio::join!(pool.acquire(&s, true), pool.acquire(&s, true));
        let (one, two) = (one.expect("取得到"), two.expect("取得到"));
        assert!(Arc::ptr_eq(&one.shared, &two.shared));
        assert!(one.error.is_none() && two.error.is_none());
        assert_eq!(count(&log, "initialize"), 1, "同一份設定只握手一次");
        assert_eq!(names(&one.shared.listed().expect("有清單").tools), ["a"]);

        let live = one.shared.current().expect("連著");
        assert!(!live.peer.modern);
        let result = live
            .peer
            .peer
            .call_tool_once(CallToolRequestParams::new("a"))
            .await
            .expect("呼叫得到");
        let text = format!("{result:?}");
        assert!(text.contains(r#"\"a\":null"#), "{text}");

        live.lost();
        for _ in 0..400 {
            if one.shared.current().is_some_and(|l| l.generation == 2) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(
            one.shared.current().expect("重連上").generation,
            2,
            "lost() 之後重連"
        );
        assert_eq!(count(&log, "initialize"), 2);

        let (modern_port, _modern_log) = start(FakeMcp::with_tools(true, &["m"]));
        let modern = pool
            .acquire(&server(modern_port, json!({})), true)
            .await
            .expect("取得到");
        assert!(modern.shared.current().expect("連著").peer.modern);

        let deletes = || {
            log.lock()
                .expect("鎖")
                .iter()
                .filter(|r| r.method == "DELETE")
                .count()
        };
        assert_eq!(deletes(), 1, "換代時收掉的那一代刪了它的 session");
        tokio::time::timeout(Duration::from_secs(5), pool.close())
            .await
            .expect("關池在期限內返回");
        assert_eq!(deletes(), 2, "關池刪掉活著那一代的 session");
    }

    #[tokio::test]
    async fn 池經真連線_錯誤照樣遮蔽() {
        let port = echoing_forbidden();
        let pool = Pool::new(Http::new(client()), Vec::new(), quiet(), None);
        let s = Server::parse(&json!({
            "serverName": "deny",
            "connection": {
                "transport": "http",
                "url": format!("https://localhost:{port}/mcp?token=q-77"),
                "headers": { "X-Key": "hdr-41a-fake" },
                "credentialHeaders": { "X-Key": "" },
            },
            "failOnStartupError": true,
        }))
        .expect("設定");
        let err = pool.acquire(&s, true).await.err().expect("要失敗");
        assert!(err.starts_with("Failed to connect"), "{err}");
        for secret in ["q-77", "hdr-41a-fake"] {
            assert!(!err.contains(secret), "{err}");
        }
        tokio::time::timeout(Duration::from_secs(5), pool.close())
            .await
            .expect("關池在期限內返回");
    }

    mod bridge {
        use super::*;
        use nexus_host::mcp::bridge::{Action, Bridge, Command, Outcome};

        fn opened(bridge: &Bridge, open: u64) -> Result<nexus_host::mcp::bridge::Opened, String> {
            match wait_for(
                bridge,
                |o| matches!(o, Outcome::Opened { open: n, .. } if *n == open),
            ) {
                Outcome::Opened { result, .. } => result,
                _ => unreachable!(),
            }
        }

        fn done(bridge: &Bridge, id: u64) -> Result<String, String> {
            match wait_for(
                bridge,
                |o| matches!(o, Outcome::Done { id: n, .. } if *n == id),
            ) {
                Outcome::Done { result, .. } => result,
                _ => unreachable!(),
            }
        }

        /// 收齊 `ids` 各自的 `Done`，照 `ids` 的順序回。幾則 `Done` 排在同一批 `take()`、先後怎麼到都收得齊：
        /// `wait_for` 挑中一則就回，同一批裡其餘的丟掉，並行呼叫的第二個結果會就這樣不見。
        fn done_all(bridge: &Bridge, ids: &[u64]) -> Vec<Result<String, String>> {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let mut got: std::collections::HashMap<u64, Result<String, String>> =
                std::collections::HashMap::new();
            loop {
                for outcome in bridge.take() {
                    if let Outcome::Done { id, result, .. } = outcome {
                        if ids.contains(&id) {
                            got.insert(id, result);
                        }
                    }
                }
                if ids.iter().all(|id| got.contains_key(id)) {
                    return ids
                        .iter()
                        .map(|id| got.remove(id).expect("收齊了"))
                        .collect();
                }
                let left = deadline.saturating_duration_since(std::time::Instant::now());
                let missing: Vec<u64> = ids
                    .iter()
                    .copied()
                    .filter(|id| !got.contains_key(id))
                    .collect();
                assert!(!left.is_zero(), "等不到結果：{missing:?}");
                let mut fd = libc::pollfd {
                    fd: bridge.wake_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                // SAFETY: 指向這個 frame 上一個活著的 pollfd，nfds 是 1。
                unsafe { libc::poll(&mut fd, 1, left.as_millis() as libc::c_int) };
            }
        }

        fn call(bridge: &Bridge, id: u64, open: u64, tool: &str) {
            bridge.send(Command::Request {
                id,
                open,
                method: "tools/call".into(),
                params: json!({ "name": tool, "arguments": { "x": 1 } }),
                wait: None,
            });
        }

        /// rmcp 把結果解成自己的型別再序列化：認得的形狀丟掉規格外的欄位；有不認得的內容區塊型別時整個結果認不得，原樣交回。
        #[test]
        fn 規格外的欄位_認得的形狀丟掉_認不得的原樣() {
            let (port, _log) = start(FakeMcp::with_tools(false, &["odd"]));
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(server(port, json!({}))),
                elicitation: false,
            });
            opened(&bridge, 1).expect("連得上");
            for (id, unknown) in [(10, false), (11, true)] {
                bridge.send(Command::Request {
                    id,
                    open: 1,
                    method: "tools/call".into(),
                    params: json!({ "name": "odd", "arguments": { "unknown": unknown } }),
                    wait: None,
                });
                let result: serde_json::Value =
                    serde_json::from_str(&done(&bridge, id).expect("呼叫成功")).expect("JSON 文字");
                if unknown {
                    assert_eq!(result, common::fake_mcp::odd_result(true));
                } else {
                    assert_eq!(result.get("x-top"), None);
                    assert_eq!(result["content"][0].get("extra"), None);
                }
            }
        }

        #[test]
        fn 綁定_呼叫_收橋() {
            let (port, log) = start(FakeMcp::with_tools(true, &["echo", "slow"]));
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(server(port, json!({}))),
                elicitation: true,
            });
            let listed = opened(&bridge, 1).expect("連得上");
            assert!(listed.warning.is_none());
            let tools: serde_json::Value = serde_json::from_str(&listed.tools).expect("JSON 文字");
            let names: Vec<&str> = tools
                .as_array()
                .expect("陣列")
                .iter()
                .map(|t| t["name"].as_str().expect("名字"))
                .collect();
            assert_eq!(names, ["echo", "slow"]);
            // 工具定義的鍵照 server 送的順序，不排序。
            assert!(
                listed
                    .tools
                    .contains(r#""properties":{"zeta":{},"alpha":{}}"#),
                "{}",
                listed.tools
            );

            call(&bridge, 10, 1, "echo");
            let result: serde_json::Value =
                serde_json::from_str(&done(&bridge, 10).expect("呼叫成功")).expect("JSON 文字");
            assert_eq!(result["content"][0]["text"], r#""echo":{"x":1}"#);
            let sent = log
                .lock()
                .expect("鎖")
                .iter()
                .map(|r| serde_json::from_slice::<serde_json::Value>(&r.body).unwrap_or_default())
                .find(|m| m["method"] == "tools/call")
                .expect("送了 tools/call");
            assert_eq!(
                sent["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
                json!({ "elicitation": { "form": {}, "url": {} } }),
                "新協定每次呼叫帶反問能力"
            );

            call(&bridge, 11, 99, "echo");
            assert!(done(&bridge, 11).is_err_and(|e| e.contains("99")));
            bridge.send(Command::Request {
                id: 12,
                open: 1,
                method: "prompts/list".into(),
                params: json!({}),
                wait: None,
            });
            assert!(done(&bridge, 12).is_err_and(|e| e.contains("prompts/list")));

            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        /// 帶 session 帳的舊協定假 server，與它的帳。
        fn with_sessions() -> (u16, Arc<Mutex<Vec<Request>>>, Arc<Sessions>) {
            let sessions: Arc<Sessions> = Arc::default();
            let mut fake = FakeMcp::with_tools(false, &["echo"]);
            fake.sessions = Some(Arc::clone(&sessions));
            let (port, log) = start(fake);
            (port, log, sessions)
        }

        /// 握手之後的 POST 沒帶 session id，server 就回 400。
        #[test]
        fn 舊協定帶_session_的_server_json_與_sse_都連得上_get_串流與_delete_照原樣交出去() {
            for sse in [false, true] {
                let log: Arc<Mutex<Vec<Request>>> = Arc::default();
                let mut fake = FakeMcp::with_tools(false, &["echo"]);
                fake.sessions = Some(Arc::default());
                fake.sse = sse;
                let inner = handler(fake, Arc::clone(&log));
                let seen = Arc::clone(&log);
                let tls = TlsServer::start(Arc::new(move |request: &Request| {
                    if request.method == "GET" {
                        seen.lock().expect("鎖").push(request.clone());
                        let ping = r#"{"jsonrpc":"2.0","id":"srv-ping","method":"ping"}"#;
                        let body = format!("event: message\ndata: {ping}\n\n");
                        return Response::new(200, "text/event-stream", body);
                    }
                    let message = serde_json::from_slice::<serde_json::Value>(&request.body)
                        .unwrap_or_default();
                    let handshake = ["server/discover", "initialize"]
                        .iter()
                        .any(|m| message["method"] == *m);
                    if !handshake && request.header("mcp-session-id").is_none() {
                        return Response::new(400, "text/plain", "no session");
                    }
                    inner(request)
                }));
                let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
                bridge.send(Command::Open {
                    open: 1,
                    server: Box::new(server(tls.port, json!({}))),
                    elicitation: false,
                });
                let warning = opened(&bridge, 1).expect("綁定").warning;
                assert_eq!(warning, None, "sse={sse}：連得上");
                let answered = |r: &Request| {
                    serde_json::from_slice::<serde_json::Value>(&r.body).unwrap_or_default()["id"]
                        == "srv-ping"
                };
                let got = (0..200).any(|_| {
                    std::thread::sleep(Duration::from_millis(10));
                    log.lock().expect("鎖").iter().any(answered)
                });
                assert!(got, "sse={sse}：GET 串流上的 ping 沒被回答");

                bridge.send(Command::Shutdown);
                wait_for(&bridge, |o| *o == Outcome::Closed);
                let log = log.lock().expect("鎖");
                let answer = log.iter().find(|r| answered(r)).expect("ping 的回答");
                let get = log.iter().find(|r| r.method == "GET").expect("GET");
                let delete = log.iter().find(|r| r.method == "DELETE").expect("DELETE");
                for request in [answer, get, delete] {
                    assert_eq!(request.header("mcp-session-id"), Some("fake-session-1"));
                    assert_eq!(request.header("authorization"), Some("Bearer s3cret-token"));
                }
            }
        }

        /// 收過、還沒被挑走的結果。`Done` 與 `Visibility` 常在同一批 `take()` 裡，[`wait_for`] 會把沒挑中的丟掉。
        struct Held<'a> {
            bridge: &'a Bridge,
            seen: Vec<Outcome>,
        }

        impl Held<'_> {
            fn wait(&mut self, want: impl Fn(&Outcome) -> bool) -> Outcome {
                let deadline = std::time::Instant::now() + Duration::from_secs(10);
                loop {
                    self.seen.extend(self.bridge.take());
                    if let Some(at) = self.seen.iter().position(&want) {
                        return self.seen.remove(at);
                    }
                    let left = deadline.saturating_duration_since(std::time::Instant::now());
                    assert!(!left.is_zero(), "等不到結果，手上有 {:?}", self.seen);
                    std::thread::sleep(Duration::from_millis(5));
                }
            }

            fn visibility(&mut self, open: u64, hidden: bool) {
                self.wait(|o| *o == Outcome::Visibility { open, hidden });
            }

            fn done(&mut self, id: u64) -> Result<String, String> {
                match self.wait(|o| matches!(o, Outcome::Done { id: n, .. } if *n == id)) {
                    Outcome::Done { result, .. } => result,
                    _ => unreachable!(),
                }
            }

            fn call(&mut self, id: u64) -> Result<String, String> {
                call(self.bridge, id, 1, "echo");
                self.done(id)
            }

            /// 等到狀態是 `want`；查狀態的編號從 `first_id` 起。
            fn until_status(&mut self, first_id: u64, want: &str) {
                for id in first_id..first_id + 100 {
                    if self.control(id, Action::Status).expect("查得到")[0]["status"] == want {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                panic!("一直等不到 {want}");
            }

            fn control(&mut self, id: u64, action: Action) -> Result<serde_json::Value, String> {
                self.bridge.send(Command::Control {
                    id,
                    server: "fake".into(),
                    action,
                });
                self.done(id)
                    .map(|text| serde_json::from_str(&text).expect("JSON 文字"))
            }
        }

        #[test]
        fn 放棄後手動重連不動工具_停用_啟用_已開的綁定跟著藏與恢復() {
            let (port, _log, sessions) = with_sessions();
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            // 自動再試隔 `maxDelayMs`：調大，恢復才只可能來自手動重連。
            let config = server(
                port,
                json!({ "reconnect": { "initialDelayMs": 20, "maxDelayMs": 600_000, "maxAttempts": 2 } }),
            );
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(config.clone()),
                elicitation: false,
            });
            opened(&bridge, 1).expect("連得上");
            let mut held = Held {
                bridge: &bridge,
                seen: Vec::new(),
            };
            sessions.reject_all();
            sessions.forget();
            held.call(10).expect_err("過期");
            held.until_status(200, "gave-up");
            let report = held.control(20, Action::Status).expect("查得到");
            assert_eq!(report[0]["maxAttempts"], 2);

            sessions.accept_again();
            held.control(21, Action::Reconnect).expect("重連");
            held.until_status(300, "connected");
            held.call(30).expect("同一個綁定叫得動");
            assert!(
                !held
                    .seen
                    .iter()
                    .any(|o| matches!(o, Outcome::Visibility { .. })),
                "放棄與恢復都不動工具：{:?}",
                held.seen
            );

            let report = held.control(22, Action::Disable).expect("停用");
            assert_eq!(report[0]["status"], "disabled");
            held.visibility(1, true);
            assert_eq!(
                held.call(31).expect_err("停用後叫不動"),
                "mcp-client(fake): server is disabled"
            );
            assert!(held.control(23, Action::Reconnect).is_err());

            bridge.send(Command::Open {
                open: 2,
                server: Box::new(config),
                elicitation: false,
            });
            let late = match held.wait(|o| matches!(o, Outcome::Opened { open: 2, .. })) {
                Outcome::Opened { result, .. } => result.expect("停用中照樣開"),
                _ => unreachable!(),
            };
            assert!(late.hidden);
            assert_eq!(late.warning, None);
            assert!(late.tools.contains("echo"), "{}", late.tools);

            held.control(24, Action::Enable).expect("啟用");
            held.visibility(1, false);
            held.visibility(2, false);
            held.until_status(400, "connected");
            held.call(32).expect("啟用後叫得動");

            bridge.send(Command::Control {
                id: 25,
                server: "nobody".into(),
                action: Action::Status,
            });
            assert_eq!(
                held.done(25).as_deref(),
                Ok("[]"),
                "還沒開過的名字查狀態是空的"
            );
            bridge.send(Command::Control {
                id: 26,
                server: "nobody".into(),
                action: Action::Disable,
            });
            assert!(held.done(26).is_err_and(|e| e.contains("nobody")));
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        /// 沒有人取用、沒有人按重連、沒有人送請求：自己連回來，下一次不等重連的呼叫就成功。中間開的新對話拿到上次的清單。
        #[test]
        fn 放棄之後_server_恢復_沒有任何動作_開著的綁定自己恢復() {
            for fail_on_startup_error in [false, true] {
                let (port, _log, sessions) = with_sessions();
                let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
                let config = server(
                    port,
                    json!({
                        "failOnStartupError": fail_on_startup_error,
                        "reconnect": { "initialDelayMs": 20, "maxDelayMs": 40, "maxAttempts": 2 },
                    }),
                );
                let open = |id: u64| {
                    bridge.send(Command::Open {
                        open: id,
                        server: Box::new(config.clone()),
                        elicitation: false,
                    });
                };
                open(1);
                opened(&bridge, 1).expect("連得上");
                let mut held = Held {
                    bridge: &bridge,
                    seen: Vec::new(),
                };
                sessions.reject_all();
                sessions.forget();
                held.call(10).expect_err("過期");
                held.until_status(200, "gave-up");
                open(2);
                match held.wait(|o| matches!(o, Outcome::Opened { open: 2, .. })) {
                    Outcome::Opened { result, .. } => {
                        let listed = result.expect("手上有清單，不看 failOnStartupError");
                        assert_eq!((listed.warning, listed.hidden), (None, false));
                        assert!(listed.tools.contains("echo"), "{}", listed.tools);
                    }
                    _ => unreachable!(),
                }

                sessions.accept_again();
                held.until_status(400, "connected");
                held.call(30).expect("同一個綁定叫得動");
                bridge.send(Command::Shutdown);
                wait_for(&bridge, |o| *o == Outcome::Closed);
            }
        }

        /// 重連中開的對話拿到最近一代的清單，也算開著：只剩它時放棄之後照樣再試，恢復後自己拿回工具。
        #[test]
        fn 重連中開的對話_放棄後恢復_自己拿回工具() {
            let (port, _log, sessions) = with_sessions();
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            let config = server(
                port,
                json!({ "reconnect": { "initialDelayMs": 1500, "maxDelayMs": 1500, "maxAttempts": 2 } }),
            );
            let open = |id: u64| {
                bridge.send(Command::Open {
                    open: id,
                    server: Box::new(config.clone()),
                    elicitation: false,
                });
            };
            open(1);
            opened(&bridge, 1).expect("連得上");
            let mut held = Held {
                bridge: &bridge,
                seen: Vec::new(),
            };
            sessions.reject_all();
            sessions.forget();
            held.call(10).expect_err("過期");
            let mut id = 20;
            while held.control(id, Action::Status).expect("查得到")[0]["status"] != "reconnecting"
            {
                id += 1;
                assert!(id < 100, "一直等不到重連中");
                std::thread::sleep(Duration::from_millis(5));
            }

            open(2);
            let late = match held.wait(|o| matches!(o, Outcome::Opened { open: 2, .. })) {
                Outcome::Opened { result, .. } => result.expect("照樣開"),
                _ => unreachable!(),
            };
            assert_eq!(late.warning, None);
            assert!(!late.hidden, "還在重連，不是放棄之後才開的");
            assert!(late.tools.contains("echo"), "{}", late.tools);
            bridge.send(Command::Release { open: 1 });
            held.until_status(200, "gave-up");

            sessions.accept_again();
            held.until_status(400, "connected");
            bridge.send(Command::Request {
                id: 101,
                open: 2,
                method: "tools/call".into(),
                params: json!({ "name": "echo", "arguments": { "x": 1 } }),
                wait: None,
            });
            held.done(101).expect("自己拿回工具");
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        fn open_fast(bridge: &Bridge, port: u16, max_attempts: u64) {
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(server(
                    port,
                    json!({ "reconnect": { "initialDelayMs": 20, "maxDelayMs": 40, "maxAttempts": max_attempts } }),
                )),
                elicitation: false,
            });
            opened(bridge, 1).expect("連得上");
        }

        /// 一直呼叫到成功為止（空窗裡會回 `server is disconnected`）；回第一次成功的編號。
        fn call_until_ok(bridge: &Bridge, first_id: u64) -> u64 {
            for id in first_id..first_id + 400 {
                call(bridge, id, 1, "echo");
                if done(bridge, id).is_ok() {
                    return id;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            panic!("一直等不到呼叫成功");
        }

        #[test]
        fn 忘掉_session_沒有等重連的額度_這次失敗_下一次在新一代成功() {
            let (port, log, sessions) = with_sessions();
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            open_fast(&bridge, port, 10);
            call(&bridge, 10, 1, "echo");
            done(&bridge, 10).expect("忘掉之前呼叫成功");
            assert_eq!(sessions.issued(), 1);

            sessions.forget();
            call(&bridge, 11, 1, "echo");
            let err = done(&bridge, 11).expect_err("session 過期，這一次要明確失敗");
            assert!(err.contains("Session expired"), "{err}");
            assert!(!err.contains("fake-session"), "不印 session id：{err}");

            call_until_ok(&bridge, 12);
            assert_eq!(sessions.issued(), 2, "重連成下一代，握手一次");
            assert_eq!(count(&log, "initialize"), 2);
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        #[test]
        fn 兩個並行呼叫同時過期_只重連一次() {
            let (port, log, sessions) = with_sessions();
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            open_fast(&bridge, port, 10);
            sessions.forget();
            call(&bridge, 20, 1, "echo");
            call(&bridge, 21, 1, "echo");
            let [a, b] = <[_; 2]>::try_from(done_all(&bridge, &[20, 21])).expect("兩個結果");
            assert!(a.is_err() && b.is_err(), "{a:?} {b:?}");
            let expired = |r: &Result<String, String>| {
                r.as_ref()
                    .err()
                    .is_some_and(|e| e.contains("Session expired"))
            };
            assert!(expired(&a) || expired(&b), "{a:?} {b:?}");

            call_until_ok(&bridge, 30);
            std::thread::sleep(Duration::from_millis(300));
            assert_eq!(sessions.issued(), 2, "兩次過期只換一次代");
            assert_eq!(count(&log, "initialize"), 2);
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        /// 查狀態時說會不會再試的那個字。
        fn retry_of(bridge: &Bridge, id: u64) -> String {
            let mut held = Held {
                bridge,
                seen: Vec::new(),
            };
            let report = held.control(id, Action::Status).expect("查得到");
            report[0]["retry"].as_str().unwrap_or_default().to_string()
        }

        #[test]
        fn server_持續_404_照退避走到放棄_之後隔一秒才試一次() {
            let (port, log, sessions) = with_sessions();
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            open_fast(&bridge, port, 2);
            sessions.reject_all();
            sessions.forget();
            call(&bridge, 40, 1, "echo");
            let err = done(&bridge, 40).expect_err("過期");
            assert!(err.contains("Session expired"), "{err}");
            Held {
                bridge: &bridge,
                seen: Vec::new(),
            }
            .until_status(200, "gave-up");
            assert_eq!(retry_of(&bridge, 600), "scheduled");
            let handshakes = count(&log, "initialize");
            assert!(handshakes >= 2, "放棄之前至少重連過：{handshakes}");
            // `maxDelayMs` 是 40，下限一秒：照 40 ms 試的話，這段時間會有幾十次。
            std::thread::sleep(Duration::from_millis(2500));
            let retried = count(&log, "initialize") - handshakes;
            assert!((1..=3).contains(&retried), "放棄之後試了 {retried} 次");
            assert!(
                bridge
                    .take()
                    .iter()
                    .all(|o| !matches!(o, Outcome::Log { .. })),
                "再試失敗不記日誌"
            );
            // 放掉最後一個綁定就不再試。
            bridge.send(Command::Release { open: 1 });
            std::thread::sleep(Duration::from_millis(200));
            assert_eq!(retry_of(&bridge, 601), "on-demand");
            let released = count(&log, "initialize");
            std::thread::sleep(Duration::from_millis(1500));
            assert_eq!(count(&log, "initialize"), released, "沒有人用就不再連");
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        /// 沒開重連的不會自己恢復：叫藏著的工具得到的說明叫人開新對話，不說會再試。
        #[test]
        fn 沒開重連_掉線後的說明叫人開新對話() {
            let (port, _log, sessions) = with_sessions();
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(server(port, json!({ "reconnect": { "enabled": false } }))),
                elicitation: false,
            });
            opened(&bridge, 1).expect("連得上");
            let mut held = Held {
                bridge: &bridge,
                seen: Vec::new(),
            };
            sessions.forget();
            held.call(10).expect_err("過期");
            held.visibility(1, true);
            assert_eq!(retry_of(&bridge, 600), "stopped");
            let err = held.call(11).expect_err("不再連");
            assert!(err.contains("start a new conversation"), "{err}");

            // 這時才開的：連不上，手上有上次的清單，照樣說要藏。
            sessions.reject_all();
            bridge.send(Command::Open {
                open: 2,
                server: Box::new(server(port, json!({ "reconnect": { "enabled": false } }))),
                elicitation: false,
            });
            match held.wait(|o| matches!(o, Outcome::Opened { open: 2, .. })) {
                Outcome::Opened { result, .. } => assert!(result.expect("照樣開").hidden),
                _ => unreachable!(),
            }
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        /// 試連（`Probe`）不算有人用：只有它碰過的那一份放棄之後不再試；對話開了就算。
        #[test]
        fn 只有試連過的_放棄之後不再試() {
            let (port, log, sessions) = with_sessions();
            sessions.reject_all();
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            let config = server(
                port,
                json!({ "reconnect": { "initialDelayMs": 20, "maxDelayMs": 40, "maxAttempts": 2 } }),
            );
            let mut held = Held {
                bridge: &bridge,
                seen: Vec::new(),
            };
            let until_given_up = |held: &mut Held| {
                let mut id = 100;
                while held.control(id, Action::Status).expect("查得到")[0]["status"] != "gave-up"
                {
                    id += 1;
                    assert!(id < 500, "一直等不到放棄");
                    std::thread::sleep(Duration::from_millis(20));
                }
                count(&log, "initialize")
            };
            bridge.send(Command::Probe {
                id: 1,
                server: Box::new(config.clone()),
                elicitation: false,
            });
            let probed = held.done(1).expect("連不上只帶警告");
            assert!(!probed.contains("null"), "{probed}");
            let given_up = until_given_up(&mut held);
            std::thread::sleep(Duration::from_millis(1500));
            assert_eq!(count(&log, "initialize"), given_up, "沒有對話開著就不再連");

            bridge.send(Command::Open {
                open: 1,
                server: Box::new(config),
                elicitation: false,
            });
            held.wait(|o| matches!(o, Outcome::Opened { open: 1, .. }));
            let given_up = until_given_up(&mut held);
            std::thread::sleep(Duration::from_millis(1500));
            assert!(count(&log, "initialize") > given_up, "有對話開著就再試");
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        /// 沒帶 session id 的 404（server 不發 session id）不是過期：這一次失敗，連線不動。
        #[test]
        fn 沒有_session_id_的_404_不算過期() {
            let log: Arc<Mutex<Vec<Request>>> = Arc::default();
            let inner = handler(FakeMcp::with_tools(false, &["echo"]), Arc::clone(&log));
            let server_fake = TlsServer::start(Arc::new(move |request: &Request| {
                let body: serde_json::Value =
                    serde_json::from_slice(&request.body).unwrap_or_default();
                if body["method"] == "tools/call" {
                    return Response::empty(404);
                }
                let mut response = (*inner)(request);
                response.headers.retain(|(k, _)| k != "Mcp-Session-Id");
                response
            }));
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            open_fast(&bridge, server_fake.port, 10);
            call(&bridge, 50, 1, "echo");
            let err = done(&bridge, 50).expect_err("404");
            assert!(!err.contains("Session expired"), "{err}");
            std::thread::sleep(Duration::from_millis(300));
            assert_eq!(count(&log, "initialize"), 1, "沒有重連");
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        #[test]
        fn 取消當場回_逾時回錯() {
            let (port, log) = start(FakeMcp::with_tools(false, &["slow"]));
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(server(port, json!({ "toolCallTimeoutMs": 300 }))),
                elicitation: false,
            });
            opened(&bridge, 1).expect("連得上");
            let started = std::time::Instant::now();
            call(&bridge, 1, 1, "slow");
            let err = done(&bridge, 1).expect_err("逾時");
            assert!(err.contains("timeout"), "{err}");
            assert!(started.elapsed() < Duration::from_secs(2));

            bridge.send(Command::Open {
                open: 2,
                server: Box::new(server(port, json!({}))),
                elicitation: false,
            });
            opened(&bridge, 2).expect("連得上");
            let started = std::time::Instant::now();
            call(&bridge, 2, 2, "slow");
            // 第一次是上面逾時的那個。
            assert!(
                (0..200).any(|_| {
                    std::thread::sleep(Duration::from_millis(5));
                    count(&log, "tools/call") == 2
                }),
                "送到了才取消"
            );
            bridge.send(Command::Cancel { id: 2 });
            assert_eq!(done(&bridge, 2), Err("cancelled".into()));
            assert!(started.elapsed() < Duration::from_secs(2));
            let notified = (0..100).any(|_| {
                std::thread::sleep(Duration::from_millis(10));
                log.lock().expect("鎖").iter().any(|r| {
                    let m =
                        serde_json::from_slice::<serde_json::Value>(&r.body).unwrap_or_default();
                    m["method"] == "notifications/cancelled" && m["params"]["reason"] == "cancelled"
                })
            });
            assert!(notified, "取消要通知 server");
            drop(bridge);
        }

        #[test]
        fn 連不上照樣綁定_呼叫回斷線() {
            let refused = RefusedPort::hold();
            let port = refused.port;
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(server(port, json!({ "reconnect": { "enabled": false } }))),
                elicitation: true,
            });
            let listed = opened(&bridge, 1).expect("沒要求失敗就照樣綁定");
            assert_eq!(listed.tools, "[]");
            let warning = listed.warning.expect("帶原因");
            assert!(warning.starts_with("Failed to connect"), "{warning}");
            assert!(!warning.contains("s3cret-token"));
            call(&bridge, 1, 1, "echo");
            let err = done(&bridge, 1).expect_err("斷線");
            assert!(
                err.starts_with("mcp-client(fake): server is disconnected"),
                "{err}"
            );

            bridge.send(Command::Open {
                open: 2,
                server: Box::new(server(port, json!({ "failOnStartupError": true }))),
                elicitation: true,
            });
            let err = opened(&bridge, 2).expect_err("要求失敗就回錯");
            assert!(err.starts_with("Failed to connect"), "{err}");
        }

        /// 從沒連上過的沒有工具可藏：不說要藏，再 `open` 就會再連；停用中的才說。
        #[test]
        fn 從沒連上過的_只有停用中說要藏() {
            let refused = RefusedPort::hold();
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            let config = server(refused.port, json!({ "reconnect": { "enabled": false } }));
            let mut held = Held {
                bridge: &bridge,
                seen: Vec::new(),
            };
            for (open, disabled) in [(1, false), (2, true)] {
                if disabled {
                    held.control(20, Action::Disable).expect("停用");
                }
                bridge.send(Command::Open {
                    open,
                    server: Box::new(config.clone()),
                    elicitation: false,
                });
                let done =
                    |o: &Outcome| matches!(o, Outcome::Opened { open: at, .. } if *at == open);
                match held.wait(done) {
                    Outcome::Opened { result, .. } => {
                        let listed = result.expect("照樣開");
                        assert!(listed.warning.is_some());
                        assert_eq!(listed.hidden, disabled);
                    }
                    _ => unreachable!(),
                }
            }
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| *o == Outcome::Closed);
        }

        /// 綁定還沒落定就放掉（`service.rs` 的 open 被取消）：交出 `Opened` 之前處理到的放掉是空操作，綁定照樣記下；
        /// 收到 `Opened` 之後再送的那一次才放掉。假 server 扣住握手的第一個請求，放行之前（或 rmcp 版本探測逾時改送
        /// `initialize` 之前）取用落定不了；橋照順序處理命令，跟在放掉後面的探測請求一回來，就表示放掉已經處理過，這時才放行握手。
        #[test]
        fn 綁定落定之前就放掉_是空操作_收到_opened_之後再放掉才生效() {
            let (go, held) = std::sync::mpsc::channel::<()>();
            let hold = Mutex::new(Some(held));
            let inner = handler(FakeMcp::with_tools(false, &["echo"]), Arc::default());
            let port = TlsServer::start(Arc::new(move |request: &Request| {
                let first = hold.lock().expect("鎖").take();
                if let Some(held) = first {
                    let _ = held.recv();
                }
                inner(request)
            }))
            .port;
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(server(port, json!({}))),
                elicitation: true,
            });
            bridge.send(Command::Release { open: 1 });
            call(&bridge, 9, 1, "echo");
            assert_eq!(done(&bridge, 9), Err("沒有這個綁定（1）".to_string()));
            go.send(()).expect("放行握手");
            opened(&bridge, 1).expect("放掉之後照樣交 Opened");
            call(&bridge, 1, 1, "echo");
            let first = done(&bridge, 1);
            assert!(first.is_ok(), "第一次放掉是空操作，綁定還在：{first:?}");
            bridge.send(Command::Release { open: 1 });
            call(&bridge, 2, 1, "echo");
            assert_eq!(done(&bridge, 2), Err("沒有這個綁定（1）".to_string()));
        }

        const MAX: usize = 16 * 1024 * 1024;
        /// SSE 一個事件的大小另外算進 `event: message` 一行、`data: ` 前綴與兩個換行，所以資料最多比上限少這麼多。
        const SSE_FRAMING: usize = "event: message\n".len() + "data: ".len() + 1;
        const TOO_LARGE_CALL: &str = "mcp-client(fake): response exceeded the size limit of 16 MiB — this call failed; the connection stays up";
        const CUT_CALL: &str = "mcp-client(fake): response stream closed before its final response";

        fn sized(sse: bool, head: &str, tail: &str, len: usize) -> Response {
            let pad = len - head.len() - tail.len();
            let json = format!("{head}{}{tail}", "x".repeat(pad));
            if sse {
                let body = format!("event: message\ndata: {json}\n\n");
                Response::new(200, "text/event-stream", body)
            } else {
                Response::new(200, "application/json", json)
            }
        }

        fn cut(sse: bool) -> Response {
            let (kind, body) = if sse {
                ("text/event-stream", "event: message\ndata: {")
            } else {
                ("application/json", "{")
            };
            let mut response = Response::new(200, kind, body);
            response.cut_body = true;
            response
        }

        #[derive(Clone, Copy)]
        enum List {
            Normal,
            Cut,
            Sized(usize),
        }

        fn sizing(sse: bool, list: List) -> (TlsServer, Arc<Mutex<Vec<Request>>>) {
            let log: Arc<Mutex<Vec<Request>>> = Arc::default();
            let mut fake = FakeMcp::with_tools(true, &["sized", "cut", "resume"]);
            fake.sse = sse;
            let inner = handler(fake, Arc::clone(&log));
            let seen = Arc::clone(&log);
            let answer = |sse: bool, call: &serde_json::Value| {
                let head = format!(
                    r#"{{"jsonrpc":"2.0","id":{},"result":{{"resultType":"complete","isError":false,"content":[{{"type":"text","text":""#,
                    call["id"]
                );
                let bytes = call["params"]["arguments"]["bytes"].as_u64().unwrap_or(0);
                sized(sse, &head, r#""}]}}"#, bytes as usize)
            };
            let interrupted: Mutex<serde_json::Value> = Mutex::default();
            let tls = TlsServer::start(Arc::new(move |request: &Request| {
                let m =
                    serde_json::from_slice::<serde_json::Value>(&request.body).unwrap_or_default();
                let id = &m["id"];
                if request.method == "GET" {
                    seen.lock().expect("鎖").push(request.clone());
                    return answer(true, &interrupted.lock().expect("鎖"));
                }
                match (m["method"].as_str(), m["params"]["name"].as_str(), list) {
                    (Some("tools/list"), _, List::Cut) => cut(sse),
                    (Some("tools/list"), _, List::Sized(bytes)) => {
                        let head = format!(
                            r#"{{"jsonrpc":"2.0","id":{id},"result":{{"resultType":"complete","tools":[{{"name":"a","inputSchema":{{"type":"object"}},"description":""#
                        );
                        sized(sse, &head, r#""}]}}"#, bytes)
                    }
                    (Some("tools/call"), Some("cut"), _) => cut(sse),
                    (Some("tools/call"), Some("resume"), _) => {
                        *interrupted.lock().expect("鎖") = m.clone();
                        let note = r#"{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"x"}}"#;
                        let body = format!("id: 7\nevent: message\ndata: {note}\n\ndata: {{");
                        let mut response = Response::new(200, "text/event-stream", body);
                        response.cut_body = true;
                        response
                    }
                    (Some("tools/call"), Some("sized"), _) => answer(sse, &m),
                    _ => inner(request),
                }
            }));
            (tls, log)
        }

        fn request_sized(bridge: &Bridge, id: u64, tool: &str, bytes: usize) {
            bridge.send(Command::Request {
                id,
                open: 1,
                method: "tools/call".into(),
                params: json!({ "name": tool, "arguments": { "bytes": bytes } }),
                wait: None,
            });
        }

        fn assert_filled(result: Result<String, String>, bytes: usize) {
            let result: serde_json::Value =
                serde_json::from_str(&result.expect("剛好不超過照收")).expect("JSON 文字");
            let text = result["content"][0]["text"].as_str().expect("文字");
            assert!(text.len() > bytes - 200 && text.bytes().all(|b| b == b'x'));
        }

        fn discovered(log: &Mutex<Vec<Request>>) -> usize {
            count(log, "server/discover")
        }

        #[test]
        fn 一則回應超過上限講太大_中途斷線照原句_剛好不超過照收_同一代照用() {
            for sse in [false, true] {
                let (tls, log) = sizing(sse, List::Normal);
                let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
                bridge.send(Command::Open {
                    open: 1,
                    server: Box::new(server(tls.port, json!({}))),
                    elicitation: false,
                });
                opened(&bridge, 1).expect("連得上");
                let most = if sse { MAX - SSE_FRAMING } else { MAX };

                request_sized(&bridge, 1, "sized", most);
                assert_filled(done(&bridge, 1), most);

                request_sized(&bridge, 2, "sized", most + 1);
                assert_eq!(done(&bridge, 2), Err(TOO_LARGE_CALL.into()), "sse={sse}");

                call(&bridge, 3, 1, "cut");
                let err = done(&bridge, 3).expect_err("斷線");
                assert!(!err.contains("size limit"), "sse={sse}: {err}");
                if sse {
                    assert_eq!(err, CUT_CALL);
                }

                request_sized(&bridge, 4, "sized", most + 1);
                call(&bridge, 5, 1, "cut");
                request_sized(&bridge, 6, "sized", 1000);
                let mut got = done_all(&bridge, &[4, 5, 6]).into_iter();
                assert_eq!(got.next(), Some(Err(TOO_LARGE_CALL.into())), "sse={sse}");
                let err = got.next().and_then(Result::err).expect("斷線");
                assert!(!err.contains("size limit"), "sse={sse}: {err}");
                got.next().expect("第三個").expect("沒超限的照收");

                assert_eq!(discovered(&log), 1, "單次失敗不判掉線，不重連");
            }
        }

        #[test]
        fn 新舊協定的工具呼叫與讀資源_sse_超限講太大_斷線照原句() {
            for modern in [true, false] {
                let mut fake = FakeMcp::with_tools(modern, &["big", "cut"]);
                fake.sse = true;
                let inner = handler(fake, Arc::default());
                let tls = TlsServer::start(Arc::new(move |request: &Request| {
                    let m = serde_json::from_slice::<serde_json::Value>(&request.body)
                        .unwrap_or_default();
                    let target = [&m["params"]["name"], &m["params"]["uri"]];
                    if target.iter().any(|t| **t == "big") {
                        let body = format!("data: {}\n\n", "x".repeat(MAX));
                        Response::new(200, "text/event-stream", body)
                    } else if target.iter().any(|t| **t == "cut") {
                        cut(true)
                    } else {
                        inner(request)
                    }
                }));
                let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
                bridge.send(Command::Open {
                    open: 1,
                    server: Box::new(server(tls.port, json!({}))),
                    elicitation: false,
                });
                assert_eq!(opened(&bridge, 1).expect("綁定").warning, None);
                for (method, key) in [("tools/call", "name"), ("resources/read", "uri")] {
                    for (target, expected) in [("big", TOO_LARGE_CALL), ("cut", CUT_CALL)] {
                        bridge.send(Command::Request {
                            id: 1,
                            open: 1,
                            method: method.into(),
                            params: json!({ key: target }),
                            wait: None,
                        });
                        let got = done(&bridge, 1);
                        assert_eq!(got, Err(expected.into()), "modern={modern} {method}");
                    }
                }
            }
        }

        #[test]
        fn 續傳串流帶上_last_event_id_那裡的超限認不出是哪次呼叫_剛好不超過照收() {
            let (tls, log) = sizing(true, List::Normal);
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(server(tls.port, json!({}))),
                elicitation: false,
            });
            opened(&bridge, 1).expect("連得上");
            let most = MAX - SSE_FRAMING;
            request_sized(&bridge, 1, "resume", most + 1);
            assert_eq!(done(&bridge, 1), Err(CUT_CALL.into()));
            request_sized(&bridge, 2, "resume", most);
            assert_filled(done(&bridge, 2), most);
            let log = log.lock().expect("鎖");
            let gets: Vec<_> = log.iter().filter(|r| r.method == "GET").collect();
            assert_eq!(gets.len(), 2, "兩次呼叫各續傳一次");
            assert!(gets.iter().all(|r| r.header("last-event-id") == Some("7")));
        }

        #[test]
        fn 列工具的回應超過上限連不上_原因講太大_斷線不講() {
            for sse in [false, true] {
                for (list, too_large) in [(List::Sized(MAX + 1), true), (List::Cut, false)] {
                    let (tls, _log) = sizing(sse, list);
                    let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
                    let extra = json!({ "reconnect": { "enabled": false } });
                    bridge.send(Command::Open {
                        open: 1,
                        server: Box::new(server(tls.port, extra)),
                        elicitation: false,
                    });
                    let warning = opened(&bridge, 1)
                        .expect("沒要求失敗就照樣綁定")
                        .warning
                        .expect("帶原因");
                    assert!(warning.starts_with("Failed to load tools"), "{warning}");
                    assert_eq!(
                        warning.contains("size limit") || warning.contains("maximum size"),
                        too_large,
                        "sse={sse}: {warning}"
                    );
                    if sse && too_large {
                        assert!(
                            warning.ends_with("response exceeded the size limit of 16 MiB"),
                            "{warning}"
                        );
                    }
                }
            }
        }

        #[test]
        fn http_4xx_主體超過_64_kib_不說成回應太大() {
            let inner = handler(FakeMcp::with_tools(true, &["x"]), Arc::default());
            let tls = TlsServer::start(Arc::new(move |request: &Request| {
                let m =
                    serde_json::from_slice::<serde_json::Value>(&request.body).unwrap_or_default();
                if m["method"] == "tools/call" {
                    return Response::new(403, "text/html", "e".repeat(70_000));
                }
                inner(request)
            }));
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(server(tls.port, json!({}))),
                elicitation: false,
            });
            opened(&bridge, 1).expect("連得上");
            call(&bridge, 1, 1, "x");
            let err = done(&bridge, 1).expect_err("403");
            assert!(!err.contains("size limit"), "{err}");
            assert!(err.contains("maximum size of 65536 bytes"), "{err}");
        }

        /// server 對 `tools/call` 的 `reflect` 回 403，主體照抄 query 與 `x-key` 標頭：橋回的錯要換掉這一列的秘密。
        #[test]
        fn 呼叫的錯誤不帶秘密() {
            let log: Arc<Mutex<Vec<Request>>> = Arc::default();
            let inner = handler(FakeMcp::with_tools(true, &["reflect"]), log);
            let tls = TlsServer::start(Arc::new(move |request: &Request| {
                let message =
                    serde_json::from_slice::<serde_json::Value>(&request.body).unwrap_or_default();
                if message["params"]["name"] == "reflect" {
                    let body = format!(
                        "denied {} {}",
                        request.path,
                        request.header("x-key").unwrap_or("")
                    );
                    return Response::new(403, "text/plain", body);
                }
                inner(request)
            }));
            let s = Server::parse(&json!({
                "serverName": "deny",
                "connection": {
                    "transport": "http",
                    "url": format!("https://localhost:{}/mcp?token=q-77", tls.port),
                    "headers": { "X-Key": "hdr-41a-fake" },
                    "credentialHeaders": { "X-Key": "" },
                },
            }))
            .expect("設定");
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(s),
                elicitation: false,
            });
            opened(&bridge, 1).expect("連得上");
            call(&bridge, 1, 1, "reflect");
            let err = done(&bridge, 1).expect_err("403");
            assert!(err.contains("[redacted]"), "反射回來的秘密要換掉：{err}");
            for secret in ["q-77", "hdr-41a-fake"] {
                assert!(!err.contains(secret), "{err}");
            }
        }
    }
}

/// `credentialHeaders`（header 名 → prefix）的規則。拒絕的訊息只講欄位與名字，不帶值。
mod credential_headers {
    use nexus_host::mcp::config::Server;
    use serde_json::{json, Value};

    fn config(headers: Value, credential_headers: Option<Value>) -> Value {
        let mut connection =
            json!({ "transport": "http", "url": "https://h/x", "headers": headers });
        if let Some(listed) = credential_headers {
            connection["credentialHeaders"] = listed;
        }
        json!({ "serverName": "a", "connection": connection })
    }

    #[track_caller]
    fn reject(headers: Value, credential_headers: Option<Value>, expect: &str) {
        let err = Server::parse(&config(headers, credential_headers)).expect_err("要拒絕");
        assert!(err.contains(expect), "{err} 不含 {expect}");
        assert!(!err.contains("FAKE"), "錯誤不帶 header 值：{err}");
    }

    #[test]
    fn headers_不是空的時候_欄位一定要在() {
        reject(
            json!({ "X-Key": "FAKE-key-000001" }),
            None,
            "connection.credentialHeaders 要在",
        );
        Server::parse(&config(
            json!({ "X-Key": "FAKE-key-000001" }),
            Some(json!({})),
        ))
        .expect("明寫 {} 收：沒有憑證");
        let no_headers = json!({
            "serverName": "a",
            "connection": { "transport": "http", "url": "https://h/x" },
        });
        Server::parse(&no_headers).expect("沒有 headers 就不必有這個欄位");
    }

    #[test]
    fn 授權用的_header_一定要列() {
        for name in ["Authorization", "authorization", "Proxy-Authorization"] {
            reject(
                json!({ (name): "Bearer FAKE-token-0001" }),
                Some(json!({})),
                "授權用的 header",
            );
        }
        Server::parse(&config(
            json!({ "Authorization": "Bearer FAKE-token-0001" }),
            Some(json!({ "authorization": "Bearer " })),
        ))
        .expect("列了（鍵不分大小寫）就收");
    }

    #[test]
    fn 鍵與值的檢查() {
        let headers = || json!({ "X-Key": "pre-FAKE-key-000001" });
        reject(
            headers(),
            Some(json!({ "X-Other": "" })),
            "不在 connection.headers 裡",
        );
        reject(headers(), Some(json!({ "X-Key": "nope-" })), "prefix 開頭");
        reject(headers(), Some(json!({ "X-Key": 7 })), "要是字串");
        reject(headers(), Some(json!(["X-Key"])), "要是物件");
        reject(
            headers(),
            Some(json!({ "bad name": "" })),
            "connection.credentialHeaders 有不合法的名稱",
        );
        reject(
            json!({ "X-Key": "pre-FAKE" }),
            Some(json!({ "X-Key": "pre-" })),
            "connection.headers.X-Key（憑證）",
        );
        reject(
            json!({ "X-Key": "pre-" }),
            Some(json!({ "X-Key": "pre-" })),
            "connection.headers.X-Key（憑證）",
        );
        reject(
            json!({ "X-Key": "pre- FAKE-key-000001 " }),
            Some(json!({ "X-Key": "pre-" })),
            "頭尾有空白",
        );
        reject(
            headers(),
            Some(json!({ "X-Key": "pre-", "x-key": "pre-" })),
            "同一個 header 名",
        );
        reject(
            json!({ "X-Key": "pre-FAKE-key-000001", "x-key": "pre-FAKE-key-000002" }),
            Some(json!({ "X-Key": "pre-" })),
            "是同一個 header 寫了兩次",
        );
        Server::parse(&config(headers(), Some(json!({ "X-Key": "pre-" })))).expect("合法");
    }

    #[test]
    fn 池的鍵_空的與沒給同一把_prefix_與憑證鍵各換一把() {
        let key = |headers: Value, listed: Option<Value>| {
            Server::parse(&config(headers, listed))
                .expect("設定")
                .pool_key(true)
        };
        assert_eq!(
            key(json!({}), None),
            key(json!({}), Some(json!({}))),
            "headers 是空的時候，沒給與 {{}} 是同一把"
        );
        let headers = || json!({ "A-Key": "pre-FAKE-key-000001", "B-Key": "pre-FAKE-key-000002" });
        let both = key(headers(), Some(json!({ "A-Key": "pre-", "B-Key": "pre-" })));
        assert_eq!(
            both,
            key(headers(), Some(json!({ "b-key": "pre-", "a-key": "pre-" }))),
            "鍵的順序與大小寫不計"
        );
        assert_ne!(
            both,
            key(headers(), Some(json!({ "A-Key": "pre-" }))),
            "憑證鍵不同是另一把"
        );
        assert_ne!(
            key(headers(), Some(json!({ "A-Key": "pre-" }))),
            key(headers(), Some(json!({ "A-Key": "" }))),
            "prefix 不同是另一把"
        );
        assert_ne!(
            key(headers(), Some(json!({}))),
            both,
            "沒標憑證與標了是另一把"
        );
    }
}
