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
            target.push(Pattern::new(&value));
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
/// 一種編碼器對整個值只用一種寫法，這裡不要求：每個字各自對得上就算，所以不必一種編碼器列一張表。
/// JSON 每跳脫一層只會讓反斜線變多，反斜線因此只看個數。
#[derive(Clone)]
struct Pattern {
    letters: Vec<Letter>,
    /// 值的結尾有幾個反斜線。
    tail: usize,
    /// 一串反斜線裡最多有幾個 `%5C` 其實是湊巧同形的字：值裡照原樣寫的 `%5C`，或值開頭的 `C` 接在 `%5` 後面。
    slack: usize,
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
    /// 值在這個字前面有幾個反斜線。
    escapes: usize,
    /// `"` 與 `/`：JSON 會跳脫，所以前面的反斜線可以更多。
    quoted: bool,
    /// 這個字本身，與它的 UTF-8 位元組被解讀錯一次、兩次的樣子。
    shown: Vec<Vec<Glyph>>,
}

/// 一個字元的幾種寫法：照原樣、百分號編碼、JSON 的跳脫。空白另收 `+`。
#[derive(Clone, PartialEq, Eq)]
struct Glyph {
    raw: String,
    /// UTF-8 位元組的 `%XX`；英數字不會被編，是空的。
    percent: String,
    /// JSON 跳脫之後每個反斜線後面的字（補充平面用代理對，有兩個）；JSON 照原樣寫的是空的。
    codes: Vec<String>,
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
        }
    }

    /// 不靠反斜線的寫法，各占幾個位元組。`found` 從文字的那一側取這麼多個位元組，取不到回 `None`。
    fn plain<'a>(&self, found: impl Fn(usize) -> Option<&'a [u8]>) -> impl Iterator<Item = usize> {
        let is = |want: &str| {
            !want.is_empty()
                && found(want.len()).is_some_and(|got| got.eq_ignore_ascii_case(want.as_bytes()))
        };
        let raw = found(self.raw.len()) == Some(self.raw.as_bytes());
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

/// 這麼長的一串反斜線才記下來，短的重量一次比較快。
const LONG_RUN: usize = 32;

/// 從一串反斜線的一端往回試，最多看這麼多個。
const MAX_STEPS_BACK: usize = 256;

/// 一段文字，與裡面的每一串反斜線到哪裡為止。值裡的字湊巧落在 `%5C` 上時，同一串會從裡面的每一處再問一次；
/// 長的一串量過就記住，不然時間是平方成長。
///
/// 同一串可以混著 `\` 與 `%5C`：編過一次、留著沒編的字之後又被 JSON 跳脫。
struct Runs<'a> {
    text: &'a [u8],
    after: Known,
    same: Known,
    before: Known,
}

type Known = std::cell::RefCell<std::collections::HashMap<usize, usize>>;

impl<'a> Runs<'a> {
    fn new(text: &'a str) -> Runs<'a> {
        Runs {
            text: text.as_bytes(),
            after: Known::default(),
            same: Known::default(),
            before: Known::default(),
        }
    }

    /// 從 `at` 起的一串往右到哪裡。
    fn after(&self, at: usize) -> usize {
        far(&self.after, at, |from| {
            match escape_at_start(&self.text[from..]) {
                0 => None,
                width => Some(from + width),
            }
        })
    }

    /// 同 [`Runs::after`]，只算跟 `at` 那一個同一種寫法的。
    fn after_same(&self, at: usize) -> usize {
        let width = escape_at_start(&self.text[at..]);
        far(&self.same, at, |from| {
            (width > 0 && escape_at_start(&self.text[from..]) == width).then_some(from + width)
        })
    }

    /// 到 `end` 為止的一串往左到哪裡。
    fn before(&self, end: usize) -> usize {
        far(&self.before, end, |from| {
            match escape_at_end(&self.text[..from]) {
                0 => None,
                width => Some(from - width),
            }
        })
    }
}

/// 從 `at` 照 `next` 一直走到底。
fn far(known: &Known, at: usize, next: impl Fn(usize) -> Option<usize>) -> usize {
    let mut known = known.borrow_mut();
    let mut far = at;
    let mut count = 0;
    while let Some(beyond) = next(far) {
        if let Some(&end) = known.get(&far) {
            far = end;
            break;
        }
        far = beyond;
        count += 1;
    }
    if count >= LONG_RUN {
        let mut from = at;
        while from != far && !known.contains_key(&from) {
            known.insert(from, far);
            from = next(from).unwrap_or(far);
        }
    }
    far
}

impl Letter {
    fn new(c: char, escapes: usize) -> Letter {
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
            escapes,
            quoted: matches!(c, '"' | '/'),
            shown: shown
                .iter()
                .map(|text| text.chars().map(Glyph::new).collect())
                .collect(),
        }
    }

    /// 前面沒有反斜線要數。
    fn bare(&self) -> bool {
        self.escapes == 0 && !self.quoted && self.shown[0][0].codes.is_empty()
    }

    /// 從 `at` 起往右對這個字。
    fn after(&self, runs: &Runs, at: usize, slack: usize, out: &mut Reach) {
        for shown in &self.shown {
            // 照原樣寫的先看第一個位元組，對不上就不用細看。
            if let Some(&next) = runs.text.get(at) {
                let raw = next == shown[0].raw.as_bytes()[0];
                if !raw && !matches!(next, b'\\' | b'%' | b'+') {
                    continue;
                }
            }
            let mut reach = Reach::from(at);
            for (i, glyph) in shown.iter().enumerate() {
                let (escapes, quoted) = self.escapes_of(i);
                reach = reach.step(|at, next| {
                    glyph_after(glyph, runs, at, escapes, quoted, slack, next);
                });
            }
            out.cut |= reach.cut;
            reach.ends().for_each(|end| out.add(end));
        }
    }

    /// 到 `end` 為止往左對這個字，`out` 收每一個可能的起點。
    fn before(&self, runs: &Runs, end: usize, slack: usize, out: &mut Reach) {
        for shown in &self.shown {
            let mut reach = Reach::from(end);
            for (i, glyph) in shown.iter().enumerate().rev() {
                let (escapes, quoted) = self.escapes_of(i);
                reach = reach.step(|end, next| {
                    glyph_before(glyph, runs, end, escapes, quoted, slack, next);
                });
            }
            reach.ends().for_each(|start| out.add(start));
        }
    }

    /// 值自己的反斜線只算在第一個字元前面。
    fn escapes_of(&self, glyph: usize) -> (usize, bool) {
        if glyph == 0 {
            (self.escapes, self.quoted)
        } else {
            (0, false)
        }
    }
}

/// 一串反斜線的一端還可以有幾個 `%5C` 是湊巧同形的字。大小寫各自算：值裡的 `C` 只跟其中一種相同。
struct Spare {
    upper: usize,
    lower: usize,
    steps: usize,
}

impl Spare {
    fn new(slack: usize) -> Spare {
        Spare {
            upper: slack,
            lower: slack,
            steps: MAX_STEPS_BACK,
        }
    }

    /// 能不能把 `escape` 當成湊巧同形的；`\` 不會湊巧同形。不用再看了回 `None`。
    fn take(&mut self, escape: &[u8]) -> Option<bool> {
        self.steps = self.steps.checked_sub(1)?;
        let left = match escape {
            b"%5C" => &mut self.upper,
            b"%5c" => &mut self.lower,
            _ => return Some(false),
        };
        let some = *left > 0;
        *left -= usize::from(some);
        Some(some)
    }
}

/// 從 `at` 起往右對一個字元，值在它前面有 `escapes` 個反斜線。
fn glyph_after(
    glyph: &Glyph,
    runs: &Runs,
    at: usize,
    escapes: usize,
    quoted: bool,
    slack: usize,
    out: &mut Reach,
) {
    let text = runs.text;
    let plain = |at: usize, out: &mut Reach| {
        let rest = &text[at..];
        glyph.plain(|n| rest.get(..n)).for_each(|n| out.add(at + n));
        out.cut |= glyph.plain_cut(rest);
    };
    if escapes == 0 {
        plain(at, out);
        if !quoted && glyph.codes.is_empty() {
            return;
        }
    }
    let mut from = runs.after(at);
    out.cut |= b"%5".starts_with(&text[from..]);
    // 值自己的反斜線到 `own` 為止；跳脫的字前面還要再多一個，至少到 `more`。
    let mut own = at;
    for _ in 0..escapes {
        match escape_at_start(&text[own..]) {
            0 => return,
            width => own += width,
        }
    }
    let more = match escape_at_start(&text[own..]) {
        0 => usize::MAX,
        width => own + width,
    };
    // 湊巧同形的 `%5C` 在這一串的右端：每拿掉一個就再試一次。
    let mut spare = Spare::new(slack);
    let mut trying = true;
    while from > at && from >= own {
        if trying && (escapes > 0 || quoted) {
            plain(from, out);
        }
        if trying && from >= more && !glyph.codes.is_empty() {
            codes_after(&glyph.codes, runs, from, out);
        }
        let start = from - escape_at_end(&text[..from]);
        match spare.take(&text[start..from]) {
            // 右端的 `%5C` 沒有額度了，再過去就是真的反斜線。
            Some(false) if from - start == 3 => return,
            Some(twin) => trying = twin,
            None => return,
        }
        from = start;
    }
}

/// 第一個反斜線之後的 `codes`；後面每一個前面都要再有反斜線。
fn codes_after(codes: &[String], runs: &Runs, mut at: usize, out: &mut Reach) {
    let text = runs.text;
    for (i, code) in codes.iter().enumerate() {
        if i > 0 {
            let end = runs.after(at);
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

/// 到 `end` 為止往左對一個字元，值在它前面有 `escapes` 個反斜線。
fn glyph_before(
    glyph: &Glyph,
    runs: &Runs,
    end: usize,
    escapes: usize,
    quoted: bool,
    slack: usize,
    out: &mut Reach,
) {
    let text = runs.text;
    let before = |at: usize, min: usize, out: &mut Reach| {
        // 至少要有 `min` 個，所以起點最晚在 `latest`。
        let mut latest = at;
        for _ in 0..min {
            match escape_at_end(&text[..latest]) {
                0 => return,
                width => latest -= width,
            }
        }
        // 湊巧同形的 `%5C` 在這一串的左端：每拿掉一個就再試一次。
        let mut spare = Spare::new(slack);
        let mut trying = true;
        let mut start = runs.before(at);
        while start <= latest {
            if trying {
                out.add(start);
            }
            if start == at {
                return;
            }
            let end = start + escape_at_start(&text[start..]);
            match spare.take(&text[start..end]) {
                Some(twin) => trying = twin,
                None => return,
            }
            start = end;
        }
    };
    let head = &text[..end];
    for n in glyph.plain(|n| head.len().checked_sub(n).map(|at| &head[at..])) {
        if escapes > 0 || quoted {
            before(end - n, escapes, out);
        } else {
            out.add(end - n);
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
            let start = runs.before(at);
            if start == at {
                return;
            }
            at = start;
        }
    }
    before(at, escapes + 1, out);
}

impl Pattern {
    /// `value` 不是空的。
    fn new(value: &str) -> Pattern {
        let mut letters = Vec::new();
        let mut escapes = 0;
        for c in value.chars() {
            if c == '\\' {
                escapes += 1;
            } else {
                letters.push(Letter::new(c, escapes));
                escapes = 0;
            }
        }
        Pattern {
            tail: escapes,
            slack: value.matches('%').count() + 1,
            plain: anchor(&letters, |c| c != ' '),
            alnum: anchor(&letters, |c| c.is_ascii_alphanumeric()),
            starts: starts(letters.first()),
            letters,
        }
    }

    /// 這個值在 `text` 裡的每一個命中（自己重疊的也找）。
    fn hits(&self, text: &str, runs: &Runs, encoded: bool, spans: &mut Vec<(usize, usize)>) {
        let anchor = if encoded { &self.alnum } else { &self.plain };
        let Some(anchor) = anchor else {
            for start in self.starts_in(text, runs, encoded) {
                let reach = self.after(runs, 0, start);
                spans.extend(reach.ends().max().map(|end| (start, end)));
            }
            return;
        };
        let mut from = 0;
        while let Some(found) = text[from..].find(anchor.text.as_str()) {
            let at = from + found;
            if let Some(start) = self.before(runs, anchor.letters.start, at) {
                let reach = self.after(runs, anchor.letters.end, at + anchor.text.len());
                spans.extend(reach.ends().max().map(|end| (start, end)));
            }
            // 從命中處的下一個字元再找：`aa` 在 `aaa` 裡有兩處。這一段是 ASCII，下一個位元組就是下一個字元。
            from = at + 1;
        }
    }

    /// `text` 的結尾若是這個值寫到一半，回最長的那一段從哪裡開始。每個位置都試，只給截短過的文字用。
    fn cut_start(&self, text: &str) -> Option<usize> {
        let runs = Runs::new(text);
        text.char_indices()
            .map(|(at, _)| at)
            .find(|&at| self.after(&runs, 0, at).cut)
    }

    /// 值可能從 `text` 的哪裡開始。值開頭的反斜線全算它的，所以退到那一串的頭。
    fn starts_in<'a>(
        &'a self,
        text: &'a str,
        runs: &'a Runs<'a>,
        encoded: bool,
    ) -> impl Iterator<Item = usize> + 'a {
        self.starts
            .iter()
            .filter(move |start| encoded || !start.text.starts_with('%'))
            .flat_map(|start| {
                text.match_indices(start.text.as_str())
                    .zip(std::iter::repeat(start))
            })
            // 整個值只有反斜線時，一串裡的每一個都找得到，只留第一個。
            .filter(|&((at, _), _)| !(self.letters.is_empty() && inside_escapes(runs.text, at)))
            .map(|((at, _), start)| start.escapes.map_or(at, |to| runs.before(at + to)))
    }

    /// 前 `count` 個字在 `end` 結束時，回最早的起點。
    fn before(&self, runs: &Runs, count: usize, end: usize) -> Option<usize> {
        let mut reach = Reach::from(end);
        for letter in self.letters[..count].iter().rev() {
            reach = reach.step(|end, next| letter.before(runs, end, self.slack, next));
            reach.first?;
        }
        reach.ends().min()
    }

    /// 從 `at` 起對第 `first` 個字到值的結尾。
    fn after(&self, runs: &Runs, first: usize, at: usize) -> Reach {
        let mut reach = Reach::from(at);
        for letter in &self.letters[first..] {
            reach = reach.step(|at, next| letter.after(runs, at, self.slack, next));
            if reach.first.is_none() {
                return reach;
            }
        }
        if self.tail == 0 {
            return reach;
        }
        let text = runs.text;
        reach.step(|at, next| {
            if self.letters.is_empty() {
                let whole = runs.after(at);
                // 整個值只有反斜線：一串裡的每一段都是它。
                next.cut |= b"%5".starts_with(&text[whole..]);
                if has_escapes(text, at, self.tail) {
                    next.add(whole);
                }
                return;
            }
            // 結尾的一串只算同一種寫法：`%5C` 後面接著的 `\` 是外面那層的。
            let end = runs.after_same(at);
            next.cut |= b"%5".starts_with(&text[end..]);
            let width = escape_at_start(&text[at..]);
            if width == 0 {
                return;
            }
            let count = (end - at) / width;
            if count < self.tail {
                return;
            }
            // 每跳脫一層個數加倍。多出來、湊不滿一層的，是後面那個字自己的跳脫。
            let mut taken = self.tail;
            while taken <= count / 2 {
                taken *= 2;
            }
            next.add(at + taken * width);
        })
    }
}

/// 從 `at` 起是不是連著至少 `count` 個反斜線。
fn has_escapes(text: &[u8], mut at: usize, count: usize) -> bool {
    for _ in 0..count {
        match escape_at_start(&text[at..]) {
            0 => return false,
            width => at += width,
        }
    }
    true
}

/// `at` 是一串反斜線裡的一個，而且不是第一個。
fn inside_escapes(text: &[u8], at: usize) -> bool {
    escape_at_start(&text[at..]) > 0 && escape_at_end(&text[..at]) > 0
}

/// 第一個字的每一種寫法各找哪一段。`first` 是 `None` 時，值只有反斜線。
fn starts(first: Option<&Letter>) -> Vec<Start> {
    let mut out: Vec<Start> = Vec::new();
    let mut add = |text: String, escapes: Option<usize>| {
        let start = Start { text, escapes };
        if !out.contains(&start) {
            out.push(start);
        }
    };
    let Some(first) = first else {
        for escape in ESCAPES {
            add(escape.to_string(), None);
        }
        return out;
    };
    let plain = (first.escapes > 0 || first.quoted).then_some(0);
    for shown in &first.shown {
        let glyph = &shown[0];
        add(glyph.raw.clone(), plain);
        if glyph.raw == " " {
            add("+".to_string(), plain);
        }
        // 只看第一個位元組，兩個十六進位數字各自有大小寫。
        for hex in glyph.percent.get(1..3).into_iter().flat_map(any_case) {
            add(format!("%{hex}"), plain);
        }
        if let Some(code) = glyph.codes.first() {
            for escape in ESCAPES {
                add(format!("{escape}{}", &code[..1]), Some(escape.len()));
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
    let runs = Runs::new(text);
    let mut spans = Vec::new();
    for pattern in patterns {
        pattern.hits(text, &runs, encoded, &mut spans);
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
