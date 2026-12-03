//! stderr 接到資料報 socket，每次 `write` 各是一個訊息，所以分次寫看得出來。

use std::fs;
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixDatagram;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const RUN_LIMIT: Duration = Duration::from_secs(30);

/// 子行程超過 `limit` 還沒結束就殺掉它，回 `Err` 帶已經讀到的。
fn stderr_writes(mut command: Command, limit: Duration) -> Result<Vec<String>, Vec<String>> {
    let (read, write) = UnixDatagram::pair().expect("socketpair");
    read.set_read_timeout(Some(Duration::from_millis(20)))
        .expect("read timeout");
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(OwnedFd::from(write)))
        .spawn()
        .expect("spawn");
    let deadline = Instant::now() + limit;
    let mut writes = Vec::new();
    let mut buffer = vec![0; 64 * 1024];
    // 邊跑邊讀：佇列滿了寫的那一端會卡住。
    loop {
        let exited = child.try_wait().expect("try_wait").is_some();
        match read.recv(&mut buffer) {
            Ok(n) => writes.push(String::from_utf8_lossy(&buffer[..n]).into_owned()),
            Err(_) if exited => return Ok(writes),
            Err(_) => {}
        }
        // 放在讀取之後、每一圈都查：一直印的子行程每次 `recv` 都成功。
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(writes);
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
        let mut command = Command::new(program);
        command.arg("--no-such-flag");
        let writes = stderr_writes(command, RUN_LIMIT).expect("子行程沒在時限內結束");
        assert!(
            writes.iter().any(|w| w.starts_with(prefix)),
            "{program} 沒印出任何一行：{writes:?}"
        );
        for write in &writes {
            assert!(write.ends_with('\n'), "{program} 一行分幾次寫：{writes:?}");
        }
    }
}

#[test]
fn a_silent_hung_child_ends_at_the_limit() {
    let mut command = Command::new("sleep");
    command.arg("60");
    let started = Instant::now();
    assert!(stderr_writes(command, Duration::from_millis(300)).is_err());
    assert!(started.elapsed() < Duration::from_secs(20));
}

#[test]
fn a_child_that_never_stops_printing_ends_at_the_limit() {
    let mut command = Command::new("sh");
    command.args(["-c", "while :; do echo x >&2; done"]);
    let started = Instant::now();
    assert!(stderr_writes(command, Duration::from_millis(300)).is_err());
    assert!(started.elapsed() < Duration::from_secs(20));
}

/// 逐行比字面。整行是註解的不算；行尾註解、區塊註解裡寫到照樣算。
fn names_stderr(line: &str) -> bool {
    !line.trim_start().starts_with("//") && (line.contains("eprint") || line.contains("stderr()"))
}

#[test]
fn the_scan_skips_whole_line_comments_only() {
    for line in [
        r#"    eprintln!("x");"#,
        r#"    eprint!("x");"#,
        "    writeln!(std::io::stderr(), \"x\")",
        "    let x = 1; // eprintln!",
    ] {
        assert!(names_stderr(line), "{line}");
    }
    for line in [
        "// eprintln!",
        "    /// 不要用 `eprintln!`",
        "//! std::io::stderr()",
        r#"    errln!("x");"#,
    ] {
        assert!(!names_stderr(line), "{line}");
    }
}

#[test]
fn only_stderr_rs_writes_to_stderr() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut offenders = Vec::new();
    let mut dirs = vec![src.clone()];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir).expect("read_dir") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                dirs.push(path);
            } else if path != src.join("stderr.rs") {
                let text = fs::read_to_string(&path).expect("read");
                for (n, line) in text.lines().enumerate() {
                    if names_stderr(line) {
                        offenders.push(format!("{}:{} {}", path.display(), n + 1, line.trim()));
                    }
                }
            }
        }
    }
    assert!(offenders.is_empty(), "改用 errln!：{offenders:#?}");
}
