//! 一台 MCP server 的「一代」連線：建 transport、握手、`tools/list` 分頁走完、查指引上限，三步都過才算連上。
//! 照 `harness/packages/nexus-mcp-pool/src/connection.ts`；訊息的英文照它。池經 [`Http`] 拿一代（這個連接器 HTTP 與 stdio 都管）。
//!
//! - HTTP 的 transport 只用 rmcp 的 `StreamableHttpClientTransport::with_client`，客戶端由呼叫方傳入，要用 [`crate::tls::http_client`] 建，TLS 與代理才會照設定。
//! - stdio 的 transport 是 [`super::stdio::spawn`] 起的子行程的 stdin／stdout；一代結束時連子行程一起收（[`super::stdio::reap`]），[`pool::Generation::close`] 回來時子行程已經 `wait` 掉。
//!   stderr 只留遮過的尾段（[`StderrTail`]）：連不上時，伺服器日誌裡記一筆帶尾段的錯誤；連上之後 server 自己斷掉（不是這邊收的）也記一筆。stderr 沒有輸出就不記。回傳的錯誤字串不帶尾段，它會經 `open` 的 `warning` 傳回對話行程。
//! - rmcp 自己的重試全關（SSE 重連、session 過期重建），重連只交給監督者，同 TS 的 `maxRetries: 0`。
//! - 協定版本自動協商：先試新協定（`server/discover`），對方是舊協定就退回 `initialize`。握手時不宣告任何 client 能力；
//!   新協定的反問能力由呼叫端在每次 `tools/call` 的 `_meta` 帶（[`call_meta`]）。
//! - server 一則回應的大小上限是 [`MAX_RESPONSE_BYTES`]（JSON 與 SSE 一樣）；巢狀層數照 serde_json 的預設上限 128。
//! - 舊式 HTTP+SSE 的退回沒有做（rmcp 沒有這個 transport）。

use std::any::type_name;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

use futures_core::Stream;

use reqwest::header::{HeaderName, HeaderValue};
use rmcp::model::{
    ClientCapabilities, ClientJsonRpcMessage, ClientRequest, Implementation,
    InitializeRequestParams, JsonRpcMessage, ListToolsRequest, ListToolsResult,
    PaginatedRequestParams, ProtocolVersion, RequestId, RequestMetaObject, ServerResult, Tool,
};
use rmcp::service::{Peer, PeerRequestOptions, QuitReason, RoleClient, ServiceError};
use rmcp::transport::common::client_side_sse::{BoxedSseResponse, NeverRetry};
use rmcp::transport::streamable_http_client::{
    SseError, StreamableHttpClient, StreamableHttpClientTransportConfig, StreamableHttpError,
    StreamableHttpPostResponse,
};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::{ClientLifecycleMode, ClientServiceExt};
use tokio::sync::{watch, Notify};
use tokio::time::{Instant, Sleep};

use super::config::{Connection, Server, Stdio};
use super::pool;
use super::pool::Log;
use super::redact::scrub;
use super::stderr_tail::{StderrTail, DRAIN_WAIT};
use super::stdio;
use super::supervisor::GENERATION_CLOSE_TIMEOUT;

/// 握手時報給 server 的身分，同 TS 的 `CLIENT_IDENTITY`：同一台 server 從 TS 或宿主連進來，看到的身分相同。
const CLIENT_NAME: &str = "@nexus/plugin-mcp";
const CLIENT_VERSION: &str = "0.6.0";
/// 新協定每次請求帶 client 能力的 `_meta` 鍵。
const CLIENT_CAPABILITIES_META_KEY: &str = "io.modelcontextprotocol/clientCapabilities";
/// server 一則回應最多幾個位元組：JSON 回應是 rmcp 固定的 16 MiB，SSE 的一個事件在 [`connect`] 明寫成同一個值。
pub const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
pub const TOO_LARGE: &str = "exceeded the maximum size of";

/// 一代裡哪些請求的 SSE 回應超過上限。rmcp 把這種超限回成 `TransportClosed`，跟串流中途斷掉分不出來，原因只在串流吐出的錯裡。
pub type Oversized = Arc<Mutex<HashSet<RequestId>>>;

/// 一代握手期間（送出第一個請求到列完工具）每一個 HTTP 請求的上限。連上之後關掉，工具呼叫不受它限。
struct Handshake {
    limit: Duration,
    open: AtomicBool,
    /// 有請求到期了。rmcp 交出的錯不一定帶原因（退回舊協定兩步都失敗只說 `both failed`，SSE 中斷只說 `TransportClosed`），要另外記。
    /// 握手的請求一次一個，一個旗標就分得出。
    expired: AtomicBool,
}

impl Handshake {
    fn new(limit: Duration) -> Arc<Handshake> {
        Arc::new(Handshake {
            limit,
            open: AtomicBool::new(true),
            expired: AtomicBool::new(false),
        })
    }

    fn message(&self) -> String {
        format!("timed out after {:?}", self.limit)
    }

    fn expire(&self) -> std::io::Error {
        self.expired.store(true, Ordering::SeqCst);
        std::io::Error::new(std::io::ErrorKind::TimedOut, self.message())
    }

    fn expired(&self) -> Option<String> {
        self.expired.load(Ordering::SeqCst).then(|| self.message())
    }
}

#[derive(Clone)]
struct OversizeRecordingClient {
    http: reqwest::Client,
    oversized: Oversized,
    handshake: Arc<Handshake>,
}

type SseStreamOf<T> = Pin<Box<dyn Stream<Item = Result<T, SseError>> + Send>>;

struct OversizeRecordingStream<T> {
    /// `None`：握手的期限到了，已經丟掉。
    inner: Option<SseStreamOf<T>>,
    id: Option<RequestId>,
    oversized: Oversized,
    /// 握手期間的請求：跟送出它共用一個期限，到了吐一次錯就結束，丟掉 `inner` 讓連線關掉。
    deadline: Option<(Pin<Box<Sleep>>, Arc<Handshake>)>,
}

impl<T> Stream for OversizeRecordingStream<T> {
    type Item = Result<T, SseError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = &mut *self;
        if this.inner.is_none() {
            return Poll::Ready(None);
        }
        if let Some((sleep, handshake)) = &mut this.deadline {
            if handshake.open.load(Ordering::SeqCst) && sleep.as_mut().poll(cx).is_ready() {
                let error = SseError::Body(Box::new(handshake.expire()));
                this.inner = None;
                return Poll::Ready(Some(Err(error)));
            }
        }
        let item = match this.inner.as_mut() {
            Some(inner) => inner.as_mut().poll_next(cx),
            None => Poll::Ready(None),
        };
        // 要在交出這個錯之前記下：呼叫端一收到 `TransportClosed` 就查。
        if let Poll::Ready(Some(Err(SseError::Body(cause)))) = &item {
            if let (true, Some(id)) = (cause.to_string().contains(TOO_LARGE), &this.id) {
                let mut oversized = this
                    .oversized
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                oversized.insert(id.clone());
            }
        }
        item
    }
}

/// 兩個 `_with_max_sse_event_size` 一定要自己實作：trait 的預設會丟掉上限。
impl StreamableHttpClient for OversizeRecordingClient {
    type Error = reqwest::Error;

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        self.http
            .post_message(uri, message, session_id, auth_header, custom_headers)
            .await
    }

    async fn post_message_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        let id = match &message {
            JsonRpcMessage::Request(request) => Some(request.id.clone()),
            _ => None,
        };
        let post = self.http.post_message_with_max_sse_event_size(
            uri,
            message,
            session_id,
            auth_header,
            custom_headers,
            max_sse_event_size,
        );
        // 期限放在這一層而不是整次嘗試外面：rmcp 的背景工作在等 `initialize` 的回應時不看取消，只有讓請求自己結束，它才收得掉。
        let handshake = self
            .handshake
            .open
            .load(Ordering::SeqCst)
            .then(|| Arc::clone(&self.handshake));
        let deadline = handshake.map(|h| (Instant::now() + h.limit, h));
        let response = match &deadline {
            Some((at, handshake)) => tokio::time::timeout_at(*at, post)
                .await
                .map_err(|_| StreamableHttpError::Io(handshake.expire()))??,
            None => post.await?,
        };
        Ok(match response {
            StreamableHttpPostResponse::Sse(inner, session) => {
                let watched = OversizeRecordingStream {
                    inner: Some(inner),
                    id,
                    oversized: Arc::clone(&self.oversized),
                    deadline: deadline.map(|(at, h)| (Box::pin(tokio::time::sleep_until(at)), h)),
                };
                StreamableHttpPostResponse::Sse(Box::pin(watched), session)
            }
            other => other,
        })
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<(), StreamableHttpError<Self::Error>> {
        self.http
            .delete_session(uri, session_id, auth_header, custom_headers)
            .await
    }

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<BoxedSseResponse, StreamableHttpError<Self::Error>> {
        self.http
            .get_stream(uri, session_id, last_event_id, auth_header, custom_headers)
            .await
    }

    async fn get_stream_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<BoxedSseResponse, StreamableHttpError<Self::Error>> {
        self.http
            .get_stream_with_max_sse_event_size(
                uri,
                session_id,
                last_event_id,
                auth_header,
                custom_headers,
                max_sse_event_size,
            )
            .await
    }
}

pub fn too_large() -> String {
    format!(
        "response exceeded the size limit of {} MiB",
        MAX_RESPONSE_BYTES / (1024 * 1024)
    )
}

/// 一個錯誤連同 source 鏈攤成一行，以 `: ` 串接；文字已出現在前文的 source 略過。
/// rmcp 把 client 的型別名稱寫進錯誤文字，[`OversizeRecordingClient`] 是宿主內部的包裝，換回它委派的那一個。
pub fn describe(err: &dyn std::error::Error) -> String {
    let mut text = err.to_string();
    let mut source = err.source();
    while let Some(next) = source {
        let line = next.to_string();
        if !text.contains(&line) {
            text.push_str(": ");
            text.push_str(&line);
        }
        source = next.source();
    }
    text.replace(
        type_name::<OversizeRecordingClient>(),
        type_name::<reqwest::Client>(),
    )
}

/// 呼叫一代用的東西：rmcp 的 peer、協商出的協定是不是新協定（[`call_meta`] 要看），與回應超限的請求編號。
#[derive(Clone)]
pub struct Caller {
    pub peer: Peer<RoleClient>,
    pub modern: bool,
    pub oversized: Oversized,
    handshake: Option<Arc<Handshake>>,
}

impl Caller {
    /// 這個請求拿到 `TransportClosed`，是不是因為它自己的 SSE 回應超限。別種錯不要問：rmcp 交出回應之後還會讀一下同一條串流，
    /// 那時才超限也會記下編號。
    pub fn closed_for_size(&self, id: &RequestId) -> bool {
        self.oversized
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(id)
    }
}

#[derive(Clone)]
pub struct Listed {
    pub tools: Vec<Tool>,
    /// 帶出處標頭的指引；server 沒給就是空字串。
    pub instructions: String,
}

/// 這一代被丟下（沒走 [`pool::Generation::close`]，例如列工具中途連線的 future 被停掉）時也要收：服務迴圈與 stdio 子行程在背景 task 裡，
/// 不喊停就沒人收。
struct CancelOnDrop(Option<rmcp::service::RunningServiceCancellationToken>);

impl CancelOnDrop {
    fn cancel(&mut self) {
        if let Some(token) = self.0.take() {
            token.cancel();
        }
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.cancel();
    }
}

/// 連上的一代。transport 關了（`closed` 變 `true`）或呼叫端判斷線（[`pool::Generation::lost_signal`]）就算掉線。
pub struct Generation {
    pub caller: Caller,
    pub listed: Listed,
    cancel: CancelOnDrop,
    closed: watch::Receiver<bool>,
    /// 子行程收掉了（沒有子行程的一代一開始就是 `true`）。
    reaped: watch::Receiver<bool>,
    /// 喊停之後服務迴圈沒結束：叫背景 task 不等它，直接收子行程。
    force: Arc<Notify>,
    lost: Arc<Notify>,
}

/// 喊停之後等服務迴圈結束的上限。迴圈卡在寫 stdin（server 不讀、管線積滿）時喊停叫不動它，要先收子行程、把管線弄斷它才會結束。
/// 正常的迴圈喊停就結束，用不到這個上限。加上收線梯度要在 [`GENERATION_CLOSE_TIMEOUT`] 之內。
const LOOP_STOP_GRACE: Duration = Duration::from_millis(300);
const _: () = assert!(
    LOOP_STOP_GRACE.as_millis() + stdio::REAP_BUDGET.as_millis()
        < GENERATION_CLOSE_TIMEOUT.as_millis()
);

impl pool::Generation for Generation {
    type Peer = Caller;
    type Listed = Listed;

    fn peer(&self) -> Caller {
        self.caller.clone()
    }

    fn listed(&self) -> Listed {
        self.listed.clone()
    }

    fn lost_signal(&self) -> Arc<Notify> {
        Arc::clone(&self.lost)
    }

    async fn down(&self) {
        let mut closed = self.closed.clone();
        tokio::select! {
            _ = closed.wait_for(|c| *c) => {}
            _ = self.lost.notified() => {}
        }
    }

    /// 回來時 rmcp 的服務迴圈已經結束，stdio 的子行程也已經收掉。
    async fn close(self) {
        let mut cancel = self.cancel;
        cancel.cancel();
        let mut closed = self.closed;
        if tokio::time::timeout(LOOP_STOP_GRACE, closed.wait_for(|c| *c))
            .await
            .is_err()
        {
            self.force.notify_one();
            let _ = closed.wait_for(|c| *c).await;
        }
        let mut reaped = self.reaped;
        let _ = reaped.wait_for(|r| *r).await;
    }
}

/// HTTP 的握手裡每一個請求最久等多久（`server/discover`、`initialize`、`notifications/initialized`、`tools/list` 的每一頁各算各的），
/// 同 `single` 用的 SDK 每個請求的逾時。沒有它，接了連線卻不回 `initialize` 的 server 那一份永遠停在「還在連」，server 恢復了也不會重新送。
/// 只套在握手，工具呼叫的時限是 `toolCallTimeoutMs`。stdio 的上限是 [`Stdio::startup_timeout`]。
pub const HTTP_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(60);

/// 池用的 [`pool::Connector`]：每一代都用同一個客戶端（TLS 與代理在建它時就定了）。
pub struct Http {
    client: reqwest::Client,
    handshake_timeout: Duration,
}

impl Http {
    /// [`Http::new`]，HTTP 握手裡每個請求的上限由呼叫端給（預設 [`HTTP_HANDSHAKE_TIMEOUT`]）。
    pub fn with_handshake_timeout(client: reqwest::Client, handshake_timeout: Duration) -> Http {
        Http {
            client,
            handshake_timeout,
        }
    }

    pub fn new(client: reqwest::Client) -> Http {
        Http::with_handshake_timeout(client, HTTP_HANDSHAKE_TIMEOUT)
    }
}

impl pool::Connector for Http {
    type Generation = Generation;

    fn connect(
        &self,
        server: &Server,
        secrets: &[String],
        log: &Log,
    ) -> impl Future<Output = Result<Generation, String>> + Send {
        connect_within(server, &self.client, self.handshake_timeout, secrets, log)
    }
}

/// 新協定、而且開了反問時，每次 `tools/call` 要帶的 `_meta`（同 `tool-call.ts` 的 `inBand`）。rmcp 從握手設定帶的 client 能力是空的，
/// 呼叫端在 `_meta` 明寫的值蓋過它。
pub fn call_meta(modern: bool, elicitation: bool) -> Option<RequestMetaObject> {
    if !(modern && elicitation) {
        return None;
    }
    serde_json::from_value(serde_json::json!({
        CLIENT_CAPABILITIES_META_KEY: { "elicitation": { "form": {}, "url": {} } }
    }))
    .ok()
}

fn client_info() -> InitializeRequestParams {
    InitializeRequestParams::new(
        ClientCapabilities::default(),
        Implementation::new(CLIENT_NAME, CLIENT_VERSION),
    )
}

fn lifecycle() -> ClientLifecycleMode {
    ClientLifecycleMode::Auto {
        preferred_versions: vec![ProtocolVersion::V_2026_07_28],
        legacy_version: Some(ProtocolVersion::V_2025_11_25),
    }
}

/// 連一代。錯誤訊息照 TS，網址不帶 query，`secrets` 一律換掉。握手之後的步驟失敗時，回錯前先收掉這一代（stdio 連子行程一起）。
/// stdio 連不上而 stderr 有輸出時，錯誤連同 stderr 的尾段另外寫進 `log` 的錯誤級；回傳的錯誤字串不帶尾段。
pub async fn connect(
    server: &Server,
    http: &reqwest::Client,
    secrets: &[String],
    log: &Log,
) -> Result<Generation, String> {
    connect_within(server, http, HTTP_HANDSHAKE_TIMEOUT, secrets, log).await
}

/// [`connect`]，HTTP 握手裡每個請求的上限由呼叫端給。
async fn connect_within(
    server: &Server,
    http: &reqwest::Client,
    handshake_timeout: Duration,
    secrets: &[String],
    log: &Log,
) -> Result<Generation, String> {
    match &server.connection {
        Connection::Http { url, headers, .. } => {
            connect_http(server, url, headers, http, handshake_timeout, secrets).await
        }
        Connection::Stdio(spec) => {
            // 尾段放在計時的 future 外面：逾時把那個 future 丟掉時，子行程被殺，尾段還留在這裡。
            let tail = StderrTail::for_spec(spec);
            let attempt = connect_stdio(server, spec, secrets, &tail, log);
            let result = match tokio::time::timeout(spec.startup_timeout, attempt).await {
                Ok(result) => result,
                Err(_) => Err(scrub(
                    &format!(
                        "Failed to connect to stdio server \"{}\" in auto mode: timed out after {:?}",
                        server.name, spec.startup_timeout
                    ),
                    secrets,
                )),
            };
            if let Err(message) = &result {
                tail.settled(DRAIN_WAIT).await;
                if let Some(shown) = tail.shown() {
                    (log.error)(&format!("{message}；stderr 尾段（遮過）：{shown}"));
                }
            }
            result
        }
    }
}

async fn connect_http(
    server: &Server,
    url: &reqwest::Url,
    headers: &[(HeaderName, HeaderValue)],
    http: &reqwest::Client,
    handshake_timeout: Duration,
    secrets: &[String],
) -> Result<Generation, String> {
    let fail = |what: String| scrub(&what, secrets);
    let mut config = StreamableHttpClientTransportConfig::with_uri(url.as_str());
    config.retry_config = Arc::new(NeverRetry::default());
    config.reinit_on_expired_session = false;
    config.max_sse_event_size = MAX_RESPONSE_BYTES;
    config.custom_headers = headers.iter().cloned().collect::<HashMap<_, _>>();
    let oversized = Oversized::default();
    let handshake = Handshake::new(handshake_timeout);
    let client = OversizeRecordingClient {
        http: http.clone(),
        oversized: Arc::clone(&oversized),
        handshake: Arc::clone(&handshake),
    };
    let transport = StreamableHttpClientTransport::with_client(client, config);
    let running = client_info()
        .serve_with_lifecycle(transport, lifecycle())
        .await
        .map_err(|err| {
            fail(format!(
                "Failed to connect to streamable HTTP server \"{}, url: {}\" in auto mode: {}",
                server.name,
                server.shown_url(),
                handshake.expired().unwrap_or_else(|| describe(&err))
            ))
        })?;
    let mut generation = assemble(running, None);
    generation.caller.oversized = oversized;
    generation.caller.handshake = Some(Arc::clone(&handshake));
    let generation = fill(server, generation).await.map_err(fail)?;
    handshake.open.store(false, Ordering::SeqCst);
    Ok(generation)
}

async fn connect_stdio(
    server: &Server,
    spec: &Stdio,
    secrets: &[String],
    tail: &StderrTail,
    log: &Log,
) -> Result<Generation, String> {
    let fail = |what: String| scrub(&what, secrets);
    let failed = |err: &dyn std::error::Error| {
        fail(format!(
            "Failed to connect to stdio server \"{}\" in auto mode: {}",
            server.name,
            describe(err)
        ))
    };
    let stdio::Spawned { child, transport } =
        stdio::spawn(spec, tail).map_err(|err| failed(&err))?;
    // `child` 在 guard 裡：這個 future 在任何一個 await 被丟下，子行程都會被殺並收掉。
    let running = match client_info()
        .serve_with_lifecycle(transport, lifecycle())
        .await
    {
        Ok(running) => running,
        Err(err) => {
            stdio::reap(child).await;
            return Err(failed(&err));
        }
    };
    let died = Died {
        server: server.name.clone(),
        tail: tail.clone(),
        log: log.clone(),
    };
    fill(server, assemble(running, Some((child, died))))
        .await
        .map_err(fail)
}

struct Died {
    server: String,
    tail: StderrTail,
    log: Log,
}

/// 握手完的服務變成一代：背景 task 等服務迴圈結束，通報 `closed`，再收子行程（有的話），通報 `reaped`。
/// 服務迴圈是因為 transport 關了才結束（不是這邊喊停或強制收），算 server 自己斷掉：收完子行程後，在日誌記一筆帶 stderr 尾段的錯誤。
fn assemble(
    running: rmcp::service::RunningService<RoleClient, InitializeRequestParams>,
    child: Option<(stdio::ChildGuard, Died)>,
) -> Generation {
    let peer = running.peer().clone();
    let cancel = CancelOnDrop(Some(running.cancellation_token()));
    let (closed_tx, closed) = watch::channel(false);
    let (reaped_tx, reaped) = watch::channel(child.is_none());
    let force = Arc::new(Notify::new());
    let forced = Arc::clone(&force);
    tokio::spawn(async move {
        let dropped = tokio::select! {
            quit = running.waiting() => matches!(quit, Ok(QuitReason::Closed)),
            _ = forced.notified() => false,
        };
        closed_tx.send_replace(true);
        if let Some((child, died)) = child {
            stdio::reap(child).await;
            reaped_tx.send_replace(true);
            if dropped {
                died.tail.settled(DRAIN_WAIT).await;
                if let Some(shown) = died.tail.shown() {
                    (died.log.error)(&format!(
                        "stdio server \"{}\" 的連線斷了；stderr 尾段（遮過）：{shown}",
                        died.server
                    ));
                }
            }
        }
    });
    Generation {
        caller: Caller {
            modern: peer
                .peer_info()
                .is_some_and(|info| !info.protocol_version.has_initialize()),
            peer,
            oversized: Oversized::default(),
            handshake: None,
        },
        listed: Listed {
            tools: Vec::new(),
            instructions: String::new(),
        },
        cancel,
        closed,
        reaped,
        force,
        lost: Arc::default(),
    }
}

/// 列工具、查指引，填進這一代；失敗就先把它收掉。
async fn fill(server: &Server, mut generation: Generation) -> Result<Generation, String> {
    let listed = match list_all_tools(&generation.caller).await {
        Err(err) => Err(format!(
            "Failed to load tools from server \"{}\": {err}",
            server.name
        )),
        Ok(tools) => {
            let peer = &generation.caller.peer;
            let raw = peer.peer_info().and_then(|info| info.instructions.clone());
            instructions_of(raw.as_deref(), server).map(|instructions| Listed {
                tools,
                instructions,
            })
        }
    };
    match listed {
        Ok(listed) => {
            generation.listed = listed;
            Ok(generation)
        }
        Err(message) => {
            pool::Generation::close(generation).await;
            Err(message)
        }
    }
}

/// `tools/list` 分頁走完：同一個 cursor 再出現就停，沒有名字的略過。
pub async fn list_all_tools(caller: &Caller) -> Result<Vec<Tool>, String> {
    let mut tools = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = list_page(caller, cursor.take()).await?;
        tools.extend(page.tools.into_iter().filter(|t| !t.name.is_empty()));
        match page.next_cursor {
            Some(next) if seen.insert(next.clone()) => cursor = Some(next),
            _ => break,
        }
    }
    Ok(tools)
}

/// 不用 `Peer::list_tools`：它不交出請求編號，失敗時分不出超限的是這一頁還是前一頁。
async fn list_page(caller: &Caller, cursor: Option<String>) -> Result<ListToolsResult, String> {
    let request = ClientRequest::ListToolsRequest(ListToolsRequest {
        params: cursor.map(|c| PaginatedRequestParams::default().with_cursor(Some(c))),
        ..Default::default()
    });
    let handle = caller
        .peer
        .send_request_with_option(request, PeerRequestOptions::no_options())
        .await
        .map_err(|e| describe(&e))?;
    let id = handle.id.clone();
    match handle.await_response().await {
        Ok(ServerResult::ListToolsResult(page)) => Ok(page),
        Ok(_) => Err(describe(&ServiceError::UnexpectedResponse)),
        Err(ServiceError::TransportClosed) if caller.closed_for_size(&id) => Err(too_large()),
        Err(err) => Err(caller
            .handshake
            .as_ref()
            .and_then(|handshake| handshake.expired())
            .unwrap_or_else(|| describe(&err))),
    }
}

/// 帶出處標頭的指引（`instructionsOf`）：結尾空白去掉，全空白當沒有；加了標頭超過上限就回 `Err`（訊息同 TS）。
pub fn instructions_of(raw: Option<&str>, server: &Server) -> Result<String, String> {
    let text = raw.unwrap_or("").trim_end();
    if text.trim().is_empty() {
        return Ok(String::new());
    }
    let attributed = format!("### MCP server: {}\n\n{text}", server.name);
    if attributed.len() > server.max_instruction_bytes {
        return Err(format!(
            "server instructions exceed maxInstructionBytes ({})",
            server.max_instruction_bytes
        ));
    }
    Ok(attributed)
}
