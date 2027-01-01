//! 從一行日誌取出「這次工具呼叫做完了沒有」用得到的幾格。其餘的種類一律 `None`。

use super::scan::{scan, Scanned, Val};

/// JSON 字串的內容；落單的代理對照 WTF-8 編，所以不一定是 UTF-8。
pub type Text = Vec<u8>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallResult {
    Ok,
    /// 沒帶 `error` 的是 `None`；帶了但讀不出碼的是空字串。
    Error(Option<Text>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Allowed,
    Cancelled,
    Refused,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TraceEvent {
    Call {
        call: Text,
        tool: Text,
    },
    Result {
        call: Text,
        result: CallResult,
    },
    Asked {
        id: Text,
        call: Option<Text>,
        tool: Text,
    },
    Decided {
        id: Text,
        decision: Decision,
    },
    Raised {
        id: Text,
    },
    TurnStart {
        resume: bool,
    },
    TurnClosed,
    EndSeed {
        inherited: bool,
    },
    Catalog {
        child: String,
        call: Text,
        foreground: bool,
    },
}

fn text(data: &Scanned, key: &str) -> Option<Text> {
    match data.get(key) {
        Some(Val::AsciiComparable(value)) => Some(value.clone()),
        _ => None,
    }
}

fn nested<'a>(from: &Scanned, source: &'a [u8], key: &str) -> Option<(&'a [u8], Scanned)> {
    let Some(Val::Container(range)) = from.get(key) else {
        return None;
    };
    let inner = source.get(range.clone())?;
    Some((inner, scan(inner)?))
}

/// 這一行（不含換行）的 `seq` 與事件。
pub fn trace_event(line: &[u8]) -> Option<(u64, TraceEvent)> {
    let outer = scan(line)?;
    let kind = text(&outer, "type")?;
    let seq = match outer.get("seq") {
        Some(Val::Num(seq)) => *seq as u64,
        _ => return None,
    };
    let data = || nested(&outer, line, "data");
    let event = match &kind[..] {
        b"tool/call" => {
            let (_, data) = data()?;
            TraceEvent::Call {
                call: text(&data, "callId")?,
                tool: text(&data, "name")?,
            }
        }
        b"tool/result" => {
            let (source, data) = data()?;
            let result = match (data.get("isError"), data.get("error")) {
                (Some(Val::Bool(false)), _) => CallResult::Ok,
                (Some(Val::Bool(true)), None) => CallResult::Error(None),
                _ => CallResult::Error(Some(
                    nested(&data, source, "error")
                        .and_then(|(_, error)| text(&error, "code"))
                        .unwrap_or_default(),
                )),
            };
            TraceEvent::Result {
                call: text(&data, "callId")?,
                result,
            }
        }
        b"approval/asked" => {
            let (_, data) = data()?;
            TraceEvent::Asked {
                id: text(&data, "id")?,
                call: text(&data, "callId"),
                tool: text(&data, "toolName")?,
            }
        }
        b"approval/decided" => {
            let (_, data) = data()?;
            TraceEvent::Decided {
                id: text(&data, "id")?,
                decision: match text(&data, "outcome").as_deref() {
                    Some(b"allowed-once") => Decision::Allowed,
                    Some(b"cancelled") => Decision::Cancelled,
                    _ => Decision::Refused,
                },
            }
        }
        b"interrupt/raised" => {
            let (_, data) = data()?;
            TraceEvent::Raised {
                id: text(&data, "interruptId")?,
            }
        }
        b"turn/start" => TraceEvent::TurnStart {
            resume: data()
                .and_then(|(_, data)| text(&data, "kind"))
                .is_some_and(|kind| kind == b"resume"),
        },
        b"turn/end" | b"turn/failed" => TraceEvent::TurnClosed,
        b"session/end-seed" => TraceEvent::EndSeed {
            inherited: data()
                .is_some_and(|(_, data)| data.get("inherited") == Some(&Val::Bool(true))),
        },
        b"subagent/catalog" => {
            let (_, data) = data()?;
            TraceEvent::Catalog {
                child: String::from_utf8(text(&data, "childId")?).ok()?,
                call: text(&data, "callId")?,
                foreground: text(&data, "mode")? == b"one-shot",
            }
        }
        _ => return None,
    };
    Some((seq, event))
}
