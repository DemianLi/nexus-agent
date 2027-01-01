//! 真的 `nexus-host` 接手 stdin、stdout 上的控制通道：接不起來怎麼結束、收尾時什麼時候放掉。

#![cfg(target_os = "linux")]

#[path = "../../tests/common/mod.rs"]
mod common;

use common::host::{host, HostProc};
use common::{me, temp_dir};
use nexus_host::host_protocol::{
    decode_host_message, encode_client_message, hello, ClientMessage, HostMessage, Side, MAX_FRAME,
};
use nexus_host::mcp::service::SERVICE;
use nexus_sandbox_spawner::protocol::frame;
use nexus_sandbox_spawner::supervisor_protocol::{
    encode_host_report, HostReport, Role, PROTOCOL_VERSION,
};
use serde_json::json;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::process::{Command, Output};
use std::time::{Duration, Instant};

const TOKEN: &str = "00112233445566778899aabbccddeeff";

/// stdin EOF 與 SIGTERM 都不理的 stdio server：宿主要等滿兩段寬限才收得掉它。
const STUBBORN_SERVER: &str = r#"
trap '' TERM
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"server/discover"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Method not found"}}\n' "$id";;
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"fake","version":"0"}}}\n' "$id";;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object"}}]}}\n' "$id";;
  esac
done
exec sleep 600
"#;

fn read_message(stream: &mut UnixStream) -> HostMessage {
    let mut head = [0u8; 4];
    stream.read_exact(&mut head).unwrap();
    let len = u32::from_le_bytes(head) as usize;
    assert!(len <= MAX_FRAME);
    let mut payload = vec![0u8; len];
    stream.read_exact(&mut payload).unwrap();
    decode_host_message(&payload).unwrap()
}

/// 監督行程看到控制通道 EOF 就知道宿主不再收指令，所以宿主一開始收尾就要放掉它，不能拖到 MCP server 收完、行程結束。
#[test]
fn the_control_channel_closes_before_the_mcp_servers_are_reaped() {
    let dir = temp_dir("nhost", "control-eof");
    let plugins = dir.join("host-plugins.json");
    std::fs::write(&plugins, r#"[{"name":"mcp","config":{}}]"#).unwrap();
    let socket = dir.join("host.sock");
    let mut host =
        HostProc::start_with_plugins_and(&socket, &plugins, &["--mcp-stop-grace-ms", "1000"]);
    for fd in [0, 1] {
        let target = std::fs::read_link(format!("/proc/{}/fd/{fd}", host.child.id())).unwrap();
        assert_eq!(target, Path::new("/dev/null"), "fd {fd}");
    }
    host.grant(me(), TOKEN, Role::Conversation, "a");

    let mut stream = UnixStream::connect(&socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream
        .write_all(&frame(&encode_client_message(&hello(TOKEN))))
        .unwrap();
    let greeting = read_message(&mut stream);
    assert!(
        matches!(greeting, HostMessage::Hello { .. }),
        "{greeting:?}"
    );
    let open = ClientMessage::Call {
        side: Side::Client,
        id: 1,
        service: SERVICE.into(),
        method: "open".into(),
        payload: json!({
            "server": {
                "serverName": "fake",
                "connection": {
                    "transport": "stdio",
                    "command": "/bin/sh",
                    "args": ["-c", STUBBORN_SERVER],
                    "env": { "PATH": "/usr/bin:/bin" },
                    "credentialEnv": [],
                },
            },
        }),
    };
    stream
        .write_all(&frame(&encode_client_message(&open)))
        .unwrap();
    // 連上了才會走收線的寬限；`ready` 是 `open` 的最後一塊。
    loop {
        match read_message(&mut stream) {
            HostMessage::Chunk { payload, .. } if payload.get("ready").is_some() => break,
            HostMessage::Chunk { .. } => {}
            other => panic!("{other:?}"),
        }
    }

    host.close_stdin();
    assert_eq!(host.report(), None);
    let closed = Instant::now();
    assert!(host.wait().success(), "{}", host.stderr());
    let reaping = closed.elapsed();
    assert!(reaping > Duration::from_millis(1000), "{reaping:?}");
}

/// 開檔上限是 `limit`、只繼承 0、1、2、stdin 一開始就 EOF 的宿主。
///
/// 起測試的殼可能帶著別的 fd；不關掉，上限就留不到要的那幾個。用 bash：POSIX 的 sh 只關得了一位數的 fd。
fn run_with_open_files(limit: u32) -> Output {
    let script = format!(
        r#"for fd in /proc/$$/fd/*; do fd=${{fd##*/}}; [ "$fd" -le 2 ] || exec {{fd}}>&-; done; ulimit -n {limit}; exec "$0" "$@""#
    );
    Command::new("bash")
        .args(["-c", &script])
        .arg(host())
        .arg("--socket")
        .arg(temp_dir("nhost", "control-dup").join("host.sock"))
        .output()
        .unwrap()
}

/// 0、1、2 之外剛好開得了接手要的兩個，開不了 `/dev/null`：照樣送 `hello`。
#[test]
fn a_host_that_cannot_open_dev_null_still_says_hello() {
    let out = run_with_open_files(5);
    let hello = encode_host_report(&HostReport::Hello {
        version: PROTOCOL_VERSION,
    });
    assert_eq!(out.stdout, frame(&hello));
}

/// 0、1、2 之外只開得了一個，接手 stdin、stdout 要兩個。
#[test]
fn a_control_channel_that_cannot_be_duplicated_exits_1_without_a_hello() {
    let out = run_with_open_files(4);
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
}
