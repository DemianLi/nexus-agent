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
