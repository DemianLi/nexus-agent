//! 起動時報連不上的 MCP server（組合模式，#3814）：前台經監督行程送來 `mcp_probe{request, name}`（[`ConversationCommand::McpProbe`]），
//! 這裡用組合行程自己在宿主上的連線（[`HostLink`]，身分是 `Role::Composition`）對宿主的 `mcp/client` 發一次 `open{name}`，
//! 等到 `ready`（照清單文件的 `warning` 分連得上、連不上）或錯誤，就取消那一次 `open`、回 `mcp_probed`。
//!
//! - 跟葉子的綁定（[`super::mcp_port::McpPort`]）分開放：那邊在葉子斷線時整個清掉，試連不跟著葉子走。宿主那一條上來的事先經這裡挑走自己的，
//!   其餘原樣交給 `McpPort`；[`HostEvent::Down`] 兩邊都要。
//! - 宿主還沒連上（或連線忙）時排著，連上再送；宿主斷線時送出去還沒結果的那幾次重新排，連回來再送一次（`open` 再取消，沒有副作用）。
//! - 字原樣帶宿主的：錯誤碼與訊息、清單文件的 `warning`，前台照它們組那一行，跟不在組合模式時經宿主報的同一個來源。
//!
//! [`ConversationCommand::McpProbe`]: nexus_sandbox_spawner::supervisor_protocol::ConversationCommand::McpProbe

use std::collections::{HashMap, VecDeque};

use super::host_link::{HostEvent, HostLink, HostSendError};
use crate::json::Value;
use crate::mcp::service::SERVICE;
use nexus_sandbox_spawner::supervisor_protocol::McpProbeOutcome;

struct InFlight {
    request: u32,
    name: Vec<u8>,
    pieces: Vec<String>,
}

#[derive(Default)]
pub struct McpProbe {
    /// 還沒送出去的（宿主沒連上或忙），先來的在前。
    queued: VecDeque<(u32, Vec<u8>)>,
    /// 宿主那一次 `open` 的編號 → 這一次試連。
    in_flight: HashMap<u64, InFlight>,
    done: Vec<(u32, McpProbeOutcome)>,
}

fn failed(code: &str, message: impl Into<String>) -> McpProbeOutcome {
    McpProbeOutcome::Failed {
        code: code.as_bytes().to_vec(),
        message: message.into().into_bytes(),
    }
}

/// `ready` 時的清單文件（`{"tools":…,"warning":"…"|null,…}`）：`warning` 是字串就是連不上。
fn outcome_of(document: &str) -> McpProbeOutcome {
    match serde_json::from_str::<Value>(document) {
        Ok(Value::Object(fields)) => match fields.get("warning") {
            Some(Value::String(warning)) => McpProbeOutcome::Warning {
                message: warning.clone().into_bytes(),
            },
            None | Some(Value::Null) => McpProbeOutcome::Ready,
            Some(_) => failed("service_error", "宿主的清單文件裡 warning 不是字串"),
        },
        Ok(_) => failed("service_error", "宿主的清單文件不是物件"),
        Err(err) => failed("service_error", format!("宿主的清單文件解不開：{err}")),
    }
}

impl McpProbe {
    /// 監督行程交來一次試連。
    pub fn ask(&mut self, request: u32, name: Vec<u8>) {
        self.queued.push_back((request, name));
    }

    /// 排著的送出去：宿主連上了才送，送不出去（沒連上、忙）就留著下一圈再試。名字不是 UTF-8 當場回錯。
    pub fn send(&mut self, link: &mut HostLink) {
        while let Some((request, name)) = self.queued.pop_front() {
            let Ok(text) = std::str::from_utf8(&name) else {
                self.done.push((
                    request,
                    failed("bad_payload", "MCP server 的名字不是 UTF-8"),
                ));
                continue;
            };
            match link.call(
                SERVICE,
                "open",
                serde_json::json!({ "name": text, "elicitation": false }),
            ) {
                Ok(id) => {
                    self.in_flight.insert(
                        id,
                        InFlight {
                            request,
                            name,
                            pieces: Vec::new(),
                        },
                    );
                }
                Err(HostSendError::TooLarge) => {
                    self.done.push((
                        request,
                        failed("too_large", "這次 open 編出來超過宿主的一框"),
                    ));
                }
                Err(HostSendError::Down | HostSendError::Busy | HostSendError::Paused) => {
                    self.queued.push_front((request, name));
                    return;
                }
            }
        }
    }

    /// 宿主那一條上來的事：挑走自己那幾次的，其餘照原樣回給呼叫端（交給葉子的綁定）。`Down` 兩邊都要。
    pub fn on_host(&mut self, events: Vec<HostEvent>, link: &mut HostLink) -> Vec<HostEvent> {
        let mut rest = Vec::with_capacity(events.len());
        for event in events {
            match event {
                HostEvent::Chunk { id, payload } => match self.in_flight.get_mut(&id) {
                    Some(probe) => match payload {
                        Value::String(piece) => probe.pieces.push(piece),
                        Value::Object(fields) if fields.contains_key("ready") => {
                            let document = probe.pieces.concat();
                            let request = probe.request;
                            self.in_flight.remove(&id);
                            link.cancel(id);
                            self.done.push((request, outcome_of(&document)));
                        }
                        _ => {}
                    },
                    None => rest.push(HostEvent::Chunk { id, payload }),
                },
                HostEvent::Result { id, outcome } => match self.in_flight.remove(&id) {
                    Some(probe) => self.done.push((
                        probe.request,
                        match outcome {
                            Err(err) => failed(err.code.as_str(), err.message),
                            Ok(_) => failed("service_error", "宿主在 ready 之前就收掉了這次 open"),
                        },
                    )),
                    None => rest.push(HostEvent::Result { id, outcome }),
                },
                HostEvent::Down => {
                    let mut lost: Vec<(u64, InFlight)> = self.in_flight.drain().collect();
                    lost.sort_by_key(|(id, _)| *id);
                    for (_, probe) in lost.into_iter().rev() {
                        self.queued.push_front((probe.request, probe.name));
                    }
                    rest.push(HostEvent::Down);
                }
            }
        }
        rest
    }

    /// 有結果的，交給組合行程回監督行程。
    pub fn take_done(&mut self) -> Vec<(u32, McpProbeOutcome)> {
        std::mem::take(&mut self.done)
    }
}

#[cfg(test)]
mod tests {
    use super::super::host_link::tests::{dir, read_hello, up};
    use super::*;
    use crate::host_protocol::{CallError, ClientMessage, ErrorCode};
    use nexus_sandbox_spawner::protocol::MAX_FRAME;
    use serde_json::json;
    use std::os::unix::net::UnixStream;
    use std::time::Instant;

    /// 宿主那一側讀到的下一次 `open`：回編號與 payload。
    fn expect_open(host: &mut UnixStream) -> (u64, Value) {
        match read_hello(host) {
            ClientMessage::Call {
                id,
                service,
                method,
                payload,
                ..
            } => {
                assert_eq!((service.as_str(), method.as_str()), (SERVICE, "open"));
                (id, payload)
            }
            other => panic!("要 open 的 call，收到 {other:?}"),
        }
    }

    fn ready_events(id: u64, document: &str) -> Vec<HostEvent> {
        vec![
            HostEvent::Chunk {
                id,
                payload: Value::String(document.to_string()),
            },
            HostEvent::Chunk {
                id,
                payload: json!({ "ready": { "chunks": 1, "bytes": document.len() } }),
            },
        ]
    }

    fn asked(link: &mut HostLink, request: u32, name: &str) -> McpProbe {
        let mut probe = McpProbe::default();
        probe.ask(request, name.as_bytes().to_vec());
        probe.send(link);
        link.step(Instant::now());
        probe
    }

    #[test]
    fn ready_without_warning_is_ready_and_the_open_is_cancelled() {
        let (mut link, mut host) = up("probe-ready");
        let mut probe = asked(&mut link, 7, "docs");
        let (id, payload) = expect_open(&mut host);
        assert_eq!(payload, json!({ "name": "docs", "elicitation": false }));
        let rest = probe.on_host(
            ready_events(id, r#"{"tools":[],"instructions":"","warning":null}"#),
            &mut link,
        );
        assert!(rest.is_empty(), "試連的塊不交給別人：{rest:?}");
        assert_eq!(probe.take_done(), vec![(7, McpProbeOutcome::Ready)]);
        link.step(Instant::now());
        match read_hello(&mut host) {
            ClientMessage::Cancel { id: cancelled, .. } => assert_eq!(cancelled, id),
            other => panic!("ready 之後要取消那一次 open：{other:?}"),
        }
    }

    #[test]
    fn ready_with_warning_carries_the_hosts_reason() {
        let (mut link, mut host) = up("probe-warning");
        let mut probe = asked(&mut link, 8, "down");
        let (id, _) = expect_open(&mut host);
        probe.on_host(
            ready_events(
                id,
                r#"{"tools":[],"instructions":"","warning":"連不上：refused"}"#,
            ),
            &mut link,
        );
        assert_eq!(
            probe.take_done(),
            vec![(
                8,
                McpProbeOutcome::Warning {
                    message: "連不上：refused".as_bytes().to_vec()
                }
            )]
        );
    }

    #[test]
    fn a_host_error_is_carried_verbatim_and_other_ids_go_back_to_the_caller() {
        let (mut link, mut host) = up("probe-error");
        let mut probe = asked(&mut link, 9, "down");
        let (id, _) = expect_open(&mut host);
        let rest = probe.on_host(
            vec![
                HostEvent::Chunk {
                    id: id + 100,
                    payload: Value::String("葉子的塊".into()),
                },
                HostEvent::Result {
                    id: id + 101,
                    outcome: Ok(Value::Null),
                },
                HostEvent::Result {
                    id,
                    outcome: Err(CallError {
                        code: ErrorCode::ServiceError,
                        message: "servers.down 不能用".into(),
                    }),
                },
            ],
            &mut link,
        );
        assert_eq!(
            probe.take_done(),
            vec![(
                9,
                McpProbeOutcome::Failed {
                    code: b"service_error".to_vec(),
                    message: "servers.down 不能用".as_bytes().to_vec()
                }
            )]
        );
        assert!(
            matches!(rest.as_slice(), [HostEvent::Chunk { id: a, .. }, HostEvent::Result { id: b, .. }] if *a == id + 100 && *b == id + 101),
            "不是試連的那幾次要原樣交回：{rest:?}"
        );
    }

    #[test]
    fn a_result_before_ready_is_a_service_error() {
        let (mut link, mut host) = up("probe-early");
        let mut probe = asked(&mut link, 3, "docs");
        let (id, _) = expect_open(&mut host);
        probe.on_host(
            vec![HostEvent::Result {
                id,
                outcome: Ok(Value::Null),
            }],
            &mut link,
        );
        assert!(matches!(
            probe.take_done().as_slice(),
            [(3, McpProbeOutcome::Failed { code, .. })] if code == b"service_error"
        ));
    }

    #[test]
    fn before_the_link_is_up_it_waits_and_sends_once_up() {
        let mut down = HostLink::new(dir("probe-wait").join("h.sock"));
        let mut probe = McpProbe::default();
        probe.ask(4, b"docs".to_vec());
        probe.send(&mut down);
        assert_eq!(probe.queued.len(), 1, "沒連上時留著");
        assert!(probe.take_done().is_empty(), "沒連上時不回錯");
        let (mut link, mut host) = up("probe-wait-up");
        probe.send(&mut link);
        link.step(Instant::now());
        let (id, _) = expect_open(&mut host);
        probe.on_host(
            ready_events(id, r#"{"tools":[],"warning":null}"#),
            &mut link,
        );
        assert_eq!(probe.take_done(), vec![(4, McpProbeOutcome::Ready)]);
    }

    #[test]
    fn host_down_requeues_what_was_in_flight_and_still_tells_the_caller() {
        let (mut link, mut host) = up("probe-down");
        let mut probe = asked(&mut link, 5, "docs");
        let _ = expect_open(&mut host);
        let rest = probe.on_host(vec![HostEvent::Down], &mut link);
        assert!(matches!(rest.as_slice(), [HostEvent::Down]));
        assert!(probe.in_flight.is_empty());
        assert_eq!(
            probe
                .queued
                .iter()
                .map(|(request, _)| *request)
                .collect::<Vec<_>>(),
            vec![5]
        );
        assert!(probe.take_done().is_empty());
    }

    #[test]
    fn a_name_that_is_not_utf8_is_answered_at_once() {
        let (mut link, _host) = up("probe-utf8");
        let mut probe = McpProbe::default();
        probe.ask(6, vec![0xff]);
        probe.send(&mut link);
        assert!(matches!(
            probe.take_done().as_slice(),
            [(6, McpProbeOutcome::Failed { code, .. })] if code == b"bad_payload"
        ));
    }

    #[test]
    fn an_open_too_large_for_one_host_frame_is_answered_at_once() {
        let (mut link, _host) = up("probe-large");
        let mut probe = McpProbe::default();
        probe.ask(2, vec![b'a'; MAX_FRAME]);
        probe.send(&mut link);
        assert!(probe.queued.is_empty());
        assert!(matches!(
            probe.take_done().as_slice(),
            [(2, McpProbeOutcome::Failed { code, .. })] if code == b"too_large"
        ));
    }

    #[test]
    fn an_object_chunk_before_ready_is_ignored() {
        let (mut link, mut host) = up("probe-state");
        let mut probe = asked(&mut link, 1, "docs");
        let (id, _) = expect_open(&mut host);
        let mut events = vec![HostEvent::Chunk {
            id,
            payload: json!({ "state": { "hidden": true } }),
        }];
        events.extend(ready_events(id, r#"{"tools":[],"warning":null}"#));
        assert!(probe.on_host(events, &mut link).is_empty());
        assert_eq!(probe.take_done(), vec![(1, McpProbeOutcome::Ready)]);
    }

    #[test]
    fn the_document_decides_ready_or_warning() {
        assert_eq!(outcome_of(r#"{"tools":[]}"#), McpProbeOutcome::Ready);
        assert!(matches!(
            outcome_of(r#"{"warning":3}"#),
            McpProbeOutcome::Failed { .. }
        ));
        assert!(matches!(outcome_of("[]"), McpProbeOutcome::Failed { .. }));
        assert!(matches!(outcome_of("{"), McpProbeOutcome::Failed { .. }));
    }
}
