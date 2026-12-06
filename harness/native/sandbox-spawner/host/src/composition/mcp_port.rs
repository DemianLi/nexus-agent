//! MCP 的呼叫由組合行程代發（#2699）：葉子沒有連線也沒有呼叫權，只能經橋叫這裡的四個 method，這裡再用組合行程自己在宿主上的連線
//! （[`super::host_link::HostLink`]，身分是 `Role::Composition`）發宿主的 `mcp/client`。
//!
//! | method | 方向 | payload | 塊 | 結果 |
//! | --- | --- | --- | --- | --- |
//! | `mcp_open` | 葉子 → 組合行程 | `{ name, elicitation? }` | 宿主 `open` 的字串塊（清單文件的 JSON 文字，照宿主切好的塊原樣轉） | `{ binding, ready: { chunks, bytes } }` |
//! | `mcp_call` | 葉子 → 組合行程 | `{ binding, method, params }`（`params` 是 JSON 文字） | 結果的 JSON 文字，宿主切好的塊原樣轉 | 宿主 `call` 收尾的 `{ chunks, bytes }` |
//! | `mcp_watch` | 葉子 → 組合行程 | `{ binding }` | 工具藏起來或放回來時一塊 `"hidden"` 或 `"shown"` | 綁定結束時 `null` |
//! | `mcp_release` | 葉子 → 組合行程 | `{ binding }` | 無 | `null` |
//!
//! - `name` 只是宿主 `servers` 表裡的名字：葉子送不出網址、command 與憑證值，這是「葉子沒有呼叫權」的契約本身（宿主帶 `--mcp-composition-only` 時也只收名字）。
//! - 宿主的 `open` 是一直掛著的綁定（呼叫端取消或斷線才放掉）。這裡把它拆成兩半：`mcp_open` 在宿主送完 `ready` 時就以結果收尾，帶一個**組合行程自己編的** `binding`
//!   （只在這一條橋上有效，葉子斷線就全作廢）；宿主那一次 `open` 繼續掛著，直到 `mcp_release` 或葉子斷線才取消。之後的 `state`（工具藏起來／放回來）由 `mcp_watch` 取。
//! - 塊原樣轉、不整份緩衝：宿主一塊最多 32 KiB（`mcp::service::PIECE_BYTES`），橋一塊最多 128 KiB（`pair_protocol::MAX_CHUNK_BYTES`），16 MiB 的結果在這裡最多同時留
//!   「宿主連線一次讀進來的那一批」。橋排著的到了暫停線（[`SendError::Paused`]）就不再讀宿主（[`HostLink::set_read_paused`]），宿主那邊的寫入被核心擋住，一路擋回 server。
//! - 錯誤原樣帶宿主的錯誤碼（`denied`、`bad_payload`、`service_error` 等）；宿主斷線、沒連上、忙，回 `service_error` 或 `busy`，訊息講原因。
//! - 葉子取消一次呼叫（或斷線）：取消宿主那邊對應的呼叫；`mcp_open` 還沒 `ready` 就被取消，綁定一併作廢。宿主斷線：所有綁定作廢（葉子要重新 `mcp_open`），
//!   還在跑的呼叫各回一次 `service_error`，同 TS 今天「綁定沒了要重開」的行為。

use std::collections::{HashMap, VecDeque};

use super::host_link::{HostEvent, HostLink, HostSendError};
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
    /// 宿主那一次 `open` 的呼叫編號；`call` 要指到它。
    host_open: u64,
    ready: bool,
    states: VecDeque<bool>,
    /// 正在 `mcp_watch` 的那一次（本地代號）。
    watcher: Option<u64>,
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
}

fn error(code: ErrorCode, message: impl Into<String>) -> CallError {
    CallError {
        code,
        message: message.into(),
    }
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
    /// 葉子發來的一次呼叫（`id` 是本地代號）。回覆與塊都排進 [`McpPort::pump`]。
    pub fn call(&mut self, id: u64, method: &str, payload: &Value, link: &mut HostLink) {
        let result = match method {
            METHOD_OPEN => self.open(id, payload, link),
            METHOD_CALL => self.invoke(id, payload, link),
            METHOD_WATCH => self.watch(id, payload),
            METHOD_RELEASE => self.release(id, payload, link),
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
        let Some(name) = payload.get("name").and_then(Value::as_str) else {
            return Some(Err(error(ErrorCode::BadPayload, "name 要是字串")));
        };
        let elicitation = match payload.get("elicitation") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Some(Err(error(ErrorCode::BadPayload, "elicitation 要是布林"))),
        };
        if payload.as_object().is_some_and(|fields| {
            fields
                .keys()
                .any(|key| !["name", "elicitation"].contains(&key.as_str()))
        }) {
            return Some(Err(error(ErrorCode::BadPayload, "mcp_open 不認得的欄位")));
        }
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
        let Some(binding) = payload.get("binding").and_then(Value::as_u64) else {
            return Some(Err(error(ErrorCode::BadPayload, "binding 要是非負整數")));
        };
        let Some(method) = payload.get("method").and_then(Value::as_str) else {
            return Some(Err(error(ErrorCode::BadPayload, "method 要是字串")));
        };
        let Some(params) = payload.get("params").and_then(Value::as_str) else {
            return Some(Err(error(ErrorCode::BadPayload, "params 要是 JSON 文字")));
        };
        if payload.as_object().is_some_and(|fields| {
            fields
                .keys()
                .any(|key| !["binding", "method", "params"].contains(&key.as_str()))
        }) {
            return Some(Err(error(ErrorCode::BadPayload, "mcp_call 不認得的欄位")));
        }
        let host_open = match self.bindings.get(&binding) {
            Some(Binding {
                ready: true,
                host_open,
                ..
            }) => *host_open,
            _ => {
                return Some(Err(error(
                    ErrorCode::BadPayload,
                    format!("這條橋上沒有已經 ready 的綁定 {binding}"),
                )))
            }
        };
        let host_id = match link.call(
            SERVICE,
            "call",
            serde_json::json!({ "open": host_open, "method": method, "params": params }),
        ) {
            Ok(host_id) => host_id,
            Err(err) => return Some(Err(send_error(err))),
        };
        self.routes.insert(host_id, Route::Call { leaf: id });
        self.by_leaf.insert(id, host_id);
        None
    }

    fn watch(&mut self, id: u64, payload: &Value) -> Option<Result<Value, CallError>> {
        let Some(binding) = payload.get("binding").and_then(Value::as_u64) else {
            return Some(Err(error(ErrorCode::BadPayload, "binding 要是非負整數")));
        };
        match self.bindings.get_mut(&binding) {
            Some(entry) if entry.ready && entry.watcher.is_none() => {
                entry.watcher = Some(id);
                self.flush_states(binding);
                None
            }
            Some(_) => Some(Err(error(
                ErrorCode::BadPayload,
                "這個綁定還沒 ready，或已經有人在 watch",
            ))),
            None => Some(Err(error(ErrorCode::BadPayload, "沒有這個綁定"))),
        }
    }

    fn release(
        &mut self,
        _id: u64,
        payload: &Value,
        link: &mut HostLink,
    ) -> Option<Result<Value, CallError>> {
        let Some(binding) = payload.get("binding").and_then(Value::as_u64) else {
            return Some(Err(error(ErrorCode::BadPayload, "binding 要是非負整數")));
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
