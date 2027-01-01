//! 一台 MCP server 的「一代」連線：建 transport、握手、`tools/list` 分頁走完、查指引上限，三步都過才算連上。
//! 照 `harness/packages/nexus-mcp-pool/src/connection.ts`；訊息的英文照它。池經 [`Http`] 拿一代（這個連接器 HTTP 與 stdio 都管）。
//!
//! - HTTP 的 transport 只用 rmcp 的 `StreamableHttpClientTransport::with_client`，客戶端由 [`crate::tls::HttpClients`] 建，TLS 與代理才會照設定；建立連線的期限是 [`Server::dial_timeout`]。
//! - stdio 的 transport 是 [`super::stdio::spawn`] 起的子行程的 stdin／stdout；一代結束時連子行程一起收（[`super::stdio::reap`]），[`pool::Generation::close`] 回來時子行程已經 `wait` 掉。
//!   stderr 只留遮過的尾段（[`StderrTail`]）：連不上時，伺服器日誌裡記一筆帶尾段的錯誤；連上之後 server 自己斷掉，或呼叫端判了斷線才收的（探活判卡死），也記一筆。stderr 沒有輸出就不記。回傳的錯誤字串不帶尾段，它會經 `open` 的 `warning` 傳回對話行程。
//! - rmcp 的重試設定關掉（`NeverRetry`、session 過期不重建），掉線重連交給監督者。SSE 續傳有兩條路不看那個設定，次數由 [`CountingStream`] 與 [`MAX_RESUMES`] 限住。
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
use rmcp::service::{
    ClientInitializeError, Peer, PeerRequestOptions, QuitReason, RoleClient, ServiceError,
};
use rmcp::transport::common::client_side_sse::{BoxedSseResponse, NeverRetry};
use rmcp::transport::streamable_http_client::{
    SseError, StreamableHttpClient, StreamableHttpClientTransportConfig, StreamableHttpError,
    StreamableHttpPostResponse,
};
use rmcp::transport::{DynamicTransportError, StreamableHttpClientTransport};
use rmcp::{ClientLifecycleMode, ClientServiceExt};
use tokio::sync::{watch, Notify};

use super::config::{Connection, Server, Stdio};
use super::failure::{ConnectError, Reason};
use super::pool;
use super::pool::Log;
use super::redact::{scrub, Redactor};
use super::stderr_tail::{StderrTail, DRAIN_WAIT};
use super::stdio;
use super::supervisor::GENERATION_CLOSE_TIMEOUT;
use crate::tls::{watch_redirects, HttpClients, Redirected};

/// 握手時報給 server 的身分，同 TS 的 `CLIENT_IDENTITY`：同一台 server 從 TS 或宿主連進來，看到的身分相同。
const CLIENT_NAME: &str = "@nexus/plugin-mcp";
const CLIENT_VERSION: &str = "0.6.0";
/// 新協定每次請求帶 client 能力的 `_meta` 鍵。
const CLIENT_CAPABILITIES_META_KEY: &str = "io.modelcontextprotocol/clientCapabilities";
/// server 一則回應最多幾個位元組：JSON 回應是 rmcp 固定的 16 MiB，SSE 的一個事件在 [`connect`] 明寫成同一個值。
pub const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
pub const TOO_LARGE: &str = "exceeded the maximum size of";
/// 一條 SSE 串流最多用 `GET` 接幾次。rmcp 在串流出錯、或 server 給過 `retry:` 時不看 `retry_config` 就重開，接上之後次數歸零。
const MAX_RESUMES: usize = 10;
/// 第二次起，每次續傳前至少等這麼久。
const RESUME_INTERVAL: Duration = Duration::from_secs(1);

/// rmcp 沒有轉出 SSE 事件的型別名，從它轉出的串流型別取。
trait EventOf {
    type Event;
}

impl<S: Stream<Item = Result<T, SseError>> + ?Sized, T> EventOf for Pin<Box<S>> {
    type Event = T;
}

type SseEvent = <BoxedSseResponse as EventOf>::Event;

/// 交給 rmcp 的 event id 是 `<這條串流接過幾次>:<server 給的 id>`：rmcp 續傳時原樣帶回 `get_stream`，次數就跟著那一條串流走。
struct CountingStream {
    inner: BoxedSseResponse,
    resumes: usize,
    /// 接上的串流先交一個只有 id 的事件，server 一個事件都沒給就又斷線時，次數也算得到。
    first: Option<SseEvent>,
}

fn counted_id(resumes: usize, id: &str) -> String {
    format!("{resumes}:{id}")
}

/// [`counted_id`] 的反向。沒帶 id 的是沒有對應請求的那條串流第一次重開前。
fn parse_counted_id(counted: Option<&str>) -> (usize, Option<String>) {
    match counted.and_then(|c| c.split_once(':')) {
        Some((resumes, id)) => (
            resumes.parse().unwrap_or(MAX_RESUMES),
            Some(id.to_string()).filter(|id| !id.is_empty()),
        ),
        None => (0, None),
    }
}

impl Stream for CountingStream {
    type Item = Result<SseEvent, SseError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if let Some(first) = self.first.take() {
            return Poll::Ready(Some(Ok(first)));
        }
        let resumes = self.resumes;
        self.inner.as_mut().poll_next(cx).map(|item| {
            item.map(|item| {
                item.map(|mut sse| {
                    sse.id = sse.id.map(|id| counted_id(resumes, &id));
                    sse
                })
            })
        })
    }
}

/// 一代裡哪些請求的 SSE 回應超過上限。rmcp 把這種超限回成 `TransportClosed`，跟串流中途斷掉分不出來，原因只在串流吐出的錯裡。
pub type Oversized = Arc<Mutex<HashSet<RequestId>>>;

/// 一次連線嘗試放棄了沒。rmcp 3.9.0 的 worker 在握手階段直接 await POST 與它的 SSE 回應，不看取消訊號：丟掉嘗試的 future，
/// 那條 HTTP 連線仍然掛著，直到對方回話。放棄的訊號由 [`OversizeRecordingClient`] 代看。
#[derive(Clone)]
struct Abandoned(watch::Receiver<bool>);

impl Abandoned {
    /// 放棄了才完成；嘗試成功的永遠不完成。
    fn wait(&self) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        let mut signal = self.0.clone();
        Box::pin(async move {
            if signal.wait_for(|gone| *gone).await.is_err() {
                std::future::pending::<()>().await;
            }
        })
    }
}

/// 握在嘗試的 future 裡：沒呼叫 [`AbandonOnDrop::keep`] 就被丟掉，算放棄。
struct AbandonOnDrop(Option<watch::Sender<bool>>);

impl AbandonOnDrop {
    fn new() -> (AbandonOnDrop, Abandoned) {
        let (tx, rx) = watch::channel(false);
        (AbandonOnDrop(Some(tx)), Abandoned(rx))
    }

    fn keep(mut self) {
        self.0 = None;
    }
}

impl Drop for AbandonOnDrop {
    fn drop(&mut self) {
        if let Some(tx) = self.0.take() {
            tx.send_replace(true);
        }
    }
}

#[derive(Clone)]
struct OversizeRecordingClient {
    http: reqwest::Client,
    oversized: Oversized,
    abandoned: Abandoned,
    redactor: Arc<Redactor>,
}

/// 嘗試放棄了就結束，連同裡面那條回應一起放掉。
struct AbandonableStream {
    inner: Option<BoxedSseResponse>,
    gone: Pin<Box<dyn Future<Output = ()> + Send>>,
}

impl Stream for AbandonableStream {
    type Item = Result<SseEvent, SseError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.inner.is_some() && self.gone.as_mut().poll(cx).is_ready() {
            self.inner = None;
        }
        match self.inner.as_mut() {
            Some(inner) => inner.as_mut().poll_next(cx),
            None => Poll::Ready(None),
        }
    }
}

struct OversizeRecordingStream<T> {
    inner: Pin<Box<dyn Stream<Item = Result<T, SseError>> + Send>>,
    id: RequestId,
    oversized: Oversized,
}

impl<T> Stream for OversizeRecordingStream<T> {
    type Item = Result<T, SseError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let item = self.inner.as_mut().poll_next(cx);
        // 要在交出這個錯之前記下：呼叫端一收到 `TransportClosed` 就查。
        if let Poll::Ready(Some(Err(SseError::Body(cause)))) = &item {
            if cause.to_string().contains(TOO_LARGE) {
                let mut oversized = self
                    .oversized
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                oversized.insert(self.id.clone());
            }
        }
        item
    }
}

/// 跟著轉址走之後才失敗的，換成不會被認成「沒送到」的錯：前一站已經收下這個請求。
///
/// 連不上的一律換。404 只在前面有 301、302、303 時換；307、308 是原樣重送到新的位置，那裡回的 404 仍然是不認得 session。
fn after_redirect(
    err: StreamableHttpError<reqwest::Error>,
    redirected: Redirected,
) -> StreamableHttpError<reqwest::Error> {
    let uncertain = match &err {
        StreamableHttpError::Client(err) => err.is_connect() && redirected != Redirected::No,
        StreamableHttpError::SessionExpired => redirected == Redirected::Answered,
        _ => false,
    };
    if uncertain {
        return StreamableHttpError::Io(std::io::Error::other(AfterRedirect(err)));
    }
    err
}

/// rmcp 3.9.0 解不開 2xx 的 JSON 主體時，只把主體的前 256 個位元組放進錯誤，切在字元邊界上，所以最少留 253 個。
const CUT_BODY_MIN_BYTES: usize = 253;

/// rmcp 3.9.0 解不開 2xx 的 JSON 主體時，[`StreamableHttpError::UnexpectedServerResponse`] 的開頭。
/// 整句是 `could not parse JSON response as <型別>: <serde 的錯誤>: <主體>`。
pub const UNPARSABLE: &str = "could not parse JSON response";

/// 這一句帶的主體可能被 rmcp 截過。serde 的錯誤裡若也有 `: `，量到的比主體長，多封不會少封。
fn body_may_be_cut(text: &str) -> bool {
    text.strip_prefix(UNPARSABLE)
        .and_then(|rest| rest.splitn(3, ": ").nth(2))
        .is_some_and(|body| body.len() >= CUT_BODY_MIN_BYTES)
}

/// 主體被 rmcp 截短的錯誤，切口上可能是半個憑證值。這裡是切口還在文字結尾的最後一處：再往外，別的字會接上去。
fn seal_cut_body(
    err: StreamableHttpError<reqwest::Error>,
    redactor: &Redactor,
) -> StreamableHttpError<reqwest::Error> {
    match err {
        StreamableHttpError::UnexpectedServerResponse(text) if body_may_be_cut(&text) => {
            StreamableHttpError::UnexpectedServerResponse(redactor.seal_cut(&text).into())
        }
        err => err,
    }
}

/// [`after_redirect`] 換掉的那個錯，原本的留在 source 裡給 [`reason_of`] 看。
#[derive(Debug)]
struct AfterRedirect(StreamableHttpError<reqwest::Error>);

impl std::fmt::Display for AfterRedirect {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "failed after following a redirect: {}",
            describe(&self.0)
        )
    }
}

impl std::error::Error for AfterRedirect {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

/// 握手失敗是哪一種。新舊協定都失敗時看退回舊協定那一次：前一次只說明對方不懂新協定。
fn handshake_reason(err: &ClientInitializeError) -> Reason {
    use ClientInitializeError as E;
    match err {
        E::LegacyFallbackFailed { fallback, .. } => handshake_reason(fallback),
        E::TransportError { error, .. } => transport_reason(error),
        E::ConnectionClosed(_) => Reason::Closed,
        E::ExpectedInitResponse(_)
        | E::ExpectedInitResult(_)
        | E::ConflictInitResponseId(..)
        | E::UncorrelatedErrorResponse { .. }
        | E::JsonRpcError(_)
        | E::NoCompatibleProtocolVersion { .. } => Reason::Protocol,
        _ => Reason::Other,
    }
}

/// 握手之後列工具失敗是哪一種。
fn request_reason(err: &ServiceError) -> Reason {
    match err {
        ServiceError::McpError(_) | ServiceError::UnexpectedResponse => Reason::Protocol,
        ServiceError::TransportSend(error) => transport_reason(error),
        ServiceError::TransportClosed => Reason::Closed,
        ServiceError::Timeout { .. } => Reason::Timeout,
        _ => Reason::Other,
    }
}

fn transport_reason(err: &DynamicTransportError) -> Reason {
    let err: &(dyn std::error::Error + 'static) = err.error.as_ref();
    if let Some(http) = err.downcast_ref::<StreamableHttpError<reqwest::Error>>() {
        return http_reason(http);
    }
    // stdio 的 transport：寫不進對方的 stdin。
    match err.downcast_ref::<std::io::Error>() {
        Some(_) => Reason::Closed,
        None => Reason::Other,
    }
}

/// 認 rmcp 3.9.0 的型別。沒帶 `WWW-Authenticate` 的 401、403 與多數 4xx 只剩文字，狀態碼從 [`leading_status`] 取。
fn http_reason(err: &StreamableHttpError<reqwest::Error>) -> Reason {
    use StreamableHttpError as E;
    match err {
        E::Client(err) => client_reason(err),
        E::HttpStatus(status) => Reason::of_status(status.status),
        E::AuthRequired(_) => Reason::Auth(Some(401)),
        E::InsufficientScope(_) => Reason::Auth(Some(403)),
        E::SessionExpired => Reason::Http(Some(404)),
        E::UnexpectedServerResponse(text) if *text == BAD_CHALLENGE => Reason::Auth(None),
        E::UnexpectedServerResponse(text) => {
            leading_status(text).map_or(Reason::Protocol, Reason::of_status)
        }
        // 2xx 的主體有自己的上限；其餘是錯誤回應的主體太長，rmcp 沒留狀態碼。
        E::ResponseBodyTooLarge { max_size } if *max_size != MAX_RESPONSE_BYTES => {
            Reason::Http(None)
        }
        E::ResponseBodyTooLarge { .. }
        | E::UnexpectedContentType(_)
        | E::Deserialize(_)
        | E::MissingSessionIdInResponse
        | E::ServerDoesNotSupportSse
        | E::ReinitializationFailed(_) => Reason::Protocol,
        E::Sse(_) | E::UnexpectedEndOfStream | E::TransportChannelClosed => Reason::Closed,
        E::ControlRequestTimeout | E::SessionRecoveryTimeout => Reason::Timeout,
        E::Io(err) => err
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<AfterRedirect>())
            .map_or(Reason::Closed, |redirected| http_reason(&redirected.0)),
        _ => Reason::Other,
    }
}

fn client_reason(err: &reqwest::Error) -> Reason {
    if err.is_timeout() {
        return Reason::Timeout;
    }
    let caused_by = |matches: fn(&(dyn std::error::Error + 'static)) -> bool| {
        std::iter::successors(std::error::Error::source(err), |cause| cause.source()).any(matches)
    };
    if err.is_connect() {
        let refused = caused_by(|cause| {
            cause
                .downcast_ref::<std::io::Error>()
                .is_some_and(|io| io.kind() == std::io::ErrorKind::ConnectionRefused)
        });
        return if refused {
            Reason::Refused
        } else {
            Reason::Unreachable
        };
    }
    // hyper 的錯誤型別沒有轉出來，只認它固定的開頭：對方回的不是 HTTP。
    let not_http = || caused_by(|cause| cause.to_string().starts_with("invalid HTTP"));
    if err.is_redirect() || not_http() {
        return Reason::Protocol;
    }
    // 主體讀到一半斷線時 reqwest 說是 decode。
    if err.is_request() || err.is_body() || err.is_decode() {
        return Reason::Closed;
    }
    Reason::Other
}

/// rmcp 3.9.0 在 401、403 的 `WWW-Authenticate` 不是可讀的文字時給的整句。
const BAD_CHALLENGE: &str = "invalid www-authenticate header value";

/// rmcp 3.9.0 的 `HTTP <狀態碼> <說明>: <主體>`：只看固定的開頭，後面是 server 寫的，不搜。
fn leading_status(text: &str) -> Option<u16> {
    let (digits, rest) = text.strip_prefix("HTTP ")?.split_at_checked(3)?;
    if !digits.bytes().all(|b| b.is_ascii_digit()) || !rest.starts_with([' ', ':']) {
        return None;
    }
    digits.parse().ok().filter(|status| *status >= 100)
}

/// `nexus-sandbox-spawner` 包著起的 server，exec 失敗在它裡面：宿主只看到握手前斷線，原因是它寫在 stderr 的最後一行。
const WRAPPED_EXEC_FAILED: &str = "nexus-sandbox-spawner: exec：";

fn wrapped_spawn_reason(stderr: &str) -> Option<Reason> {
    let why = stderr.lines().last()?.strip_prefix(WRAPPED_EXEC_FAILED)?;
    let missing = std::io::Error::from_raw_os_error(libc::ENOENT).to_string();
    Some(if why == missing {
        Reason::CommandNotFound
    } else {
        Reason::SpawnFailed
    })
}

fn spawn_reason(err: &std::io::Error) -> Reason {
    match err.kind() {
        std::io::ErrorKind::NotFound => Reason::CommandNotFound,
        _ => Reason::SpawnFailed,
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
        let (response, redirected) = tokio::select! {
            biased;
            () = self.abandoned.wait() => return Err(StreamableHttpError::TransportChannelClosed),
            sent = watch_redirects(post) => sent,
        };
        let response = response
            .map_err(|err| seal_cut_body(after_redirect(err, redirected), &self.redactor))?;
        Ok(match response {
            StreamableHttpPostResponse::Sse(inner, session) => {
                let inner: BoxedSseResponse = Box::pin(AbandonableStream {
                    inner: Some(inner),
                    gone: self.abandoned.wait(),
                });
                let inner: BoxedSseResponse = match id {
                    Some(id) => Box::pin(OversizeRecordingStream {
                        inner,
                        id,
                        oversized: Arc::clone(&self.oversized),
                    }),
                    None => inner,
                };
                let counted = CountingStream {
                    inner,
                    resumes: 0,
                    first: None,
                };
                StreamableHttpPostResponse::Sse(Box::pin(counted), session)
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
        self.get_stream_with_max_sse_event_size(
            uri,
            session_id,
            last_event_id,
            auth_header,
            custom_headers,
            MAX_RESPONSE_BYTES,
        )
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
        // rmcp 開沒有對應請求的那條串流時不帶 id；帶 id 的是續傳或重開。
        let reopening = last_event_id.is_some();
        let (used, id) = parse_counted_id(last_event_id.as_deref());
        if used >= MAX_RESUMES {
            // rmcp 只有少數幾種錯不再重試，這是其中一種；那一次呼叫以「回應串流在最後的回應之前結束」收尾。
            return Err(StreamableHttpError::ServerDoesNotSupportSse);
        }
        if used > 0 {
            tokio::time::sleep(RESUME_INTERVAL).await;
        }
        let inner = self
            .http
            .get_stream_with_max_sse_event_size(
                uri,
                session_id,
                id.clone(),
                auth_header,
                custom_headers,
                max_sse_event_size,
            )
            .await?;
        let resumes = used + usize::from(reopening);
        let first = SseEvent::default().id(counted_id(resumes, id.as_deref().unwrap_or("")));
        Ok(Box::pin(CountingStream {
            inner,
            resumes,
            first: Some(first),
        }))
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
    /// 呼叫端判了斷線：[`assemble`] 的背景 task 收完子行程後據此記 stderr 尾段。
    judged: Arc<AtomicBool>,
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
            _ = self.lost.notified() => self.judged.store(true, Ordering::Release),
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

/// 池用的 [`pool::Connector`]：每一代用同一份 TLS 與代理設定建自己的客戶端。
pub struct Http {
    clients: HttpClients,
}

impl Http {
    pub fn new(clients: HttpClients) -> Http {
        Http { clients }
    }
}

impl pool::Connector for Http {
    type Generation = Generation;

    fn connect(
        &self,
        server: &Server,
        secrets: &[String],
        log: &Log,
    ) -> impl Future<Output = Result<Generation, ConnectError>> + Send {
        connect(server, &self.clients, secrets, log)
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
    http: &HttpClients,
    secrets: &[String],
    log: &Log,
) -> Result<Generation, ConnectError> {
    match &server.connection {
        Connection::Http { url, headers, .. } => {
            // 逾時把那個 future 丟掉：transport 隨它收掉，握手完的由 [`CancelOnDrop`] 收。
            let client = http
                .client(server.dial_timeout())
                .map_err(|message| ConnectError::new(Reason::Other, message))?;
            let attempt = connect_http(server, url, headers, &client, secrets);
            tokio::time::timeout(server.connect_timeout, attempt)
                .await
                .unwrap_or_else(|_| {
                    Err(ConnectError::new(Reason::Timeout, scrub(
                        &format!(
                            "Failed to connect to streamable HTTP server \"{}, url: {}\" in auto mode: timed out after {:?}",
                            server.name,
                            server.shown_url(),
                            server.connect_timeout
                        ),
                        secrets,
                    )))
                })
        }
        Connection::Stdio(spec) => {
            // 尾段放在計時的 future 外面：逾時把那個 future 丟掉時，子行程被殺，尾段還留在這裡。
            let tail = StderrTail::for_spec(spec);
            let attempt = connect_stdio(server, spec, secrets, &tail, log);
            let mut result = match tokio::time::timeout(spec.startup_timeout, attempt).await {
                Ok(result) => result,
                Err(_) => Err(ConnectError::new(Reason::Timeout, scrub(
                    &format!(
                        "Failed to connect to stdio server \"{}\" in auto mode: timed out after {:?}",
                        server.name, spec.startup_timeout
                    ),
                    secrets,
                ))),
            };
            if let Err(ConnectError { message, reason }) = &mut result {
                tail.settled(DRAIN_WAIT).await;
                if *reason == Reason::Closed {
                    *reason = wrapped_spawn_reason(&tail.text()).unwrap_or(Reason::Closed);
                }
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
    secrets: &[String],
) -> Result<Generation, ConnectError> {
    let mut config = StreamableHttpClientTransportConfig::with_uri(url.as_str());
    config.retry_config = Arc::new(NeverRetry::default());
    config.reinit_on_expired_session = false;
    config.max_sse_event_size = MAX_RESPONSE_BYTES;
    config.custom_headers = headers.iter().cloned().collect::<HashMap<_, _>>();
    let oversized = Oversized::default();
    let (attempt, abandoned) = AbandonOnDrop::new();
    let client = OversizeRecordingClient {
        http: http.clone(),
        oversized: Arc::clone(&oversized),
        abandoned,
        redactor: Arc::new(Redactor::new(secrets.iter().cloned())),
    };
    let transport = StreamableHttpClientTransport::with_client(client, config);
    let running = client_info()
        .serve_with_lifecycle(transport, lifecycle())
        .await
        .map_err(|err| {
            let message = format!(
                "Failed to connect to streamable HTTP server \"{}, url: {}\" in auto mode: {}",
                server.name,
                server.shown_url(),
                describe(&err)
            );
            ConnectError::new(handshake_reason(&err), scrub(&message, secrets))
        })?;
    let mut generation = assemble(running, None);
    generation.caller.oversized = oversized;
    let generation = fill(server, generation, secrets).await?;
    attempt.keep();
    Ok(generation)
}

async fn connect_stdio(
    server: &Server,
    spec: &Stdio,
    secrets: &[String],
    tail: &StderrTail,
    log: &Log,
) -> Result<Generation, ConnectError> {
    let failed = |reason: Reason, err: &dyn std::error::Error| {
        let message = format!(
            "Failed to connect to stdio server \"{}\" in auto mode: {}",
            server.name,
            describe(err)
        );
        ConnectError::new(reason, scrub(&message, secrets))
    };
    let stdio::Spawned { child, transport } =
        stdio::spawn(spec, tail).map_err(|err| failed(spawn_reason(&err), &err))?;
    // `child` 在 guard 裡：這個 future 在任何一個 await 被丟下，子行程都會被殺並收掉。
    let running = match client_info()
        .serve_with_lifecycle(transport, lifecycle())
        .await
    {
        Ok(running) => running,
        Err(err) => {
            stdio::reap(child).await;
            return Err(failed(handshake_reason(&err), &err));
        }
    };
    let died = Died {
        server: server.name.clone(),
        tail: tail.clone(),
        log: log.clone(),
    };
    fill(server, assemble(running, Some((child, died))), secrets).await
}

struct Died {
    server: String,
    tail: StderrTail,
    log: Log,
}

/// 握手完的服務變成一代：背景 task 等服務迴圈結束，通報 `closed`，再收子行程（有的話），通報 `reaped`。
/// server 自己斷掉（服務迴圈因為 transport 關了才結束），或呼叫端判了斷線（探活判卡死）才收的：收完子行程後，在日誌記一筆帶 stderr 尾段的錯誤。
/// 停用、換監督者、關池收的不記。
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
    let judged = Arc::new(AtomicBool::new(false));
    let lost = Arc::clone(&judged);
    tokio::spawn(async move {
        let dropped = tokio::select! {
            quit = running.waiting() => matches!(quit, Ok(QuitReason::Closed)),
            _ = forced.notified() => false,
        };
        closed_tx.send_replace(true);
        if let Some((child, died)) = child {
            stdio::reap(child).await;
            reaped_tx.send_replace(true);
            if dropped || lost.load(Ordering::Acquire) {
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
        judged,
    }
}

/// 列工具、查指引，填進這一代；失敗就先把它收掉。錯誤字串裡的 `secrets` 換掉。
async fn fill(
    server: &Server,
    mut generation: Generation,
    secrets: &[String],
) -> Result<Generation, ConnectError> {
    let listed = match list_all_tools(&generation.caller).await {
        Err(err) => Err(ConnectError::new(
            err.reason,
            scrub(
                &format!(
                    "Failed to load tools from server \"{}\": {err}",
                    server.name
                ),
                secrets,
            ),
        )),
        Ok(tools) => {
            let peer = &generation.caller.peer;
            let raw = peer.peer_info().and_then(|info| info.instructions.clone());
            instructions_of(raw.as_deref(), server)
                .map(|instructions| Listed {
                    tools,
                    instructions,
                })
                .map_err(|message| ConnectError::new(Reason::Protocol, scrub(&message, secrets)))
        }
    };
    match listed {
        Ok(listed) => {
            generation.listed = listed;
            Ok(generation)
        }
        Err(error) => {
            pool::Generation::close(generation).await;
            Err(error)
        }
    }
}

/// `tools/list` 分頁走完：同一個 cursor 再出現就停，沒有名字的略過。
pub async fn list_all_tools(caller: &Caller) -> Result<Vec<Tool>, ConnectError> {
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
async fn list_page(
    caller: &Caller,
    cursor: Option<String>,
) -> Result<ListToolsResult, ConnectError> {
    let failed = |err: &ServiceError| ConnectError::new(request_reason(err), describe(err));
    let request = ClientRequest::ListToolsRequest(ListToolsRequest {
        params: cursor.map(|c| PaginatedRequestParams::default().with_cursor(Some(c))),
        ..Default::default()
    });
    let handle = caller
        .peer
        .send_request_with_option(request, PeerRequestOptions::no_options())
        .await
        .map_err(|err| failed(&err))?;
    let id = handle.id.clone();
    match handle.await_response().await {
        Ok(ServerResult::ListToolsResult(page)) => Ok(page),
        Ok(_) => Err(failed(&ServiceError::UnexpectedResponse)),
        Err(ServiceError::TransportClosed) if caller.closed_for_size(&id) => {
            Err(ConnectError::new(Reason::Protocol, too_large()))
        }
        Err(err) => Err(failed(&err)),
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

#[cfg(test)]
mod tests {
    use super::{
        http_reason, leading_status, parse_counted_id, AbandonOnDrop, AbandonableStream, Reason,
        StreamableHttpError, BAD_CHALLENGE, MAX_RESPONSE_BYTES, MAX_RESUMES,
    };
    use futures_core::Stream as _;
    use std::task::{Context, Poll, Waker};

    /// 放棄之後串流馬上結束，再被 poll 也還是結束。
    #[tokio::test]
    async fn 放棄的串流結束_再_poll_也照樣結束() {
        let (attempt, abandoned) = AbandonOnDrop::new();
        let mut stream = Box::pin(AbandonableStream {
            inner: Some(Box::pin(Silent)),
            gone: abandoned.wait(),
        });
        let mut cx = Context::from_waker(Waker::noop());
        assert!(stream.as_mut().poll_next(&mut cx).is_pending());
        drop(attempt);
        for _ in 0..2 {
            assert!(matches!(
                stream.as_mut().poll_next(&mut cx),
                Poll::Ready(None)
            ));
        }
        assert!(stream.inner.is_none(), "裡面那條回應要放掉");
    }

    /// 一直沒有事件的串流。
    struct Silent;

    impl futures_core::Stream for Silent {
        type Item = Result<super::SseEvent, super::SseError>;

        fn poll_next(
            self: std::pin::Pin<&mut Self>,
            _: &mut Context<'_>,
        ) -> Poll<Option<Self::Item>> {
            Poll::Pending
        }
    }

    #[test]
    fn 帶次數的_event_id_拆回次數與原_id() {
        let id = |s: &str| Some(s.to_string());
        assert_eq!(parse_counted_id(None), (0, None));
        assert_eq!(parse_counted_id(Some("沒有冒號")), (0, None));
        assert_eq!(parse_counted_id(Some("3:a:7")), (3, id("a:7")));
        assert_eq!(parse_counted_id(Some("2:")), (2, None));
        // 次數讀不出來當作用完，不重開。
        assert_eq!(parse_counted_id(Some("x:a")), (MAX_RESUMES, id("a")));
    }

    #[test]
    fn 狀態碼只認固定的開頭() {
        for (text, status) in [
            ("HTTP 401 Unauthorized: no", Some(401)),
            ("HTTP 418: HTTP 401 Unauthorized", Some(418)),
            ("HTTP 4011 x", None),
            ("HTTP 099 x", None),
            ("HTTP 40", None),
            ("HTTP 4é x", None),
            ("HTTP abc x", None),
            (" HTTP 401 x", None),
            ("could not parse JSON response: HTTP 401 Unauthorized", None),
        ] {
            assert_eq!(leading_status(text), status, "{text}");
        }
    }

    #[test]
    fn http_錯誤的型別對到原因() {
        use StreamableHttpError as E;
        let text = |text: &'static str| E::UnexpectedServerResponse(text.into());
        let cases: [(E<reqwest::Error>, Reason); 9] = [
            (text(BAD_CHALLENGE), Reason::Auth(None)),
            (text("HTTP 403 Forbidden: x"), Reason::Auth(Some(403))),
            (text("could not parse JSON response"), Reason::Protocol),
            (E::SessionExpired, Reason::Http(Some(404))),
            (
                E::ResponseBodyTooLarge {
                    max_size: MAX_RESPONSE_BYTES,
                },
                Reason::Protocol,
            ),
            (
                E::ResponseBodyTooLarge { max_size: 65536 },
                Reason::Http(None),
            ),
            (E::UnexpectedEndOfStream, Reason::Closed),
            (E::ControlRequestTimeout, Reason::Timeout),
            (E::ReservedHeaderConflict("x".into()), Reason::Other),
        ];
        for (err, reason) in cases {
            assert_eq!(http_reason(&err), reason, "{err}");
        }
    }
}
