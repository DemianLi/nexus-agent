//! 宿主送回對話行程的文字裡，已解析的憑證值要遮掉。規則與樣本見 `docs/internals/credentials-file.md`〈MCP 憑證值的遮蔽〉。
//!
//! 入口只有 [`Redactor::new`]：呼叫端把「這一份連線手上所有已解析的值」交進來，之後送出的每一段文字都過它。
//! 值的來源（header 的值、網址的 query、代理的帳密）由呼叫端決定，這裡不分來源。
//!
//! 遮的方式：每個值連同它的幾種編碼形式（[`patterns`]），在原文上找出所有命中的區間，合併重疊與相鄰的，一次換成 `[redacted]`。
//! 不是逐值各換一次，所以兩個重疊的值不會漏，占位字串也不會被後面的值打中。

pub const PLACEHOLDER: &str = "[redacted]";

/// 憑證值修剪後至少要有幾個 code point。更短的憑證值在值檢查拒絕，所以不到這個長度的只可能是設定裡的字面值（見 [`Redactor`] 的 `errors_only`）。
pub const MIN_VALUE_CODE_POINTS: usize = 8;

/// 一組要遮的值，與它們所有編碼形式的比對樣式。
#[derive(Clone, Default)]
pub struct Redactor {
    /// 修剪後夠長的值的各形式：任何送出的文字都遮。
    everywhere: Vec<Pattern>,
    /// 不到 [`MIN_VALUE_CODE_POINTS`] 的值的各形式：只遮錯誤與診斷。
    ///
    /// 憑證 header 的值短於門檻會在值檢查被拒，但 prefix 為空的 `Authorization: "Bearer ab"` 過得了檢查，scheme 後面的 `ab` 會落在這一級；
    /// 另外就是設定裡寫死的字面值（網址 query 的片段）。
    /// 它們出現在 server 的成功結果裡是正常的內容（`limit=10` 的 `10`），遮了會把答案改壞；出現在連線錯誤裡則是 reqwest 印出來的網址，要遮。
    errors_only: Vec<Pattern>,
}

/// `Debug` 不印比對樣式：那就是秘密。
impl std::fmt::Debug for Redactor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Redactor")
            .field("everywhere", &self.everywhere.len())
            .field("errors_only", &self.errors_only.len())
            .finish()
    }
}

impl Redactor {
    /// 收一組值。空字串丟掉；重複的併成一個。值不修剪：要修剪的由呼叫端先做（值檢查回的就是修過的）。
    pub fn new<I: IntoIterator<Item = String>>(values: I) -> Self {
        let mut everywhere = Vec::new();
        let mut errors_only = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for value in values {
            if value.is_empty() || !seen.insert(value.clone()) {
                continue;
            }
            let target = if value.chars().count() >= MIN_VALUE_CODE_POINTS {
                &mut everywhere
            } else {
                &mut errors_only
            };
            for pattern in patterns(&value) {
                if !target.contains(&pattern) {
                    target.push(pattern);
                }
            }
        }
        Redactor {
            everywhere,
            errors_only,
        }
    }

    /// 錯誤與診斷的文字：所有值都遮。文字裡已經有的 [`PLACEHOLDER`]（[`Redactor::seal_cut`] 放的）算遮過的一段，
    /// 短的值打不進它裡面。
    pub fn scrub_text(&self, text: &str) -> String {
        let mut spans = hits(text, self.all());
        spans.extend(
            text.match_indices(PLACEHOLDER)
                .map(|(at, found)| (at, at + found.len())),
        );
        replace_spans(text, spans)
    }

    /// 上游先截短、宿主才拿到的錯誤文字（`text` 的結尾就是切口）：從切口上那個值的開頭起換成 [`PLACEHOLDER`]。
    /// 只處理切口；其餘完整的值原樣留著，由之後的 [`Redactor::scrub_text`] 遮。
    /// 要在別的字接到後面之前呼叫，接了就找不到切口。
    pub fn seal_cut(&self, text: &str) -> String {
        let Some(partial) = self.all().filter_map(|p| p.cut_start(text)).min() else {
            return text.to_string();
        };
        // 切口上的半個值可能疊在一個完整的值上（值的結尾又是自己的開頭）：連那個完整的一起換，不然它剩下的部分就比對不到了。
        let mut spans = hits(text, self.all());
        spans.push((partial, text.len()));
        let start = merged(spans).last().map_or(text.len(), |&(start, _)| start);
        format!("{}{PLACEHOLDER}", &text[..start])
    }

    fn all(&self) -> impl Iterator<Item = &Pattern> {
        self.everywhere.iter().chain(&self.errors_only)
    }

    /// 成功結果裡的一段文字：夠長的值遮。
    pub fn redact_text(&self, text: &str) -> String {
        replace_spans(text, hits(text, &self.everywhere))
    }

    /// 成功結果與 resources 的 JSON 值，原地遮：每個字串的內容都遮。
    ///
    /// 不動的有兩種，都是 server 之後要原樣收回去的識別，遮了就叫不動、讀不到：
    /// 物件的鍵（工具 schema 的參數名、結果的欄位名），與值是字串的 `uri`、`uriTemplate`（resources 與 resource_link）。
    /// 遮的是字串內容、不是序列化後的文字，所以換掉的區間不會跨過 JSON 的引號而把結果弄成不合法的 JSON。
    pub fn redact_json(&self, value: &mut serde_json::Value) {
        self.walk(value, &IDENTIFIER_KEYS);
    }

    /// 工具清單（`tools/list` 列出的陣列）：同 [`Redactor::redact_json`]，另外每個工具自己的 `name` 不動（`tools/call` 要用它）。
    pub fn redact_tool_list(&self, tools: &mut serde_json::Value) {
        let Some(list) = tools.as_array_mut() else {
            return self.redact_json(tools);
        };
        for tool in list {
            match tool.as_object_mut() {
                Some(fields) => {
                    for (key, field) in fields.iter_mut() {
                        if key != "name" || !field.is_string() {
                            self.walk(field, &IDENTIFIER_KEYS);
                        }
                    }
                }
                None => self.walk(tool, &IDENTIFIER_KEYS),
            }
        }
    }

    fn walk(&self, value: &mut serde_json::Value, keep: &[&str]) {
        use serde_json::Value as J;
        if self.everywhere.is_empty() {
            return;
        }
        match value {
            J::String(s) => {
                let redacted = self.redact_text(s);
                if redacted != *s {
                    *s = redacted;
                }
            }
            J::Array(items) => items.iter_mut().for_each(|v| self.walk(v, keep)),
            J::Object(map) => {
                for (key, field) in map.iter_mut() {
                    if !(field.is_string() && keep.contains(&key.as_str())) {
                        self.walk(field, keep);
                    }
                }
            }
            _ => {}
        }
    }
}

/// 值是字串時不遮的欄位名：server 之後要原樣收回去的識別。
const IDENTIFIER_KEYS: [&str; 2] = ["uri", "uriTemplate"];

/// 給只有一組字串、要遮錯誤文字的呼叫端：每個值都遮，同 [`Redactor::scrub_text`]。
pub fn scrub(text: &str, secrets: &[String]) -> String {
    Redactor::new(secrets.iter().cloned()).scrub_text(text)
}

/// 一個值的一種編碼形式，JSON 跳脫任意層都算同一種。
///
/// JSON 每跳脫一層，只有 `"`、`\`、`/`、控制字元與 `\u` 前面的反斜線變多，其餘的字不變。
/// 所以值在這些地方切開成 `pieces`，比對時片段要逐字相同，片段之間的反斜線只看個數，不列每一層的樣子。
#[derive(Clone, PartialEq, Eq)]
struct Pattern {
    /// 反斜線在這種形式裡的寫法：`\`；整段再百分號編碼的是 `%5C` 或 `%5c`。
    escape: &'static str,
    /// 至少一段；每一段都不是空的，裡面沒有 `escape`。
    pieces: Vec<Piece>,
    /// 值的結尾有幾個反斜線。
    tail: usize,
    /// 先找這一段（最長的），找到了才往兩側對。
    anchor: usize,
}

#[derive(Clone, PartialEq, Eq)]
struct Piece {
    /// 前面至少要有幾個反斜線；`None` 是值的開頭而且不會被跳脫，前面有什麼都不管。
    min_escapes: Option<usize>,
    text: String,
}

/// 控制字元與非 ASCII 字元怎麼寫。
#[derive(Clone, Copy)]
enum Spelling {
    /// 兩種都照原樣。
    Raw,
    /// 照 JSON：控制字元跳脫；`ascii` 為真時非 ASCII 字元也寫成 `\uXXXX`（補充平面用代理對），`upper` 是十六進位的大小寫。
    Json { ascii: bool, upper: bool },
}

impl Spelling {
    const ALL: [Spelling; 5] = [
        Spelling::Raw,
        Spelling::json(false, false),
        Spelling::json(false, true),
        Spelling::json(true, false),
        Spelling::json(true, true),
    ];

    const fn json(ascii: bool, upper: bool) -> Spelling {
        Spelling::Json { ascii, upper }
    }

    /// `c` 跳脫之後，每個反斜線後面的字；照原樣寫的是空的。
    fn codes(self, c: char) -> Vec<String> {
        let Spelling::Json { ascii, upper } = self else {
            return Vec::new();
        };
        match c {
            '\n' => vec!["n".into()],
            '\r' => vec!["r".into()],
            '\t' => vec!["t".into()],
            '\u{08}' => vec!["b".into()],
            '\u{0C}' => vec!["f".into()],
            c if (c as u32) < 0x20 || (ascii && !c.is_ascii()) => c
                .encode_utf16(&mut [0; 2])
                .iter()
                .map(|unit| {
                    if upper {
                        format!("u{unit:04X}")
                    } else {
                        format!("u{unit:04x}")
                    }
                })
                .collect(),
            _ => Vec::new(),
        }
    }
}

impl Pattern {
    fn literal(text: String) -> Pattern {
        Pattern {
            escape: "\\",
            pieces: vec![Piece {
                min_escapes: None,
                text,
            }],
            tail: 0,
            anchor: 0,
        }
    }

    /// 值照 `spelling` 寫、跳脫零層到任意層的樣子。`encode` 編片段的每個字元，`escape` 是反斜線編過的樣子。
    fn new(
        value: &str,
        spelling: Spelling,
        escape: &'static str,
        encode: impl Fn(&str) -> String,
    ) -> Pattern {
        let mut pieces: Vec<Piece> = Vec::new();
        let mut escapes = 0;
        for c in value.chars() {
            if c == '\\' {
                escapes += 1;
                continue;
            }
            let codes = spelling.codes(c);
            if !codes.is_empty() {
                for (i, text) in codes.into_iter().enumerate() {
                    let before = if i == 0 { escapes } else { 0 };
                    pieces.push(Piece {
                        min_escapes: Some(before + 1),
                        text,
                    });
                }
            } else {
                let text = encode(c.encode_utf8(&mut [0; 4]));
                match pieces.last_mut() {
                    Some(last) if escapes == 0 && !matches!(c, '"' | '/') => last.text += &text,
                    None if escapes == 0 && !matches!(c, '"' | '/') => pieces.push(Piece {
                        min_escapes: None,
                        text,
                    }),
                    _ => pieces.push(Piece {
                        min_escapes: Some(escapes),
                        text,
                    }),
                }
            }
            escapes = 0;
        }
        match pieces.as_slice() {
            // 值只有反斜線：跳脫過的樣子就是好幾個原值接在一起，逐字找就夠。
            [] => return Pattern::literal(escape.repeat(escapes)),
            [only] if only.min_escapes.is_none() && escapes == 0 => {
                return Pattern::literal(only.text.clone())
            }
            _ => {}
        }
        let anchor = (0..pieces.len())
            .max_by_key(|&i| pieces[i].text.len())
            .unwrap_or(0);
        Pattern {
            escape,
            pieces,
            tail: escapes,
            anchor,
        }
    }

    /// `text` 裡從 `at` 起連著幾個反斜線。
    fn escapes_from(&self, text: &str, at: usize) -> usize {
        text.as_bytes()[at..]
            .chunks_exact(self.escape.len())
            .take_while(|chunk| *chunk == self.escape.as_bytes())
            .count()
    }

    /// `text` 裡到 `end` 為止連著幾個反斜線。
    fn escapes_until(&self, text: &str, end: usize) -> usize {
        text.as_bytes()[..end]
            .rchunks_exact(self.escape.len())
            .take_while(|chunk| *chunk == self.escape.as_bytes())
            .count()
    }

    /// 第 `index` 段從 `at` 開始，往左對完它前面的所有片段，回整個值的起點。值開頭的反斜線全算它的。
    fn start_of(&self, text: &str, index: usize, mut at: usize) -> Option<usize> {
        for i in (0..=index).rev() {
            let Some(min) = self.pieces[i].min_escapes else {
                return Some(at);
            };
            if i > 0 {
                at = self.piece_before(text, i - 1, at, min)?;
                continue;
            }
            let count = self.escapes_until(text, at);
            if count < min {
                return None;
            }
            at -= count * self.escape.len();
        }
        Some(at)
    }

    /// `text` 裡到 `end` 為止是第 `index` 段加上至少 `min` 個反斜線時，回那一段的起點。
    fn piece_before(&self, text: &str, index: usize, end: usize, min: usize) -> Option<usize> {
        let count = self.escapes_until(text, end);
        // 少算一個再試：值的第一個字是 `C`、前面碰巧是 `%5` 時，會把它當成反斜線的尾巴。
        [Some(count), count.checked_sub(1)]
            .into_iter()
            .flatten()
            .filter(|count| *count >= min)
            .find_map(|count| {
                text.as_bytes()[..end - count * self.escape.len()]
                    .strip_suffix(self.pieces[index].text.as_bytes())
            })
            .map(<[u8]>::len)
    }

    /// 第 `index` 段在 `at` 結束，往右對完它後面的所有片段，回整個值的終點。
    fn end_of(&self, text: &str, index: usize, mut at: usize) -> Option<usize> {
        for piece in &self.pieces[index + 1..] {
            let count = self.escapes_from(text, at);
            if count < piece.min_escapes.unwrap_or(0) {
                return None;
            }
            at += count * self.escape.len();
            if !text.as_bytes()[at..].starts_with(piece.text.as_bytes()) {
                return None;
            }
            at += piece.text.len();
        }
        if self.tail == 0 {
            return Some(at);
        }
        // 值的結尾是反斜線：每跳脫一層個數加倍。多出來、湊不滿一層的，是後面那個字自己的跳脫。
        let count = self.escapes_from(text, at);
        let mut taken = self.tail;
        if count < taken {
            return None;
        }
        while taken <= count / 2 {
            taken *= 2;
        }
        Some(at + taken * self.escape.len())
    }

    /// 這種形式在 `text` 裡的每一個命中（自己重疊的也找）。
    fn hits(&self, text: &str, spans: &mut Vec<(usize, usize)>) {
        let escaped = self.tail > 0 || self.pieces.iter().any(|p| p.min_escapes > Some(0));
        if escaped && !text.contains(self.escape) {
            return;
        }
        let anchor = &self.pieces[self.anchor].text;
        let mut from = 0;
        while let Some(found) = text[from..].find(anchor.as_str()) {
            let at = from + found;
            if let (Some(start), Some(end)) = (
                self.start_of(text, self.anchor, at),
                self.end_of(text, self.anchor, at + anchor.len()),
            ) {
                spans.push((start, end));
            }
            // 從命中處的下一個字元再找：`aa` 在 `aaa` 裡有兩處。
            from = at + text[at..].chars().next().map_or(1, char::len_utf8);
        }
    }

    /// `text` 的結尾若是這種形式的前一段（不是整個），回最長的那一段從哪裡開始。
    fn cut_start(&self, text: &str) -> Option<usize> {
        let bytes = text.as_bytes();
        let mut best: Option<usize> = None;
        let mut keep = |start: Option<usize>| {
            if let Some(start) = start {
                best = Some(best.map_or(start, |best| best.min(start)));
            }
        };
        // 切在片段裡面。
        for (i, piece) in self.pieces.iter().enumerate() {
            let whole = i + 1 == self.pieces.len() && self.tail == 0;
            for seen in 1..piece.text.len() + usize::from(!whole) {
                if bytes.ends_with(&piece.text.as_bytes()[..seen]) {
                    keep(self.start_of(text, i, text.len() - seen));
                }
            }
        }
        // 切在反斜線之間，或切在一個反斜線的編碼裡面（`%`、`%5`）。
        for seen in 0..self.escape.len() {
            if !bytes.ends_with(&self.escape.as_bytes()[..seen]) {
                continue;
            }
            let end = text.len() - seen;
            let at = end - self.escapes_until(text, end) * self.escape.len();
            if at == text.len() {
                continue;
            }
            if self.pieces[0].min_escapes.is_some() {
                keep(Some(at));
            }
            for i in 0..self.pieces.len() - usize::from(self.tail == 0) {
                if let Some(at) = self.piece_before(text, i, end, 0) {
                    keep(self.start_of(text, i, at));
                }
            }
        }
        best
    }
}

/// 一個值的所有比對樣式。收的形式：
///
/// - 原值，與它的 UTF-8 位元組被當成 Latin-1 解讀後的樣子；
/// - 上面兩種在 JSON 字串裡跳脫任意層的樣子（含把 `/` 寫成 `\/` 的）；
/// - 以上每一種整段再 `encodeURIComponent` 或 form 編碼（空白寫成 `+`）。
///
/// 百分號與 `\u` 的十六進位只收全大寫與全小寫，不收同一段裡大小寫混用的；兩者的大小寫各自算。
fn patterns(value: &str) -> Vec<Pattern> {
    let latin1: String = value.bytes().map(char::from).collect();
    let mut out: Vec<Pattern> = Vec::new();
    let mut add = |pattern: Pattern| {
        if !out.contains(&pattern) {
            out.push(pattern);
        }
    };
    for shown in [value, &latin1] {
        for spelling in Spelling::ALL {
            add(Pattern::new(shown, spelling, "\\", str::to_string));
            for (upper, escape) in [(true, "%5C"), (false, "%5c")] {
                for form in [false, true] {
                    let encode = |text: &str| percent(text, upper, form);
                    add(Pattern::new(shown, spelling, escape, encode));
                }
            }
        }
    }
    out
}

/// `encodeURIComponent`（`form` 為假）或 `application/x-www-form-urlencoded`（`form` 為真）。
fn percent(value: &str, upper: bool, form: bool) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || if form {
                matches!(byte, b'*' | b'-' | b'.' | b'_')
            } else {
                matches!(
                    byte,
                    b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
                )
            };
        if keep {
            out.push(byte as char);
        } else if form && byte == b' ' {
            out.push('+');
        } else if upper {
            out.push_str(&format!("%{byte:02X}"));
        } else {
            out.push_str(&format!("%{byte:02x}"));
        }
    }
    out
}

/// 所有樣式在 `text` 裡的命中區間。
fn hits<'a>(text: &str, patterns: impl IntoIterator<Item = &'a Pattern>) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    for pattern in patterns {
        pattern.hits(text, &mut spans);
    }
    spans
}

/// 合併重疊與相鄰的區間，依起點排好。
pub(super) fn merged(mut spans: Vec<(usize, usize)>) -> Vec<(usize, usize)> {
    spans.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(spans.len());
    for (start, end) in spans {
        match merged.last_mut() {
            Some(last) if start <= last.1 => last.1 = last.1.max(end),
            _ => merged.push((start, end)),
        }
    }
    merged
}

/// 區間合併之後，每一段換成 [`PLACEHOLDER`]。
fn replace_spans(text: &str, spans: Vec<(usize, usize)>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for (start, end) in merged(spans) {
        out.push_str(&text[at..start]);
        out.push_str(PLACEHOLDER);
        at = end;
    }
    out.push_str(&text[at..]);
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Use {
    Env,
    Header,
}

/// 值為什麼被拒。訊息只講憑證名、來源層與規則，不含值的任何片段。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    /// 修剪後是空的。
    Empty,
    /// 修剪後少於 [`MIN_VALUE_CODE_POINTS`] 個 code point。
    TooShort(Use),
    /// `env` 的值含 NUL。
    Nul,
    /// `header` 的值含放不下的字元。
    HeaderChars,
}

impl Rejection {
    /// 樣本檔 `mcpValue[].reason` 用的名字。
    pub fn code(self) -> &'static str {
        match self {
            Rejection::Empty => "empty",
            Rejection::TooShort(_) => "too-short",
            Rejection::Nul => "nul",
            Rejection::HeaderChars => "header-chars",
        }
    }

    /// 拒收的訊息，`from` 是「名字（來自哪一層）」。同 TS 的 `assertUsableMcpCredential`。
    pub fn message(self, from: &str) -> String {
        match self {
            Rejection::Empty => {
                format!("{from}是空白的。請把它改成憑證本身，或把那一行拿掉。")
            }
            Rejection::TooShort(using) => format!(
                "{from}修掉頭尾空白之後不到 {MIN_VALUE_CODE_POINTS} 個字元。太短的值在回應裡偶然撞上的機率高，遮蔽會把正常內容一起遮掉；請換成較長的憑證{}。",
                match using {
                    Use::Env => "，或把它改寫成字面值",
                    // 授權 header 寫成字串，出貨預設不收。
                    Use::Header => "",
                }
            ),
            Rejection::Nul => format!("{from}含有 NUL 字元，放不進環境變數。"),
            Rejection::HeaderChars => format!(
                "{from}含有 HTTP header 放不下的字元（換行、NUL 等控制字元，或 U+00FF 之後的字元）。"
            ),
        }
    }
}

/// 跟 JS 的 `String.prototype.trim` 一樣的空白：Rust 的 `char::is_whitespace` 多收 U+0085、少收 U+FEFF。
fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}'
}

/// 收下一個要交給 MCP server 的憑證值，或拒收。回修掉頭尾空白的值。同 TS 的 `assertUsableMcpCredential`，兩邊用同一份樣本（`mcpValue`）。
pub fn check_value(value: &str, using: Use) -> Result<String, Rejection> {
    let value = value.trim_matches(is_js_space);
    if value.is_empty() {
        return Err(Rejection::Empty);
    }
    match using {
        Use::Env if value.contains('\0') => return Err(Rejection::Nul),
        Use::Header
            if !value
                .chars()
                .all(|c| matches!(c, '\t' | '\u{20}'..='\u{7E}' | '\u{80}'..='\u{FF}')) =>
        {
            return Err(Rejection::HeaderChars);
        }
        _ => {}
    }
    if value.chars().count() < MIN_VALUE_CODE_POINTS {
        return Err(Rejection::TooShort(using));
    }
    Ok(value.to_string())
}
