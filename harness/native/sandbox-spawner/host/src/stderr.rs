//! 宿主與組合行程寫 stderr 的唯一一條路：整行（含換行）排好，一次寫出（#2727）。
//!
//! stderr 沒有緩衝，`eprintln!` 把字面片段與每個引數各寫一次。監督行程、宿主、組合行程與 per-thread 的前台寫同一條管線，
//! 別人的整行會插在中間、黏在半行後面，讀日誌的認不出那一行。所以一律用 `errln!`，`tests/stderr_lines.rs` 擋別的寫法。

use std::fmt;
use std::io::Write;

macro_rules! errln {
    ($($arg:tt)*) => { $crate::stderr::write_line(format_args!($($arg)*)) };
}

/// 寫不出去（另一頭已經關了）就算了，不 panic。
pub(crate) fn write_line(line: fmt::Arguments<'_>) {
    let _ = std::io::stderr().write_all(format!("{line}\n").as_bytes());
}
