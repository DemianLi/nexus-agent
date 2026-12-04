//! 讀一份世代檔的時間；記憶體用 `/usr/bin/time` 量這個行程。TS 那一側是 `measure/session-log-read-cli.ts`。
//!
//! `cargo run --release -p nexus-host --example session_log_read -- <世代檔> <session id>`

use std::path::Path;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [path, id] = &args[..] else {
        panic!("用法：session_log_read <世代檔> <session id>");
    };
    let started = Instant::now();
    let (_, prefix) = nexus_host::session_log::read_log(Path::new(path), id).unwrap();
    let ms = started.elapsed().as_secs_f64() * 1000.0;
    println!(
        "rust events={} bytes={} ms={ms:.1}",
        prefix.events, prefix.valid_bytes
    );
}
