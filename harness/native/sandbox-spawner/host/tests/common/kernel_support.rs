//! `kernel*.rs` 幾支整合測試共用的輔助；每支只用到其中一部分。

use nexus_host::json::{self, Value};
use nexus_host::kernel::{Booting, FiberId, Kernel, Row, Subject};
use std::time::Instant;

pub fn cfg(text: &str) -> Value {
    json::parse(text.as_bytes()).expect("測試設定要是合法 JSON")
}

/// 跑到樹穩定為止（不前進時間）。
pub fn settle(k: &mut Kernel, now: Instant) {
    for _ in 0..50 {
        k.run(now);
        if k.is_settled() {
            return;
        }
    }
    panic!("50 次 run 之內沒有穩定");
}

pub fn find(k: &Kernel, name: &str) -> FiberId {
    k.report()
        .into_iter()
        .find(|r| r.name == name)
        .unwrap_or_else(|| panic!("樹上沒有 {name}"))
        .id
}

pub fn owned(name: &'static str, owner: &str, rows: Vec<Row>) -> Row {
    Row::Group {
        name,
        disabled: false,
        owner: Some(Subject::parse(owner).unwrap()),
        rows,
    }
}

pub fn boot(k: &mut Booting, t0: Instant, rows: &[Row]) {
    k.load(k.root(), rows).unwrap();
    settle(k, t0);
}
