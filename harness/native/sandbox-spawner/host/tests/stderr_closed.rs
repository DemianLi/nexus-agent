//! stderr 的讀端關了，`nexus-host` 與 `nexus-composition` 的結束碼跟接得到時一樣。

#[path = "../../tests/common/mod.rs"]
mod common;

use common::host::HostProc;
use common::temp_dir;
use nexus_sandbox_spawner::supervisor_protocol::{HostCommand, HostReport, PROTOCOL_VERSION};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// 讀端已關的管線的寫端。別的執行緒正在起子行程時，fork 出去的那一份會讓讀端多活一下，所以寫到 `BrokenPipe` 才交出去：之後不會再有讀端。
fn closed_stderr() -> Stdio {
    let (reader, mut writer) = std::io::pipe().unwrap();
    drop(reader);
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match writer.write(b"x") {
            Err(err) if err.kind() == ErrorKind::BrokenPipe => return writer.into(),
            other => assert!(Instant::now() < deadline, "讀端沒關：{other:?}"),
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// 同一條路走兩次：stderr 接到檔案時要有 `prefix` 開頭的一行，接到讀端已關的管線時結束碼不變。
/// `run` 拿到一個空目錄與要接的 stderr，回結束碼。
fn exits_the_same(tag: &str, prefix: &str, code: i32, run: impl Fn(&Path, Stdio) -> Option<i32>) {
    let dir = temp_dir("nstderr", tag);
    let log = dir.join("stderr");
    let open = run(&dir, File::create(&log).unwrap().into());
    assert_eq!(open, Some(code), "stderr 接得到");
    let text = fs::read_to_string(&log).unwrap();
    assert!(
        text.lines().any(|line| line.starts_with(prefix)),
        "這條路沒寫 stderr：{text:?}"
    );

    let closed = run(&temp_dir("nstderr", tag), closed_stderr());
    assert_eq!(closed, Some(code), "stderr 的讀端已關");
}

fn host_with_plugins(dir: &Path, list: &str, stderr: Stdio) -> HostProc {
    let plugins = dir.join("host-plugins.json");
    fs::write(&plugins, list).unwrap();
    HostProc::spawn_with_stderr(
        &dir.join("host.sock"),
        &["--plugins", plugins.to_str().unwrap()],
        stderr,
    )
}

#[test]
fn a_host_with_bad_arguments_exits_2() {
    exits_the_same("args", "nexus-host: ", 2, |dir, stderr| {
        HostProc::spawn_with_stderr(&dir.join("host.sock"), &["--no-such-flag"], stderr)
            .wait()
            .code()
    });
}

#[test]
fn a_host_with_a_wrong_supervisor_hello_exits_3() {
    exits_the_same("hello", "nexus-host: ", 3, |dir, stderr| {
        let mut host = HostProc::spawn_with_stderr(&dir.join("host.sock"), &[], stderr);
        let version = PROTOCOL_VERSION;
        assert_eq!(host.report(), Some(HostReport::Hello { version }));
        host.command(&HostCommand::Hello {
            version: PROTOCOL_VERSION + 1,
        });
        host.wait().code()
    });
}

#[test]
fn a_host_with_a_broken_plugin_list_reports_it_and_exits_4() {
    exits_the_same("config", "nexus-host: ", 4, |dir, stderr| {
        let mut host = host_with_plugins(dir, "[{", stderr);
        host.hello_only();
        let code = host.wait().code();
        let report = host.report();
        assert!(
            matches!(report, Some(HostReport::ConfigBroken { .. })),
            "結束碼 {code:?}，回報 {report:?}"
        );
        code
    });
}

#[test]
fn a_host_with_the_mcp_plugin_gets_ready_and_exits_0_at_eof() {
    let list = r#"[{"name":"mcp","config":{}}]"#;
    exits_the_same("mcp", "nexus-host: ", 0, |dir, stderr| {
        let mut host = host_with_plugins(dir, list, stderr);
        host.ready_without_table();
        host.close_stdin();
        host.wait().code()
    });
}

#[test]
fn a_composition_with_bad_arguments_exits_2() {
    exits_the_same("composition", "nexus-composition: ", 2, |_, stderr| {
        Command::new(env!("CARGO_BIN_EXE_nexus-composition"))
            .arg("--no-such-flag")
            .stdin(Stdio::null())
            .stderr(stderr)
            .status()
            .unwrap()
            .code()
    });
}
