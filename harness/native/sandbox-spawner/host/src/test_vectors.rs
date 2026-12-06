//! 單元測試讀向量檔的小函式。

use crate::json::Value;

pub(crate) fn group<'a>(all: &'a Value, name: &str) -> &'a [Value] {
    all.get(name)
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("向量檔少了 {name}"))
}

pub(crate) fn text<'a>(entry: &'a Value, key: &str) -> &'a str {
    entry
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("{entry:?} 少了 {key}"))
}

pub(crate) fn unhex(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect()
}
