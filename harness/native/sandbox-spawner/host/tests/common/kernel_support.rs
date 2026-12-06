//! `kernel*.rs` 幾支整合測試共用的輔助；每支只用到其中一部分。

use nexus_host::json::{self, Value};
use nexus_host::kernel::{Booting, FiberId, Kernel, Limits, Row, Service, Spec, Subject};
use std::cell::RefCell;
use std::time::Instant;

thread_local! {
    static LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

pub fn log(line: impl Into<String>) {
    LOG.with(|l| l.borrow_mut().push(line.into()));
}

pub fn take_log() -> Vec<String> {
    LOG.with(|l| std::mem::take(&mut *l.borrow_mut()))
}

pub struct Counter(pub i64);
impl Service for Counter {
    const NAME: &'static str = "counter";
}

pub fn kernel() -> (Booting, Instant) {
    let t0 = Instant::now();
    let mut k = Booting::new(Limits::default(), t0);
    k.set_log(|line| log(format!("log:{line}")));
    (k, t0)
}

pub fn row(spec: &Spec, config: &str) -> Row {
    Row::Plugin {
        spec: std::sync::Arc::new(spec.clone()),
        config: cfg(config),
        disabled: false,
    }
}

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
