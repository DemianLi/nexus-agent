//! 讀盤（[`scan_body`]）要和 `jsonl-session-store.ts` 的 `parseJsonlSessionBody`（recoverable）一模一樣，
//! 包括截在哪個位元組，不能比它嚴。收新行（[`check_new_line`]）是寫入前的關卡，可以比它嚴。

use std::io::{self, BufRead};

use super::scan::{scan, Scanned, Val};
use super::spec::spec;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// 實體上有效的前綴。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Prefix {
    pub events: u64,
    pub valid_bytes: u64,
    /// 掃過的位元組，含不算數的尾巴。
    pub total_bytes: u64,
}

#[derive(Debug)]
pub enum ReadError {
    Io(io::Error),
    /// 中段壞了：第一個讀不懂的行，它之後還有收尾。
    Corrupt {
        line: u64,
    },
    /// 認不得又沒標 `ignorable` 的種類。
    Unsupported {
        seq: f64,
        kind: String,
    },
    Header(&'static str),
}

impl From<io::Error> for ReadError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl std::fmt::Display for ReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => write!(f, "讀日誌失敗：{error}"),
            Self::Corrupt { line } => write!(f, "日誌第 {line} 行壞了，之後還有收尾"),
            Self::Unsupported { seq, kind } => {
                write!(f, "第 {seq} 顆事件的種類 {kind:?} 這一版不認得")
            }
            Self::Header(reason) => write!(f, "header 行讀不了：{reason}"),
        }
    }
}

impl std::error::Error for ReadError {}

fn string<'a>(line: &'a Scanned, key: &str) -> Option<&'a [u8]> {
    match line.get(key) {
        Some(Val::AsciiComparable(value)) => Some(value),
        _ => None,
    }
}

fn number(line: &Scanned, key: &str) -> Option<f64> {
    match line.get(key) {
        Some(Val::Num(value)) => Some(*value),
        _ => None,
    }
}

fn contains(list: &[String], value: &[u8]) -> bool {
    list.iter().any(|item| item.as_bytes() == value)
}

fn is_safe_integer(value: f64) -> bool {
    value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER
}

fn is_negative_zero(value: f64) -> bool {
    value == 0.0 && value.is_sign_negative()
}

fn envelope_holds(line: &Scanned) -> bool {
    line.object
        && line
            .members
            .iter()
            .all(|(key, _)| contains(&spec().envelope_keys, key))
        && string(line, "type").is_some()
        && number(line, "time").is_some_and(|time| is_safe_integer(time) && !is_negative_zero(time))
        && line.get("data").is_some()
        && matches!(line.get("ignorable"), None | Some(Val::Bool(true)))
}

fn closes_turn(line: &Scanned) -> bool {
    string(line, "type").is_some_and(|kind| contains(&spec().turn_closers, kind))
}

/// 這一行（不含換行）是不是收尾事件。
pub fn closes_turn_line(line: &[u8]) -> bool {
    scan(line).is_some_and(|line| closes_turn(&line))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GatedEvent {
    Asked,
    Decided,
    ApprovalPolicy,
    SandboxMode,
    PermissionPreset,
}

pub fn gated_event(line: &[u8]) -> Option<GatedEvent> {
    let line = scan(line)?;
    Some(match string(&line, "type")? {
        b"approval/asked" => GatedEvent::Asked,
        b"approval/decided" => GatedEvent::Decided,
        b"approval/policy" => GatedEvent::ApprovalPolicy,
        b"sandbox/mode" => GatedEvent::SandboxMode,
        b"permission/preset" => GatedEvent::PermissionPreset,
        _ => return None,
    })
}

pub fn is_approval_audit_line(line: &[u8]) -> bool {
    scan(line).is_some_and(|line| {
        string(&line, "type")
            .is_some_and(|kind| kind == b"approval/asked" || kind == b"approval/decided")
    })
}

pub fn is_outcome_choice_line(line: &[u8]) -> bool {
    scan(line).is_some_and(|line| string(&line, "type") == Some(b"tool/outcome-choice"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolEvent {
    Call(Vec<u8>),
    Result(Vec<u8>),
}

/// 這一行是工具呼叫的開頭或結果時，回它的 `callId`（UTF-8；落單的代理對照 WTF-8 編）。
pub fn tool_event(line: &[u8]) -> Option<ToolEvent> {
    let outer = scan(line)?;
    let event = match string(&outer, "type")? {
        b"tool/call" => ToolEvent::Call,
        b"tool/result" => ToolEvent::Result,
        _ => return None,
    };
    let Some(Val::Container(data)) = outer.get("data") else {
        return None;
    };
    let data = scan(line.get(data.clone())?)?;
    string(&data, "callId").map(|call| event(call.to_vec()))
}

/// 掃 header 之後的本文。`first_line` 是本文第一行在檔案裡的行號。沒有換行的尾巴不算。
pub fn scan_body(mut body: impl BufRead, first_line: u64) -> Result<Prefix, ReadError> {
    let mut prefix = Prefix::default();
    let mut bad_line: Option<u64> = None;
    let mut line_number = first_line - 1;
    let mut raw = Vec::new();
    loop {
        raw.clear();
        let read = body.read_until(b'\n', &mut raw)?;
        prefix.total_bytes += read as u64;
        if raw.pop() != Some(b'\n') {
            break;
        }
        line_number += 1;
        let parsed = scan(&raw);
        let line = parsed.as_ref();
        if let Some(line) = line {
            if let (Some(kind), Some(_), Some(seq)) = (
                string(line, "type"),
                number(line, "time"),
                number(line, "seq"),
            ) {
                if !contains(&spec().known_event_types, kind)
                    && line.get("ignorable") != Some(&Val::Bool(true))
                {
                    return Err(ReadError::Unsupported {
                        seq,
                        kind: String::from_utf8_lossy(kind).into_owned(),
                    });
                }
            }
        }
        if let Some(bad) = bad_line {
            if line.is_some_and(closes_turn) {
                return Err(ReadError::Corrupt { line: bad });
            }
            continue;
        }
        let accepted = line.is_some_and(|line| {
            envelope_holds(line) && number(line, "seq") == Some(prefix.events as f64)
        });
        if !accepted {
            if line.is_some_and(closes_turn) {
                return Err(ReadError::Corrupt { line: line_number });
            }
            bad_line = Some(line_number);
            continue;
        }
        prefix.events += 1;
        prefix.valid_bytes = prefix.total_bytes;
    }
    Ok(prefix)
}

/// 分叉出來的對話也帶 `parentSession`，所以只看那一格會誤判。
pub(super) fn is_child_header(line: &[u8]) -> bool {
    scan(line).is_some_and(|line| {
        line.get("parentSession").is_some() && line.get("isSeeded") != Some(&Val::Bool(true))
    })
}

pub(super) fn check_header(line: &[u8], id: &str, version: u64) -> Result<(), ReadError> {
    let bad = ReadError::Header;
    let line = scan(line)
        .filter(|line| line.object)
        .ok_or(bad("不是 JSON 物件"))?;
    if string(&line, "type") != Some(b"session") {
        return Err(bad("type 不是 session"));
    }
    if number(&line, "version") != Some(version as f64) {
        return Err(bad("格式版本不對"));
    }
    if string(&line, "id") != Some(id.as_bytes()) {
        return Err(bad("id 對不上"));
    }
    if number(&line, "createdAt").is_none() {
        return Err(bad("沒有 createdAt"));
    }
    if spec()
        .required_header_keys
        .iter()
        .any(|key| line.get(key).is_none())
    {
        return Err(bad("缺必填的鍵"));
    }
    if line.members.iter().any(|(key, _)| {
        key != b"type" && key != b"migratedFrom" && !contains(&spec().header_keys, key)
    }) {
        return Err(bad("有不認得的鍵"));
    }
    Ok(())
}

pub(super) fn check_new_line(line: &[u8], expected_seq: u64) -> Result<(), &'static str> {
    if std::str::from_utf8(line).is_err() {
        return Err("不是 UTF-8");
    }
    let parsed = scan(line).ok_or("不是 JSON")?;
    if !envelope_holds(&parsed) {
        return Err("信封不對");
    }
    let mut keys: Vec<&[u8]> = parsed.members.iter().map(|(key, _)| &key[..]).collect();
    keys.sort_unstable();
    if keys.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err("信封有重複的鍵");
    }
    let seq = number(&parsed, "seq").ok_or("seq 不是數字")?;
    if is_negative_zero(seq) || seq != expected_seq as f64 {
        return Err("seq 不接續");
    }
    let data_depth = parsed.depth.saturating_sub(1);
    if data_depth > spec().max_depth {
        return Err("巢狀超過上限");
    }
    Ok(())
}
