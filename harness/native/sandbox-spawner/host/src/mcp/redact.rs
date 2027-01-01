//! 宿主送回對話行程的文字裡，已解析的憑證值要遮掉。規則與樣本見 `docs/internals/credentials-file.md`〈MCP 憑證值的遮蔽〉。
//!
//! 入口只有 [`Redactor::new`]：呼叫端把「這一份連線手上所有已解析的值」交進來，之後送出的每一段文字都過它。
//! 值的來源（header 的值、網址的 query、代理的帳密）由呼叫端決定，這裡不分來源。
//!
//! 遮的方式：每個值連同它的各種寫法（[`Pattern`]），在原文上找出所有命中的區間，合併重疊與相鄰的，一次換成 `[redacted]`。
//! 不是逐值各換一次，所以兩個重疊的值不會漏，占位字串也不會被後面的值打中。

pub const PLACEHOLDER: &str = "[redacted]";

/// 憑證值修剪後至少要有幾個 code point。更短的憑證值在值檢查拒絕，所以不到這個長度的只可能是設定裡的字面值（見 [`Redactor`] 的 `errors_only`）。
pub const MIN_VALUE_CODE_POINTS: usize = 8;

/// 一組要遮的值，各一個比對樣式。
#[derive(Clone, Default)]
pub struct Redactor {
    /// 修剪後夠長的值：任何送出的文字都遮。
    everywhere: Vec<Pattern>,
    /// 不到 [`MIN_VALUE_CODE_POINTS`] 的值：只遮錯誤與診斷。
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
            target.extend(patterns(&value));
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

/// 一個值的比對樣式：把值逐字拆開，每個字各有幾種寫法（[`Glyph`]），文字要把每個字依序寫出來才算命中。
///
/// 一種編碼器對整個值只用一種寫法。每個字各自對，所以不必一種編碼器列一張表；前後用不同寫法拼起來的多半也對得上，但不保證。
/// JSON 每跳脫一層只會讓反斜線變多，反斜線因此只看個數。
#[derive(Clone)]
struct Pattern {
    letters: Vec<Letter>,
    /// 值的結尾的反斜線，在它們之後沒有別的字。
    tail: Own,
    /// `tail` 裡，最後一個讀成反斜線的 `%5C` 之後還有幾個反斜線。
    tail_rest: usize,
    /// 先找這一段，找到了才往兩側對。文字裡沒有 `%` 時用 `plain`（任何寫法都不變的 ASCII），有的時候用 `alnum`（只有英數字）。
    plain: Option<Anchor>,
    alnum: Option<Anchor>,
    /// 沒有那一段可找時，從值的第一個字的每一種寫法找起。
    starts: Vec<Start>,
}

/// 第一個字的一種寫法的開頭。
#[derive(Clone, PartialEq, Eq)]
struct Start {
    text: String,
    /// 值前面的反斜線也要算進來時，這一串到 `text` 的第幾個位元組為止；不用算是 `None`。
    escapes: Option<usize>,
    /// `text` 是一個反斜線：一串裡的每一個都找得到，只從第一個算起。
    head: bool,
}

#[derive(Clone)]
struct Anchor {
    /// 從第幾個字到第幾個字（不含）。
    letters: std::ops::Range<usize>,
    text: String,
}

/// 值裡的一個字（反斜線不算字，併進後面那個字的 `escapes`）。
#[derive(Clone)]
struct Letter {
    /// 值在這個字前面的反斜線。
    own: Own,
    /// 這個字本身，與它的 UTF-8 位元組被解讀錯一次、兩次的樣子。
    shown: Vec<Vec<Glyph>>,
    /// 照原樣寫的對上了，就不會是別的寫法：沒有反斜線要數，也沒有別的寫法用同一個字元開頭。
    sole: bool,
}

/// 值在一個字前面的反斜線。
#[derive(Clone, Copy, Default)]
struct Own {
    /// 有幾個。讀成反斜線的 `%5C` 也算。
    escapes: usize,
    /// 其中讀成反斜線的 `%5C` 有幾個：文字裡至少要有這麼多個 `%5C`。
    literal: usize,
    /// 後面的字是 `"` 或 `/`：JSON 會跳脫，所以反斜線可以更多。
    quoted: bool,
}

impl Own {
    /// 這個字前面不可以有別的反斜線。
    fn none(self) -> bool {
        self.escapes == 0 && !self.quoted
    }

    /// 從 `at` 到 `end` 的這一串，夠不夠這麼多個反斜線，外加 `extra` 個。
    fn fits(self, text: &[u8], mut at: usize, end: usize, extra: usize) -> bool {
        let mut escapes = self.escapes + extra;
        let mut literal = self.literal;
        while at < end && (escapes > 0 || literal > 0) {
            let width = escape_at_start(&text[at..]);
            escapes = escapes.saturating_sub(1);
            literal = literal.saturating_sub(usize::from(width == 3));
            at += width;
        }
        escapes == 0 && literal == 0
    }
}

/// 一個字元的幾種寫法：照原樣、百分號編碼、JSON 的跳脫。空白另收 `+`。
#[derive(Clone, PartialEq, Eq)]
struct Glyph {
    raw: String,
    /// UTF-8 位元組的 `%XX`；英數字不會被編，是空的。
    percent: String,
    /// JSON 跳脫之後每個反斜線後面的字（補充平面用代理對，有兩個）；JSON 照原樣寫的是空的。
    codes: Vec<String>,
    /// 只收 `percent`：這個 `%` 是值裡照原樣的 `%5C` 的開頭，照原樣寫的由另一個樣式認（見 [`patterns`]）。
    encoded_only: bool,
}

/// 從某個位置起對完幾個字之後，走到哪裡。
#[derive(Default)]
struct Reach {
    /// 可能停在哪裡。幾乎都只有一處，所以第一處不另外配置記憶體。
    first: Option<usize>,
    others: Vec<usize>,
    /// 還沒對完，文字就結束了。
    cut: bool,
}

impl Reach {
    fn from(at: usize) -> Reach {
        Reach {
            first: Some(at),
            ..Reach::default()
        }
    }

    fn ends(&self) -> impl Iterator<Item = usize> + '_ {
        self.first.into_iter().chain(self.others.iter().copied())
    }

    fn add(&mut self, end: usize) {
        if self.first.is_none() {
            self.first = Some(end);
        } else if !self.ends().any(|seen| seen == end) {
            self.others.push(end);
        }
    }

    /// 從每一個停下的位置再往前對一步。
    fn step(self, mut go: impl FnMut(usize, &mut Reach)) -> Reach {
        let mut next = Reach {
            cut: self.cut,
            ..Reach::default()
        };
        for at in self.ends() {
            go(at, &mut next);
        }
        next
    }
}

impl Glyph {
    fn new(c: char) -> Glyph {
        let raw = c.to_string();
        let percent = if c.is_ascii_alphanumeric() {
            String::new()
        } else {
            raw.bytes().map(|byte| format!("%{byte:02X}")).collect()
        };
        let codes = match c {
            '\n' => vec!["n".into()],
            '\r' => vec!["r".into()],
            '\t' => vec!["t".into()],
            '\u{08}' => vec!["b".into()],
            '\u{0C}' => vec!["f".into()],
            ' '..='~' => Vec::new(),
            _ => c
                .encode_utf16(&mut [0; 2])
                .iter()
                .map(|unit| format!("u{unit:04x}"))
                .collect(),
        };
        Glyph {
            raw,
            percent,
            codes,
            encoded_only: false,
        }
    }

    /// 不靠反斜線的寫法，各占幾個位元組。`found` 從文字的那一側取這麼多個位元組，取不到回 `None`。
    fn plain<'a>(&self, found: impl Fn(usize) -> Option<&'a [u8]>) -> impl Iterator<Item = usize> {
        let is = |want: &str| {
            !want.is_empty()
                && found(want.len()).is_some_and(|got| got.eq_ignore_ascii_case(want.as_bytes()))
        };
        let raw = !self.encoded_only && found(self.raw.len()) == Some(self.raw.as_bytes());
        let plus = self.raw == " " && found(1) == Some(b"+");
        [
            (raw || plus).then_some(self.raw.len()),
            is(&self.percent).then_some(self.percent.len()),
        ]
        .into_iter()
        .flatten()
    }

    /// `rest` 是不是這個字元不靠反斜線的寫法寫到一半。照原樣寫的不會只有一半：文字切在字元邊界上。
    fn plain_cut(&self, rest: &[u8]) -> bool {
        rest.is_empty()
            || rest.len() < self.percent.len()
                && rest.eq_ignore_ascii_case(&self.percent.as_bytes()[..rest.len()])
    }
}

/// 位元組被解讀錯幾次還認得。
const MISREADINGS: usize = 2;

/// WHATWG 的 windows-1252：跟 Latin-1 只差 0x80–0x9F。沒有對應字元的五個位元組是同碼位的控制字元。
fn windows_1252(byte: u8) -> char {
    const HIGH: [char; 32] = [
        '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8d}', 'Ž',
        '\u{8f}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9d}',
        'ž', 'Ÿ',
    ];
    match byte {
        0x80..=0x9F => HIGH[usize::from(byte - 0x80)],
        _ => char::from(byte),
    }
}

/// `got` 是不是反斜線後面的 `code`：第一個字要相同，`u` 後面的十六進位不分大小寫。
fn is_code(got: &[u8], code: &str) -> bool {
    got.first() == code.as_bytes().first() && got.eq_ignore_ascii_case(code.as_bytes())
}

/// `text` 的開頭若是一個反斜線（`\` 或 `%5C`），回它占幾個位元組，否則回 0。
fn escape_at_start(text: &[u8]) -> usize {
    match text {
        [b'\\', ..] => 1,
        [b'%', b'5', b'C' | b'c', ..] => 3,
        _ => 0,
    }
}

/// 同 [`escape_at_start`]，看 `text` 的結尾。
fn escape_at_end(text: &[u8]) -> usize {
    match text {
        [.., b'\\'] => 1,
        [.., b'%', b'5', b'C' | b'c'] => 3,
        _ => 0,
    }
}

/// 從 `at` 起連著的反斜線到哪裡為止。
///
/// 同一串可以混著 `\` 與 `%5C`：編過一次、留著沒編的字之後又被 JSON 跳脫。
fn run_end(text: &[u8], mut at: usize) -> usize {
    loop {
        match escape_at_start(&text[at..]) {
            0 => return at,
            width => at += width,
        }
    }
}

/// 到 `end` 為止連著的反斜線從哪裡起。
fn run_start(text: &[u8], mut end: usize) -> usize {
    loop {
        match escape_at_end(&text[..end]) {
            0 => return end,
            width => end -= width,
        }
    }
}

impl Letter {
    fn new(c: char, own: Own) -> Letter {
        let mut shown = vec![c.to_string()];
        for _ in 0..MISREADINGS {
            for text in shown.clone() {
                for table in [char::from, windows_1252] {
                    let misread = text.bytes().map(table).collect();
                    if !shown.contains(&misread) {
                        shown.push(misread);
                    }
                }
            }
        }
        Letter {
            own: Own {
                quoted: matches!(c, '"' | '/'),
                ..own
            },
            sole: own.escapes == 0
                && c != '%'
                && !shown[1..].iter().any(|text| text.starts_with(c)),
            shown: shown
                .iter()
                .map(|text| text.chars().map(Glyph::new).collect())
                .collect(),
        }
    }

    /// 前面沒有反斜線要數。
    fn bare(&self) -> bool {
        self.own.none() && self.shown[0][0].codes.is_empty()
    }

    /// 這個字是 `C` 或 `c` 時回它：前面的字可能湊成 `%5C`。
    fn twin(&self) -> Option<u8> {
        match self.shown[0][0].raw.as_bytes() {
            [c @ (b'C' | b'c')] => Some(*c),
            _ => None,
        }
    }

    /// 從 `at` 起往右對這個字。
    fn after(&self, text: &[u8], at: usize, out: &mut Reach) {
        let raw = self.shown[0][0].raw.as_bytes();
        if self.sole && text[at..].starts_with(raw) {
            return out.add(at + raw.len());
        }
        for shown in &self.shown {
            // 照原樣寫的先看第一個位元組，對不上就不用細看。
            if let Some(&next) = text.get(at) {
                let raw = next == shown[0].raw.as_bytes()[0];
                if !raw && !matches!(next, b'\\' | b'%' | b'+') {
                    continue;
                }
            }
            let mut reach = Reach::from(at);
            for (i, glyph) in shown.iter().enumerate() {
                let own = self.own_at(i);
                reach = reach.step(|at, next| {
                    glyph_after(glyph, text, at, own, next);
                });
            }
            out.cut |= reach.cut;
            reach.ends().for_each(|end| out.add(end));
        }
    }

    /// 到 `end` 為止往左對這個字，`out` 收每一個可能的起點。
    fn before(&self, text: &[u8], end: usize, twin: Option<u8>, out: &mut Reach) {
        for shown in &self.shown {
            let mut reach = Reach::from(end);
            for (i, glyph) in shown.iter().enumerate().rev() {
                let own = self.own_at(i);
                reach = reach.step(|end, next| {
                    glyph_before(glyph, text, end, own, twin, next);
                });
            }
            reach.ends().for_each(|start| out.add(start));
        }
    }

    /// 值自己的反斜線只算在第一個字元前面。
    fn own_at(&self, glyph: usize) -> Own {
        if glyph == 0 {
            self.own
        } else {
            Own::default()
        }
    }
}

/// 從 `at` 起往右對一個字元，值在它前面有 `own` 這些反斜線。
fn glyph_after(glyph: &Glyph, text: &[u8], at: usize, own: Own, out: &mut Reach) {
    let plain = |at: usize, out: &mut Reach| {
        let rest = &text[at..];
        glyph.plain(|n| rest.get(..n)).for_each(|n| out.add(at + n));
        out.cut |= glyph.plain_cut(rest);
    };
    if own.escapes == 0 {
        plain(at, out);
        if !own.quoted && glyph.codes.is_empty() {
            return;
        }
    }
    let end = run_end(text, at);
    out.cut |= b"%5".starts_with(&text[end..]);
    if !own.fits(text, at, end, 0) {
        return;
    }
    if !own.none() {
        plain(end, out);
    }
    // 跳脫的字，前面要比值自己的再多一個反斜線。
    if !glyph.codes.is_empty() && own.fits(text, at, end, 1) {
        codes_after(&glyph.codes, text, end, out);
    }
    // 值的結尾是照原樣的 `%` 或 `%5`，後面的字又湊成 `%5C`：這一串裡最後一個 `%5C` 的 `%` 是值的。
    if glyph.raw == "%" && !glyph.encoded_only {
        let last = last_encoded(text, at, end);
        if last > at && own.fits(text, at, last - 3, 0) {
            out.add(last - "5C".len());
        }
    }
}

/// 從 `at` 到 `end` 的這一串裡，最後一個 `%5C` 的結尾；沒有就回 `at`。
fn last_encoded(text: &[u8], at: usize, mut end: usize) -> usize {
    while end > at && text[end - 1] == b'\\' {
        end -= 1;
    }
    end
}

/// 第一個反斜線之後的 `codes`；後面每一個前面都要再有反斜線。
fn codes_after(codes: &[String], text: &[u8], mut at: usize, out: &mut Reach) {
    for (i, code) in codes.iter().enumerate() {
        if i > 0 {
            let end = run_end(text, at);
            out.cut |= b"%5".starts_with(&text[end..]);
            if end == at {
                return;
            }
            at = end;
        }
        let rest = &text[at..];
        let seen = rest.len().min(code.len());
        if seen > 0 && !is_code(&rest[..seen], &code[..seen]) {
            return;
        }
        if seen < code.len() {
            out.cut = true;
            return;
        }
        at += seen;
    }
    out.add(at);
}

/// 到 `end` 為止往左對一個字元，值在它前面有 `own` 這些反斜線。`twin` 是值的前一個字，只有 `C` 與 `c` 才給。
fn glyph_before(
    glyph: &Glyph,
    text: &[u8],
    end: usize,
    own: Own,
    twin: Option<u8>,
    out: &mut Reach,
) {
    let before = |at: usize, extra: usize, out: &mut Reach| {
        let start = run_start(text, at);
        if !own.fits(text, start, at, extra) {
            return;
        }
        out.add(start);
        // 值的開頭是 `C` 或 `5C`，前面的字又湊成 `%5C`：最早的那一個就是值的開頭。
        let Some(twin) = twin else {
            return;
        };
        let mut first = start;
        while first < at {
            let width = escape_at_start(&text[first..]);
            first += width;
            if width == 3 && text[first - 1] == twin {
                if own.fits(text, first, at, extra) {
                    out.add(first);
                }
                return;
            }
        }
    };
    let head = &text[..end];
    for n in glyph.plain(|n| head.len().checked_sub(n).map(|at| &head[at..])) {
        if own.none() {
            out.add(end - n);
        } else {
            before(end - n, 0, out);
        }
    }
    if glyph.codes.is_empty() {
        return;
    }
    let mut at = end;
    for (i, code) in glyph.codes.iter().enumerate().rev() {
        match at.checked_sub(code.len()) {
            Some(start) if is_code(&text[start..at], code) => at = start,
            _ => return,
        }
        if i > 0 {
            let start = run_start(text, at);
            if start == at {
                return;
            }
            at = start;
        }
    }
    before(at, 1, out);
}

impl Pattern {
    /// `value` 不是空的。`literal` 為真時，值裡照原樣的 `%5C` 讀成反斜線，認它沒有被編過的樣子；為假時認它的 `%` 編過的樣子。
    fn new(value: &str, literal: bool) -> Pattern {
        let mut letters = Vec::new();
        let mut own = Own::default();
        let mut tail_rest = 0;
        let mut rest = value;
        while let Some(c) = rest.chars().next() {
            let width = escape_at_start(rest.as_bytes());
            if c == '\\' || (literal && width == 3) {
                own.escapes += 1;
                own.literal += usize::from(width == 3);
                tail_rest = if width == 3 { 0 } else { tail_rest + 1 };
                rest = &rest[width..];
                continue;
            }
            let mut letter = Letter::new(c, own);
            letter.shown[0][0].encoded_only = width == 3;
            letters.push(letter);
            own = Own::default();
            tail_rest = 0;
            rest = &rest[c.len_utf8()..];
        }
        Pattern {
            tail: own,
            tail_rest,
            plain: anchor(&letters, |c| c != ' '),
            alnum: anchor(&letters, |c| c.is_ascii_alphanumeric()).filter(|anchor| {
                // 值是 `…\%5`：一串 `%5C` 裡的每個 `5` 都要往左走完整串，改從值的開頭找。
                let before = anchor.letters.start.checked_sub(1).map(|i| &letters[i]);
                !(anchor.text == "5"
                    && before.is_some_and(|l| l.own.escapes > 0 && l.shown[0][0].raw == "%"))
            }),
            starts: starts(letters.first()),
            letters,
        }
    }

    /// 這個值在 `text` 裡的每一個命中（自己重疊的也找）。
    fn hits(&self, text: &str, encoded: bool, spans: &mut Vec<(usize, usize)>) {
        let bytes = text.as_bytes();
        let anchor = if encoded { &self.alnum } else { &self.plain };
        let Some(anchor) = anchor else {
            for start in self.starts_in(text, encoded) {
                let reach = self.after(bytes, 0, start);
                spans.extend(reach.ends().max().map(|end| (start, end)));
            }
            return;
        };
        let (first, last) = (anchor.letters.start, anchor.letters.end);
        let mut from = 0;
        while let Some(found) = text[from..].find(anchor.text.as_str()) {
            let at = from + found;
            let next = at + anchor.text.len();
            // 從命中處的下一個字元再找：`aa` 在 `aaa` 裡有兩處。這一段是 ASCII，下一個位元組就是下一個字元。
            from = at + 1;
            let mut end = self.after(bytes, last, next).ends().max();
            // 值的 `C` 落在一串 `%5C` 裡：這一串的每一個後面走的路都相同，第一個就涵蓋其餘的。
            if self.takes_escapes(last) && escape_at_end(&bytes[..next]) == 3 {
                let run = run_end(bytes, next);
                let encoded = last_encoded(bytes, next, run);
                // 最後一個後面沒有別的 `%5C`，可能直接接著照原樣的字，所以留著。
                from = from.max(encoded - anchor.text.len());
                if last == self.letters.len() && self.tail.fits(bytes, next, run, 0) {
                    end = end.max(Some(encoded));
                }
            }
            let Some(end) = end else {
                continue;
            };
            if let Some(start) = self.before(bytes, first, at) {
                spans.push((start, end));
            }
        }
    }

    /// `text` 的結尾若是這個值寫到一半，回最長的那一段從哪裡開始。每個位置都試，只給截短過的文字用。
    fn cut_start(&self, text: &str) -> Option<usize> {
        text.char_indices()
            .map(|(at, _)| at)
            .find(|&at| self.after(text.as_bytes(), 0, at).cut)
    }

    /// 值可能從 `text` 的哪裡開始。值開頭的反斜線全算它的，所以退到那一串的頭。
    fn starts_in<'a>(&'a self, text: &'a str, encoded: bool) -> impl Iterator<Item = usize> + 'a {
        let bytes = text.as_bytes();
        self.starts
            .iter()
            .filter(move |start| encoded || !start.text.starts_with('%'))
            .flat_map(|start| {
                text.match_indices(start.text.as_str())
                    .zip(std::iter::repeat(start))
            })
            .filter(|&((at, _), start)| !(start.head && inside_escapes(bytes, at)))
            .map(|((at, _), start)| start.escapes.map_or(at, |to| run_start(bytes, at + to)))
    }

    /// 第 `index` 個字前面會不會有反斜線要數；沒有那個字時看值的結尾。
    fn takes_escapes(&self, index: usize) -> bool {
        match self.letters.get(index) {
            Some(letter) => !letter.bare(),
            None => self.tail.escapes > 0,
        }
    }

    /// 前 `count` 個字在 `end` 結束時，回最早的起點。
    fn before(&self, text: &[u8], count: usize, end: usize) -> Option<usize> {
        let mut reach = Reach::from(end);
        for (i, letter) in self.letters[..count].iter().enumerate().rev() {
            let twin = i.checked_sub(1).and_then(|i| self.letters[i].twin());
            reach = reach.step(|end, next| letter.before(text, end, twin, next));
            reach.first?;
        }
        reach.ends().min()
    }

    /// 從 `at` 起對第 `first` 個字到值的結尾。
    fn after(&self, text: &[u8], first: usize, at: usize) -> Reach {
        let mut reach = Reach::from(at);
        for letter in &self.letters[first..] {
            reach = reach.step(|at, next| letter.after(text, at, next));
            if reach.first.is_none() {
                return reach;
            }
        }
        if self.tail.escapes == 0 {
            return reach;
        }
        reach.step(|at, next| {
            let end = run_end(text, at);
            next.cut |= b"%5".starts_with(&text[end..]);
            if !self.tail.fits(text, at, end, 0) {
                return;
            }
            // 從 `from` 起，值還有 `own` 個反斜線。
            let (from, own) = if self.tail.literal > 0 {
                let from = last_encoded(text, at, end);
                // `%5C` 比照原樣的多：值結尾的反斜線也編成 `%5C`，已經算進去了，後面的 `\` 是外面那層的。
                // 整個值只有反斜線，或值從這一串的中間開始時分不出來，照值有的算。
                let more = Own {
                    escapes: 0,
                    literal: self.tail.literal + 1,
                    quoted: false,
                };
                let encoded = !self.letters.is_empty()
                    && escape_at_end(&text[..at]) == 0
                    && more.fits(text, at, from, 0);
                (from, if encoded { 0 } else { self.tail_rest })
            } else if self.letters.is_empty() {
                // 整個值只有反斜線：一串裡的每一段都是它。
                (end, 0)
            } else {
                (at, self.tail.escapes)
            };
            // 只算同一種寫法：`%5C` 後面接著的 `\` 是外面那層的。
            let width = escape_at_start(&text[from..]).max(1);
            let run = text[from..end].chunks_exact(width);
            let count = run.take_while(|c| escape_at_start(c) == width).count();
            // 每跳脫一層個數加倍。多出來、湊不滿一層的，是後面那個字自己的跳脫。
            let mut taken = own;
            while taken > 0 && taken <= count / 2 {
                taken *= 2;
            }
            if taken <= count {
                next.add(from + taken * width);
            } else if self.tail.literal > 0 {
                next.add(from);
            }
        })
    }
}

/// 一個值的比對樣式。值裡有照原樣的 `%5C` 時有兩個：那一段可能沒有編過（跟反斜線同形），也可能它的 `%` 編過。
fn patterns(value: &str) -> Vec<Pattern> {
    let literal = value.to_ascii_uppercase().contains("%5C");
    let mut out = vec![Pattern::new(value, false)];
    out.extend(literal.then(|| Pattern::new(value, true)));
    out
}

/// `at` 是一串反斜線裡的一個，而且不是第一個。
fn inside_escapes(text: &[u8], at: usize) -> bool {
    escape_at_start(&text[at..]) > 0 && escape_at_end(&text[..at]) > 0
}

/// 第一個字的每一種寫法各找哪一段。`first` 是 `None` 時，值只有反斜線。
fn starts(first: Option<&Letter>) -> Vec<Start> {
    let mut out: Vec<Start> = Vec::new();
    let mut add = |text: String, escapes: Option<usize>, head: bool| {
        let start = Start {
            text,
            escapes,
            head,
        };
        if !out.contains(&start) {
            out.push(start);
        }
    };
    // 前面有反斜線的 `%` 照原樣寫時，可能是那一串裡的 `%5C` 的一部分，所以從那一串的頭找。
    if first.is_none_or(|first| first.own.escapes > 0 && first.shown[0][0].raw == "%") {
        for escape in ESCAPES {
            add(escape.to_string(), None, true);
        }
    }
    let Some(first) = first else {
        return out;
    };
    let plain = (!first.own.none()).then_some(0);
    for shown in &first.shown {
        let glyph = &shown[0];
        if glyph.raw != "%" || plain.is_none() {
            add(glyph.raw.clone(), plain, false);
        }
        if glyph.raw == " " {
            add("+".to_string(), plain, false);
        }
        // 只看第一個位元組，兩個十六進位數字各自有大小寫。
        for hex in glyph.percent.get(1..3).into_iter().flat_map(any_case) {
            add(format!("%{hex}"), plain, false);
        }
        if let Some(code) = glyph.codes.first() {
            // `u` 後面只看前兩個十六進位數字；`n` 這類沒有。
            let hex = code.get(1..3).unwrap_or_default().to_ascii_uppercase();
            for escape in ESCAPES {
                for hex in any_case(&hex) {
                    add(
                        format!("{escape}{}{hex}", &code[..1]),
                        Some(escape.len()),
                        false,
                    );
                }
            }
        }
    }
    out
}

/// 反斜線的每一種寫法。
const ESCAPES: [&str; 3] = ["\\", "%5C", "%5c"];

/// 大寫十六進位 `hex` 的每一種大小寫。
fn any_case(hex: &str) -> Vec<String> {
    hex.chars().fold(vec![String::new()], |done, digit| {
        let mut digits = vec![digit, digit.to_ascii_lowercase()];
        digits.dedup();
        done.iter()
            .flat_map(|text| digits.iter().map(move |digit| format!("{text}{digit}")))
            .collect()
    })
}

/// 最長的一段連續的字，每個都是 `fixed` 的 ASCII，前面也沒有反斜線要數。
fn anchor(letters: &[Letter], fixed: impl Fn(char) -> bool) -> Option<Anchor> {
    let mut best: Option<Anchor> = None;
    let mut text = String::new();
    for (i, letter) in letters.iter().enumerate() {
        let raw = &letter.shown[0][0].raw;
        if !letter.bare() || !raw.chars().all(&fixed) {
            text.clear();
            continue;
        }
        text += raw;
        if best
            .as_ref()
            .is_none_or(|best| text.len() > best.text.len())
        {
            best = Some(Anchor {
                letters: i + 1 - text.len()..i + 1,
                text: text.clone(),
            });
        }
    }
    best
}

/// 所有樣式在 `text` 裡的命中區間。
fn hits<'a>(text: &str, patterns: impl IntoIterator<Item = &'a Pattern>) -> Vec<(usize, usize)> {
    let encoded = text.contains('%');
    let mut spans = Vec::new();
    for pattern in patterns {
        pattern.hits(text, encoded, &mut spans);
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
