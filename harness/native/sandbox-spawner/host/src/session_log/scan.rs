//! 一行日誌的掃描：收的語法同讀方的 `JSON.parse`，只取頂層那幾格。
//!
//! 不走 `serde_json`：它拒收單獨的代理對、擋深巢狀，兩樣 `JSON.parse` 都收，判定會和 TS 讀方分岔。

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Val {
    Null,
    Bool(bool),
    Num(f64),
    AsciiComparable(Vec<u8>),
    /// 物件或陣列在掃描來源裡的位元組範圍，要往下讀再 [`scan`] 這一段。
    Container(std::ops::Range<usize>),
}

#[derive(Debug, Default)]
pub(super) struct Scanned {
    pub object: bool,
    /// 頂層的成員；頂層是陣列時每個元素一格、鍵是空的。
    pub members: Vec<(Vec<u8>, Val)>,
    pub depth: usize,
}

impl Scanned {
    /// 重複鍵取最後一個，同 `JSON.parse`。
    pub fn get(&self, key: &str) -> Option<&Val> {
        self.members
            .iter()
            .rev()
            .find(|(name, _)| name == key.as_bytes())
            .map(|(_, value)| value)
    }
}

pub(super) fn scan(src: &[u8]) -> Option<Scanned> {
    let mut cursor = Cursor { src, at: 0 };
    let mut stack: Vec<u8> = Vec::new();
    let mut out = Scanned::default();
    let mut key: Option<Vec<u8>> = None;
    'value: loop {
        cursor.ws();
        let member = stack.len() == 1;
        let value = match cursor.peek()? {
            open @ (b'{' | b'[') => {
                if stack.is_empty() {
                    out.object = open == b'{';
                }
                if member {
                    let name = member_key(out.object, &mut key)?;
                    out.members
                        .push((name, Val::Container(cursor.at..cursor.at)));
                }
                cursor.at += 1;
                stack.push(open);
                out.depth = out.depth.max(stack.len());
                cursor.ws();
                if cursor.peek()? != close_of(open) {
                    if open == b'{' {
                        let name = cursor.key()?;
                        if stack.len() == 1 {
                            key = Some(name);
                        }
                    }
                    continue 'value;
                }
                None
            }
            b'"' => Some(Val::AsciiComparable(cursor.string()?)),
            b't' => Some(cursor.literal(b"true", Val::Bool(true))?),
            b'f' => Some(cursor.literal(b"false", Val::Bool(false))?),
            b'n' => Some(cursor.literal(b"null", Val::Null)?),
            _ => Some(Val::Num(cursor.number()?)),
        };
        if let (true, Some(value)) = (member, value) {
            let name = member_key(out.object, &mut key)?;
            out.members.push((name, value));
        }
        loop {
            cursor.ws();
            let Some(&open) = stack.last() else {
                return (cursor.at == src.len()).then_some(out);
            };
            let next = cursor.peek()?;
            cursor.at += 1;
            if next == close_of(open) {
                stack.pop();
                if stack.len() == 1 {
                    if let Some((_, Val::Container(range))) = out.members.last_mut() {
                        range.end = cursor.at;
                    }
                }
            } else if next == b',' {
                if open == b'{' {
                    cursor.ws();
                    let name = cursor.key()?;
                    if stack.len() == 1 {
                        key = Some(name);
                    }
                }
                continue 'value;
            } else {
                return None;
            }
        }
    }
}

fn member_key(object: bool, key: &mut Option<Vec<u8>>) -> Option<Vec<u8>> {
    if object {
        key.take()
    } else {
        Some(Vec::new())
    }
}

fn close_of(open: u8) -> u8 {
    if open == b'{' {
        b'}'
    } else {
        b']'
    }
}

struct Cursor<'a> {
    src: &'a [u8],
    at: usize,
}

impl Cursor<'_> {
    fn peek(&self) -> Option<u8> {
        self.src.get(self.at).copied()
    }

    fn ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, byte: u8) -> bool {
        let hit = self.peek() == Some(byte);
        if hit {
            self.at += 1;
        }
        hit
    }

    fn key(&mut self) -> Option<Vec<u8>> {
        let name = self.string()?;
        self.ws();
        self.eat(b':').then_some(name)
    }

    fn literal(&mut self, word: &[u8], value: Val) -> Option<Val> {
        self.src[self.at..].starts_with(word).then(|| {
            self.at += word.len();
            value
        })
    }

    fn string(&mut self) -> Option<Vec<u8>> {
        if !self.eat(b'"') {
            return None;
        }
        let mut out = Vec::new();
        loop {
            let rest = &self.src[self.at..];
            let plain = rest
                .iter()
                .position(|&byte| byte == b'"' || byte == b'\\' || byte < 0x20)?;
            out.extend_from_slice(&rest[..plain]);
            self.at += plain + 1;
            match rest[plain] {
                b'"' => return Some(out),
                b'\\' => {
                    let escape = self.peek()?;
                    self.at += 1;
                    match escape {
                        b'"' | b'\\' | b'/' => out.push(escape),
                        b'b' => out.push(0x08),
                        b'f' => out.push(0x0c),
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'u' => push_unit_unpaired(&mut out, self.hex4()?),
                        _ => return None,
                    }
                }
                _ => return None,
            }
        }
    }

    fn hex4(&mut self) -> Option<u32> {
        let digits = self.src.get(self.at..self.at + 4)?;
        let mut unit = 0;
        for &digit in digits {
            unit = unit * 16 + char::from(digit).to_digit(16)?;
        }
        self.at += 4;
        Some(unit)
    }

    fn digits(&mut self) -> usize {
        let from = self.at;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.at += 1;
        }
        self.at - from
    }

    fn number(&mut self) -> Option<f64> {
        let from = self.at;
        self.eat(b'-');
        if !self.eat(b'0') && self.digits() == 0 {
            return None;
        }
        if self.eat(b'.') && self.digits() == 0 {
            return None;
        }
        if self.eat(b'e') || self.eat(b'E') {
            if !self.eat(b'+') {
                self.eat(b'-');
            }
            if self.digits() == 0 {
                return None;
            }
        }
        std::str::from_utf8(&self.src[from..self.at])
            .ok()?
            .parse()
            .ok()
    }
}

fn push_unit_unpaired(out: &mut Vec<u8>, unit: u32) {
    match unit {
        0..=0x7f => out.push(unit as u8),
        0x80..=0x7ff => out.extend([0xc0 | (unit >> 6) as u8, 0x80 | (unit & 0x3f) as u8]),
        _ => out.extend([
            0xe0 | (unit >> 12) as u8,
            0x80 | ((unit >> 6) & 0x3f) as u8,
            0x80 | (unit & 0x3f) as u8,
        ]),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, Number, Value};

    use super::*;

    const VECTORS: &str = include_str!("../../../session-log-vectors.json");
    /// 超出 f64 的數在兩邊都換成這個字串：`serde_json` 的 [`Value`] 放不下無限大。
    const OVERFLOW: &str = "Infinity";

    fn unhex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
            .collect()
    }

    fn valid_lines() -> Vec<Vec<u8>> {
        let vectors: Value = serde_json::from_str(VECTORS).unwrap();
        let mut bodies = vec![vectors["write"]["file"]
            .as_str()
            .unwrap()
            .as_bytes()
            .to_vec()];
        for case in vectors["read"].as_array().unwrap() {
            let Some(valid) = case["validBytes"].as_u64() else {
                continue;
            };
            let mut body = match case["bodyHex"].as_str() {
                Some(hex) => unhex(hex),
                None => case["body"].as_str().unwrap().as_bytes().to_vec(),
            };
            body.truncate(valid as usize);
            bodies.push(body);
        }
        bodies
            .iter()
            .flat_map(|body| body.split_inclusive(|&byte| byte == b'\n'))
            .map(|line| line.strip_suffix(b"\n").unwrap().to_vec())
            .collect()
    }

    /// `JSON.parse` 收、`serde_json` 不收的寫法，換成它讀得懂的。只換兩種：
    /// - 單獨的代理對：掃描器寫成三個不合法的位元組，所以換成三個 U+FFFD。
    /// - 超出 f64 的數，只認一位數字、`e`、400 以上的三位指數（`1e400`）。
    ///
    /// 向量檔加了下面幾種，掃描器沒錯這條測試也會紅：其他寫法的超大數（`1e1000`、`1.5e400`）、
    /// 跳脫寫的成對代理對（`\ud83d\ude00`）、超過 `serde_json` 深度上限的巢狀、
    /// 有效數字 16 位以上的小數（`serde_json` 最後一位可能不準，`0.30000000000000004` 翻一個位元就會）、
    /// 字串裡的 `1e400` 或 `\\ud800` 和上面換的兩種之一在同一行（字串裡的也會被換掉）。
    fn without_serde_limits(text: &str) -> String {
        let mut out = String::new();
        let mut rest = text;
        while let Some(next) = rest.chars().next() {
            let (taken, put) = match rest.as_bytes() {
                [b'\\', b'u', b'd' | b'D', b'8'..=b'9' | b'a'..=b'f' | b'A'..=b'F', x, y, ..]
                    if x.is_ascii_hexdigit() && y.is_ascii_hexdigit() =>
                {
                    (6, "\\ufffd".repeat(3))
                }
                [b'1'..=b'9', b'e' | b'E', b'4'..=b'9', x, y, ..]
                    if x.is_ascii_digit() && y.is_ascii_digit() =>
                {
                    (5, format!("\"{OVERFLOW}\""))
                }
                _ => (next.len_utf8(), next.to_string()),
            };
            out.push_str(&put);
            rest = &rest[taken..];
        }
        out
    }

    /// 讀方先把非法 UTF-8 換成 U+FFFD 才 `JSON.parse`，這裡也是。
    fn reference(line: &[u8]) -> Option<Value> {
        let text = String::from_utf8_lossy(line);
        let value = serde_json::from_str(&text)
            .or_else(|_| serde_json::from_str(&without_serde_limits(&text)));
        value.ok().map(numbers_as_f64)
    }

    fn numbers_as_f64(value: Value) -> Value {
        match value {
            Value::Number(number) => number_value(number.as_f64().unwrap()),
            Value::Array(items) => items.into_iter().map(numbers_as_f64).collect(),
            Value::Object(members) => members
                .into_iter()
                .map(|(key, value)| (key, numbers_as_f64(value)))
                .collect(),
            other => other,
        }
    }

    fn number_value(number: f64) -> Value {
        Number::from_f64(number).map_or(OVERFLOW.into(), Value::Number)
    }

    fn text(bytes: Vec<u8>) -> String {
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn scanned_value(src: &[u8], scanned: Scanned) -> Value {
        let members = scanned.members.into_iter().map(|(key, val)| {
            let value = match val {
                Val::Null => Value::Null,
                Val::Bool(value) => value.into(),
                Val::Num(value) => number_value(value),
                Val::AsciiComparable(value) => text(value).into(),
                Val::Container(range) => {
                    let inner = &src[range];
                    scanned_value(inner, scan(inner).unwrap())
                }
            };
            (text(key), value)
        });
        if scanned.object {
            Value::Object(members.collect::<Map<_, _>>())
        } else {
            members.map(|(_, value)| value).collect()
        }
    }

    #[test]
    fn every_truncation_and_bit_flip_scans_like_an_independent_parser() {
        let (mut lines, mut truncations, mut flips, mut accepted) = (0, 0, 0, 0);
        let mut check = |case: Vec<u8>| {
            let got = scan(&case).map(|scanned| scanned_value(&case, scanned).to_string());
            // 比文字：`Value` 的相等不分 0 與 -0。
            let expected = reference(&case).map(|value| value.to_string());
            accepted += usize::from(expected.is_some());
            assert_eq!(got, expected, "{}", case.escape_ascii());
            case
        };
        for line in valid_lines() {
            assert!(scan(&line).is_some(), "{}", line.escape_ascii());
            lines += 1;
            for end in 0..=line.len() {
                let cut = check(line[..end].to_vec());
                assert_eq!(cut.len(), end);
                truncations += 1;
            }
            for bit in 0..line.len() * 8 {
                let mut flipped = line.clone();
                flipped[bit / 8] ^= 1 << (bit % 8);
                let mut restored = check(flipped);
                restored[bit / 8] ^= 1 << (bit % 8);
                assert_eq!(restored, line, "第 {bit} 個位元");
                flips += 1;
            }
        }
        // 下限就是現在向量檔的實際值：加樣本不會紅，刪樣本要跟著改。
        assert!(lines >= 18, "只讀到 {lines} 行樣本");
        assert!(truncations >= 1096, "只截斷 {truncations} 次");
        assert!(flips >= 8624, "只翻轉 {flips} 次");
        assert!(accepted >= 4655, "只收下 {accepted} 行");
    }
}
