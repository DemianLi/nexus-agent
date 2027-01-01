//! 宿主的單執行緒迴圈與 MCP 連線之間的橋：一條自己的執行緒跑 tokio 的 current_thread 執行環境，連線池、監督者與每次請求都在那裡。
//!
//! - 宿主那一側送 [`Command`]（無界通道，送了就回，不會卡住宿主迴圈）；橋把結果 [`Outcome`] 排進收件匣、寫一個位元組叫醒宿主
//!   （[`crate::wake`]），宿主醒來 [`Bridge::take`] 取走。
//! - 一次綁定（[`Command::Open`]）向池取一份連線，記成 `open` 編號；放掉（[`Command::Release`]）只是忘掉編號，池裡的連線照留（池的規則）。
//! - 那份連線的工具要藏或放回來時（[`Shared::hidden`]），對每個綁定交一則 [`Outcome::Visibility`]。
//! - 一次請求（[`Command::Request`]）送到那份連線**當下**活著的一代：停用中回 `server is disabled`；空窗先重連（[`Shared::reconnected`]），最多等這一句話剩的額度（[`super::wait`]），等不到回 `server is disconnected`；
//!   **確定沒執行**的失敗（[`NotSent`]）換到另一條新的連線再送一次，只送一次；其餘的一律不重送。失敗是哪一種寫在 [`Report::failure`]。
//!   沒開重連或收不乾淨時不等，後面另接這一份會怎麼恢復的說明（[`disconnected`]）；
//!   transport 已經關了的錯誤讓那一代判掉線，交給監督者重連。rmcp 3.9 的 HTTP transport 握手之後不會因 server 而關，所以另外認兩種：帶著 session id 的請求收到 404，與建立連線就失敗的（被拒、解不了名字、TLS、逾時）
//!   也讓那一代判掉線。判了掉線的那一代不再收新的請求，已經送出去的各自等到自己的回應才收（`pool` 的 `linger`）；跟著轉址走之後才失敗的算可能已經執行（`connection` 的 `after_redirect`）。其餘的單次請求失敗（逾時、server 回錯、回應太大、這一則的 SSE 串流斷掉）不算掉線。
//! - stdio 的請求逾時、被取消或送不出去之後探一次活（[`probe`]）：探活也沒回應，或也送不出去而 transport 過一下還沒關，才判那一代卡死，收掉子行程、重連。
//! - 結果以 JSON 文字交回：宿主的框有巢狀上限，MCP 的酬載不受它限。送回對話行程的文字有三條出口，都先遮蔽這一份的秘密（[`super::redact`]）：結果與工具清單在序列化成文字之前走 `outgoing`／`outgoing_tools`，instructions 走 `Shared::redact_text`，錯誤走 `Shared::scrub`。連線診斷在 `connection::connect` 回錯之前就 `scrub` 過。
//! - [`Command::Shutdown`] 或宿主那一側丟掉 [`Bridge`]：取消還在跑的請求、關池（每一份照監督者的收線期限），最後交一則 [`Outcome::Closed`]。
//!   丟掉 [`Bridge`] 會等橋收完（最多 [`CLOSE_WAIT`]），宿主才接著結束行程。

use std::collections::HashMap;
use std::io;
use std::os::fd::RawFd;
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::Duration;

use rmcp::model::{
    CancelledNotification, CancelledNotificationParam, ClientRequest, ListToolsRequest,
};
use rmcp::service::{PeerRequestOptions, ServiceError};
use rmcp::transport::streamable_http_client::StreamableHttpError;
use tokio::sync::{mpsc, oneshot};
use tokio::task::AbortHandle;
use tokio::time::Instant;

use super::config::Server;
use super::connection::{
    call_meta, describe, too_large, Generation, Http, MAX_RESPONSE_BYTES, TOO_LARGE,
};
use super::pool::{
    InUse, Live, Log, Pool, Retry, Shared, Status, FIRST_CONNECT_WAIT, POOL_CLOSE_TIMEOUT,
};
use super::stdio::REAP_BUDGET;
use super::supervisor::GENERATION_CLOSE_TIMEOUT;
use super::wait::{Budget, Spent, Wait};
use crate::json::Value;
use crate::tls::HttpClients;
use crate::wake::{Wake, Waker};

/// 丟掉 [`Bridge`] 時最多等橋收完多久，之後放行、由 `PR_SET_PDEATHSIG` 與監督行程掃 session 兜底。
///
/// 比 [`GENERATION_CLOSE_TIMEOUT`]（每一份連線的收線期限，內含 [`REAP_BUDGET`] 的 SIGTERM→SIGKILL 梯度）長，
/// 所以任何一份在自己的期限內收完或被放棄，宿主都等得到橋回來；比監督行程預設的 `--eof-grace-ms`（6000，在宿主讀到控制通道 EOF 時起算，宿主沒有參數接它）短，
/// 所以宿主先自己放行，不會被監督行程的 SIGTERM 搶先。對監督行程那一側只寫註解、不斷言（那個值在 `supervisor/`，不在這裡）。
/// 池整體的 `POOL_CLOSE_TIMEOUT`（6000）比這個長（編譯期斷言）：池收得慢時宿主會先逾時放行。
pub const CLOSE_WAIT: Duration = Duration::from_millis(5500);
const _: () = assert!(CLOSE_WAIT.as_millis() > GENERATION_CLOSE_TIMEOUT.as_millis());
const _: () = assert!(CLOSE_WAIT.as_millis() > REAP_BUDGET.as_millis());
const _: () = assert!(CLOSE_WAIT.as_millis() < POOL_CLOSE_TIMEOUT.as_millis());

/// 宿主那一側送進橋的事。
#[derive(Debug)]
pub enum Command {
    /// 向池取這份設定的連線，記成 `open`。手上有清單就不等連線。
    Open {
        open: u64,
        server: Box<Server>,
        elicitation: bool,
    },
    /// 試連：向池取一次這份設定的連線，只看連不連得上，不記綁定（所以沒有要放掉的）。交一則 `Done`：
    /// 成功是 `{"warning": <原因> | null}` 的 JSON 文字，`Err` 是寫了 `failOnStartupError` 的那一份的取用錯誤。
    /// `mcp/client` 的 `probe` 送它，宿主只放行前台。
    Probe {
        id: u64,
        server: Box<Server>,
        elicitation: bool,
    },
    /// 送一次請求到 `open` 那份連線。`method` 只收 [`REQUEST_METHODS`]。
    Request {
        id: u64,
        open: u64,
        method: String,
        params: Value,
        /// 這一句話還能等多久重連；沒給就不等。
        wait: Option<Wait>,
    },
    /// 取消一次還在跑的請求：它照樣交一則 `Done`（`Err("cancelled")`）；已經結束的不理。
    Cancel { id: u64 },
    /// 對池裡叫 `server` 這個名字的每一份做 `action`，交一則 `Done`：成功是 `[{"label","status","attempt","maxAttempts","retry"?,"failure"?}]` 的 JSON 文字，照建立順序；原因只有代碼、HTTP 狀態碼與時間，沒有錯誤原文。
    /// `mcp/client` 的 `control` 送它，宿主只放行前台（`crate::host::calls::FRONT_ONLY`）。
    Control {
        id: u64,
        server: String,
        action: Action,
    },
    /// 忘掉 `open`。還在跑的請求照跑完。
    ///
    /// 橋交出這個 `open` 的 [`Outcome::Opened`] 之前處理到的是空操作：`Opened` 照樣交出，取用成功的照樣記下綁定。
    /// 要放掉一個還沒落定的綁定，收到它的 `Opened` 之後再送一次；已經忘掉的編號再送也是空操作
    /// （[`super::service::Client`] 在 `cancel` 送第一次、在 `deliver` 收到 `Opened` 時補送）。
    Release { open: u64 },
    /// 收掉整座橋。
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Status,
    Reconnect,
    Disable,
    Enable,
}

/// 橋交回宿主那一側的事。
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// 取用的結果。連不上但沒寫 `failOnStartupError` 時照樣是 `Ok`，`warning` 帶原因、清單可能是空的。
    Opened {
        open: u64,
        result: Result<Opened, String>,
    },
    /// 一個已經交過 `Opened` 的綁定，它的工具要藏起來或放回來。
    Visibility { open: u64, hidden: bool },
    /// 一次請求（或 [`Command::Control`]、[`Command::Probe`]）的結果：成功是 JSON 文字。
    Done {
        id: u64,
        result: Result<String, String>,
        /// 只有 [`Command::Request`] 填，其餘是預設值。
        report: Report,
    },
    /// 記一行日誌（監督者的進度、放棄）。
    Log { error: bool, line: String },
    /// 橋收完了，之後不會再有任何結果。
    Closed,
}

/// 一次請求沒有結果的原因。只有宿主自己判得出來的在這裡；server 回答的錯誤（`isError`、JSON-RPC 錯誤、4xx）不算，只有文字。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// 沒有活著的連線；確定沒執行。
    Unreachable,
    /// 送出後斷線，或分不出送出了沒：可能已經執行。
    Interrupted,
    /// 超過執行時限：可能還在執行。
    Timeout,
    /// server 回了，但結果太大、解不開或不合格式：已經執行。
    Unusable,
    /// 目前這條連線的清單裡沒有這個工具；沒有送出。
    ToolGone,
    /// 管理者停用了；沒有送出。
    Disabled,
}

impl Failure {
    /// 線上的寫法，跟 `harness/packages/nexus-mcp-pool/src/call-failure.ts` 一致。
    pub fn as_str(self) -> &'static str {
        match self {
            Failure::Unreachable => "unreachable",
            Failure::Interrupted => "interrupted",
            Failure::Timeout => "timeout",
            Failure::Unusable => "unusable",
            Failure::ToolGone => "tool_gone",
            Failure::Disabled => "disabled",
        }
    }
}

/// 一次請求的結果以外，呼叫端要知道的。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Report {
    pub failure: Option<Failure>,
    /// 這一句話等重連的帳；請求沒帶額度就沒有。
    pub spent: Option<Spent>,
}

/// 一次取用拿到的清單。
#[derive(Debug, PartialEq, Eq)]
pub struct Opened {
    /// `tools/list` 列出的工具，JSON 文字（陣列）。
    pub tools: String,
    /// 帶出處標頭的指引；沒有是空字串。
    pub instructions: String,
    pub warning: Option<String>,
    /// 取用當下工具要不要藏著；之後的變化走 [`Outcome::Visibility`]。
    pub hidden: bool,
}

pub const REQUEST_METHODS: [&str; 4] = [
    "tools/call",
    "resources/list",
    "resources/templates/list",
    "resources/read",
];

/// 宿主那一側握著的橋。丟掉它等於送 [`Command::Shutdown`]，再等橋收完，最多 [`CLOSE_WAIT`]。
///
/// **丟掉會阻塞**：宿主迴圈還在跑的時候不要丟（kernel 有執行期卸載服務的路，今天沒有人呼叫；接上之後，丟掉會讓宿主迴圈停最多 [`CLOSE_WAIT`]）。
/// 不能在橋自己的執行緒或它的 runtime 裡丟：那會自己等自己，等滿上限。今天只有 `Client` 持有，在宿主主執行緒丟。
pub struct Bridge {
    commands: mpsc::UnboundedSender<Command>,
    inbox: Arc<Mutex<Vec<Outcome>>>,
    wake: Wake,
    closed: Arc<Closed>,
}

/// 橋的執行緒收完的旗標。
#[derive(Default)]
struct Closed {
    done: Mutex<bool>,
    changed: Condvar,
}

impl Closed {
    /// 鎖中毒照樣設：這裡可能是在 panic 展開裡被呼叫，不能再 panic。
    fn set(&self) {
        *self.done.lock().unwrap_or_else(PoisonError::into_inner) = true;
        self.changed.notify_all();
    }

    /// 等到旗標設起來或過了 `limit`；回傳旗標。`wait_timeout_while` 會處理假醒。
    fn wait(&self, limit: Duration) -> bool {
        let done = self.done.lock().unwrap_or_else(PoisonError::into_inner);
        let (done, _) = self
            .changed
            .wait_timeout_while(done, limit, |done| !*done)
            .unwrap_or_else(PoisonError::into_inner);
        *done
    }
}

/// 橋的執行緒的最外層：它被丟掉（正常離開、提早離開、展開）才設旗標，所以旗標設起來時 runtime 與裡面分離的任務都已經收掉；
/// 已經開始的 `spawn_blocking`（主機名解析、等子行程結束）可能還在跑，不等它。
/// 出貨的建置是 `panic = "abort"`，展開那一路只在 dev 與測試建置走得到。
struct CloseGuard(Arc<Closed>);

impl Drop for CloseGuard {
    fn drop(&mut self) {
        self.0.set();
    }
}

impl Bridge {
    /// 起橋的執行緒。`secrets` 是每份連線的錯誤都要換掉的字串（代理的帳密）。
    pub fn start(http: HttpClients, secrets: Vec<String>) -> io::Result<Bridge> {
        let wake = Wake::new()?;
        let inbox: Arc<Mutex<Vec<Outcome>>> = Arc::default();
        let (commands, rx) = mpsc::unbounded_channel();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let deliver = Deliver {
            inbox: Arc::clone(&inbox),
            waker: wake.waker(),
        };
        let closed: Arc<Closed> = Arc::default();
        let guard = CloseGuard(Arc::clone(&closed));
        std::thread::Builder::new()
            .name("nexus-host-mcp".into())
            .spawn(move || thread_main(guard, runtime, rx, deliver, http, secrets))?;
        Ok(Bridge {
            commands,
            inbox,
            wake,
            closed,
        })
    }

    /// 送一個命令，不會卡。橋的執行緒已經結束時靜靜丟掉：那時 `Closed` 已經交過或即將交出。
    pub fn send(&self, command: Command) {
        let _ = self.commands.send(command);
    }

    /// 讀乾淨喚醒 fd，取走排著的結果（照交出的順序）。
    pub fn take(&self) -> Vec<Outcome> {
        self.wake.drain();
        self.inbox
            .lock()
            .map(|mut inbox| std::mem::take(&mut *inbox))
            .unwrap_or_default()
    }

    /// 等橋收完，最多 `limit`；收完了回 `true`，逾時回 `false`。已經收完再呼叫立刻回 `true`。
    pub fn wait_closed(&self, limit: Duration) -> bool {
        self.closed.wait(limit)
    }

    /// 喚醒 fd，借出不交出：[`Bridge`] 活著時有效，呼叫方不得 close。
    pub fn wake_fd(&self) -> RawFd {
        self.wake.fd()
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        let _ = self.commands.send(Command::Shutdown);
        if !self.wait_closed(CLOSE_WAIT) {
            errln!(
                "nexus-host: mcp 錯誤：橋沒在 {} ms 內收完，不再等",
                CLOSE_WAIT.as_millis()
            );
        }
        // `Client` 丟掉之後沒人讀收件匣：關池時記的日誌（有幾份沒收完、監督者收不乾淨）在這裡寫出去，格式同 `Client` 印的。
        for outcome in self.take() {
            if let Outcome::Log { error, line } = outcome {
                let level = if error { "錯誤" } else { "資訊" };
                errln!("nexus-host: mcp {level}：{line}");
            }
        }
    }
}

/// 把結果排進收件匣、叫醒宿主。
#[derive(Clone)]
struct Deliver {
    inbox: Arc<Mutex<Vec<Outcome>>>,
    waker: Waker,
}

impl Deliver {
    fn send(&self, outcome: Outcome) {
        if let Ok(mut inbox) = self.inbox.lock() {
            inbox.push(outcome);
        }
        self.waker.wake();
    }
}

/// 橋的執行緒的主體。正常回來時明寫順序：`runtime`（連同裡面分離的任務）先收掉，`guard` 最後，旗標才設。
/// 收 `runtime` 用 `shutdown_background`：當場丟掉所有非同步任務（還沒收完的 stdio server 由 `ChildGuard` 的 drop 對整組 SIGKILL），不等已經開始的 `spawn_blocking`。
/// 不用 `shutdown_timeout`：在 current_thread runtime 上它先等 `spawn_blocking`、之後才丟非同步任務，等的時候宿主可能先結束，server 與它的子行程就留下來。
/// `serve` panic 展開時走不到這兩句，靠參數照宣告的反序丟（`runtime` 在後、先丟，`guard` 在前、後丟），所以 `guard` 要留在第一個。
fn thread_main(
    guard: CloseGuard,
    runtime: tokio::runtime::Runtime,
    rx: mpsc::UnboundedReceiver<Command>,
    deliver: Deliver,
    http: HttpClients,
    secrets: Vec<String>,
) {
    runtime.block_on(serve(rx, deliver, http, secrets));
    runtime.shutdown_background();
    drop(guard);
}

struct Binding {
    shared: Arc<Shared<Generation>>,
    elicitation: bool,
    budget: Arc<Budget>,
    watcher: AbortHandle,
    /// 有綁定握著的那一份，放棄之後才會再試。
    _in_use: InUse,
}

impl Drop for Binding {
    fn drop(&mut self) {
        self.watcher.abort();
    }
}

type Opens = Arc<Mutex<HashMap<u64, Binding>>>;
type Calls = Arc<Mutex<HashMap<u64, oneshot::Sender<()>>>>;

async fn serve(
    mut rx: mpsc::UnboundedReceiver<Command>,
    deliver: Deliver,
    http: HttpClients,
    secrets: Vec<String>,
) {
    let (info, error) = (deliver.clone(), deliver.clone());
    let log = Log {
        info: Arc::new(move |line: &str| {
            info.send(Outcome::Log {
                error: false,
                line: line.to_string(),
            })
        }),
        error: Arc::new(move |line: &str| {
            error.send(Outcome::Log {
                error: true,
                line: line.to_string(),
            })
        }),
    };
    let pool = Arc::new(Pool::new(
        Http::new(http),
        secrets,
        log,
        Some(FIRST_CONNECT_WAIT),
    ));
    let opens: Opens = Arc::default();
    let calls: Calls = Arc::default();
    while let Some(command) = rx.recv().await {
        match command {
            Command::Open {
                open,
                server,
                elicitation,
            } => {
                let (pool, opens, deliver) =
                    (Arc::clone(&pool), Arc::clone(&opens), deliver.clone());
                tokio::spawn(async move {
                    let acquired = match pool.acquire_or_listed(&server, elicitation).await {
                        Ok(acquired) => acquired,
                        Err(error) => {
                            deliver.send(Outcome::Opened {
                                open,
                                result: Err(error),
                            });
                            return;
                        }
                    };
                    let shared = acquired.shared;
                    let result = opened(&shared, acquired.error);
                    let hidden = result.as_ref().is_ok_and(|opened| opened.hidden);
                    // 鎖住表再起盯梢的任務：它交的 `Visibility` 一定排在這則 `Opened` 後面，`Release` 也看得到它。
                    let Ok(mut opens) = opens.lock() else {
                        deliver.send(Outcome::Opened { open, result });
                        return;
                    };
                    deliver.send(Outcome::Opened { open, result });
                    let watcher =
                        tokio::spawn(watch_visibility(Arc::clone(&shared), open, hidden, deliver))
                            .abort_handle();
                    opens.insert(
                        open,
                        Binding {
                            _in_use: shared.hold(),
                            shared,
                            elicitation,
                            budget: Arc::default(),
                            watcher,
                        },
                    );
                });
            }
            Command::Probe {
                id,
                server,
                elicitation,
            } => {
                let (pool, deliver) = (Arc::clone(&pool), deliver.clone());
                tokio::spawn(async move {
                    let result =
                        pool.acquire_connected(&server, elicitation)
                            .await
                            .map(|acquired| {
                                serde_json::json!({ "warning": acquired.error }).to_string()
                            });
                    deliver.send(Outcome::Done {
                        id,
                        result,
                        report: Report::default(),
                    });
                });
            }
            Command::Request {
                id,
                open,
                method,
                params,
                wait,
            } => {
                let target = opens.lock().ok().and_then(|o| {
                    o.get(&open)
                        .map(|b| (Arc::clone(&b.shared), b.elicitation, Arc::clone(&b.budget)))
                });
                let Some((shared, elicitation, budget)) = target else {
                    deliver.send(Outcome::Done {
                        id,
                        result: Err(format!("沒有這個綁定（{open}）")),
                        report: Report::default(),
                    });
                    continue;
                };
                let (cancel_tx, cancel_rx) = oneshot::channel();
                if let Ok(mut calls) = calls.lock() {
                    calls.insert(id, cancel_tx);
                }
                let (calls, deliver) = (Arc::clone(&calls), deliver.clone());
                tokio::spawn(async move {
                    let allowance = wait.map(|wait| Allowance {
                        budget: &budget,
                        wait,
                    });
                    let ended = request(
                        &shared,
                        elicitation,
                        &method,
                        params,
                        allowance.as_ref(),
                        cancel_rx,
                    )
                    .await;
                    let spent = allowance.map(|a| a.budget.spent(a.wait));
                    let (result, failure) = match ended {
                        Ok(text) => (Ok(text), None),
                        Err(Ended { failure, text }) => (Err(text), failure),
                    };
                    if let Ok(mut calls) = calls.lock() {
                        calls.remove(&id);
                    }
                    deliver.send(Outcome::Done {
                        id,
                        result,
                        report: Report { failure, spent },
                    });
                });
            }
            Command::Cancel { id } => {
                let cancel = calls.lock().ok().and_then(|mut c| c.remove(&id));
                if let Some(cancel) = cancel {
                    let _ = cancel.send(());
                }
            }
            Command::Control { id, server, action } => {
                deliver.send(Outcome::Done {
                    id,
                    result: control(&pool, &server, action),
                    report: Report::default(),
                });
            }
            Command::Release { open } => {
                if let Ok(mut opens) = opens.lock() {
                    opens.remove(&open);
                }
            }
            Command::Shutdown => break,
        }
    }
    let pending: Vec<oneshot::Sender<()>> = calls
        .lock()
        .map(|mut c| c.drain().map(|(_, tx)| tx).collect())
        .unwrap_or_default();
    for cancel in pending {
        let _ = cancel.send(());
    }
    pool.close().await;
    deliver.send(Outcome::Closed);
}

async fn watch_visibility(
    shared: Arc<Shared<Generation>>,
    open: u64,
    mut hidden: bool,
    deliver: Deliver,
) {
    loop {
        hidden = shared.hidden_changed(hidden).await;
        deliver.send(Outcome::Visibility { open, hidden });
    }
}

/// 對叫 `server` 的每一份做 `action`，回做完之後的狀態。任一份拒絕就整次回錯（其餘照做）。
fn control(pool: &Pool<Http>, server: &str, action: Action) -> Result<String, String> {
    let targets: Vec<_> = pool
        .connections()
        .into_iter()
        .filter(|shared| shared.server.name == server)
        .collect();
    if targets.is_empty() && action == Action::Status {
        return Ok("[]".to_string());
    }
    if targets.is_empty() {
        return Err(format!("沒有叫 {server} 的 MCP 連線"));
    }
    let mut refused = Vec::new();
    for shared in &targets {
        let outcome = match action {
            Action::Status => Ok(()),
            Action::Reconnect => shared.reconnect(),
            Action::Disable => shared.disable(),
            Action::Enable => shared.enable(),
        };
        refused.extend(outcome.err());
    }
    if !refused.is_empty() {
        return Err(refused.join("；"));
    }
    let report: Vec<Value> = targets
        .iter()
        .map(|shared| {
            let (status, attempt) = match shared.status() {
                Status::Connecting { attempt } => ("connecting", Some(attempt)),
                Status::Connected => ("connected", None),
                Status::Reconnecting { attempt } => ("reconnecting", Some(attempt)),
                Status::GaveUp => ("gave-up", None),
                Status::Unclosed => ("unclosed", None),
                Status::Disabled => ("disabled", None),
            };
            let mut entry = serde_json::json!({
                "label": shared.label,
                "status": status,
                "attempt": attempt,
                "maxAttempts": shared.server.reconnect.max_attempts,
            });
            if let Some(retry) = shared.retry() {
                entry["retry"] = Value::from(match retry {
                    Retry::Stopped => "stopped",
                    Retry::Scheduled => "scheduled",
                    Retry::OnDemand => "on-demand",
                });
            }
            if let Some(failure) = shared.failure() {
                entry["failure"] =
                    serde_json::json!({ "code": failure.reason.code(), "at": failure.at });
                if let Some(status) = failure.reason.http_status() {
                    entry["failure"]["httpStatus"] = Value::from(status);
                }
            }
            entry
        })
        .collect();
    serde_json::to_string(&report).map_err(|e| e.to_string())
}

fn opened(shared: &Shared<Generation>, warning: Option<String>) -> Result<Opened, String> {
    let (tools, instructions) = match shared.listed() {
        Some(listed) => (
            outgoing_tools(
                shared,
                serde_json::to_value(&listed.tools).map_err(|e| e.to_string())?,
            ),
            shared.redact_text(&listed.instructions),
        ),
        None => ("[]".to_string(), String::new()),
    };
    Ok(Opened {
        tools,
        instructions,
        warning,
        // 沒有清單就沒有工具可藏：那時只有停用算，其餘的再 `open` 一次就會再連。
        hidden: shared.hidden() && (shared.listed().is_some() || !shared.enabled()),
    })
}

/// 成功結果（含 `isError`）與 resources 交回宿主那一側之前：先原地遮掉這一份的秘密，再序列化成 JSON 文字。
fn outgoing(shared: &Shared<Generation>, mut value: Value) -> String {
    shared.redact_json(&mut value);
    serde_json::to_string(&value).unwrap_or_else(|_| "null".to_string())
}

/// 同 [`outgoing`]，對工具清單：每個工具的 `name` 不遮。
fn outgoing_tools(shared: &Shared<Generation>, mut tools: Value) -> String {
    shared.redact_tool_list(&mut tools);
    serde_json::to_string(&tools).unwrap_or_else(|_| "null".to_string())
}

/// 探活的 `tools/list` 送不出去之後，等這麼久再看 transport 關了沒：正常的當機裡 `Broken pipe` 可能比 stdout 的 EOF 早一步。
const EOF_GRACE: Duration = Duration::from_millis(300);

/// 一次請求逾時、被取消或送不出去之後，在背景探一次那一代還活不活著，不擋那次請求回去。
/// 探的是 `tools/list`：新協定拿掉了 `ping`，而每台 server 都要回 `tools/list`。兩種情況判卡死（[`Shared::stalled`]）：
/// 探活等滿 `livenessTimeoutMs`；或探活送不出去（[`ServiceError::TransportSend`]），等 [`EOF_GRACE`] 之後 transport 仍開著
/// （主行程死了、它的子行程還握著 stdout）。任何回應都算活著，錯誤回應也是。transport 關了的失敗由掉線那條路管。同一代一次只探一個。
/// 只探 stdio：HTTP 沒有子行程可收，重連救不了對端。
fn probe(shared: &Arc<Shared<Generation>>, live: &Arc<Live<Generation>>) {
    let Some(limit) = shared.server.liveness_timeout else {
        return;
    };
    if !live.begin_probe() {
        return;
    }
    let (shared, live) = (Arc::clone(shared), Arc::clone(live));
    tokio::spawn(async move {
        let asked = async {
            let request = ClientRequest::ListToolsRequest(ListToolsRequest::default());
            let options = PeerRequestOptions::with_timeout(limit);
            let handle = live
                .peer
                .peer
                .send_request_with_option(request, options)
                .await?;
            handle.await_response().await
        };
        // 外面再套一層同樣的期限：rmcp 的逾時到了之後還要等取消通知寫進 stdin 才回，stdin 寫不進時它回不來。
        // 外層從送出前就起算，一定先到或同時到。
        let stuck = match tokio::time::timeout(limit, asked).await {
            Err(_) | Ok(Err(ServiceError::Timeout { .. })) => true,
            Ok(Err(ServiceError::TransportSend(_))) => {
                tokio::time::sleep(EOF_GRACE).await;
                !live.peer.peer.is_transport_closed()
            }
            Ok(_) => false,
        };
        live.end_probe();
        if stuck {
            shared.stalled(&live);
        }
    });
}

/// 宿主自己再套一層的期限比 rmcp 的長多少：rmcp 的逾時正常先到，這一層只在它回不來時才用上。
const OUTER_GRACE: Duration = Duration::from_millis(500);

/// 等回應，最多 `limit` 加 [`OUTER_GRACE`]。rmcp 的逾時（同一個 `limit`）到了之後要先等取消通知寫進 stdin 才回 [`ServiceError::Timeout`]；
/// server 不讀 stdin、管線積滿時寫不進，它回不來，那次請求就掛過期限。這裡到了就自己回同一個錯，呼叫端照逾時處理（含起探活）。
async fn within<T>(
    limit: Duration,
    wait: impl std::future::Future<Output = Result<T, ServiceError>>,
) -> Result<T, ServiceError> {
    match tokio::time::timeout(limit + OUTER_GRACE, wait).await {
        Ok(response) => response,
        Err(_) => Err(ServiceError::Timeout { timeout: limit }),
    }
}

/// 不會在呼叫時重連的那幾種，說它實際會怎麼恢復；會重連的只說斷線。`retries` 是有沒有開重連。
fn disconnected(status: Status, retries: bool) -> &'static str {
    match status {
        // 這一份不會再連；新的取用另建一份。
        Status::Unclosed => "server is disconnected and will not be reconnected in this conversation — start a new conversation to use it",
        _ if !retries => "server is disconnected and automatic reconnection is turned off — start a new conversation or have an administrator reconnect it",
        _ => "server is disconnected",
    }
}

/// 一次請求沒有結果：給模型的文字，與宿主判得出來的原因。
struct Ended {
    failure: Option<Failure>,
    text: String,
}

impl Ended {
    /// server 回答的錯誤、取消、請求本身不對：只有文字。
    fn plain(text: impl Into<String>) -> Ended {
        Ended {
            failure: None,
            text: text.into(),
        }
    }

    fn failed(failure: Failure, text: impl Into<String>) -> Ended {
        Ended {
            failure: Some(failure),
            text: text.into(),
        }
    }

    fn cancelled() -> Ended {
        Ended::plain("cancelled")
    }
}

/// 這一次請求能等多久重連：綁定的帳與呼叫端帶來的額度。
struct Allowance<'a> {
    budget: &'a Budget,
    wait: Wait,
}

/// 確定沒有送到 server。
struct NotSent {
    /// 耗在建立連線上（被拒、解不了名字、TLS 失敗、逾時）：那段時間算在等重連的額度裡，不算執行。
    dialing: bool,
    text: String,
}

/// 送一次的結局，除了成功。
enum Unanswered {
    NotSent(NotSent),
    Ended(Ended),
}

/// HTTP 的請求失敗是哪一種。分不出來的算可能已經執行。
/// 認 rmcp 3.9.0 的型別；升 rmcp 時要重看 `UnexpectedServerResponse` 的兩種寫法（〈連線的錯誤分成幾種〉那條測試會紅）。
fn http_verdict(err: &StreamableHttpError<reqwest::Error>) -> Verdict {
    use StreamableHttpError as E;
    match err {
        E::SessionExpired => Verdict::NotSent { dialing: false },
        E::Client(err) if err.is_connect() => Verdict::NotSent { dialing: true },
        E::HttpStatus(status) if status.status < 500 => Verdict::Answered,
        E::AuthRequired(_) | E::InsufficientScope(_) | E::ReservedHeaderConflict(_) => {
            Verdict::Answered
        }
        // 2xx 而主體不是 JSON-RPC；其餘的是 4xx 連同它的主體。
        E::UnexpectedServerResponse(text) if text.starts_with(UNPARSABLE) => Verdict::Unusable,
        E::UnexpectedServerResponse(_) => Verdict::Answered,
        E::ResponseBodyTooLarge { max_size } if *max_size == MAX_RESPONSE_BYTES => {
            Verdict::Unusable
        }
        // 4xx 的主體超過它自己的上限。
        E::ResponseBodyTooLarge { .. } => Verdict::Answered,
        E::UnexpectedContentType(_) | E::Deserialize(_) => Verdict::Unusable,
        _ => Verdict::Interrupted,
    }
}

/// rmcp 3.9.0 解不開 2xx 的 JSON 主體時，[`StreamableHttpError::UnexpectedServerResponse`] 的開頭。
const UNPARSABLE: &str = "could not parse JSON response";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    NotSent {
        dialing: bool,
    },
    /// server 回答了一個錯誤，照原文。
    Answered,
    Interrupted,
    Timeout,
    Unusable,
}

fn verdict(err: &ServiceError) -> Verdict {
    match err {
        ServiceError::McpError(_) => Verdict::Answered,
        ServiceError::Timeout { .. } => Verdict::Timeout,
        ServiceError::TransportSend(sent) => sent
            .error
            .downcast_ref::<StreamableHttpError<reqwest::Error>>()
            .map_or(Verdict::Interrupted, http_verdict),
        _ => Verdict::Interrupted,
    }
}

/// 一次請求：送到當下那一代，結果編成 JSON 文字。沒有活著的一代就先重連；確定沒送到的，重連後再送一次。
///
/// 反問第二輪以後（帶著回答）不重連也不重送，一律算可能已經執行：前一輪可能已經做了事。
async fn request(
    shared: &Arc<Shared<Generation>>,
    elicitation: bool,
    method: &str,
    params: Value,
    allowance: Option<&Allowance<'_>>,
    mut cancel: oneshot::Receiver<()>,
) -> Result<String, Ended> {
    if !REQUEST_METHODS.contains(&method) {
        return Err(Ended::plain(format!("不支援的方法 {method}")));
    }
    let answering = ["inputResponses", "requestState"]
        .iter()
        .any(|key| params.get(key).is_some_and(|value| !value.is_null()));
    let tool = (method == "tools/call")
        .then(|| params.get("name").and_then(Value::as_str))
        .flatten()
        .map(str::to_string);
    let request: ClientRequest =
        serde_json::from_value(serde_json::json!({ "method": method, "params": params }))
            .map_err(|e| Ended::plain(format!("{method} 的參數不合：{e}")))?;
    let label = &shared.label;
    let mut left = shared.server.tool_call_timeout;
    let mut cause: Option<String> = None;
    loop {
        if !shared.enabled() {
            return Err(Ended::failed(
                Failure::Disabled,
                format!("{label}: server is disabled"),
            ));
        }
        let live = match alive(shared) {
            Some(live) => live,
            None if answering => {
                return Err(Ended::failed(
                    Failure::Interrupted,
                    format!("{label}: the connection was lost between rounds of this call"),
                ));
            }
            None => {
                let reconnected = tokio::select! {
                    biased;
                    _ = &mut cancel => return Err(Ended::cancelled()),
                    live = reconnected(shared, allowance) => live,
                };
                match reconnected {
                    Some(live) => live,
                    None if !shared.enabled() => continue,
                    None => return Err(unreachable(shared, cause)),
                }
            }
        };
        if let Some(tool) = &tool {
            if !live.listed.tools.iter().any(|listed| listed.name == *tool) {
                return Err(Ended::failed(
                    Failure::ToolGone,
                    shared.scrub(&format!(
                        "{label}: tool \"{tool}\" is no longer offered by the server"
                    )),
                ));
            }
        }
        let calling = live.calling();
        let started = Instant::now();
        let sent = send(
            shared,
            &live,
            elicitation,
            request.clone(),
            left,
            &mut cancel,
        )
        .await;
        drop(calling);
        let NotSent { dialing, text } = match sent {
            Ok(text) => return Ok(text),
            Err(Unanswered::Ended(ended)) => return Err(ended),
            Err(Unanswered::NotSent(not_sent)) => not_sent,
        };
        // 沒開重連的，連不上一次不判斷線：判了就沒有人會再連，server 好了也用不到。
        if dialing && !shared.reconnects() {
            return Err(unreachable(shared, Some(text)));
        }
        // 下一圈看到的一定不是這一代；反問第二輪以後的在那裡收尾。
        live.lost();
        match allowance {
            Some(a) if dialing => a.budget.charge(a.wait, started),
            _ => left = left.saturating_sub(started.elapsed()),
        }
        if cause.is_some() || left.is_zero() {
            return Err(unreachable(shared, Some(text)));
        }
        cause = Some(text);
    }
}

/// 活著的那一代。transport 已經關了而監督者還沒收的，先判斷線。
fn alive(shared: &Shared<Generation>) -> Option<Arc<Live<Generation>>> {
    let live = shared.current()?;
    if live.peer.peer.is_transport_closed() {
        live.lost();
        return None;
    }
    Some(live)
}

/// 用這一句話剩的額度等重連；沒有額度、用光了，或這一份不會重連的，不等。
async fn reconnected(
    shared: &Shared<Generation>,
    allowance: Option<&Allowance<'_>>,
) -> Option<Arc<Live<Generation>>> {
    let Allowance { budget, wait } = allowance?;
    let (until, _waiting) = budget.start(*wait)?;
    shared.reconnected(until).await
}

fn unreachable(shared: &Shared<Generation>, cause: Option<String>) -> Ended {
    let mut text = format!(
        "{}: {}",
        shared.label,
        disconnected(shared.status(), shared.server.reconnect.enabled)
    );
    if let Some(cause) = cause {
        text.push_str(": ");
        text.push_str(&cause);
    }
    Ended::failed(Failure::Unreachable, text)
}

/// 送一次到 `live`，最多執行 `limit`，另加建立連線的那一段（[`Server::reply_timeout`]）。
async fn send(
    shared: &Arc<Shared<Generation>>,
    live: &Arc<Live<Generation>>,
    elicitation: bool,
    request: ClientRequest,
    limit: Duration,
    cancel: &mut oneshot::Receiver<()>,
) -> Result<String, Unanswered> {
    let label = &shared.label;
    let failed = |failure, text: String| Unanswered::Ended(Ended::failed(failure, text));
    let reply = shared.server.reply_timeout(limit);
    let mut options = PeerRequestOptions::with_timeout(reply);
    if matches!(request, ClientRequest::CallToolRequest(_)) {
        if let Some(meta) = call_meta(live.peer.modern, elicitation) {
            options = options.with_meta(meta);
        }
    }
    let handle = tokio::select! {
        biased;
        _ = &mut *cancel => return Err(Unanswered::Ended(Ended::cancelled())),
        handle = live.peer.peer.send_request_with_option(request, options) => handle,
    };
    // 交不進服務迴圈：迴圈已經結束，什麼都沒送。
    let handle = handle.map_err(|err| {
        Unanswered::NotSent(NotSent {
            dialing: false,
            text: shared.scrub(&describe(&err)),
        })
    })?;
    let (peer, id) = (handle.peer.clone(), handle.id.clone());
    let response = tokio::select! {
        response = within(reply, handle.await_response()) => response,
        _ = &mut *cancel => {
            // 取消：告訴 server 不用做了，不等它回。不分協定都呼叫 `send_notification`；新協定下線上沒出現這則通知（見 docs/internals/mcp-host.md〈跟 TS 的差距〉）。
            let notice = CancelledNotification::new(CancelledNotificationParam::new(
                Some(id),
                Some("cancelled".into()),
            ));
            // 先起探活再送通知：通知要等寫進 stdin 才回，stdin 寫不進時等不到。
            probe(shared, live);
            let _ = peer.send_notification(notice.into()).await;
            return Err(Unanswered::Ended(Ended::cancelled()));
        }
    };
    let err = match response {
        Ok(result) => {
            return serde_json::to_value(&result)
                .map(|value| outgoing(shared, value))
                .map_err(|e| failed(Failure::Unusable, e.to_string()));
        }
        Err(err) => err,
    };
    let too_large_to_use = || {
        failed(
            Failure::Unusable,
            format!(
                "{label}: {} — this call failed; the connection stays up",
                too_large()
            ),
        )
    };
    // 單次 POST 失敗（server 回錯、回應太大）rmcp 的 worker 照跑，只是這一次失敗。
    // 一則 SSE 串流在最後的回應之前斷掉（含事件超過上限）rmcp 也回 `TransportClosed`，但 transport 還開著，所以要再看 peer。
    if matches!(err, ServiceError::TransportClosed) {
        if live.peer.peer.is_transport_closed() {
            live.lost();
            return Err(failed(
                Failure::Interrupted,
                format!("{label}: the connection was lost while this call was running"),
            ));
        }
        if live.peer.closed_for_size(&id) {
            return Err(too_large_to_use());
        }
        return Err(failed(
            Failure::Interrupted,
            format!("{label}: response stream closed before its final response"),
        ));
    }
    if matches!(
        err,
        ServiceError::Timeout { .. } | ServiceError::TransportSend(_)
    ) {
        probe(shared, live);
    }
    let (verdict, text) = (verdict(&err), describe(&err));
    // 連上限的數字一起認：非 2xx 的主體另有 64 KiB 的上限，錯誤的字樣相同。server 回答的錯誤帶著它自己寫的字，不看。
    if matches!(verdict, Verdict::Interrupted | Verdict::Unusable)
        && text.contains(&format!("{TOO_LARGE} {MAX_RESPONSE_BYTES} bytes"))
    {
        return Err(too_large_to_use());
    }
    let text = shared.scrub(&text);
    Err(match verdict {
        // `live` 是這次呼叫送出時那一代的，判斷線通知的是它自己的訊號：換代之後才回來的舊錯誤打不到新一代，
        // 同一代撞到幾次都只換一次代。rmcp 的自動重新初始化是關的（`reinit_on_expired_session`）。
        Verdict::NotSent { dialing } => Unanswered::NotSent(NotSent { dialing, text }),
        Verdict::Answered => Unanswered::Ended(Ended::plain(text)),
        Verdict::Interrupted => failed(Failure::Interrupted, text),
        // 說設定的時限，不說加了建立連線那一段的。
        Verdict::Timeout => failed(
            Failure::Timeout,
            describe(&ServiceError::Timeout {
                timeout: shared.server.tool_call_timeout,
            }),
        ),
        Verdict::Unusable => failed(Failure::Unusable, text),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 會重連的不叫人開新對話；不會的說清楚。
    #[test]
    fn 斷線的說明照實際會怎麼恢復() {
        let says = |status, retries| {
            let text = disconnected(status, retries);
            (
                text.contains("start a new conversation"),
                text.contains("administrator reconnect"),
            )
        };
        for status in [Status::GaveUp, Status::Reconnecting { attempt: 1 }] {
            assert_eq!(says(status, true), (false, false));
            assert_eq!(says(status, false), (true, true));
        }
        for retries in [true, false] {
            assert_eq!(says(Status::Unclosed, retries), (true, false));
        }
    }

    #[test]
    fn 旗標沒設時等到上限回_false() {
        assert!(!Closed::default().wait(Duration::from_millis(20)));
    }

    #[test]
    fn 橋的執行緒_panic_展開時也設旗標() {
        let closed: Arc<Closed> = Arc::default();
        let guard = CloseGuard(Arc::clone(&closed));
        let thread = std::thread::spawn(move || {
            let _guard = guard;
            panic!("模擬橋的執行緒 panic");
        });
        assert!(thread.join().is_err());
        assert!(closed.wait(Duration::from_secs(5)), "展開時 guard 沒設旗標");
    }
}
