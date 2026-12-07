//! stderr 沒有緩衝，`eprintln!` 把字面片段與每個引數各寫一次。監督行程、宿主、組合行程與 per-thread 的前台寫同一條管線，
//! 別人的整行會插在中間、黏在半行後面，讀日誌的認不出那一行。

use std::fmt;
use std::io::Write;

macro_rules! errln {
    ($($arg:tt)*) => { $crate::stderr::write_line(format_args!($($arg)*)) };
}

pub(crate) fn write_line(line: fmt::Arguments<'_>) {
    let _ = std::io::stderr().write_all(format!("{line}\n").as_bytes());
}
