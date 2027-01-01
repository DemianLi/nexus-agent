//! MCP 的呼叫由組合行程代發（#2699）：葉子沒有連線也沒有呼叫權，只能經橋叫這裡的四個 method，這裡再用組合行程自己在宿主上的連線
//! （[`super::host_link::HostLink`]，身分是 `Role::Composition`）發宿主的 `mcp/client`。
//!
//! | method | 方向 | payload | 塊 | 結果 |
//! | --- | --- | --- | --- | --- |
//! | `mcp_open` | 葉子 → 組合行程 | `{ name, elicitation? }` | 宿主 `open` 的字串塊（清單文件的 JSON 文字，照宿主切好的塊原樣轉） | `{ binding, ready: { chunks, bytes } }` |
//! | `mcp_call` | 葉子 → 組合行程 | `{ binding, method, params, log?, callId?, wait? }`（`params` 是 JSON 文字；`wait` 原樣轉給宿主；`callId` 是發起它的那顆工具呼叫、`log` 是記著它的那份日誌（`log_open` 回的把手；`null` 是葉子有日誌行交不出去），兩個都不轉給宿主） | 結果的 JSON 文字，宿主切好的塊原樣轉 | 宿主 `call` 收尾的值原樣（`{ chunks, bytes, wait?, failure? }`） |
//! | `mcp_watch` | 葉子 → 組合行程 | `{ binding }` | 工具藏起來或放回來時一塊 `"hidden"` 或 `"shown"` | 綁定結束時 `null` |
//! | `mcp_release` | 葉子 → 組合行程 | `{ binding }` | 無 | `null` |
//!
//! - `name` 只是宿主 `servers` 表裡的名字：葉子送不出網址、command 與憑證值，這是「葉子沒有呼叫權」的契約本身（宿主帶 `--mcp-composition-only` 時也只收名字）。
//! - 宿主的 `open` 是一直掛著的綁定（呼叫端取消或斷線才放掉）。這裡把它拆成兩半：`mcp_open` 在宿主送完 `ready` 時就以結果收尾，帶一個**組合行程自己編的** `binding`
//!   （只在這一條橋上有效，葉子斷線就全作廢）；宿主那一次 `open` 繼續掛著，直到 `mcp_release` 或葉子斷線才取消。之後的 `state`（工具藏起來／放回來）由 `mcp_watch` 取。
//! - 塊原樣轉、不整份緩衝：宿主一塊最多 32 KiB（`mcp::service::PIECE_BYTES`），橋一塊最多 128 KiB（`pair_protocol::MAX_CHUNK_BYTES`），16 MiB 的結果在這裡最多同時留
//!   「宿主連線一次讀進來的那一批」。橋排著的到了暫停線（[`SendError::Paused`]）就不再讀宿主（[`HostLink::set_read_paused`]），宿主那邊的寫入被核心擋住，一路擋回 server。
//! - 開了核准檢查時，每一次 `tools/call`（免核准的也是）先扣住，問日誌的執行緒它的 `tool/call` 落盤了沒有（[`super::log_port`]），落盤了才轉。
//!   扣住時可以取消；扣住時綁定沒了，回跟「沒有這個綁定」一樣的錯，葉子換新綁定再送。
//! - 錯誤原樣帶宿主的錯誤碼（`denied`、`bad_payload`、`service_error` 等）；宿主斷線、沒連上、忙，回 `service_error` 或 `busy`，訊息講原因。
//! - 葉子取消一次呼叫（或斷線）：取消宿主那邊對應的呼叫；`mcp_open` 還沒 `ready` 就被取消，綁定一併作廢。宿主斷線：所有綁定作廢（葉子要重新 `mcp_open`），
//!   還在跑的呼叫各回一次 `service_error`，同 TS 今天「綁定沒了要重開」的行為。

use std::collections::{HashMap, VecDeque};

use super::host_link::{HostEvent, HostLink, HostSendError};
use super::mcp_approval::Approvals;
use super::mcp_check::Check;
use crate::host_protocol::{CallError, ErrorCode};
use crate::json::Value;
use crate::mcp::service::SERVICE;
use crate::pair::{Pair, SendError};

pub const METHOD_OPEN: &str = "mcp_open";
pub const METHOD_CALL: &str = "mcp_call";
pub const METHOD_WATCH: &str = "mcp_watch";
pub const METHOD_RELEASE: &str = "mcp_release";
pub const METHODS: [&str; 4] = [METHOD_OPEN, METHOD_CALL, METHOD_WATCH, METHOD_RELEASE];

/// 同時最多幾個綁定：宿主一條連線最多 64 個呼叫，每個綁定佔一個。
pub const MAX_BINDINGS: usize = 32;

#[derive(Debug)]
enum Out {
    Chunk(u64, String),
    Finish(u64, Result<Value, CallError>),
}

enum Route {
    /// 宿主那一次 `open`（掛著的綁定）。`leaf` 是還在等 `ready` 的 `mcp_open`。
    Open { binding: u64, leaf: Option<u64> },
    /// 宿主那一次 `call`。
    Call { leaf: u64 },
}

struct Binding {
    server: String,
    /// 宿主那一次 `open` 的呼叫編號；`call` 要指到它。
    host_open: u64,
    ready: bool,
    states: VecDeque<bool>,
    /// 正在 `mcp_watch` 的那一次（本地代號）。
    watcher: Option<u64>,
}

/// 過了核准檢查、等日誌落盤的一次 `tools/call`。
struct Held {
    binding: u64,
    call: Value,
}

/// 要問日誌的一次：`id` 是葉子那一次的本地代號。
pub struct Ask {
    pub id: u64,
    pub log: u64,
    pub tool_call: String,
}

#[derive(Default)]
pub struct McpPort {
    /// 宿主那一次呼叫的編號 → 去向。
    routes: HashMap<u64, Route>,
    /// 葉子那一次（本地代號）→ 宿主那一次，取消時用。
    by_leaf: HashMap<u64, u64>,
    bindings: HashMap<u64, Binding>,
    next_binding: u64,
    out: VecDeque<Out>,
    approvals: Approvals,
    check: Option<Check>,
    held: HashMap<u64, Held>,
    asks: VecDeque<Ask>,
}

/// payload 要是物件，而且只有 `allowed` 裡的欄位。
fn fields<'a>(
    payload: &'a Value,
    allowed: &[&str],
) -> Result<&'a serde_json::Map<String, Value>, CallError> {
    let Some(fields) = payload.as_object() else {
        return Err(error(ErrorCode::BadPayload, "payload 要是物件"));
    };
    if let Some(extra) = fields.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err(error(
            ErrorCode::BadPayload,
            format!("不認得的欄位 {extra}"),
        ));
    }
    Ok(fields)
}

fn binding_of(fields: &serde_json::Map<String, Value>) -> Result<u64, CallError> {
    fields
        .get("binding")
        .and_then(Value::as_u64)
        .ok_or_else(|| error(ErrorCode::BadPayload, "binding 要是非負整數"))
}

fn error(code: ErrorCode, message: impl Into<String>) -> CallError {
    CallError {
        code,
        message: message.into(),
    }
}

fn no_binding(binding: u64) -> CallError {
    error(
        ErrorCode::BadPayload,
        format!("這條橋上沒有已經 ready 的綁定 {binding}"),
    )
}

fn unrecorded(why: &str) -> CallError {
    say!("拒絕 mcp_call：{why}");
    error(
        ErrorCode::ServiceError,
        format!("這次 MCP 呼叫沒有執行：{why}。會話日誌記下這次呼叫之後才會送出去"),
    )
}

fn send_error(err: HostSendError) -> CallError {
    match err {
        HostSendError::Down => error(ErrorCode::ServiceError, "組合行程沒連上宿主"),
        HostSendError::Busy | HostSendError::Paused => {
            error(ErrorCode::Busy, "宿主那條連線忙，稍後再試")
        }
        HostSendError::TooLarge => error(ErrorCode::TooLarge, "這次呼叫編出來超過宿主的一框"),
    }
}

impl McpPort {
    pub fn with_approvals(approvals: Approvals) -> McpPort {
        McpPort {
            approvals,
            ..McpPort::default()
        }
    }

    pub fn enable_check(&mut self) {
        self.check = Some(Check::default());
    }

    pub fn checks(&self) -> bool {
        self.check.is_some()
    }

    pub fn approved(&mut self, id: &[u8]) {
        if let (Some(check), Ok(id)) = (self.check.as_mut(), std::str::from_utf8(id)) {
            check.approved(id);
        }
    }

    pub fn record_audit_line(&mut self, line: &[u8]) {
        if let Some(check) = self.check.as_mut() {
            check.record(line);
        }
    }

    #[cfg(test)]
    pub(super) fn approvals(&self) -> &Approvals {
        &self.approvals
    }

    /// 葉子發來的一次呼叫（`id` 是本地代號）。回覆與塊都排進 [`McpPort::pump`]。
    pub fn call(&mut self, id: u64, method: &str, payload: &Value, link: &mut HostLink) {
        let result = match method {
            METHOD_OPEN => self.open(id, payload, link),
            METHOD_CALL => self.invoke(id, payload, link),
            METHOD_WATCH => self.watch(id, payload),
            METHOD_RELEASE => self.release(payload, link),
            _ => Some(Err(error(ErrorCode::UnknownMethod, "沒有這個 method"))),
        };
        if let Some(result) = result {
            self.out.push_back(Out::Finish(id, result));
        }
    }

    fn open(
        &mut self,
        id: u64,
        payload: &Value,
        link: &mut HostLink,
    ) -> Option<Result<Value, CallError>> {
        let fields = match fields(payload, &["name", "elicitation"]) {
            Ok(fields) => fields,
            Err(err) => return Some(Err(err)),
        };
        let Some(name) = fields.get("name").and_then(Value::as_str) else {
            return Some(Err(error(ErrorCode::BadPayload, "name 要是字串")));
        };
        let elicitation = match fields.get("elicitation") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Some(Err(error(ErrorCode::BadPayload, "elicitation 要是布林"))),
        };
        if self.bindings.len() >= MAX_BINDINGS {
            return Some(Err(error(ErrorCode::Busy, "綁定太多")));
        }
        let host_id = match link.call(
            SERVICE,
            "open",
            serde_json::json!({ "name": name, "elicitation": elicitation }),
        ) {
            Ok(host_id) => host_id,
            Err(err) => return Some(Err(send_error(err))),
        };
        self.next_binding += 1;
        let binding = self.next_binding;
        self.bindings.insert(
            binding,
            Binding {
                server: name.to_string(),
                host_open: host_id,
                ready: false,
                states: VecDeque::new(),
                watcher: None,
            },
        );
        self.routes.insert(
            host_id,
            Route::Open {
                binding,
                leaf: Some(id),
            },
        );
        self.by_leaf.insert(id, host_id);
        None
    }

    fn invoke(
        &mut self,
        id: u64,
        payload: &Value,
        link: &mut HostLink,
    ) -> Option<Result<Value, CallError>> {
        let fields = match fields(
            payload,
            &["binding", "method", "params", "log", "callId", "wait"],
        ) {
            Ok(fields) => fields,
            Err(err) => return Some(Err(err)),
        };
        let binding = match binding_of(fields) {
            Ok(binding) => binding,
            Err(err) => return Some(Err(err)),
        };
        let Some(method) = fields.get("method").and_then(Value::as_str) else {
            return Some(Err(error(ErrorCode::BadPayload, "method 要是字串")));
        };
        let Some(params) = fields.get("params").and_then(Value::as_str) else {
            return Some(Err(error(ErrorCode::BadPayload, "params 要是 JSON 文字")));
        };
        if !matches!(fields.get("callId"), None | Some(Value::String(_))) {
            return Some(Err(error(ErrorCode::BadPayload, "callId 要是字串")));
        }
        let log = match fields.get("log") {
            None => Err("沒說是哪一份會話日誌的哪一次呼叫"),
            Some(Value::Null) => Err("會話日誌寫不進去，這次呼叫的紀錄沒有交到組合行程"),
            Some(log) => match log.as_u64() {
                Some(log) => Ok(log),
                None => return Some(Err(error(ErrorCode::BadPayload, "log 要是非負整數或 null"))),
            },
        };
        let Some(Binding {
            ready: true,
            server,
            ..
        }) = self.bindings.get(&binding)
        else {
            return Some(Err(no_binding(binding)));
        };
        if let Some(check) = self.check.as_mut() {
            let call = fields.get("callId").and_then(Value::as_str);
            if let Err(why) = check.admit(&self.approvals, server, method, params, call) {
                say!("拒絕 mcp_call（{server:?}）：{why}");
                return Some(Err(error(
                    ErrorCode::ServiceError,
                    format!("組合行程拒絕這次 MCP 呼叫：{why}。核准設定照 serve 啟動時的值判，改過 `approval` 要重啟才生效"),
                )));
            }
        }
        let mut call = serde_json::json!({ "method": method, "params": params });
        if let Some(wait) = fields.get("wait") {
            call["wait"] = wait.clone();
        }
        if self.check.is_none() || method != "tools/call" {
            return self.forward(id, binding, call, link);
        }
        let named = log.and_then(|log| {
            let tool_call = fields.get("callId").and_then(Value::as_str);
            Ok((log, tool_call.ok_or("沒說是哪一份會話日誌的哪一次呼叫")?))
        });
        let (log, tool_call) = match named {
            Ok(named) => named,
            Err(why) => return Some(Err(unrecorded(why))),
        };
        self.asks.push_back(Ask {
            id,
            log,
            tool_call: tool_call.to_string(),
        });
        self.held.insert(id, Held { binding, call });
        None
    }

    /// 要交給日誌執行緒問的，照序取走；答案從 [`McpPort::confirmed`] 回來。
    pub fn take_asks(&mut self) -> VecDeque<Ask> {
        std::mem::take(&mut self.asks)
    }

    /// 日誌答了葉子那一次（本地代號）的 `tool/call` 落盤了沒有。已經取消的不理。
    pub fn confirmed(&mut self, id: u64, outcome: Result<(), String>, link: &mut HostLink) {
        let Some(Held { binding, call }) = self.held.remove(&id) else {
            return;
        };
        let result = match outcome {
            Ok(()) => self.forward(id, binding, call, link),
            Err(why) => Some(Err(unrecorded(&why))),
        };
        if let Some(result) = result {
            self.out.push_back(Out::Finish(id, result));
        }
    }

    fn forward(
        &mut self,
        id: u64,
        binding: u64,
        mut call: Value,
        link: &mut HostLink,
    ) -> Option<Result<Value, CallError>> {
        let Some(Binding {
            ready: true,
            host_open,
            ..
        }) = self.bindings.get(&binding)
        else {
            return Some(Err(no_binding(binding)));
        };
        call["open"] = (*host_open).into();
        let host_id = match link.call(SERVICE, "call", call) {
            Ok(host_id) => host_id,
            Err(err) => return Some(Err(send_error(err))),
        };
        self.routes.insert(host_id, Route::Call { leaf: id });
        self.by_leaf.insert(id, host_id);
        None
    }

    fn watch(&mut self, id: u64, payload: &Value) -> Option<Result<Value, CallError>> {
        let binding = match fields(payload, &["binding"]).and_then(binding_of) {
            Ok(binding) => binding,
            Err(err) => return Some(Err(err)),
        };
        match self.bindings.get_mut(&binding) {
            Some(entry) if entry.ready && entry.watcher.is_none() => {
                entry.watcher = Some(id);
                self.flush_states(binding);
                None
            }
            Some(entry) if !entry.ready => {
                Some(Err(error(ErrorCode::BadPayload, "這個綁定還沒 ready")))
            }
            Some(_) => Some(Err(error(
                ErrorCode::BadPayload,
                "這個綁定已經有人在 watch",
            ))),
            None => Some(Err(error(ErrorCode::BadPayload, "沒有這個綁定"))),
        }
    }

    /// 放掉綁定。沒有這個綁定也回 `null`（放兩次不是錯）。
    fn release(
        &mut self,
        payload: &Value,
        link: &mut HostLink,
    ) -> Option<Result<Value, CallError>> {
        let binding = match fields(payload, &["binding"]).and_then(binding_of) {
            Ok(binding) => binding,
            Err(err) => return Some(Err(err)),
        };
        if let Some(entry) = self.bindings.get(&binding) {
            link.cancel(entry.host_open);
        }
        self.end_binding(binding);
        Some(Ok(Value::Null))
    }

    /// 這個綁定結束：watch 的那一次以 `null` 收尾，綁定與宿主那一次 `open` 的去向都忘掉。
    fn end_binding(&mut self, binding: u64) {
        let Some(entry) = self.bindings.remove(&binding) else {
            return;
        };
        if let Some(Route::Open {
            leaf: Some(leaf), ..
        }) = self.routes.remove(&entry.host_open)
        {
            self.by_leaf.remove(&leaf);
            self.out.push_back(Out::Finish(
                leaf,
                Err(error(
                    ErrorCode::Cancelled,
                    "這個綁定在 ready 之前就被放掉了",
                )),
            ));
        }
        if let Some(watcher) = entry.watcher {
            self.by_leaf.remove(&watcher);
            self.out.push_back(Out::Finish(watcher, Ok(Value::Null)));
        }
    }

    fn flush_states(&mut self, binding: u64) {
        let Some(entry) = self.bindings.get_mut(&binding) else {
            return;
        };
        let Some(watcher) = entry.watcher else {
            return;
        };
        while let Some(hidden) = entry.states.pop_front() {
            self.out.push_back(Out::Chunk(
                watcher,
                if hidden { "hidden" } else { "shown" }.to_string(),
            ));
        }
    }

    /// 葉子那一次（本地代號）不用做了：它取消了，或連線斷了。
    pub fn cancelled(&mut self, id: u64, link: &mut HostLink) {
        if self.held.remove(&id).is_some() {
            return;
        }
        if let Some(host_id) = self.by_leaf.remove(&id) {
            match self.routes.get_mut(&host_id) {
                Some(Route::Call { .. }) => {
                    link.cancel(host_id);
                    self.routes.remove(&host_id);
                }
                Some(Route::Open { binding, leaf }) if *leaf == Some(id) => {
                    let binding = *binding;
                    link.cancel(host_id);
                    self.end_binding(binding);
                }
                _ => {}
            }
            return;
        }
        // 取消的是一次 `mcp_watch`：不放掉綁定，只是沒人在看。
        for entry in self.bindings.values_mut() {
            if entry.watcher == Some(id) {
                entry.watcher = None;
            }
        }
    }

    /// 葉子斷線：宿主那邊還在跑的呼叫與掛著的 `open` 全取消，橋上的綁定全作廢。
    pub fn disconnected(&mut self, link: &mut HostLink) {
        for host_id in self.routes.keys() {
            link.cancel(*host_id);
        }
        *self = McpPort {
            next_binding: self.next_binding,
            approvals: std::mem::take(&mut self.approvals),
            check: self.check.is_some().then(Check::default),
            ..McpPort::default()
        };
    }

    /// 宿主那一條上來的事。
    pub fn on_host(&mut self, events: Vec<HostEvent>) {
        for event in events {
            match event {
                HostEvent::Chunk { id, payload } => self.on_chunk(id, payload),
                HostEvent::Result { id, outcome } => self.on_result(id, outcome),
                HostEvent::Down => self.on_down(),
            }
        }
    }

    fn on_chunk(&mut self, host_id: u64, payload: Value) {
        match (self.routes.get_mut(&host_id), payload) {
            (
                Some(Route::Open {
                    leaf: Some(leaf), ..
                }),
                Value::String(piece),
            ) => {
                self.out.push_back(Out::Chunk(*leaf, piece));
            }
            (Some(Route::Call { leaf }), Value::String(piece)) => {
                self.out.push_back(Out::Chunk(*leaf, piece));
            }
            (Some(Route::Open { binding, leaf }), Value::Object(fields)) => {
                let binding = *binding;
                if let Some(ready) = fields.get("ready") {
                    if let Some(leaf) = leaf.take() {
                        if let Some(entry) = self.bindings.get_mut(&binding) {
                            entry.ready = true;
                        }
                        self.by_leaf.remove(&leaf);
                        self.out.push_back(Out::Finish(
                            leaf,
                            Ok(serde_json::json!({ "binding": binding, "ready": ready })),
                        ));
                    }
                } else if let Some(hidden) = fields
                    .get("state")
                    .and_then(|state| state.get("hidden"))
                    .and_then(Value::as_bool)
                {
                    if let Some(entry) = self.bindings.get_mut(&binding) {
                        entry.states.push_back(hidden);
                    }
                    self.flush_states(binding);
                }
            }
            _ => {}
        }
    }

    fn on_result(&mut self, host_id: u64, outcome: Result<Value, CallError>) {
        match self.routes.remove(&host_id) {
            Some(Route::Call { leaf }) => {
                self.by_leaf.remove(&leaf);
                self.out.push_back(Out::Finish(leaf, outcome));
            }
            Some(Route::Open { binding, leaf }) => {
                if let Some(leaf) = leaf {
                    self.by_leaf.remove(&leaf);
                    let outcome = match outcome {
                        Err(err) => Err(err),
                        Ok(_) => Err(error(
                            ErrorCode::ServiceError,
                            "宿主在 ready 之前就收掉了這個綁定",
                        )),
                    };
                    self.out.push_back(Out::Finish(leaf, outcome));
                }
                self.end_binding(binding);
            }
            None => {}
        }
    }

    /// 宿主斷線：宿主那邊的一切都沒了。
    fn on_down(&mut self) {
        let lost = || {
            error(
                ErrorCode::ServiceError,
                "宿主斷線，這個綁定沒了；要重新 mcp_open",
            )
        };
        for (_, route) in std::mem::take(&mut self.routes) {
            match route {
                Route::Call { leaf } => {
                    self.by_leaf.remove(&leaf);
                    self.out.push_back(Out::Finish(leaf, Err(lost())));
                }
                Route::Open {
                    leaf: Some(leaf), ..
                } => {
                    self.by_leaf.remove(&leaf);
                    self.out.push_back(Out::Finish(leaf, Err(lost())));
                }
                Route::Open { leaf: None, .. } => {}
            }
        }
        let bindings: Vec<u64> = self.bindings.keys().copied().collect();
        for binding in bindings {
            self.end_binding(binding);
        }
    }

    /// 排著的塊與結果送上橋。橋排滿了就停在這裡、不再讀宿主，等橋恢復（[`crate::pair::PairEvent::Resumed`]）再叫一次。
    pub fn pump(&mut self, pair: &mut Pair, link: &mut HostLink) {
        while let Some(item) = self.out.pop_front() {
            let sent = match &item {
                Out::Chunk(id, piece) => pair.chunk(*id, piece),
                Out::Finish(id, outcome) => pair.finish(*id, outcome.clone()),
            };
            match sent {
                Ok(()) => {}
                Err(SendError::Paused) => {
                    self.out.push_front(item);
                    link.set_read_paused(true);
                    return;
                }
                // 葉子已經取消或斷了：丟掉。
                Err(_) => {}
            }
        }
        link.set_read_paused(false);
    }
}

#[cfg(test)]
mod tests {
    use super::super::host_link::tests::{host_quiet, read_hello, up};
    use super::*;
    use crate::host_protocol::ClientMessage;
    use serde_json::json;
    use std::os::unix::net::UnixStream;
    use std::time::Instant;

    /// 排著要送給葉子的，照序取走。
    fn out(port: &mut McpPort) -> Vec<Out> {
        port.out.drain(..).collect()
    }

    fn finish_of(items: &[Out], id: u64) -> Option<&Result<Value, CallError>> {
        items.iter().find_map(|item| match item {
            Out::Finish(got, outcome) if *got == id => Some(outcome),
            _ => None,
        })
    }

    fn chunks_of(items: &[Out], id: u64) -> Vec<&str> {
        items
            .iter()
            .filter_map(|item| match item {
                Out::Chunk(got, piece) if *got == id => Some(piece.as_str()),
                _ => None,
            })
            .collect()
    }

    fn code_of(items: &[Out], id: u64) -> ErrorCode {
        finish_of(items, id)
            .expect("要有收尾")
            .as_ref()
            .expect_err("要是錯")
            .code
    }

    fn message_of(items: &[Out], id: u64) -> String {
        finish_of(items, id)
            .expect("要有收尾")
            .as_ref()
            .expect_err("要是錯")
            .message
            .clone()
    }

    fn call(port: &mut McpPort, link: &mut HostLink, id: u64, method: &str, payload: Value) {
        port.call(id, method, &payload, link);
        link.step(Instant::now());
    }

    /// 宿主那一側讀到的下一框。
    fn host_next(host: &mut UnixStream) -> ClientMessage {
        read_hello(host)
    }

    fn expect_call(host: &mut UnixStream, method: &str) -> (u64, Value) {
        match host_next(host) {
            ClientMessage::Call {
                id,
                method: got,
                payload,
                ..
            } => {
                assert_eq!(got, method);
                (id, payload)
            }
            other => panic!("要 {method} 的 call，收到 {other:?}"),
        }
    }

    fn expect_cancel(host: &mut UnixStream) -> u64 {
        match host_next(host) {
            ClientMessage::Cancel { id, .. } => id,
            other => panic!("要 cancel，收到 {other:?}"),
        }
    }

    fn chunk(id: u64, payload: Value) -> HostEvent {
        HostEvent::Chunk { id, payload }
    }

    fn done(id: u64, outcome: Result<Value, CallError>) -> HostEvent {
        HostEvent::Result { id, outcome }
    }

    fn ready() -> Value {
        json!({ "ready": { "chunks": 1, "bytes": 2 } })
    }

    /// 開一個 ready 的綁定，回 `(binding, 宿主那次 open 的編號)`；葉子那次 `mcp_open` 用 `leaf_id`。
    fn open_ready(
        port: &mut McpPort,
        link: &mut HostLink,
        host: &mut UnixStream,
        leaf_id: u64,
    ) -> (u64, u64) {
        call(port, link, leaf_id, METHOD_OPEN, json!({ "name": "docs" }));
        let (host_id, _) = expect_call(host, "open");
        port.on_host(vec![chunk(host_id, ready())]);
        let items = out(port);
        let binding = finish_of(&items, leaf_id)
            .expect("ready 時收尾")
            .as_ref()
            .expect("成功")["binding"]
            .as_u64()
            .expect("binding");
        (binding, host_id)
    }

    #[test]
    fn a_bad_payload_is_refused_on_the_spot_and_a_good_one_gets_past_the_checks() {
        // 先開出一個 ready 的綁定 1：壞的 payload 若沒被自己那道檢查擋下，就會走到宿主（或放掉綁定 1），
        // 而不是被「沒有這個綁定」「還沒 ready」這類別的檢查擋下。
        let (mut link, mut host) = up("mcp-bad-payload");
        let mut port = McpPort::default();
        let (binding, _) = open_ready(&mut port, &mut link, &mut host, 1);
        assert_eq!(binding, 1);
        let bad: Vec<(&str, Value, &str)> = vec![
            (METHOD_OPEN, json!([]), "payload 要是物件"),
            (METHOD_OPEN, json!({}), "name 要是字串"),
            (METHOD_OPEN, json!({ "name": 5 }), "name 要是字串"),
            (
                METHOD_OPEN,
                json!({ "name": "a", "elicitation": "yes" }),
                "elicitation 要是布林",
            ),
            (
                METHOD_OPEN,
                json!({ "name": "a", "server": {} }),
                "不認得的欄位 server",
            ),
            (METHOD_CALL, json!([]), "payload 要是物件"),
            (
                METHOD_CALL,
                json!({ "method": "m", "params": "{}" }),
                "binding 要是非負整數",
            ),
            (
                METHOD_CALL,
                json!({ "binding": -1, "method": "m", "params": "{}" }),
                "binding 要是非負整數",
            ),
            (
                METHOD_CALL,
                json!({ "binding": "1", "method": "m", "params": "{}" }),
                "binding 要是非負整數",
            ),
            (
                METHOD_CALL,
                json!({ "binding": 1, "method": 5, "params": "{}" }),
                "method 要是字串",
            ),
            (
                METHOD_CALL,
                json!({ "binding": 1, "params": "{}" }),
                "method 要是字串",
            ),
            (
                METHOD_CALL,
                json!({ "binding": 1, "method": "m", "params": 5 }),
                "params 要是 JSON 文字",
            ),
            (
                METHOD_CALL,
                json!({ "binding": 1, "method": "m" }),
                "params 要是 JSON 文字",
            ),
            (
                METHOD_CALL,
                json!({ "binding": 1, "method": "m", "params": "{}", "callId": 5 }),
                "callId 要是字串",
            ),
            (
                METHOD_CALL,
                json!({ "binding": 1, "method": "m", "params": "{}", "log": "1" }),
                "log 要是非負整數",
            ),
            (
                METHOD_CALL,
                json!({ "binding": 1, "method": "m", "params": "{}", "url": "x" }),
                "不認得的欄位 url",
            ),
            (METHOD_WATCH, json!([]), "payload 要是物件"),
            (METHOD_WATCH, json!({}), "binding 要是非負整數"),
            (
                METHOD_WATCH,
                json!({ "binding": "1" }),
                "binding 要是非負整數",
            ),
            (
                METHOD_WATCH,
                json!({ "binding": 1, "x": 1 }),
                "不認得的欄位 x",
            ),
            (METHOD_RELEASE, json!([]), "payload 要是物件"),
            (METHOD_RELEASE, json!({}), "binding 要是非負整數"),
            (
                METHOD_RELEASE,
                json!({ "binding": 1.5 }),
                "binding 要是非負整數",
            ),
            (
                METHOD_RELEASE,
                json!({ "binding": 1, "x": 1 }),
                "不認得的欄位 x",
            ),
        ];
        for (n, (method, payload, expected)) in bad.iter().enumerate() {
            let id = n as u64 + 10;
            call(&mut port, &mut link, id, method, payload.clone());
            let items = out(&mut port);
            let err = finish_of(&items, id)
                .unwrap_or_else(|| panic!("{method} {payload}：要當場收尾"))
                .as_ref()
                .expect_err("要是錯");
            assert_eq!(err.code, ErrorCode::BadPayload, "{method} {payload}");
            assert!(
                err.message.contains(expected),
                "{method} {payload}：{}",
                err.message
            );
            assert!(
                host_quiet(&mut host),
                "{method} {payload}：不該對宿主送任何框"
            );
        }
        // 放行例：同一個綁定上，好的 payload 到得了宿主。
        call(
            &mut port,
            &mut link,
            100,
            METHOD_CALL,
            json!({ "binding": 1, "method": "tools/list", "params": "{}", "callId": "c1", "log": 3, "wait": { "turn": 2, "ms": 9 } }),
        );
        let (host_call, sent) = expect_call(&mut host, "call");
        assert_eq!(sent["method"], "tools/list");
        assert_eq!(sent["wait"], json!({ "turn": 2, "ms": 9 }), "額度原樣轉");
        // 宿主收尾的值原樣交回，失敗的原因與帳都在裡面。
        let ended = json!({
            "chunks": 0, "bytes": 0,
            "wait": { "leftMs": 0, "waitedMs": 9 },
            "failure": { "code": "unreachable", "message": "m" },
        });
        port.on_host(vec![done(host_call, Ok(ended.clone()))]);
        assert_eq!(finish_of(&out(&mut port), 100), Some(&Ok(ended)));
        assert_eq!(sent.get("callId"), None, "宿主的 call 不收 callId");
        call(
            &mut port,
            &mut link,
            101,
            METHOD_WATCH,
            json!({ "binding": 1 }),
        );
        assert!(out(&mut port).is_empty(), "watch 成立、沒有錯");
        for (n, elicitation) in [
            None,
            Some(json!(true)),
            Some(json!(false)),
            Some(Value::Null),
        ]
        .into_iter()
        .enumerate()
        {
            let mut payload = json!({ "name": "a" });
            if let Some(value) = elicitation.clone() {
                payload["elicitation"] = value;
            }
            call(&mut port, &mut link, 200 + n as u64, METHOD_OPEN, payload);
            let (_, sent) = expect_call(&mut host, "open");
            assert_eq!(sent["name"], "a");
            assert_eq!(sent["elicitation"], json!(elicitation == Some(json!(true))));
        }
        call(
            &mut port,
            &mut link,
            300,
            METHOD_RELEASE,
            json!({ "binding": 1 }),
        );
        expect_cancel(&mut host);
        assert_eq!(finish_of(&out(&mut port), 300), Some(&Ok(Value::Null)));
        // 沒有的 method 也是明確的錯（橋只登記四個，這裡是第二道）。
        call(&mut port, &mut link, 400, "nope", json!({}));
        assert_eq!(code_of(&out(&mut port), 400), ErrorCode::UnknownMethod);
        assert!(host_quiet(&mut host));
    }

    #[test]
    fn every_way_the_host_link_cannot_take_a_call_has_its_own_error() {
        assert_eq!(
            send_error(HostSendError::Down).code,
            ErrorCode::ServiceError
        );
        assert_eq!(send_error(HostSendError::Busy).code, ErrorCode::Busy);
        assert_eq!(send_error(HostSendError::Paused).code, ErrorCode::Busy);
        assert_eq!(
            send_error(HostSendError::TooLarge).code,
            ErrorCode::TooLarge
        );
    }

    #[test]
    fn a_call_needs_a_binding_that_exists_and_is_ready_and_then_reaches_the_host_with_its_open() {
        let (mut link, mut host) = up("mcp-call-binding");
        let mut port = McpPort::default();
        let payload =
            |binding: u64| json!({ "binding": binding, "method": "tools/call", "params": "{}" });
        call(&mut port, &mut link, 1, METHOD_CALL, payload(7));
        assert_eq!(
            code_of(&out(&mut port), 1),
            ErrorCode::BadPayload,
            "沒有這個綁定"
        );
        call(
            &mut port,
            &mut link,
            2,
            METHOD_OPEN,
            json!({ "name": "docs" }),
        );
        let (open_id, _) = expect_call(&mut host, "open");
        call(&mut port, &mut link, 3, METHOD_CALL, payload(1));
        assert_eq!(
            code_of(&out(&mut port), 3),
            ErrorCode::BadPayload,
            "還沒 ready"
        );
        port.on_host(vec![chunk(open_id, ready())]);
        out(&mut port);
        call(&mut port, &mut link, 4, METHOD_CALL, payload(1));
        let (_, sent) = expect_call(&mut host, "call");
        assert_eq!(
            sent,
            json!({ "open": open_id, "method": "tools/call", "params": "{}" })
        );
    }

    #[test]
    fn the_thirty_third_binding_is_busy_and_a_released_one_frees_a_place() {
        let (mut link, mut host) = up("mcp-max");
        let mut port = McpPort::default();
        for id in 1..=MAX_BINDINGS as u64 {
            call(
                &mut port,
                &mut link,
                id,
                METHOD_OPEN,
                json!({ "name": "s" }),
            );
            expect_call(&mut host, "open");
        }
        assert!(out(&mut port).is_empty(), "前 32 個都轉給宿主");
        call(
            &mut port,
            &mut link,
            100,
            METHOD_OPEN,
            json!({ "name": "s" }),
        );
        assert_eq!(code_of(&out(&mut port), 100), ErrorCode::Busy);
        call(
            &mut port,
            &mut link,
            101,
            METHOD_RELEASE,
            json!({ "binding": 1 }),
        );
        expect_cancel(&mut host);
        out(&mut port);
        call(
            &mut port,
            &mut link,
            102,
            METHOD_OPEN,
            json!({ "name": "s" }),
        );
        expect_call(&mut host, "open");
    }

    #[test]
    fn watch_needs_a_ready_binding_with_nobody_watching_and_reports_hidden_and_shown_in_order() {
        let (mut link, mut host) = up("mcp-watch");
        let mut port = McpPort::default();
        call(
            &mut port,
            &mut link,
            1,
            METHOD_WATCH,
            json!({ "binding": 9 }),
        );
        let items = out(&mut port);
        assert_eq!(code_of(&items, 1), ErrorCode::BadPayload);
        assert_eq!(message_of(&items, 1), "沒有這個綁定");
        call(
            &mut port,
            &mut link,
            2,
            METHOD_OPEN,
            json!({ "name": "docs" }),
        );
        let (open_id, _) = expect_call(&mut host, "open");
        call(
            &mut port,
            &mut link,
            3,
            METHOD_WATCH,
            json!({ "binding": 1 }),
        );
        let items = out(&mut port);
        assert_eq!(code_of(&items, 3), ErrorCode::BadPayload);
        assert_eq!(message_of(&items, 3), "這個綁定還沒 ready");
        port.on_host(vec![
            chunk(open_id, ready()),
            chunk(open_id, json!({ "state": { "hidden": true } })),
            chunk(open_id, json!({ "state": { "hidden": false } })),
        ]);
        out(&mut port);
        // 沒人在 watch 時狀態先留著，一開始 watch 就照序送出。
        call(
            &mut port,
            &mut link,
            4,
            METHOD_WATCH,
            json!({ "binding": 1 }),
        );
        let items = out(&mut port);
        assert_eq!(chunks_of(&items, 4), vec!["hidden", "shown"]);
        call(
            &mut port,
            &mut link,
            5,
            METHOD_WATCH,
            json!({ "binding": 1 }),
        );
        let items = out(&mut port);
        assert_eq!(code_of(&items, 5), ErrorCode::BadPayload);
        assert_eq!(message_of(&items, 5), "這個綁定已經有人在 watch");
        // watch 那一次被取消：綁定還在，只是沒人看；可以換人 watch。
        port.cancelled(4, &mut link);
        call(
            &mut port,
            &mut link,
            6,
            METHOD_WATCH,
            json!({ "binding": 1 }),
        );
        assert!(out(&mut port).is_empty(), "換人 watch 成功，沒有錯");
    }

    #[test]
    fn release_ends_the_watch_and_cancels_the_open_and_a_second_release_is_harmless() {
        let (mut link, mut host) = up("mcp-release");
        let mut port = McpPort::default();
        let (binding, open_id) = open_ready(&mut port, &mut link, &mut host, 1);
        call(
            &mut port,
            &mut link,
            2,
            METHOD_WATCH,
            json!({ "binding": binding }),
        );
        call(
            &mut port,
            &mut link,
            3,
            METHOD_RELEASE,
            json!({ "binding": binding }),
        );
        assert_eq!(expect_cancel(&mut host), open_id);
        let items = out(&mut port);
        assert_eq!(
            finish_of(&items, 2),
            Some(&Ok(Value::Null)),
            "watch 以 null 收尾"
        );
        assert_eq!(finish_of(&items, 3), Some(&Ok(Value::Null)));
        call(
            &mut port,
            &mut link,
            4,
            METHOD_RELEASE,
            json!({ "binding": binding }),
        );
        assert_eq!(finish_of(&out(&mut port), 4), Some(&Ok(Value::Null)));
        assert!(
            host_quiet(&mut host),
            "放掉不存在的綁定不該對宿主送任何東西"
        );
    }

    #[test]
    fn a_leaf_cancel_reaches_the_host_only_for_what_that_call_started() {
        let (mut link, mut host) = up("mcp-cancel");
        let mut port = McpPort::default();
        let (binding, _) = open_ready(&mut port, &mut link, &mut host, 1);
        // 取消一次 `call`：取消宿主那次，之後宿主的遲到結果不再送給葉子。
        call(
            &mut port,
            &mut link,
            2,
            METHOD_CALL,
            json!({ "binding": binding, "method": "m", "params": "{}" }),
        );
        let (call_id, _) = expect_call(&mut host, "call");
        port.cancelled(2, &mut link);
        link.step(Instant::now());
        assert_eq!(expect_cancel(&mut host), call_id);
        port.on_host(vec![
            chunk(call_id, json!("late")),
            done(call_id, Ok(Value::Null)),
        ]);
        assert!(out(&mut port).is_empty(), "遲到的塊與結果丟掉");
        // 取消一個沒聽過的編號：什麼都不送。
        port.cancelled(99, &mut link);
        link.step(Instant::now());
        assert!(host_quiet(&mut host));
        // 取消還沒 ready 的 `mcp_open`：取消宿主那次 open，綁定一併作廢。
        call(
            &mut port,
            &mut link,
            3,
            METHOD_OPEN,
            json!({ "name": "docs" }),
        );
        let (open_id, _) = expect_call(&mut host, "open");
        port.cancelled(3, &mut link);
        link.step(Instant::now());
        assert_eq!(expect_cancel(&mut host), open_id);
        call(
            &mut port,
            &mut link,
            4,
            METHOD_CALL,
            json!({ "binding": binding + 1, "method": "m", "params": "{}" }),
        );
        assert_eq!(
            code_of(&out(&mut port), 4),
            ErrorCode::BadPayload,
            "那個綁定沒了"
        );
    }

    #[test]
    fn a_binding_remembers_which_server_it_was_opened_on() {
        let (mut link, mut host) = up("mcp-binding-server");
        let mut port = McpPort::default();
        let (binding, _) = open_ready(&mut port, &mut link, &mut host, 1);
        assert_eq!(port.bindings[&binding].server, "docs");
    }

    #[test]
    fn a_disconnected_leaf_does_not_take_the_approval_settings_with_it() {
        let (mut link, _host) = up("mcp-approval-kept");
        let given = crate::composition::mcp_approval::parse(r#"{"a":{}}"#).unwrap();
        let mut port = McpPort::with_approvals(given);
        port.disconnected(&mut link);
        assert!(port.approvals.contains_key("a"));
    }

    #[test]
    fn a_disconnected_leaf_cancels_everything_at_the_host_and_new_bindings_never_reuse_old_numbers()
    {
        let (mut link, mut host) = up("mcp-disconnect");
        let mut port = McpPort::default();
        let (binding, open_id) = open_ready(&mut port, &mut link, &mut host, 1);
        call(
            &mut port,
            &mut link,
            2,
            METHOD_CALL,
            json!({ "binding": binding, "method": "m", "params": "{}" }),
        );
        let (call_id, _) = expect_call(&mut host, "call");
        port.disconnected(&mut link);
        link.step(Instant::now());
        let mut cancelled = vec![expect_cancel(&mut host), expect_cancel(&mut host)];
        cancelled.sort_unstable();
        let mut expected = vec![open_id, call_id];
        expected.sort_unstable();
        assert_eq!(cancelled, expected);
        let (again, _) = open_ready(&mut port, &mut link, &mut host, 3);
        assert!(again > binding, "編號不重用：{again} 要大於 {binding}");
    }

    #[test]
    fn host_chunks_are_forwarded_only_where_they_belong() {
        let (mut link, mut host) = up("mcp-chunks");
        let mut port = McpPort::default();
        call(
            &mut port,
            &mut link,
            1,
            METHOD_OPEN,
            json!({ "name": "docs" }),
        );
        let (open_id, _) = expect_call(&mut host, "open");
        port.on_host(vec![
            chunk(open_id, json!("piece-1")),
            chunk(open_id, json!(7)),
            chunk(open_id, json!({ "other": true })),
            chunk(open_id, json!({ "state": { "hidden": "no" } })),
            chunk(open_id, json!({ "state": { "hidden": true } })),
            chunk(open_id, ready()),
            chunk(open_id, ready()),
            chunk(open_id, json!("after-ready")),
            chunk(999, json!("nobody")),
        ]);
        let items = out(&mut port);
        assert_eq!(
            chunks_of(&items, 1),
            vec!["piece-1"],
            "清單塊轉，ready 之後的字串塊與別人的塊不轉"
        );
        let finishes = items
            .iter()
            .filter(|item| matches!(item, Out::Finish(1, _)))
            .count();
        assert_eq!(finishes, 1, "ready 只收尾一次");
        let (binding, _) = (1u64, ());
        call(
            &mut port,
            &mut link,
            2,
            METHOD_WATCH,
            json!({ "binding": binding }),
        );
        assert_eq!(
            chunks_of(&out(&mut port), 2),
            vec!["hidden"],
            "ready 之前到的 state 照樣留著，壞的 state 不留"
        );
        call(
            &mut port,
            &mut link,
            3,
            METHOD_CALL,
            json!({ "binding": binding, "method": "m", "params": "{}" }),
        );
        let (call_id, _) = expect_call(&mut host, "call");
        port.on_host(vec![
            chunk(call_id, json!("a")),
            chunk(call_id, json!({ "ready": {} })),
            chunk(call_id, json!(1)),
            chunk(call_id, json!("b")),
        ]);
        assert_eq!(chunks_of(&out(&mut port), 3), vec!["a", "b"]);
    }

    #[test]
    fn host_results_end_the_right_leaf_call_and_a_closed_open_ends_its_binding() {
        let (mut link, mut host) = up("mcp-results");
        let mut port = McpPort::default();
        let denied = || CallError {
            code: ErrorCode::Denied,
            message: "no".into(),
        };
        // call：成功與錯誤都原樣轉。
        let (binding, open_id) = open_ready(&mut port, &mut link, &mut host, 1);
        let payload = json!({ "binding": binding, "method": "m", "params": "{}" });
        call(&mut port, &mut link, 2, METHOD_CALL, payload.clone());
        let (a, _) = expect_call(&mut host, "call");
        call(&mut port, &mut link, 3, METHOD_CALL, payload);
        let (b, _) = expect_call(&mut host, "call");
        port.on_host(vec![
            done(a, Ok(json!({ "chunks": 0, "bytes": 0 }))),
            done(b, Err(denied())),
        ]);
        let items = out(&mut port);
        assert_eq!(
            finish_of(&items, 2),
            Some(&Ok(json!({ "chunks": 0, "bytes": 0 })))
        );
        assert_eq!(code_of(&items, 3), ErrorCode::Denied);
        port.on_host(vec![done(12345, Ok(Value::Null))]);
        assert!(out(&mut port).is_empty(), "不認得的編號忽略");
        // 已 ready 的 open 被宿主收掉：綁定結束，watch 以 null 收尾。
        call(
            &mut port,
            &mut link,
            4,
            METHOD_WATCH,
            json!({ "binding": binding }),
        );
        port.on_host(vec![done(open_id, Ok(Value::Null))]);
        assert_eq!(finish_of(&out(&mut port), 4), Some(&Ok(Value::Null)));
        // 還沒 ready 的 open：宿主回錯就原樣轉；宿主回成功（不該發生）換成 service_error。
        call(&mut port, &mut link, 5, METHOD_OPEN, json!({ "name": "x" }));
        let (c, _) = expect_call(&mut host, "open");
        port.on_host(vec![done(c, Err(denied()))]);
        assert_eq!(code_of(&out(&mut port), 5), ErrorCode::Denied);
        call(&mut port, &mut link, 6, METHOD_OPEN, json!({ "name": "x" }));
        let (d, _) = expect_call(&mut host, "open");
        port.on_host(vec![done(d, Ok(Value::Null))]);
        assert_eq!(code_of(&out(&mut port), 6), ErrorCode::ServiceError);
    }

    #[test]
    fn a_host_that_went_away_ends_every_call_and_binding_with_one_clear_error() {
        let (mut link, mut host) = up("mcp-down");
        let mut port = McpPort::default();
        let (binding, _) = open_ready(&mut port, &mut link, &mut host, 1);
        call(
            &mut port,
            &mut link,
            2,
            METHOD_WATCH,
            json!({ "binding": binding }),
        );
        call(
            &mut port,
            &mut link,
            3,
            METHOD_CALL,
            json!({ "binding": binding, "method": "m", "params": "{}" }),
        );
        expect_call(&mut host, "call");
        call(&mut port, &mut link, 4, METHOD_OPEN, json!({ "name": "x" }));
        expect_call(&mut host, "open");
        port.on_host(vec![HostEvent::Down]);
        let items = out(&mut port);
        assert_eq!(finish_of(&items, 2), Some(&Ok(Value::Null)), "watch 結束");
        for id in [3, 4] {
            assert_eq!(code_of(&items, id), ErrorCode::ServiceError);
            let message = &finish_of(&items, id).unwrap().as_ref().unwrap_err().message;
            assert!(message.contains("宿主斷線"), "{message}");
        }
        call(
            &mut port,
            &mut link,
            5,
            METHOD_CALL,
            json!({ "binding": binding, "method": "m", "params": "{}" }),
        );
        assert_eq!(
            code_of(&out(&mut port), 5),
            ErrorCode::BadPayload,
            "綁定沒了"
        );
    }
}
