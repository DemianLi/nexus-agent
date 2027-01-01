//! stdio server 的 stderr：持續讀走（管線不會積滿、卡住 server），只留遮過的尾段，連不上或掛掉時寫進伺服器日誌。不進 wire、不進模型看得到的地方。
//!
//! - 尾段：最後 [`MAX_LINES`] 行、最多 [`MAX_BYTES`] 位元組，取先到的。記憶體只有尾段加上「還不能確定要不要遮」的那一小段（最長的待遮值減一個位元組）。
//! - 遮：子行程的每個環境變數值與每個參數，長度至少 [`MIN_VALUE_CODE_POINTS`] 個 code point 的，換成 [`MASK`]。只保證這兩處：server 自己從設定檔或別處讀進來的秘密遮不到。
//! - 先遮後截：位元組進來時，尾端留住最長待遮值減一個位元組不放，前面已經確定的部分遮完才進尾段。所以一個值被切在兩次讀取之間、或被尾段的上限切開，都不會留下半截原文。
//!   取尾段與讀到 EOF 時，留住的那一段整段遮完，尾端若是某個值的開頭幾個位元組也換成 [`MASK`]：server 可能寫到一半就結束。

use std::io;
use std::process::ChildStderr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::net::unix::pipe::Receiver;
use tokio::sync::watch;

use super::config::Stdio;
use super::redact::{merged, MIN_VALUE_CODE_POINTS};

/// 尾段最多幾行。
pub const MAX_LINES: usize = 20;
/// 尾段最多幾個位元組（遮過之後）。
pub const MAX_BYTES: usize = 4096;
/// 換掉值的字串。
pub const MASK: &str = "***";
/// 失敗或掛掉之後，等讀端讀到 EOF 最多多久：子行程已經收掉，通常立刻就到；有子孫還握著 stderr 時不再等。
pub const DRAIN_WAIT: Duration = Duration::from_millis(200);

const READ_CHUNK: usize = 8192;

/// 一個子行程的 stderr 尾段。複本共用同一份。
#[derive(Clone)]
pub struct StderrTail {
    state: Arc<Mutex<State>>,
    /// `true`：沒有讀端在跑（還沒接上，或讀到 EOF 了）。
    idle: watch::Sender<bool>,
}

impl std::fmt::Debug for StderrTail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StderrTail")
    }
}

impl StderrTail {
    /// 照 `spec` 的環境變數值與參數決定要遮什麼。
    pub fn for_spec(spec: &Stdio) -> StderrTail {
        StderrTail::new(
            spec.env
                .iter()
                .map(|(_, value)| value.as_str())
                .chain(spec.args.iter().map(String::as_str)),
        )
    }

    /// 收一組要遮的值；不到 [`MIN_VALUE_CODE_POINTS`] 個 code point 的不遮。
    pub fn new<'a, I: IntoIterator<Item = &'a str>>(values: I) -> StderrTail {
        let mut patterns: Vec<Vec<u8>> = Vec::new();
        for value in values {
            if value.chars().count() >= MIN_VALUE_CODE_POINTS
                && !patterns.iter().any(|p| p == value.as_bytes())
            {
                patterns.push(value.as_bytes().to_vec());
            }
        }
        let longest = patterns.iter().map(Vec::len).max().unwrap_or(0);
        StderrTail {
            state: Arc::new(Mutex::new(State {
                patterns,
                longest,
                pending: Vec::new(),
                covered: 0,
                kept: Vec::new(),
            })),
            idle: watch::channel(true).0,
        }
    }

    /// 開一個 task 持續讀 `stderr`，直到 EOF 或讀不了。必須在 tokio 執行環境裡呼叫。
    pub fn attach(&self, stderr: ChildStderr) -> io::Result<()> {
        let mut pipe = Receiver::from_owned_fd(stderr.into())?;
        self.idle.send_replace(false);
        let tail = self.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; READ_CHUNK];
            loop {
                match pipe.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => tail.push(&buf[..n]),
                }
            }
            tail.finish();
        });
        Ok(())
    }

    /// 餵一段讀到的位元組。
    pub fn push(&self, bytes: &[u8]) {
        if let Ok(mut state) = self.state.lock() {
            state.push(bytes);
        }
    }

    /// 讀到 EOF：留住的那一段不會再接下去，整段遮完放進尾段。
    pub fn finish(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.flush();
        }
        self.idle.send_replace(true);
    }

    /// 等讀端讀到 EOF，最多 `limit`。
    pub async fn settled(&self, limit: Duration) {
        let mut idle = self.idle.subscribe();
        let _ = tokio::time::timeout(limit, idle.wait_for(|idle| *idle)).await;
    }

    /// 目前的尾段（遮過）。
    pub fn text(&self) -> String {
        self.state
            .lock()
            .map(|state| state.text())
            .unwrap_or_default()
    }

    /// 寫進日誌的形式：一行，換行與控制字元跳脫。沒有輸出時是 `None`，呼叫端不另記一行。
    pub fn shown(&self) -> Option<String> {
        let text = self.text();
        (!text.is_empty()).then(|| format!("{text:?}"))
    }

    /// 現在佔了多少位元組（測試看記憶體有沒有上限）。
    pub fn held_bytes(&self) -> usize {
        self.state
            .lock()
            .map(|state| state.pending.len() + state.kept.len())
            .unwrap_or(0)
    }
}

struct State {
    patterns: Vec<Vec<u8>>,
    longest: usize,
    /// 還沒遮的原文：尾端可能是某個值的開頭，要等後面的位元組進來才知道。
    pending: Vec<u8>,
    /// `pending` 開頭幾個位元組屬於已經換成 [`MASK`] 的那一段：不再輸出，留著是因為它們可能又是下一個值的開頭。
    covered: usize,
    /// 遮過的尾段，最多 [`MAX_BYTES`]。
    kept: Vec<u8>,
}

impl State {
    fn push(&mut self, bytes: &[u8]) {
        self.pending.extend_from_slice(bytes);
        let mut safe = self
            .pending
            .len()
            .saturating_sub(self.longest.saturating_sub(1));
        // 一個字元最多四個位元組：退三步就到字元開頭；不合法的 UTF-8 也最多退三步，留住的那一段才有上限。
        for _ in 0..3 {
            if safe == 0 || safe >= self.pending.len() || !is_continuation(self.pending[safe]) {
                break;
            }
            safe -= 1;
        }
        if safe == 0 {
            return;
        }
        // 從 `safe` 之前開始的命中，最長也在 `pending` 裡結束，所以這時已經認得出來。
        let (masked, end) = self.mask(safe, &self.spans(None));
        self.pending.drain(..safe);
        self.covered = end.saturating_sub(safe);
        self.keep(&masked);
    }

    fn flush(&mut self) {
        let masked = self.mask_all();
        self.pending.clear();
        self.covered = 0;
        self.keep(&masked);
    }

    /// `pending` 裡要遮的區間：每個值的所有命中（同一個值自己重疊的也算）、已經換掉的開頭，與 `cut`。
    fn spans(&self, cut: Option<(usize, usize)>) -> Vec<(usize, usize)> {
        let text = self.pending.as_slice();
        let mut found: Vec<(usize, usize)> = cut.into_iter().collect();
        if self.covered > 0 {
            found.push((0, self.covered));
        }
        for pattern in &self.patterns {
            if pattern.is_empty() || pattern.len() > text.len() {
                continue;
            }
            for start in 0..=text.len() - pattern.len() {
                if text[start..].starts_with(pattern) {
                    found.push((start, start + pattern.len()));
                }
            }
        }
        merged(found)
    }

    /// `pending` 的前 `upto` 個位元組遮過的樣子，與最後那段遮掉的在哪裡結束（可能超過 `upto`）。
    fn mask(&self, upto: usize, spans: &[(usize, usize)]) -> (Vec<u8>, usize) {
        let mut out = Vec::with_capacity(upto);
        let mut at = 0;
        for &(start, end) in spans.iter().take_while(|(start, _)| *start < upto) {
            out.extend_from_slice(&self.pending[at..start]);
            if start > 0 || self.covered == 0 {
                out.extend_from_slice(MASK.as_bytes());
            }
            at = end;
        }
        out.extend_from_slice(&self.pending[at.min(upto)..upto]);
        (out, at)
    }

    /// 整個 `pending` 遮過的樣子，後面不會再接：尾端若是某個值的開頭也遮。
    fn mask_all(&self) -> Vec<u8> {
        let len = self.pending.len();
        let partial = partial_suffix(&self.pending, &self.patterns);
        let cut = (partial > 0).then_some((len - partial, len));
        self.mask(len, &self.spans(cut)).0
    }

    fn keep(&mut self, masked: &[u8]) {
        self.kept.extend_from_slice(masked);
        if self.kept.len() > MAX_BYTES {
            let cut = self.kept.len() - MAX_BYTES;
            self.kept.drain(..cut);
        }
    }

    fn text(&self) -> String {
        let mut all = self.kept.clone();
        all.extend_from_slice(&self.mask_all());
        tail_of(&all)
    }
}

/// 最後 [`MAX_LINES`] 行、最多 [`MAX_BYTES`] 位元組，取先到的；結尾的一個換行不算一行。
fn tail_of(bytes: &[u8]) -> String {
    let mut start = bytes.len().saturating_sub(MAX_BYTES);
    while start < bytes.len() && is_continuation(bytes[start]) {
        start += 1;
    }
    let text = String::from_utf8_lossy(&bytes[start..]);
    let body = text.strip_suffix('\n').unwrap_or(&text);
    let lines: Vec<&str> = body.split('\n').collect();
    lines[lines.len().saturating_sub(MAX_LINES)..].join("\n")
}

fn is_continuation(byte: u8) -> bool {
    byte & 0xC0 == 0x80
}

/// `text` 的結尾若是某個值的開頭幾個位元組（不是整個值），回最長的那個長度。
fn partial_suffix(text: &[u8], patterns: &[Vec<u8>]) -> usize {
    patterns
        .iter()
        .filter_map(|pattern| {
            (1..pattern.len().min(text.len() + 1))
                .rev()
                .find(|&k| text.ends_with(&pattern[..k]))
        })
        .max()
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "FAKE-secret-value-0001";

    fn fed(values: &[&str], chunks: &[&[u8]]) -> StderrTail {
        let tail = StderrTail::new(values.iter().copied());
        for chunk in chunks {
            tail.push(chunk);
        }
        tail
    }

    #[test]
    fn 值被切在兩次讀取之間也整個遮掉() {
        let line = format!("token={SECRET} done\n");
        let bytes = line.as_bytes();
        for cut in 1..bytes.len() {
            let tail = fed(&[SECRET], &[&bytes[..cut], &bytes[cut..]]);
            assert_eq!(tail.text(), "token=*** done", "切在 {cut}");
        }
    }

    #[test]
    fn 尾端的半個值遮掉_讀到_eof_前後都一樣() {
        for seen in 1..=SECRET.len() {
            let tail = fed(&[SECRET], &[format!("x {}", &SECRET[..seen]).as_bytes()]);
            assert_eq!(tail.text(), "x ***", "{seen} 個位元組，還沒 EOF");
            tail.finish();
            assert_eq!(tail.text(), "x ***", "{seen} 個位元組，EOF 之後");
        }
    }

    /// 值的結尾又是自己的開頭，接在完整的值後面的半個就疊在它上面：切在哪裡、分幾次讀到都一樣。
    #[test]
    fn 尾端的半個值疊在完整的值上也整段遮掉() {
        let value = "FAKE-tail-FAKE";
        let twice = b"x FAKE-tail-FAKE-tail-FAKE";
        for end in 2 + value.len()..=twice.len() {
            for cut in 0..end {
                let tail = fed(&[value], &[&twice[..cut], &twice[cut..end]]);
                assert_eq!(tail.text(), "x ***", "{end} 個位元組，分在 {cut}，還沒 EOF");
                tail.finish();
                assert_eq!(tail.text(), "x ***", "{end} 個位元組，分在 {cut}，EOF 之後");
            }
        }
    }

    /// 共用樣本 `credentials-vectors.json` 的 `stderrTail[]`；TS 的 `stderr-tail.test.ts` 跑同一份。
    #[test]
    fn 共用樣本() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../credentials-vectors.json");
        let all: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("讀樣本檔")).expect("JSON");
        let list = all["stderrTail"].as_array().expect("stderrTail");
        assert!(!list.is_empty());
        let strings = |v: &serde_json::Value| -> Vec<String> {
            v.as_array()
                .expect("陣列")
                .iter()
                .map(|s| s.as_str().expect("字串").to_string())
                .collect()
        };
        for vector in list {
            let name = vector["name"].as_str().expect("名字");
            let values = strings(&vector["values"]);
            let tail = StderrTail::new(values.iter().map(String::as_str));
            for chunk in strings(&vector["chunks"]) {
                tail.push(chunk.as_bytes());
            }
            if vector["eof"].as_bool().expect("eof") {
                tail.finish();
            }
            assert_eq!(
                tail.text(),
                vector["expect"].as_str().expect("expect"),
                "{name}"
            );
        }
    }

    #[test]
    fn 值的位元組被切在_utf8_字元中間也整個遮掉() {
        let value = "密碼值是一二三四五";
        let line = format!("pw={value}!\n");
        let bytes = line.as_bytes();
        for cut in 1..bytes.len() {
            let tail = fed(&[value], &[&bytes[..cut], &bytes[cut..]]);
            tail.finish();
            assert_eq!(tail.text(), "pw=***!", "切在 {cut}");
        }
    }

    #[test]
    fn 遮過的值後面一次只來一個位元組_還是同一段() {
        let value = "密碼密碼密碼密碼";
        for more in 0..="密碼密碼".len() {
            let tail = fed(&[value], &[format!("pw={value}").as_bytes()]);
            for byte in &"密碼密碼".as_bytes()[..more] {
                tail.push(&[*byte]);
                tail.push(&[]);
            }
            assert_eq!(tail.text(), "pw=***", "多 {more} 個位元組");
        }
    }

    #[test]
    fn 不到八個字的值不遮() {
        let tail = fed(&["-y", "short", "abcdefgh"], &[b"-y short abcdefgh\n"]);
        assert_eq!(tail.text(), "-y short ***");
    }

    #[test]
    fn 值被尾段上限切開也不留半截原文() {
        for pad in 0..SECRET.len() + 2 {
            let mut text = format!("{SECRET}{}", "x".repeat(MAX_BYTES - pad));
            text.push('\n');
            let tail = fed(&[SECRET], &[text.as_bytes()]);
            tail.finish();
            let shown = tail.text();
            assert!(
                !shown.contains(&SECRET[SECRET.len() / 2..]),
                "pad {pad}：{shown}"
            );
        }
    }

    #[test]
    fn 尾段只留最後二十行() {
        let text: String = (0..50).map(|n| format!("line {n}\n")).collect();
        let tail = fed(&[], &[text.as_bytes()]);
        let shown = tail.text();
        assert_eq!(shown.lines().count(), MAX_LINES);
        assert!(
            shown.starts_with("line 30\n") && shown.ends_with("line 49"),
            "{shown}"
        );
    }

    #[test]
    fn 一直寫也不超過上限() {
        let tail = StderrTail::new([SECRET]);
        let chunk = format!("{SECRET} {}\n", "y".repeat(1000));
        for _ in 0..10_000 {
            tail.push(chunk.as_bytes());
            assert!(
                tail.held_bytes() <= MAX_BYTES + SECRET.len(),
                "{}",
                tail.held_bytes()
            );
        }
        let shown = tail.text();
        assert!(shown.len() <= MAX_BYTES && !shown.contains(SECRET));
    }

    #[test]
    fn 不合法的_utf8_一直寫也不超過上限() {
        let tail = StderrTail::new([SECRET]);
        let chunk = vec![0x80_u8; 8 * 1024];
        for _ in 0..200 {
            tail.push(&chunk);
            assert!(
                tail.held_bytes() <= MAX_BYTES + SECRET.len() + 3,
                "{}",
                tail.held_bytes()
            );
        }
    }

    #[test]
    fn 沒有換行的一長行只留最後四千位元組() {
        let tail = fed(&[], &["中".repeat(5000).as_bytes()]);
        let shown = tail.text();
        assert!(shown.len() <= MAX_BYTES && shown.chars().all(|c| c == '中'));
    }

    #[test]
    fn 日誌的形式是一行() {
        let tail = fed(&[], &[b"a\nb\x1b[31m\n"]);
        assert_eq!(tail.shown().as_deref(), Some(r#""a\nb\u{1b}[31m""#));
        assert_eq!(StderrTail::new([]).shown(), None);
    }
}
