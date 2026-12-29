//! 插件 `mcp`：apply 時起一座 [`Bridge`]，expose 過橋的服務 [`SERVICE`]，讓對話行程經宿主連線用 HTTP 與 stdio 的 MCP server。
//!
//! 設定：`{ "roots"?: <PEM 檔路徑>, "proxy"?: <ProxyPolicy>, "servers"?: <名字表，見 [`super::named`]>, "credentials"?: <受管憑證檔路徑>, "stdioHost"?: <包 stdio server 的主機事實，見 [`super::wrap`]> }`；`namesOnly` 是宿主在帶 `--mcp-composition-only` 時補上的（清單檔裡寫的 `false` 會被蓋成 `true`）；沒帶旗標時清單檔自己寫 `true` 也收，只會更嚴。根憑證只信這個檔（[`crate::tls`]），代理照 [`crate::proxy`]。
//! `roots` 不給就是沒有信任庫：要驗 https 憑證的 server（網址是 https，或網址是 http 而走的代理網址是 https）在 `open` 時被拒（[`NO_ROOTS`]、[`NO_ROOTS_PROXY`]），其餘的 http 與 stdio 照常。
//! 給了卻讀不了、空檔、認不得也一樣，訊息指名那個檔，啟動時另印一行警告；插件照常起來。
//!
//! | 方法 | 種類 | payload | 做什麼 |
//! | --- | --- | --- | --- |
//! | `open` | 串流 | `{ "server": <一台 server 的設定> 或 "name": <`servers` 表裡的名字>, "elicitation"?: bool }`（兩個只能給一個；`namesOnly` 時只收 `name`）`, "mustConnect"?: bool` | 向池取這份設定的連線，送清單，之後一直掛著當綁定。手上有清單就不等連線；`mustConnect` 時要真的連上，連不上帶 `warning` |
//! | `call` | 串流 | `{ "open": <同一條連線上 open 的呼叫編號>, "method": <方法>, "params": <JSON 文字>, "wait"?: { "turn": <使用者的第幾句>, "ms": <這一句還能等多久重連> } }` | 送一次請求到那份連線，送回結果；沒有活著的連線時先重連，最多等 `wait` 給的額度（[`super::wait`]） |
//! | `control` | 單次 | `{ "server": <serverName>, "action": "status" \| "reconnect" \| "disable" \| "enable" }` | 對池裡叫這個名字的每一份做那個動作（[`Command::Control`]），回 `[{"label","status","attempt","maxAttempts"}]`。宿主只放行前台（`crate::host::calls::FRONT_ONLY`） |
//! | `probe` | 單次 | `{ "name": <`servers` 表裡的名字>, "elicitation"?: bool }` | 試連：向池取一次這份連線、不留綁定（[`Command::Probe`]），回 `{"warning": <原因> \| null}`；寫了 `failOnStartupError` 的列取用失敗以服務的錯收尾。宿主只放行前台 |
//!
//! **MCP 的酬載一律是 JSON 文字**，切成字串塊送：宿主的框有巢狀與大小上限，MCP 的酬載不受它們限。
//!
//! - `open` 的塊：先是一份 JSON 文字 `{"tools": [...], "instructions": "...", "warning": "..." | null, "hidden": bool}` 切成的字串塊，接著一塊
//!   `{"ready": {"chunks": n, "bytes": b}}`（物件，跟字串塊分得開；`n`、`b` 是前面字串塊的塊數與 UTF-8 位元組數），之後只在工具要藏起來或放回來時送一塊
//!   `{"state": {"hidden": bool}}`，不收尾，直到呼叫端取消或斷線，那時放掉綁定。取用失敗（寫了 `failOnStartupError`）以服務的錯收尾。
//! - `call` 的塊：server 回的結果的 JSON 文字切成的字串塊；收尾的值是 `{"chunks": n, "bytes": b}`，帶了 `wait` 時另有 `"wait": {"leftMs", "waitedMs"}`（這一句還剩多少、等重連等了多久）。
//!   宿主判得出原因的失敗（[`Failure`]）不走服務的錯：沒有字串塊，收尾的值另有 `"failure": {"code", "message"}`；`message` 遮過。server 回答的錯誤照舊以服務的錯收尾，所以它寫什麼都不會變成 `failure`。`method` 只收
//!   [`REQUEST_METHODS`]，`open` 要指到同一條連線上已經送出 `ready` 的綁定。呼叫端取消就送 `notifications/cancelled` 給 server。
//! - 切塊在 UTF-8 字元的邊界上，一塊最多 [`PIECE_BYTES`] 位元組，一步最多送 [`PIECES_PER_STEP`] 塊：一塊編成框最壞是 6 倍
//!   （控制字元寫成 `\u00XX`）加上框頭，仍小於一框；一步四塊仍小於宿主一步的上限（`crate::host::calls::OUTBOX_PAUSE`）。
//! - 一份 JSON 文字最多 [`MAX_TEXT_BYTES`]，跟 server 一則回應的上限相同；超過的以服務的錯收尾，不送任何塊。
//! - 橋的日誌（監督者的進度與放棄）寫 stderr，前綴 `nexus-host: mcp`。
//! - 丟掉橋（宿主結束時也會）就收掉所有連線，等橋收完，最多 [`super::bridge::CLOSE_WAIT`]。

use std::collections::{HashMap, VecDeque};
use std::os::fd::RawFd;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::bridge::{Action, Bridge, Command, Failure, Opened, Outcome, Report, REQUEST_METHODS};
use super::config::{Connection, Server};
use super::connection::MAX_RESPONSE_BYTES;
use super::named::{self, Entry, Table};
use super::wait::Wait;
use super::wrap::{self, HostFacts};
use crate::credentials::Store;
use crate::json::Value;
use crate::kernel::{
    Applied, CallKey, ConfigError, Cx, Fault, Fields, MethodKind, Plugin, PluginError, Progress,
    Remote, Service, Spec,
};
use crate::proxy::ProxyPolicy;
use crate::tls::{client_config, empty_client_config, HttpClients};
use rustls::ClientConfig;

pub static SPEC: Spec = Spec::fixed(PLUGIN, &[], false, build);

pub const SERVICE: &str = "mcp/client";
/// 插件的名字，`--plugins` 的 `name`。
pub const PLUGIN: &str = "mcp";
/// 一塊字串最多幾個 UTF-8 位元組。
pub const PIECE_BYTES: usize = 32 * 1024;
pub const PIECES_PER_STEP: usize = 4;
/// 一份 JSON 文字最多幾個位元組。
pub const MAX_TEXT_BYTES: usize = MAX_RESPONSE_BYTES;

/// 把 `text` 在 UTF-8 字元的邊界上切成每塊最多 `max` 位元組（`max` 至少 4）。空字串切成零塊。
pub fn pieces(text: &str, max: usize) -> VecDeque<String> {
    let mut out = VecDeque::new();
    let mut rest = text;
    while !rest.is_empty() {
        let mut end = rest.len().min(max);
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        let (head, tail) = rest.split_at(end);
        out.push_back(head.to_string());
        rest = tail;
    }
    out
}

struct Sending {
    pieces: VecDeque<String>,
    chunks: u64,
    bytes: u64,
}

impl Sending {
    fn new(text: &str) -> Result<Sending, String> {
        if text.len() > MAX_TEXT_BYTES {
            return Err(format!(
                "結果有 {} 位元組，超過上限 {MAX_TEXT_BYTES}",
                text.len()
            ));
        }
        Ok(Sending {
            pieces: pieces(text, PIECE_BYTES),
            chunks: 0,
            bytes: 0,
        })
    }

    /// 送這一步的塊；送完了回 `true`。
    fn step(&mut self, chunks: &mut Vec<Value>) -> bool {
        for _ in 0..PIECES_PER_STEP {
            let Some(piece) = self.pieces.pop_front() else {
                break;
            };
            self.chunks += 1;
            self.bytes += piece.len() as u64;
            chunks.push(Value::String(piece));
        }
        self.pieces.is_empty()
    }

    fn summary(&self) -> Value {
        serde_json::json!({ "chunks": self.chunks, "bytes": self.bytes })
    }
}

enum OpenPhase {
    Waiting,
    Arrived(Result<Opened, String>),
    Sending(Sending),
    Bound,
}

struct Open {
    bridge: u64,
    phase: OpenPhase,
    /// 還沒送出去的藏／顯示；只留最新的值。
    visibility: Option<bool>,
}

enum CallPhase {
    Waiting,
    Arrived(Result<String, String>),
    Sending(Sending),
}

struct Request {
    bridge: u64,
    phase: CallPhase,
    /// 跟著結果來的，收尾時寫進去。
    report: Report,
}

/// `call` 收尾的值：塊的摘要，加上等重連的帳與失敗的原因。
fn ending(mut summary: Value, report: Report, failure: Option<(Failure, String)>) -> Value {
    if let Some(spent) = report.spent {
        summary["wait"] = serde_json::json!({
            "leftMs": spent.left.as_millis() as u64,
            "waitedMs": spent.waited.as_millis() as u64,
        });
    }
    if let Some((failure, message)) = failure {
        summary["failure"] = serde_json::json!({ "code": failure.as_str(), "message": message });
    }
    summary
}

/// 單次回答的呼叫（`control`、`probe`）。
struct Control {
    bridge: u64,
    result: Option<Result<String, String>>,
}

/// 過橋的服務：`open`／`call` 對到橋上的綁定與請求。
pub struct Client {
    bridge: Bridge,
    /// 要驗 https 憑證的連線（server 或代理）能不能連：根憑證有沒有設、設了能不能用。
    trust: HttpsTrust,
    /// server 走哪個代理：代理網址是 https 的，跟代理那一段也要驗憑證。
    proxy: ProxyPolicy,
    /// `servers` 表：`open{name}` 查這裡。
    servers: Table,
    /// 受管憑證檔；表裡的憑證引用在 `open` 當下從這裡代入。沒設 `credentials` 就沒有，引用不到。
    credentials: Option<Store>,
    stdio_host: Option<HostFacts>,
    /// 只收名字：`open{server}` 整列一律拒絕。宿主帶 `--mcp-composition-only` 時由宿主設，不由清單檔設。
    names_only: bool,
    next: u64,
    opens: HashMap<CallKey, Open>,
    requests: HashMap<CallKey, Request>,
    controls: HashMap<CallKey, Control>,
    /// 橋上的編號對回宿主那一次呼叫。
    by_bridge: HashMap<u64, CallKey>,
}

impl Service for Client {
    const NAME: &'static str = SERVICE;
}

impl Client {
    fn new(bridge: Bridge, trust: HttpsTrust, proxy: ProxyPolicy, names: Names) -> Client {
        Client {
            bridge,
            trust,
            proxy,
            servers: names.servers,
            credentials: names.credentials,
            stdio_host: names.stdio_host,
            names_only: names.only,
            next: 0,
            opens: HashMap::new(),
            requests: HashMap::new(),
            controls: HashMap::new(),
            by_bridge: HashMap::new(),
        }
    }

    fn next_id(&mut self, key: CallKey) -> u64 {
        self.next += 1;
        self.by_bridge.insert(self.next, key);
        self.next
    }

    fn start_open(&mut self, key: CallKey, payload: &Value) -> Progress {
        let elicitation = match elicitation_of(payload) {
            Ok(elicitation) => elicitation,
            Err(refused) => return refused,
        };
        if let Some(extra) =
            unknown_field(payload, &["server", "name", "elicitation", "mustConnect"])
        {
            return Progress::Err(Fault::BadPayload, format!("open 不認得的欄位 {extra}"));
        }
        let must_connect = match flag_of(payload, "mustConnect") {
            Ok(must_connect) => must_connect,
            Err(refused) => return refused,
        };
        let server = match (payload.get("server"), payload.get("name")) {
            (Some(_), Some(_)) => {
                return Progress::Err(Fault::BadPayload, "server 與 name 只能給一個".into())
            }
            (Some(_), None) if self.names_only => {
                return Progress::Err(
                    Fault::BadPayload,
                    "這台宿主只收 server 的名字（open 的 name），不收整列 server".into(),
                )
            }
            (Some(server), None) => match Server::parse(server) {
                Ok(server) => Box::new(server),
                Err(error) => return Progress::Err(Fault::BadPayload, error),
            },
            (None, Some(name)) => match self.by_name(name) {
                Ok(server) => Box::new(server),
                Err((fault, error)) => return Progress::Err(fault, error),
            },
            (None, None) => return Progress::Err(Fault::BadPayload, "缺少 server 或 name".into()),
        };
        if let Some(refusal) = refuse_https(&server, &self.trust, &self.proxy) {
            return Progress::Err(Fault::Failed, refusal);
        }
        let elicitation = elicitation && server.elicitation;
        let open = self.next_id(key);
        self.bridge.send(Command::Open {
            open,
            server,
            elicitation,
            must_connect,
        });
        self.opens.insert(
            key,
            Open {
                bridge: open,
                phase: OpenPhase::Waiting,
                visibility: None,
            },
        );
        Progress::Pending
    }

    /// `open{name}`：查表，照 `wrap` 包（[`wrap::apply`]），把憑證從受管檔代入，交給 [`Server::parse`]。名字不認得是 `BadPayload`；列不能用、包不了或憑證取不到是 `Failed`，訊息指名那一列或那把憑證。
    fn by_name(&mut self, name: &Value) -> Result<Server, (Fault, String)> {
        let Some(name) = name.as_str() else {
            return Err((Fault::BadPayload, "name 要是字串".into()));
        };
        let (template, wrap) = match self.servers.get(name) {
            None => return Err((Fault::BadPayload, format!("servers 裡沒有 {name}"))),
            Some(Entry::Unavailable(reason)) => {
                return Err((Fault::Failed, format!("servers.{name} 不能用：{reason}")))
            }
            Some(Entry::Ready(template, wrap)) => (template, wrap.as_ref()),
        };
        let template = wrap::apply(template, wrap, self.stdio_host.as_ref())
            .map_err(|why| (Fault::Failed, format!("servers.{name}：{why}")))?;
        let refs: Vec<(String, String)> = match self.credentials.as_mut() {
            Some(store) => match store.refs() {
                Ok(refs) => refs.to_vec(),
                Err(why) => return Err((Fault::Failed, format!("servers.{name}：{why}"))),
            },
            None => Vec::new(),
        };
        named::resolve(&template, &mut |credential| {
            refs.iter()
                .find(|(n, _)| n == credential)
                .map(|(_, value)| value.clone())
        })
        .map_err(|why| (Fault::Failed, format!("servers.{name}：{why}")))
    }

    fn start_call(&mut self, key: CallKey, payload: &Value) -> Progress {
        let Some(open) = payload.get("open").and_then(Value::as_u64) else {
            return Progress::Err(Fault::BadPayload, "open 要是非負整數".into());
        };
        let Some(method) = payload.get("method").and_then(Value::as_str) else {
            return Progress::Err(Fault::BadPayload, "method 要是字串".into());
        };
        if !REQUEST_METHODS.contains(&method) {
            return Progress::Err(Fault::BadPayload, format!("不支援的方法 {method}"));
        }
        let Some(params) = payload.get("params").and_then(Value::as_str) else {
            return Progress::Err(Fault::BadPayload, "params 要是 JSON 文字".into());
        };
        if let Some(extra) = unknown_field(payload, &["open", "method", "params", "wait"]) {
            return Progress::Err(Fault::BadPayload, format!("call 不認得的欄位 {extra}"));
        }
        let wait = match wait_of(payload) {
            Ok(wait) => wait,
            Err(refused) => return refused,
        };
        let params: Value = match serde_json::from_str(params) {
            Ok(params) => params,
            Err(error) => {
                return Progress::Err(Fault::BadPayload, format!("params 解不開：{error}"))
            }
        };
        let target = CallKey {
            conn: key.conn,
            id: open,
        };
        let bound = match self.opens.get(&target) {
            Some(Open {
                bridge,
                phase: OpenPhase::Bound,
                ..
            }) => *bridge,
            _ => {
                return Progress::Err(
                    Fault::BadPayload,
                    format!("這條連線上沒有已經 ready 的綁定 {open}"),
                )
            }
        };
        let id = self.next_id(key);
        self.bridge.send(Command::Request {
            id,
            open: bound,
            method: method.to_string(),
            params,
            wait,
        });
        self.requests.insert(
            key,
            Request {
                bridge: id,
                phase: CallPhase::Waiting,
                report: Report::default(),
            },
        );
        Progress::Pending
    }

    fn start_control(&mut self, key: CallKey, payload: &Value) -> Progress {
        if let Some(extra) = unknown_field(payload, &["server", "action"]) {
            return Progress::Err(Fault::BadPayload, format!("control 不認得的欄位 {extra}"));
        }
        let Some(server) = payload.get("server").and_then(Value::as_str) else {
            return Progress::Err(Fault::BadPayload, "server 要是字串".into());
        };
        let action = match payload.get("action").and_then(Value::as_str) {
            Some("status") => Action::Status,
            Some("reconnect") => Action::Reconnect,
            Some("disable") => Action::Disable,
            Some("enable") => Action::Enable,
            _ => {
                return Progress::Err(
                    Fault::BadPayload,
                    "action 要是 status、reconnect、disable 或 enable".into(),
                )
            }
        };
        let id = self.next_id(key);
        self.bridge.send(Command::Control {
            id,
            server: server.to_string(),
            action,
        });
        self.controls.insert(
            key,
            Control {
                bridge: id,
                result: None,
            },
        );
        Progress::Pending
    }

    fn start_probe(&mut self, key: CallKey, payload: &Value) -> Progress {
        let elicitation = match elicitation_of(payload) {
            Ok(elicitation) => elicitation,
            Err(refused) => return refused,
        };
        if let Some(extra) = unknown_field(payload, &["name", "elicitation"]) {
            return Progress::Err(Fault::BadPayload, format!("probe 不認得的欄位 {extra}"));
        }
        let Some(name) = payload.get("name") else {
            return Progress::Err(Fault::BadPayload, "缺少 name".into());
        };
        let server = match self.by_name(name) {
            Ok(server) => Box::new(server),
            Err((fault, error)) => return Progress::Err(fault, error),
        };
        if let Some(refusal) = refuse_https(&server, &self.trust, &self.proxy) {
            return Progress::Err(Fault::Failed, refusal);
        }
        let elicitation = elicitation && server.elicitation;
        let id = self.next_id(key);
        self.bridge.send(Command::Probe {
            id,
            server,
            elicitation,
        });
        self.controls.insert(
            key,
            Control {
                bridge: id,
                result: None,
            },
        );
        Progress::Pending
    }

    fn poll_control(&mut self, key: CallKey) -> Progress {
        if self.controls.get(&key).is_some_and(|c| c.result.is_none()) {
            return Progress::Pending;
        }
        let Some(Control {
            bridge,
            result: Some(result),
        }) = self.controls.remove(&key)
        else {
            return Progress::Err(Fault::Failed, "不認得這一次呼叫".into());
        };
        self.by_bridge.remove(&bridge);
        match result.and_then(|text| serde_json::from_str(&text).map_err(|e| e.to_string())) {
            Ok(report) => Progress::Ok(report),
            Err(error) => Progress::Err(Fault::Failed, error),
        }
    }

    fn poll_open(&mut self, key: CallKey, chunks: &mut Vec<Value>) -> Progress {
        let Some(open) = self.opens.get_mut(&key) else {
            return Progress::Err(Fault::Failed, "不認得這一次呼叫".into());
        };
        if let OpenPhase::Arrived(_) = open.phase {
            let OpenPhase::Arrived(result) = std::mem::replace(&mut open.phase, OpenPhase::Waiting)
            else {
                unreachable!()
            };
            match result.and_then(|opened| Sending::new(&document(&opened))) {
                Ok(sending) => open.phase = OpenPhase::Sending(sending),
                Err(error) => {
                    let bridge = open.bridge;
                    self.forget_open(key, bridge);
                    return Progress::Err(Fault::Failed, error);
                }
            }
        }
        if let OpenPhase::Sending(sending) = &mut open.phase {
            if sending.step(chunks) && chunks.len() < PIECES_PER_STEP {
                chunks.push(serde_json::json!({ "ready": sending.summary() }));
                open.phase = OpenPhase::Bound;
            }
        }
        if matches!(open.phase, OpenPhase::Bound) && chunks.len() < PIECES_PER_STEP {
            if let Some(hidden) = open.visibility.take() {
                chunks.push(serde_json::json!({ "state": { "hidden": hidden } }));
            }
        }
        Progress::Pending
    }

    fn poll_call(&mut self, key: CallKey, chunks: &mut Vec<Value>) -> Progress {
        let Some(request) = self.requests.get_mut(&key) else {
            return Progress::Err(Fault::Failed, "不認得這一次呼叫".into());
        };
        if let CallPhase::Arrived(_) = request.phase {
            let CallPhase::Arrived(result) =
                std::mem::replace(&mut request.phase, CallPhase::Waiting)
            else {
                unreachable!()
            };
            let report = request.report;
            let sending = match result {
                // 已經執行完，只是結果送不回去。
                Ok(text) => Sending::new(&text).map_err(|error| (Some(Failure::Unusable), error)),
                Err(error) => Err((report.failure, error)),
            };
            match sending {
                Ok(sending) => request.phase = CallPhase::Sending(sending),
                Err((failure, error)) => {
                    self.forget_request(key);
                    return match failure {
                        Some(failure) => Progress::Ok(ending(
                            serde_json::json!({ "chunks": 0, "bytes": 0 }),
                            report,
                            Some((failure, error)),
                        )),
                        None => Progress::Err(Fault::Failed, error),
                    };
                }
            }
        }
        let CallPhase::Sending(sending) = &mut request.phase else {
            return Progress::Pending;
        };
        if !sending.step(chunks) {
            return Progress::Pending;
        }
        let summary = ending(sending.summary(), request.report, None);
        self.forget_request(key);
        Progress::Ok(summary)
    }

    /// 放掉一個綁定：橋上那個編號也忘掉。
    fn forget_open(&mut self, key: CallKey, bridge: u64) {
        self.opens.remove(&key);
        self.by_bridge.remove(&bridge);
        self.bridge.send(Command::Release { open: bridge });
    }

    fn forget_request(&mut self, key: CallKey) {
        if let Some(request) = self.requests.remove(&key) {
            self.by_bridge.remove(&request.bridge);
        }
    }

    fn deliver(&mut self, outcome: Outcome) {
        match outcome {
            Outcome::Opened { open, result } => {
                let target = self.by_bridge.get(&open).copied();
                match target.and_then(|key| self.opens.get_mut(&key)) {
                    Some(entry) => entry.phase = OpenPhase::Arrived(result),
                    // 呼叫端在取用落定之前就取消了：橋若還記著這個綁定（取用成功就記，不看 `result`），這一次放掉它；沒記下或已經放掉時是空操作。
                    None => self.bridge.send(Command::Release { open }),
                }
            }
            Outcome::Visibility { open, hidden } => {
                let target = self.by_bridge.get(&open).copied();
                if let Some(entry) = target.and_then(|key| self.opens.get_mut(&key)) {
                    entry.visibility = Some(hidden);
                }
            }
            Outcome::Done { id, result, report } => {
                let Some(key) = self.by_bridge.get(&id).copied() else {
                    return;
                };
                if let Some(request) = self.requests.get_mut(&key) {
                    request.phase = CallPhase::Arrived(result);
                    request.report = report;
                } else if let Some(control) = self.controls.get_mut(&key) {
                    control.result = Some(result);
                }
            }
            Outcome::Log { error, line } => {
                let level = if error { "錯誤" } else { "資訊" };
                errln!("nexus-host: mcp {level}：{line}");
            }
            Outcome::Closed => {}
        }
    }
}

/// `open` 送的那一份 JSON 文字。`tools` 已經是 JSON 文字，原樣嵌進去，不再解一次。
fn document(opened: &Opened) -> String {
    let instructions = serde_json::to_string(&opened.instructions).unwrap_or_default();
    let warning = serde_json::to_string(&opened.warning).unwrap_or_default();
    format!(
        r#"{{"tools":{},"instructions":{instructions},"warning":{warning},"hidden":{}}}"#,
        opened.tools, opened.hidden
    )
}

fn elicitation_of(payload: &Value) -> Result<bool, Progress> {
    flag_of(payload, "elicitation")
}

/// 布林的欄位：沒給是 `false`。
fn flag_of(payload: &Value, name: &str) -> Result<bool, Progress> {
    match payload.get(name) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(Progress::Err(Fault::BadPayload, format!("{name} 要是布林"))),
    }
}

/// `call` 的 `wait`：沒給就不等重連。
fn wait_of(payload: &Value) -> Result<Option<Wait>, Progress> {
    let Some(wait) = payload.get("wait") else {
        return Ok(None);
    };
    let field = |name: &str| wait.get(name).and_then(Value::as_u64);
    match (
        field("turn"),
        field("ms"),
        unknown_field(wait, &["turn", "ms"]),
    ) {
        (Some(turn), Some(ms), None) => Ok(Some(Wait {
            turn,
            left: Duration::from_millis(ms),
        })),
        _ => Err(Progress::Err(
            Fault::BadPayload,
            "wait 要是 { turn, ms }，兩個都是非負整數".into(),
        )),
    }
}

fn unknown_field<'a>(payload: &'a Value, known: &[&str]) -> Option<&'a str> {
    payload
        .as_object()?
        .keys()
        .map(String::as_str)
        .find(|k| !known.contains(k))
}

impl Remote for Client {
    fn method(&self, name: &str) -> Option<MethodKind> {
        match name {
            "open" | "call" => Some(MethodKind::Stream),
            "control" | "probe" => Some(MethodKind::Unary),
            _ => None,
        }
    }

    fn start(
        &mut self,
        key: CallKey,
        method: &str,
        payload: Value,
        _now: Instant,
        _chunks: &mut Vec<Value>,
    ) -> Progress {
        if !payload.is_object() {
            return Progress::Err(Fault::BadPayload, "payload 要是物件".into());
        }
        match method {
            "open" => self.start_open(key, &payload),
            "call" => self.start_call(key, &payload),
            "control" => self.start_control(key, &payload),
            "probe" => self.start_probe(key, &payload),
            _ => Progress::Err(Fault::Failed, "沒有這個方法".into()),
        }
    }

    fn poll(&mut self, key: CallKey, _now: Instant, chunks: &mut Vec<Value>) -> Progress {
        if self.opens.contains_key(&key) {
            self.poll_open(key, chunks)
        } else if self.controls.contains_key(&key) {
            self.poll_control(key)
        } else {
            self.poll_call(key, chunks)
        }
    }

    fn cancel(&mut self, key: CallKey) {
        if let Some(bridge) = self.opens.get(&key).map(|open| open.bridge) {
            self.forget_open(key, bridge);
        }
        if let Some(request) = self.requests.get(&key) {
            self.bridge.send(Command::Cancel { id: request.bridge });
            self.forget_request(key);
        }
        if let Some(control) = self.controls.remove(&key) {
            self.by_bridge.remove(&control.bridge);
        }
    }

    fn wake_fd(&self) -> Option<RawFd> {
        Some(self.bridge.wake_fd())
    }

    fn woken(&mut self) {
        for outcome in self.bridge.take() {
            self.deliver(outcome);
        }
    }
}

/// 沒設根憑證（`NODE_EXTRA_CA_CERTS`）時 https 的 server 的拒絕訊息。
pub const NO_ROOTS: &str = "沒設 NODE_EXTRA_CA_CERTS：宿主只信這個檔裡的根憑證，沒設就不信任任何 https 憑證，這台 server 的網址是 https，連不了；要連就設好根憑證檔再重啟，或改用 http／stdio";

/// 沒設根憑證時，http 的 server 走 https 代理的拒絕訊息。
pub const NO_ROOTS_PROXY: &str = "沒設 NODE_EXTRA_CA_CERTS：宿主只信這個檔裡的根憑證，沒設就不信任任何 https 憑證，這台 server 要走的代理網址是 https，連不了；要連就設好根憑證檔再重啟，或改用 http 的代理";

/// 要驗 https 憑證的連線（https 的 server，或 https 的代理）能不能連。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HttpsTrust {
    /// 設了根憑證檔、讀得進來。
    Trusted,
    /// 沒設根憑證檔：信任庫是空的。
    NotConfigured,
    /// 設了，但讀不了、空檔或認不得其中的憑證：信任庫是空的。帶原因（含檔案路徑）。
    Unusable(String),
}

/// 依 `roots` 建 TLS 設定與 https 的信任狀態。檔有問題**不讓插件起不來**（stdio，以及直連或走 http 代理的 http server 不經 TLS，不需要根），改用空信任庫、記下原因，
/// 由 [`refuse_https`] 在 `open` 時對要驗 https 憑證的 server 回指名原因的錯。
fn trust_of(roots: Option<&Path>) -> Result<(ClientConfig, HttpsTrust), String> {
    match roots {
        None => Ok((empty_client_config()?, HttpsTrust::NotConfigured)),
        Some(path) => match client_config(path) {
            Ok(config) => Ok((config, HttpsTrust::Trusted)),
            Err(reason) => Ok((empty_client_config()?, HttpsTrust::Unusable(reason))),
        },
    }
}

/// 連這台 server 時哪一段要驗 https 憑證。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TlsHop {
    /// server 的網址是 https。
    Server,
    /// server 的網址是 http，但它走的代理網址是 https。
    Proxy,
}

impl TlsHop {
    /// stdio、以及直連或走 http 代理的 http server 不經 TLS，回 `None`。照 `proxy` 直連的（迴圈位址、放行清單裡的）不算走代理。
    fn of(server: &Server, proxy: &ProxyPolicy) -> Option<TlsHop> {
        let Connection::Http { url, .. } = &server.connection else {
            return None;
        };
        if url.scheme() == "https" {
            return Some(TlsHop::Server);
        }
        (proxy.proxy_for(url)?.scheme() == "https").then_some(TlsHop::Proxy)
    }

    fn subject(self) -> &'static str {
        match self {
            TlsHop::Server => "這台 server 的網址是 https",
            TlsHop::Proxy => "這台 server 要走的代理網址是 https",
        }
    }

    fn way_out(self) -> &'static str {
        match self {
            TlsHop::Server => "改用 http／stdio",
            TlsHop::Proxy => "改用 http 的代理",
        }
    }
}

/// 信任庫是空的時，要驗 https 憑證的 server（[`TlsHop`]）一律拒絕；回拒絕的訊息（沒設與設了不能用的訊息不同，免得管理者往錯的方向查），不用拒絕就回 `None`。
/// 訊息不帶代理網址：它可能帶帳密。
fn refuse_https(server: &Server, trust: &HttpsTrust, proxy: &ProxyPolicy) -> Option<String> {
    let hop = TlsHop::of(server, proxy)?;
    match (trust, hop) {
        (HttpsTrust::Trusted, _) => None,
        (HttpsTrust::NotConfigured, TlsHop::Server) => Some(NO_ROOTS.to_string()),
        (HttpsTrust::NotConfigured, TlsHop::Proxy) => Some(NO_ROOTS_PROXY.to_string()),
        (HttpsTrust::Unusable(reason), hop) => Some(format!(
            "NODE_EXTRA_CA_CERTS 指的根憑證檔不能用，宿主不信任任何 https 憑證，{}，連不了：{reason}；改好那個檔再重啟，或{}",
            hop.subject(),
            hop.way_out()
        )),
    }
}

/// `servers` 表與它要的東西，建插件時解好。
struct Names {
    servers: Table,
    credentials: Option<Store>,
    stdio_host: Option<HostFacts>,
    only: bool,
}

struct Plug {
    roots: Option<PathBuf>,
    proxy: ProxyPolicy,
    servers: Table,
    warnings: Vec<String>,
    credentials: Option<PathBuf>,
    stdio_host: Option<HostFacts>,
    names_only: bool,
}

fn build(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut fields = Fields::new(value)?;
    let roots = fields.opt_str("roots")?.map(PathBuf::from);
    let proxy = match fields.value("proxy") {
        None => ProxyPolicy::direct(),
        Some(proxy) => ProxyPolicy::parse(proxy).map_err(ConfigError)?,
    };
    let (servers, warnings) = match fields.value("servers") {
        None => (Table::new(), Vec::new()),
        Some(servers) => named::parse_table(servers).map_err(ConfigError)?,
    };
    let credentials = fields.opt_str("credentials")?.map(PathBuf::from);
    let stdio_host = fields
        .value("stdioHost")
        .map(wrap::parse_facts)
        .transpose()
        .map_err(ConfigError)?;
    let names_only = fields.opt_bool("namesOnly")?.unwrap_or(false);
    fields.finish()?;
    Ok(Box::new(Plug {
        roots,
        proxy,
        servers,
        warnings,
        credentials,
        stdio_host,
        names_only,
    }))
}

impl Plugin for Plug {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        let (config, trust) = trust_of(self.roots.as_deref()).map_err(PluginError)?;
        if let HttpsTrust::Unusable(reason) = &trust {
            errln!("nexus-host: mcp 警告：NODE_EXTRA_CA_CERTS 指的根憑證檔不能用，https 的 MCP server、走 https 代理的 MCP server 會連不上（其餘的 http 與 stdio 照常）：{reason}");
        }
        let clients = HttpClients::new(config, self.proxy.clone());
        let bridge = Bridge::start(clients, self.proxy.secrets())
            .map_err(|error| PluginError(format!("MCP 的橋起不來：{error}")))?;
        for warning in &self.warnings {
            errln!("nexus-host: mcp 警告：{warning}");
        }
        let credentials = self.credentials.clone().map(|path| {
            Store::new(
                path,
                Box::new(|line| errln!("nexus-host: mcp 警告：{line}")),
            )
        });
        let names = Names {
            servers: std::mem::take(&mut self.servers),
            credentials,
            stdio_host: self.stdio_host.take(),
            only: self.names_only,
        };
        cx.expose(Client::new(bridge, trust, self.proxy.clone(), names))?;
        Ok(Applied::Done)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(json: &str) -> Server {
        let value: Value = serde_json::from_str(json).expect("JSON");
        Server::parse(&value).expect("設定")
    }

    fn three_servers() -> (Server, Server, Server) {
        (
            server(
                r#"{"serverName":"a","connection":{"transport":"http","url":"https://example.test/mcp"}}"#,
            ),
            server(
                r#"{"serverName":"b","connection":{"transport":"http","url":"http://example.test/mcp"}}"#,
            ),
            server(
                r#"{"serverName":"c","connection":{"transport":"stdio","command":"/bin/true","env":{},"credentialEnv":[]}}"#,
            ),
        )
    }

    #[test]
    fn 沒設根憑證時_https_被拒_訊息提示設定_http_與_stdio_照常() {
        let (https, http, stdio) = three_servers();
        let (_, trust) = trust_of(None).expect("建得起來");
        assert_eq!(trust, HttpsTrust::NotConfigured);
        let refusal = refuse_https(&https, &trust, &ProxyPolicy::direct()).expect("https 要被拒");
        assert!(refusal.contains("沒設 NODE_EXTRA_CA_CERTS"), "{refusal}");
        assert_eq!(refuse_https(&http, &trust, &ProxyPolicy::direct()), None);
        assert_eq!(refuse_https(&stdio, &trust, &ProxyPolicy::direct()), None);
        assert_eq!(
            refuse_https(&https, &HttpsTrust::Trusted, &ProxyPolicy::direct()),
            None
        );
    }

    #[test]
    fn 設了但根憑證檔不能用_插件照常起來_https_被拒並指名檔案與原因_http_與_stdio_照常() {
        let (https, http, stdio) = three_servers();
        let dir = std::env::temp_dir();
        let pid = std::process::id();
        let missing = dir.join(format!("nexus-roots-missing-{pid}.pem"));
        let empty = dir.join(format!("nexus-roots-empty-{pid}.pem"));
        let junk = dir.join(format!("nexus-roots-junk-{pid}.pem"));
        let broken = dir.join(format!("nexus-roots-broken-{pid}.pem"));
        std::fs::write(&empty, "").expect("寫檔");
        std::fs::write(&junk, "not a pem\n").expect("寫檔");
        // 有 PEM 框、內容卻不是憑證：走的是「第 N 張認不得」那條，跟上面三種不是同一條分支。
        std::fs::write(
            &broken,
            "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
        )
        .expect("寫檔");
        for path in [&missing, &empty, &junk, &broken] {
            let shown = path.display().to_string();
            let (_, trust) = trust_of(Some(path)).expect("檔有問題也建得起來（空信任庫）");
            assert!(
                matches!(trust, HttpsTrust::Unusable(_)),
                "{shown}：{trust:?}"
            );
            let refusal =
                refuse_https(&https, &trust, &ProxyPolicy::direct()).expect("https 要被拒");
            assert!(refusal.contains(&shown), "訊息要指名檔案：{refusal}");
            assert!(
                !refusal.contains("沒設 NODE_EXTRA_CA_CERTS"),
                "設了的不能說成沒設：{refusal}"
            );
            assert_eq!(
                refuse_https(&http, &trust, &ProxyPolicy::direct()),
                None,
                "{shown}"
            );
            assert_eq!(
                refuse_https(&stdio, &trust, &ProxyPolicy::direct()),
                None,
                "{shown}"
            );
        }
        let _ = std::fs::remove_file(&empty);
        let _ = std::fs::remove_file(&broken);
        let _ = std::fs::remove_file(&junk);
    }

    fn policy(json: &str) -> ProxyPolicy {
        ProxyPolicy::parse(&serde_json::from_str(json).expect("JSON")).expect("代理政策")
    }

    #[test]
    fn http_的_server_走_https_的代理_信任庫是空的就被拒_訊息指名代理是_https_與根憑證的狀況() {
        let (_, http, stdio) = three_servers();
        let proxy =
            policy(r#"{"httpProxy":"https://user:s3cret@proxy.corp.test:8443","noProxy":""}"#);
        assert_eq!(
            refuse_https(&http, &HttpsTrust::NotConfigured, &proxy).as_deref(),
            Some(NO_ROOTS_PROXY)
        );
        assert!(NO_ROOTS_PROXY.contains("沒設 NODE_EXTRA_CA_CERTS"));
        assert!(NO_ROOTS_PROXY.contains("代理網址是 https"));
        let unusable = HttpsTrust::Unusable("讀不了根憑證檔 /etc/roots.pem：沒有這個檔".into());
        let refusal = refuse_https(&http, &unusable, &proxy).expect("要被拒");
        assert!(refusal.contains("/etc/roots.pem"), "{refusal}");
        assert!(refusal.contains("代理網址是 https"), "{refusal}");
        assert!(!refusal.contains("沒設 NODE_EXTRA_CA_CERTS"), "{refusal}");
        for text in [NO_ROOTS_PROXY, refusal.as_str()] {
            assert!(!text.contains("s3cret"), "訊息不帶代理的帳密：{text}");
            assert!(
                !text.contains("proxy.corp.test"),
                "訊息不帶代理網址：{text}"
            );
        }
        assert_eq!(refuse_https(&http, &HttpsTrust::Trusted, &proxy), None);
        assert_eq!(
            refuse_https(&stdio, &HttpsTrust::NotConfigured, &proxy),
            None
        );
    }

    #[test]
    fn 信任庫是空的_不走_https_代理的_http_server_不拒() {
        let (_, http, _) = three_servers();
        let loopback = server(
            r#"{"serverName":"l","connection":{"transport":"http","url":"http://127.0.0.1:9/mcp"}}"#,
        );
        let trust = HttpsTrust::NotConfigured;
        let plain = policy(r#"{"httpProxy":"http://proxy.corp.test:8080","noProxy":""}"#);
        assert_eq!(refuse_https(&http, &trust, &plain), None, "http 的代理");
        let other = policy(r#"{"httpsProxy":"https://proxy.corp.test:8443","noProxy":""}"#);
        assert_eq!(
            refuse_https(&http, &trust, &other),
            None,
            "https 的代理只給 https 的網址用，http 的 server 直連"
        );
        let excluded =
            policy(r#"{"httpProxy":"https://proxy.corp.test:8443","noProxy":"example.test"}"#);
        assert_eq!(
            refuse_https(&http, &trust, &excluded),
            None,
            "放行清單裡的直連"
        );
        let tls = policy(r#"{"httpProxy":"https://proxy.corp.test:8443","noProxy":""}"#);
        assert_eq!(refuse_https(&loopback, &trust, &tls), None, "迴圈位址直連");
    }

    #[test]
    fn 切在字元邊界上_接回來不變() {
        // 「中」是三個位元組：每塊四個位元組時，切點會落在字元中間。
        let text = "a中中中\"\\é\u{1F600}x".repeat(50);
        let parts = pieces(&text, 4);
        assert!(parts.iter().all(|p| !p.is_empty() && p.len() <= 4));
        assert_eq!(parts.iter().map(String::as_str).collect::<String>(), text);
        assert!(pieces("", 4).is_empty());
    }

    #[test]
    fn 最壞的塊編成框仍小於一框_一步仍小於上限() {
        use crate::host::calls::OUTBOX_PAUSE;
        use crate::host_protocol::{encode_host_message, HostMessage, Side, MAX_FRAME};
        let worst = "\u{1}".repeat(PIECE_BYTES);
        let frame = encode_host_message(&HostMessage::Chunk {
            side: Side::Client,
            id: u64::MAX,
            seq: u64::MAX,
            payload: Value::String(worst),
        });
        assert!(frame.len() <= MAX_FRAME, "{}", frame.len());
        assert!(frame.len() * PIECES_PER_STEP <= OUTBOX_PAUSE);
    }

    #[test]
    fn 清單文件是合法的_json() {
        let opened = Opened {
            tools: r#"[{"name":"a"}]"#.into(),
            instructions: "說明\n\"引號\"".into(),
            warning: Some("連不上".into()),
            hidden: true,
        };
        let value: Value = serde_json::from_str(&document(&opened)).expect("JSON");
        assert_eq!(value["tools"][0]["name"], "a");
        assert_eq!(value["instructions"], "說明\n\"引號\"");
        assert_eq!(value["warning"], "連不上");
        assert_eq!(value["hidden"], true);
    }
}
