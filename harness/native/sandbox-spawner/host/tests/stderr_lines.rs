//! 兩個執行檔寫 stderr 時一行一次 `write`（#2727）：監督行程、宿主、組合行程與 per-thread 的前台寫同一條管線，
//! 一行分幾次寫，別人的整行就會插在中間、黏在半行後面。
//!
//! stderr 接到資料報 socket，每次 `write` 各是一個訊息，所以分次寫看得出來。

use std::os::fd::OwnedFd;
use std::os::unix::net::UnixDatagram;
use std::process::{Command, Stdio};
use std::time::Duration;

/// 帶一個不認得的參數起 `program`（印用法就結束），回它對 stderr 的每一次 `write`。
fn stderr_writes(program: &str) -> Vec<String> {
    let (read, write) = UnixDatagram::pair().expect("socketpair");
    read.set_read_timeout(Some(Duration::from_millis(20)))
        .expect("read timeout");
    let mut child = Command::new(program)
        .arg("--no-such-flag")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(OwnedFd::from(write)))
        .spawn()
        .expect("spawn");
    let mut writes = Vec::new();
    let mut buffer = vec![0; 64 * 1024];
    // 邊跑邊讀：佇列滿了寫的那一端會卡住。
    loop {
        let exited = child.try_wait().expect("try_wait").is_some();
        match read.recv(&mut buffer) {
            Ok(n) => writes.push(String::from_utf8_lossy(&buffer[..n]).into_owned()),
            Err(_) if exited => return writes,
            Err(_) => {}
        }
    }
}

#[test]
fn every_stderr_write_ends_with_a_newline() {
    for (program, prefix) in [
        (env!("CARGO_BIN_EXE_nexus-host"), "nexus-host: "),
        (
            env!("CARGO_BIN_EXE_nexus-composition"),
            "nexus-composition: ",
        ),
    ] {
        let writes = stderr_writes(program);
        assert!(
            writes.iter().any(|w| w.starts_with(prefix)),
            "{program} 沒印出任何一行：{writes:?}"
        );
        for write in &writes {
            assert!(write.ends_with('\n'), "{program} 一行分幾次寫：{writes:?}");
        }
    }
}
