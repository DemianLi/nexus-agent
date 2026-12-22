//! 續接時的補結，照 `interrupted-turn.ts` 的 `interruptedTurnClosers`：同一份日誌算出的位元組相同。
//! 句子與錯誤碼讀 `session-log-spec.json`，兩邊一起對的案例在 `session-log-closers-vectors.json`。

use std::collections::HashMap;
use std::io::Write as _;

use super::scan::{scan, Scanned, Val};
use super::spec::{spec, CloserResult};

/// 本文裡有這一支算不出和 TS 相同結果的資料。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unrepairable {
    pub seq: u64,
    pub why: &'static str,
}

impl std::fmt::Display for Unrepairable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "第 {} 顆事件補不了結：{}", self.seq, self.why)
    }
}

impl std::error::Error for Unrepairable {}

/// 補結事件裡 `data.message.data.tool_call_id` 與 `name` 外面的容器數。
const CONTAINERS_AROUND_CALL_FIELD: usize = 3;

/// `Option<Js>` 的 `None` 是 JS 的 `undefined`，和 [`Val::Null`] 不同。
#[derive(Clone, Copy)]
struct Js<'a> {
    src: &'a [u8],
    val: &'a Val,
}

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

/// 物件與陣列照 JS 比參照：出現兩次就是兩個，內容一樣也不相等。
#[derive(Debug, Clone, PartialEq)]
enum Ident {
    Null,
    Bool(bool),
    Num(f64),
    Text(Vec<u8>),
    Object {
        at: (u64, usize),
        json: Result<Vec<u8>, &'static str>,
    },
}

fn ident(value: Option<Js<'_>>, seq: u64) -> Option<Ident> {
    value.map(|js| match js.val {
        Val::Null => Ident::Null,
        Val::Bool(value) => Ident::Bool(*value),
        Val::Num(value) => Ident::Num(*value),
        Val::AsciiComparable(text) => Ident::Text(joined_pairs(text)),
        Val::Container(range) => {
            let mut json = Vec::new();
            Ident::Object {
                at: (seq, js.src[range.clone()].as_ptr() as usize),
                json: stringify_writable(&mut json, js).map(|()| json),
            }
        }
    })
}

fn stringify_writable(out: &mut Vec<u8>, value: Js<'_>) -> Result<(), &'static str> {
    match value.val {
        Val::Null => out.extend_from_slice(b"null"),
        Val::Bool(true) => out.extend_from_slice(b"true"),
        Val::Bool(false) => out.extend_from_slice(b"false"),
        Val::Num(value) if *value == 0.0 && value.is_sign_negative() => return Err("-0 寫不出"),
        Val::Num(value) => number(out, *value)?,
        Val::AsciiComparable(text) => quote(out, &joined_pairs(text)),
        Val::Container(_) => {
            let node = value.node().ok_or("不是 JSON")?;
            if node.scanned.depth + CONTAINERS_AROUND_CALL_FIELD > spec().max_depth {
                return Err("巢狀超過上限");
            }
            if node.scanned.object {
                out.push(b'{');
                for (at, (key, member)) in properties(&node).into_iter().enumerate() {
                    if at > 0 {
                        out.push(b',');
                    }
                    quote(out, &key);
                    out.push(b':');
                    stringify_writable(out, member)?;
                }
                out.push(b'}');
            } else {
                out.push(b'[');
                for (at, item) in node.items().enumerate() {
                    if at > 0 {
                        out.push(b',');
                    }
                    stringify_writable(out, item)?;
                }
                out.push(b']');
            }
        }
    }
    Ok(())
}

/// JS 物件的屬性順序：重複鍵留第一次的位置、最後一次的值；陣列索引形狀的鍵照數值排在最前面。
fn properties<'n>(node: &'n Node<'_>) -> Vec<(Vec<u8>, Js<'n>)> {
    let mut seen = HashMap::new();
    let mut out: Vec<(Vec<u8>, Js<'n>)> = Vec::new();
    for (key, val) in &node.scanned.members {
        let key = joined_pairs(key);
        let value = Js { src: node.src, val };
        match seen.get(&key) {
            Some(&at) => {
                let slot: &mut (Vec<u8>, Js<'n>) = &mut out[at];
                slot.1 = value;
            }
            None => {
                seen.insert(key.clone(), out.len());
                out.push((key, value));
            }
        }
    }
    out.sort_by_key(|(key, _)| array_index(key).map_or(u64::from(u32::MAX), u64::from));
    out
}

fn array_index(key: &[u8]) -> Option<u32> {
    let canonical = key == b"0" || key.first().is_some_and(|&first| first != b'0');
    if !canonical || !key.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(key)
        .ok()?
        .parse()
        .ok()
        .filter(|&index| index != u32::MAX)
}

/// 同 JS 的 `Number::toString`。
fn number(out: &mut Vec<u8>, value: f64) -> Result<(), &'static str> {
    if !value.is_finite() {
        return Err("數字超出範圍");
    }
    if value == 0.0 {
        out.push(b'0');
        return Ok(());
    }
    if value < 0.0 {
        out.push(b'-');
    }
    let size = value.abs();
    let shortest = format!("{size:e}");
    let length = shortest
        .split('e')
        .next()
        .unwrap_or_default()
        .replace('.', "")
        .len();
    // 兩個最短寫法離真值一樣近時 JS 取末位偶數，`{:e}` 不一定；定長格式化是取偶數的。
    let nearest = format!("{size:.*e}", length.saturating_sub(1));
    let scientific = if nearest.parse() == Ok(size) {
        nearest
    } else {
        shortest
    };
    let (mantissa, exponent) = scientific.split_once('e').ok_or("不是數字")?;
    let digits = mantissa.replace('.', "");
    let count = digits.len() as i32;
    let point = exponent.parse::<i32>().map_err(|_| "不是數字")? + 1;
    let text = if count <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - count) as usize))
    } else if 0 < point && point <= 21 {
        let (whole, rest) = digits.split_at(point as usize);
        format!("{whole}.{rest}")
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        format!("{mantissa}e{:+}", point - 1)
    };
    out.extend_from_slice(text.as_bytes());
    Ok(())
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

fn json(out: &mut Vec<u8>, value: &Ident) -> Result<(), &'static str> {
    match value {
        Ident::Null => out.extend_from_slice(b"null"),
        Ident::Bool(true) => out.extend_from_slice(b"true"),
        Ident::Bool(false) => out.extend_from_slice(b"false"),
        Ident::Num(value) => number(out, *value)?,
        Ident::Text(text) => quote(out, text),
        Ident::Object { json, .. } => out.extend_from_slice(json.as_ref().map_err(|why| *why)?),
    }
    Ok(())
}

struct Call {
    id: Ident,
    name: Option<Ident>,
    started: bool,
}

/// `calls` 照 JS `Map` 的順序：重設留在原位，刪掉再加排到最後。
#[derive(Default)]
struct OpenTurn {
    open: bool,
    calls: Vec<Call>,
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
            None => self.calls.push(Call {
                id,
                name,
                started: false,
            }),
        }
    }

    fn settle(&mut self, id: &Ident) {
        self.calls.retain(|call| call.id != *id);
    }

    fn take(&mut self, seq: u64, line: &Node<'_>) -> Result<(), &'static str> {
        let kind = line.get("type").and_then(Js::text).unwrap_or_default();
        let data = || line.get("data").and_then(Js::node).ok_or("data 不是物件");
        match &kind[..] {
            b"turn/start" => self.reset(true),
            b"turn/end" | b"turn/failed" => self.reset(false),
            b"model/start" => {
                self.calls.clear();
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
                for (id, name) in requested_calls(&message.ok_or("沒有 message")?, seq)? {
                    self.request(id, name);
                }
            }
            b"tool/call" if self.open => {
                let data = data()?;
                let id = ident(data.get("callId"), seq).ok_or("tool/call 沒有 callId")?;
                if !self.calls.iter().any(|call| call.id == id) {
                    self.request(id.clone(), ident(data.get("name"), seq));
                }
                for call in self.calls.iter_mut().filter(|call| call.id == id) {
                    call.started = true;
                }
            }
            b"tool/result" if self.open => {
                if let Some(id) = ident(data()?.get("callId"), seq) {
                    self.settle(&id);
                }
            }
            _ => {}
        }
        Ok(())
    }
}

type Requested = Vec<(Ident, Option<Ident>)>;
type Unfiltered = Vec<(Option<Ident>, Option<Ident>)>;

/// 照 `nexus-message.ts` 的 `constructedAi`（`AIMessage` 建構子補過的工具呼叫），再去掉沒有 id 的。
fn requested_calls(message: &Node<'_>, seq: u64) -> Result<Requested, &'static str> {
    if message.get("type").and_then(Js::text).as_deref() != Some(b"ai") {
        return Ok(Vec::new());
    }
    let data = message
        .get("data")
        .and_then(Js::node)
        .ok_or("message 沒有 data")?;
    let kwargs = data.get("additional_kwargs").and_then(Js::node);
    let raw = kwargs.as_ref().and_then(|kwargs| kwargs.get("tool_calls"));
    let mut calls = Unfiltered::new();
    match (raw, data.get("tool_calls")) {
        (Some(raw), None) => {
            if let Some(entries) = raw.array() {
                calls = raw_calls(&entries, seq)?;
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
                    calls.push((ident(field("id"), seq), ident(field("name"), seq)));
                }
            }
        }
        (None, None) => {}
    }
    add_block_calls(&data, &mut calls, seq)?;
    Ok(calls
        .into_iter()
        .filter_map(|(id, name)| Some((id?, name)))
        .collect())
}

/// 舊格式的 `additional_kwargs.tool_calls`：參數是合法 JSON 的才算。有一格是 `null` 就整批當沒有（TS 那邊整段拋、被接住）。
fn raw_calls(entries: &Node<'_>, seq: u64) -> Result<Unfiltered, &'static str> {
    let mut calls = Unfiltered::new();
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
            Some(Val::Null | Val::Bool(_)) => true,
            Some(Val::Num(value)) => value.is_finite(),
            Some(Val::Container(_)) => return Err("function.arguments 不是字串"),
            None => false,
        };
        if !parses {
            continue;
        }
        let name = match function.get("name").filter(|name| name.truthy()) {
            None => Some(Ident::Text(Vec::new())),
            named => ident(named, seq),
        };
        calls.push((ident(entry.get("id"), seq), name));
    }
    Ok(calls)
}

fn add_block_calls(data: &Node<'_>, calls: &mut Unfiltered, seq: u64) -> Result<(), &'static str> {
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
        let call = (ident(block.get("id"), seq), ident(block.get("name"), seq));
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
        // TS 讀方先解碼成字串再解析，非法 UTF-8 變成 U+FFFD。
        let line = String::from_utf8_lossy(line);
        let line = Node::parse(line.as_bytes()).ok_or_else(|| fail("不是 JSON"))?;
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
        let result = if call.started {
            &spec().outcome_unknown
        } else {
            &spec().not_started
        };
        // TS 那邊寫入時拒收 `name: undefined`，續接整個失敗。
        let Some(name) = &call.name else {
            return Err(Unrepairable {
                seq: events - 1,
                why: "待結的呼叫沒有工具名",
            });
        };
        let data = result_data(&call.id, name, result).map_err(|why| Unrepairable {
            seq: events - 1,
            why,
        })?;
        line("tool/result", &data);
    }
    for start in &turn.model_starts {
        let data = format!("{{\"modelCall\":{start},\"outcome\":\"error\"}}");
        line("model/end", data.as_bytes());
    }
    line("turn/end", br#"{"reason":{"kind":"interrupted"}}"#);
    Ok(out)
}

fn result_data(id: &Ident, name: &Ident, result: &CloserResult) -> Result<Vec<u8>, &'static str> {
    // `Map` 的鍵把 -0 存成 0，工具名照原值、TS 寫入時拒收。
    if matches!(name, Ident::Num(value) if *value == 0.0 && value.is_sign_negative()) {
        return Err("-0 寫不出");
    }
    let mut out = b"{\"callId\":".to_vec();
    json(&mut out, id)?;
    out.extend_from_slice(b",\"isError\":true,\"error\":{\"name\":");
    quote(&mut out, result.name.as_bytes());
    out.extend_from_slice(b",\"code\":");
    quote(&mut out, result.code.as_bytes());
    out.extend_from_slice(b"},\"message\":{\"type\":\"tool\",\"data\":{\"content\":");
    quote(&mut out, result.text.as_bytes());
    out.extend_from_slice(b",\"tool_call_id\":");
    json(&mut out, id)?;
    out.extend_from_slice(b",\"name\":");
    json(&mut out, name)?;
    out.extend_from_slice(
        b",\"status\":\"error\",\"additional_kwargs\":{},\"response_metadata\":{}}}}",
    );
    Ok(out)
}
