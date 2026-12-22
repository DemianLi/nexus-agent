//! 續接時的補結，照 `interrupted-turn.ts` 的 `interruptedTurnClosers`：同一份日誌算出的位元組相同。
//! 句子與錯誤碼讀 `session-log-spec.json`，兩邊一起對的案例在 `session-log-closers-vectors.json`。
//!
//! 只認字串與 `null` 的呼叫 id、工具名；其他形狀回 [`Unrepairable`]，不猜一份和 TS 不同的補結。

use std::io::Write as _;

use super::scan::{scan, Scanned, Val};
use super::spec::{spec, CloserResult};

/// 本文裡有這一支算不出和 TS 相同結果的資料。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unrepairable {
    /// 第幾顆事件。
    pub seq: u64,
    pub why: &'static str,
}

impl std::fmt::Display for Unrepairable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "第 {} 顆事件補不了結：{}", self.seq, self.why)
    }
}

impl std::error::Error for Unrepairable {}

/// JS 的一個值，只分出這裡要分的幾種。`None` 是 `undefined`（沒有這一格）。
#[derive(Clone, Copy)]
struct Js<'a> {
    src: &'a [u8],
    val: &'a Val,
}

/// 掃過的一個物件或陣列。
struct Node<'a> {
    src: &'a [u8],
    scanned: Scanned,
}

impl<'a> Node<'a> {
    fn parse(src: &'a [u8]) -> Option<Self> {
        Some(Self {
            src,
            scanned: scan(src)?,
        })
    }

    fn get(&self, key: &str) -> Option<Js<'_>> {
        if !self.scanned.object {
            return None;
        }
        self.scanned.get(key).map(|val| Js { src: self.src, val })
    }

    fn items(&self) -> impl Iterator<Item = Js<'_>> {
        self.scanned
            .members
            .iter()
            .map(|(_, val)| Js { src: self.src, val })
    }
}

impl<'a> Js<'a> {
    fn node(self) -> Option<Node<'a>> {
        match self.val {
            Val::Container(range) => Node::parse(&self.src[range.clone()]),
            _ => None,
        }
    }

    fn array(self) -> Option<Node<'a>> {
        self.node().filter(|node| !node.scanned.object)
    }

    fn text(self) -> Option<Vec<u8>> {
        match self.val {
            Val::AsciiComparable(value) => Some(joined_pairs(value)),
            _ => None,
        }
    }

    fn truthy(self) -> bool {
        match self.val {
            Val::Null => false,
            Val::Bool(value) => *value,
            Val::Num(value) => *value != 0.0,
            Val::AsciiComparable(value) => !value.is_empty(),
            Val::Container(_) => true,
        }
    }
}

/// 呼叫 id 或工具名。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Ident {
    Null,
    Text(Vec<u8>),
}

fn ident(value: Option<Js<'_>>) -> Result<Option<Ident>, &'static str> {
    Ok(match value {
        None => None,
        Some(js) => Some(match js.val {
            Val::Null => Ident::Null,
            Val::AsciiComparable(text) => Ident::Text(joined_pairs(text)),
            _ => return Err("呼叫 id 或工具名不是字串"),
        }),
    })
}

/// 掃描器把跳脫的代理對留成兩個單位；接成一個碼點，才和原樣寫出的同一個字相等。
fn joined_pairs(value: &[u8]) -> Vec<u8> {
    let unit = |at: usize, low: u8, high: u8| match value.get(at..at + 3) {
        Some(&[0xed, second, third]) if (low..=high).contains(&second) => {
            Some(u32::from(second & 0x3f) << 6 | u32::from(third & 0x3f))
        }
        _ => None,
    };
    let mut out = Vec::with_capacity(value.len());
    let mut at = 0;
    while at < value.len() {
        if let (Some(high), Some(low)) = (unit(at, 0xa0, 0xaf), unit(at + 3, 0xb0, 0xbf)) {
            let code = 0x10000 + ((high & 0x3ff) << 10) + (low & 0x3ff);
            let mut buffer = [0; 4];
            let text = char::from_u32(code).map(|c| c.encode_utf8(&mut buffer));
            out.extend_from_slice(text.map_or(&[][..], |text| text.as_bytes()));
            at += 6;
        } else {
            out.push(value[at]);
            at += 1;
        }
    }
    out
}

/// 同 `JSON.stringify` 一個字串：落單的代理寫成 `\udxxx`，非 ASCII 原樣。
fn quote(out: &mut Vec<u8>, value: &[u8]) {
    out.push(b'"');
    let mut at = 0;
    while at < value.len() {
        let byte = value[at];
        match byte {
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            0x08 => out.extend_from_slice(b"\\b"),
            b'\t' => out.extend_from_slice(b"\\t"),
            b'\n' => out.extend_from_slice(b"\\n"),
            0x0c => out.extend_from_slice(b"\\f"),
            b'\r' => out.extend_from_slice(b"\\r"),
            0..=0x1f => {
                let _ = write!(out, "\\u{byte:04x}");
            }
            0xed if value.get(at + 1).is_some_and(|&next| next >= 0xa0) => {
                let unit =
                    0xd000 | u32::from(value[at + 1] & 0x3f) << 6 | u32::from(value[at + 2] & 0x3f);
                let _ = write!(out, "\\u{unit:04x}");
                at += 2;
            }
            _ => out.push(byte),
        }
        at += 1;
    }
    out.push(b'"');
}

fn json(out: &mut Vec<u8>, value: &Ident) {
    match value {
        Ident::Null => out.extend_from_slice(b"null"),
        Ident::Text(text) => quote(out, text),
    }
}

struct Call {
    id: Ident,
    name: Option<Ident>,
}

/// 最後一輪還沒結清的東西。`calls` 照 JS `Map` 的順序：重設留在原位，刪掉再加排到最後。
#[derive(Default)]
struct OpenTurn {
    open: bool,
    calls: Vec<Call>,
    /// 記過 `tool/call` 的 id；和 `calls` 分開，晚到的回覆重列同一個呼叫時仍算開始了。
    started: Vec<Ident>,
    model_starts: Vec<u64>,
}

impl OpenTurn {
    fn reset(&mut self, open: bool) {
        *self = OpenTurn {
            open,
            ..OpenTurn::default()
        };
    }

    fn request(&mut self, id: Ident, name: Option<Ident>) {
        match self.calls.iter_mut().find(|call| call.id == id) {
            Some(call) => call.name = name,
            None => self.calls.push(Call { id, name }),
        }
    }

    fn settle(&mut self, id: &Ident) {
        self.calls.retain(|call| call.id != *id);
        self.started.retain(|started| started != id);
    }

    fn take(&mut self, seq: u64, line: &Node<'_>) -> Result<(), &'static str> {
        let kind = line.get("type").and_then(Js::text).unwrap_or_default();
        let data = || line.get("data").and_then(Js::node).ok_or("data 不是物件");
        match &kind[..] {
            b"turn/start" => self.reset(true),
            b"turn/end" | b"turn/failed" => self.reset(false),
            b"model/start" if self.open => {
                self.calls.clear();
                self.started.clear();
                self.model_starts.push(seq);
            }
            b"model/end" if self.open => {
                let data = data()?;
                match data.get("modelCall").map(|js| js.val) {
                    None => {
                        self.model_starts.pop();
                    }
                    Some(Val::Num(call)) => {
                        if let Some(at) = self
                            .model_starts
                            .iter()
                            .position(|&start| start as f64 == *call)
                        {
                            self.model_starts.remove(at);
                        }
                    }
                    Some(_) => {}
                }
            }
            b"assistant/message" if self.open => {
                let data = data()?;
                let message = data.get("message").and_then(Js::node);
                for (id, name) in requested_calls(&message.ok_or("沒有 message")?)? {
                    self.request(id, name);
                }
            }
            b"tool/call" if self.open => {
                let data = data()?;
                let id = ident(data.get("callId"))?.ok_or("tool/call 沒有 callId")?;
                if !self.calls.iter().any(|call| call.id == id) {
                    self.request(id.clone(), ident(data.get("name"))?);
                }
                self.started.push(id);
            }
            b"tool/result" => {
                if let Some(id) = ident(data()?.get("callId"))? {
                    self.settle(&id);
                }
            }
            _ => {}
        }
        Ok(())
    }
}

type Requested = Vec<(Ident, Option<Ident>)>;
/// 去掉沒有 id 的之前。
type Raw = Vec<(Option<Ident>, Option<Ident>)>;

/// 照 `nexus-message.ts` 的 `constructedAi`（`AIMessage` 建構子補過的工具呼叫），再去掉沒有 id 的。
fn requested_calls(message: &Node<'_>) -> Result<Requested, &'static str> {
    if message.get("type").and_then(Js::text).as_deref() != Some(b"ai") {
        return Ok(Vec::new());
    }
    let data = message
        .get("data")
        .and_then(Js::node)
        .ok_or("message 沒有 data")?;
    let kwargs = data.get("additional_kwargs").and_then(Js::node);
    let raw = kwargs
        .as_ref()
        .and_then(|kwargs| kwargs.get("tool_calls"))
        .filter(|raw| *raw.val != Val::Null);
    let mut calls = Raw::new();
    match (raw, data.get("tool_calls")) {
        (Some(raw), None) => {
            if let Some(entries) = raw.array() {
                calls = raw_calls(&entries)?;
            }
        }
        (_, Some(listed)) => {
            if let Some(entries) = listed.array() {
                for entry in entries.items() {
                    if *entry.val == Val::Null {
                        return Err("tool_calls 裡有 null");
                    }
                    let entry = entry.node();
                    let field = |key| entry.as_ref().and_then(|entry| entry.get(key));
                    calls.push((ident(field("id"))?, ident(field("name"))?));
                }
            }
        }
        (None, None) => {}
    }
    add_block_calls(&data, &mut calls)?;
    Ok(calls
        .into_iter()
        .filter_map(|(id, name)| Some((id?, name)))
        .collect())
}

/// 舊格式的 `additional_kwargs.tool_calls`：參數是合法 JSON 的才算。有一格是 `null` 就整批當沒有（TS 那邊整段拋、被接住）。
fn raw_calls(entries: &Node<'_>) -> Result<Raw, &'static str> {
    let mut calls = Raw::new();
    for entry in entries.items() {
        if *entry.val == Val::Null {
            return Ok(Vec::new());
        }
        let Some(entry) = entry.node() else {
            continue;
        };
        let Some(function) = entry.get("function").filter(|function| function.truthy()) else {
            continue;
        };
        let Some(function) = function.node() else {
            continue;
        };
        let parses = match function.get("arguments").map(|js| js.val) {
            Some(Val::AsciiComparable(arguments)) => scan(arguments).is_some(),
            Some(Val::Null | Val::Bool(_) | Val::Num(_)) => true,
            Some(Val::Container(_)) => return Err("function.arguments 不是字串"),
            None => false,
        };
        if !parses {
            continue;
        }
        let name = match function.get("name").filter(|name| name.truthy()) {
            None => Some(Ident::Text(Vec::new())),
            named => ident(named)?,
        };
        calls.push((ident(entry.get("id"))?, name));
    }
    Ok(calls)
}

/// v1 的 `content` 或 `contentBlocks` 裡有、`calls` 沒有的 `tool_call` 區塊接在後面。
fn add_block_calls(data: &Node<'_>, calls: &mut Raw) -> Result<(), &'static str> {
    let v1 = data
        .get("response_metadata")
        .and_then(Js::node)
        .is_some_and(|metadata| {
            metadata.get("output_version").and_then(Js::text).as_deref() == Some(b"v1")
        });
    let source = match data.get("content") {
        Some(content) if v1 => Some(content),
        _ => data.get("contentBlocks"),
    };
    let Some(source) = source else {
        return Ok(());
    };
    // 字串轉成的是文字區塊，不會是呼叫。
    let Some(node) = source.node() else {
        return Ok(());
    };
    let blocks: Vec<Node<'_>> = if node.scanned.object {
        vec![node]
    } else {
        let mut blocks = Vec::new();
        for item in node.items() {
            if *item.val == Val::Null {
                return Err("內容區塊裡有 null");
            }
            blocks.extend(item.node());
        }
        blocks
    };
    let listed = calls.len();
    for block in &blocks {
        if block.get("type").and_then(Js::text).as_deref() != Some(b"tool_call") {
            continue;
        }
        let call = (ident(block.get("id"))?, ident(block.get("name"))?);
        if !calls[..listed].contains(&call) {
            calls.push(call);
        }
    }
    Ok(())
}

/// `body` 是日誌裡讀方接受的那段本文（[`super::scan_body`] 的 `valid_bytes`），一行一顆、不含 header 行。
/// 回要接在後面的幾行；最後一輪沒開著就是空的。
pub fn interrupted_turn_closers(body: &[u8]) -> Result<Vec<u8>, Unrepairable> {
    let mut turn = OpenTurn::default();
    let mut seq = 0;
    let mut time = 0.0;
    for line in body.split_inclusive(|&byte| byte == b'\n') {
        let fail = |why| Unrepairable { seq, why };
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let line = Node::parse(line).ok_or_else(|| fail("不是 JSON"))?;
        time = match line.get("time").map(|js| js.val) {
            Some(Val::Num(time)) => *time,
            _ => return Err(fail("沒有 time")),
        };
        turn.take(seq, &line).map_err(fail)?;
        seq += 1;
    }
    let mut out = Vec::new();
    if !turn.open {
        return Ok(out);
    }
    // 信封收的 `time` 是安全整數，寫成整數就和 JS 一樣。
    let time = time as i64;
    let events = seq;
    let mut line = |kind: &str, data: &[u8]| {
        let _ = write!(
            out,
            "{{\"type\":\"{kind}\",\"seq\":{seq},\"time\":{time},\"data\":"
        );
        out.extend_from_slice(data);
        out.extend_from_slice(b"}\n");
        seq += 1;
    };
    for call in &turn.calls {
        let result = if turn.started.contains(&call.id) {
            &spec().outcome_unknown
        } else {
            &spec().not_started
        };
        // TS 那邊寫入時拒收 `name: undefined`，續接整個失敗。
        let Some(name) = &call.name else {
            return Err(Unrepairable {
                seq: events,
                why: "待結的呼叫沒有工具名",
            });
        };
        line("tool/result", &result_data(&call.id, name, result));
    }
    for start in &turn.model_starts {
        let data = format!("{{\"modelCall\":{start},\"outcome\":\"error\"}}");
        line("model/end", data.as_bytes());
    }
    line("turn/end", br#"{"reason":{"kind":"interrupted"}}"#);
    Ok(out)
}

fn result_data(id: &Ident, name: &Ident, result: &CloserResult) -> Vec<u8> {
    let mut out = b"{\"callId\":".to_vec();
    json(&mut out, id);
    out.extend_from_slice(b",\"isError\":true,\"error\":{\"name\":");
    quote(&mut out, result.name.as_bytes());
    out.extend_from_slice(b",\"code\":");
    quote(&mut out, result.code.as_bytes());
    out.extend_from_slice(b"},\"message\":{\"type\":\"tool\",\"data\":{\"content\":");
    quote(&mut out, result.text.as_bytes());
    out.extend_from_slice(b",\"tool_call_id\":");
    json(&mut out, id);
    out.extend_from_slice(b",\"name\":");
    json(&mut out, name);
    out.extend_from_slice(
        b",\"status\":\"error\",\"additional_kwargs\":{},\"response_metadata\":{}}}}",
    );
    out
}
