//! 組合行程連宿主（`--host-socket`）：測試行程站在監督行程（交 token）與宿主（listen、驗 `hello`）兩個位置。
//! 宿主不在、拒絕、斷線都不結束組合行程，只退避重連；組合行程這一側的服務（橋、`ready`）不受影響。

#![cfg_attr(not(target_os = "linux"), allow(dead_code, unused_imports))]

#[path = "common/composition_rig.rs"]
#[allow(dead_code)]
mod rig;

use nexus_host::host_protocol::{
    decode_client_message, encode_host_message, ClientMessage, HostMessage, RejectCode,
    HOST_PROTOCOL_VERSION,
};
use nexus_host::pair_protocol::PairMessage;
use nexus_sandbox_spawner::protocol::{frame, take_frame};
use nexus_sandbox_spawner::supervisor_protocol::{
    ConversationCommand, ConversationReport, PROTOCOL_VERSION,
};
use rig::{me, Leaf, Rig, GUARD};
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

const TOKEN: &[u8] = b"0123456789abcdef0123456789abcdef";

fn launch(tag: &str, host: Option<&str>) -> Rig {
    Rig::launch("nchost", tag, "front.sock", |dir, command| {
        if let Some(name) = host {
            command.arg("--host-socket").arg(dir.join(name));
        }
    })
}

fn greet(rig: &mut Rig) {
    rig.command(&ConversationCommand::Hello {
        version: PROTOCOL_VERSION,
        token: TOKEN.to_vec(),
        model_requests: 0,
    });
    match rig.next() {
        ConversationReport::Hello { .. } => {}
        other => panic!("第一則回報不是 hello：{other:?}"),
    }
}

fn host_socket(rig: &Rig) -> PathBuf {
    rig.dir.join("host.sock")
}

/// 宿主這一側：接下一條連線，讀客戶端的 `hello`。
fn accept_hello(listener: &UnixListener) -> (UnixStream, ClientMessage) {
    listener.set_nonblocking(true).unwrap();
    let until = Instant::now() + GUARD;
    let mut stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(_) => {
                assert!(Instant::now() < until, "組合行程一直沒連宿主");
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream.set_read_timeout(Some(GUARD)).unwrap();
    let mut buf = Vec::new();
    let mut chunk = [0u8; 256];
    loop {
        if let Some(payload) = take_frame(&mut buf).unwrap() {
            return (stream, decode_client_message(&payload).unwrap());
        }
        let n = stream.read(&mut chunk).unwrap();
        assert!(n > 0, "客戶端沒送 hello 就斷了");
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn answer(stream: &mut UnixStream, message: &HostMessage) {
    stream
        .write_all(&frame(&encode_host_message(message)))
        .unwrap();
}

fn hello_ok() -> HostMessage {
    HostMessage::Hello {
        version: HOST_PROTOCOL_VERSION,
    }
}

fn expected() -> ClientMessage {
    ClientMessage::Hello {
        version: HOST_PROTOCOL_VERSION,
        token: String::from_utf8(TOKEN.to_vec()).unwrap(),
    }
}

/// 組合行程還在服務：葉子連得上橋、登記完，`ready` 送得出來。
fn still_serving(rig: &mut Rig) {
    rig.command(&ConversationCommand::Leaf { pid: me() });
    let mut leaf = Leaf::join_with(rig, rig::Accept::SameVersionOrRetryLater);
    leaf.send(&PairMessage::Register {
        tools: vec!["tool".into()],
        hooks: Vec::new(),
    });
    assert_eq!(rig.next_but_heartbeats(), ConversationReport::Ready);
}

#[test]
fn it_says_hello_to_the_host_with_the_token_the_supervisor_gave() {
    let mut rig = launch("hello", Some("host.sock"));
    let listener = UnixListener::bind(host_socket(&rig)).unwrap();
    greet(&mut rig);
    let (mut host, first) = accept_hello(&listener);
    assert_eq!(first, expected());
    answer(&mut host, &hello_ok());
    assert!(
        rig.wait_stderr("連上宿主（第 1 次）"),
        "{}",
        rig.stderr_text()
    );
    still_serving(&mut rig);
}

#[test]
fn it_keeps_serving_while_the_host_is_absent_and_connects_when_it_appears() {
    let mut rig = launch("absent", Some("host.sock"));
    greet(&mut rig);
    assert!(rig.wait_stderr("連不上宿主"), "{}", rig.stderr_text());
    still_serving(&mut rig);
    assert!(rig.child.try_wait().unwrap().is_none());
    let listener = UnixListener::bind(host_socket(&rig)).unwrap();
    let (mut host, first) = accept_hello(&listener);
    assert_eq!(first, expected());
    answer(&mut host, &hello_ok());
    assert!(
        rig.wait_stderr("連上宿主（第 1 次）"),
        "{}",
        rig.stderr_text()
    );
}

#[test]
fn it_reconnects_after_the_host_hangs_up_and_after_a_rejection() {
    let mut rig = launch("redo", Some("host.sock"));
    let listener = UnixListener::bind(host_socket(&rig)).unwrap();
    greet(&mut rig);
    let (mut host, _) = accept_hello(&listener);
    answer(
        &mut host,
        &HostMessage::Rejected {
            code: RejectCode::RetryLater,
            reason: "token 不對".to_string(),
        },
    );
    drop(host);
    assert!(
        rig.wait_stderr("宿主拒絕這條連線：token 不對"),
        "{}",
        rig.stderr_text()
    );
    let (mut host, again) = accept_hello(&listener);
    assert_eq!(again, expected());
    answer(&mut host, &hello_ok());
    assert!(
        rig.wait_stderr("連上宿主（第 1 次）"),
        "{}",
        rig.stderr_text()
    );
    drop(host);
    let (mut host, third) = accept_hello(&listener);
    assert_eq!(third, expected());
    answer(&mut host, &hello_ok());
    assert!(
        rig.wait_stderr("連上宿主（第 2 次）"),
        "{}",
        rig.stderr_text()
    );
    still_serving(&mut rig);
    assert!(rig.child.try_wait().unwrap().is_none());
}

/// 收到 `quarantined` 的那一條連線之前發生過什麼。
#[derive(Debug, Clone, Copy)]
enum Earlier {
    Nothing,
    /// 被 `retry_later` 拒過一次。
    Rejected,
    /// 連上過，斷線了。
    HungUp,
}

fn stops_once(earlier: Earlier, greeted: bool) {
    let case = format!("{earlier:?}，連上之後才收到：{greeted}");
    let mut rig = launch("quarantined", Some("host.sock"));
    let listener = UnixListener::bind(host_socket(&rig)).unwrap();
    greet(&mut rig);
    let (mut host, _) = accept_hello(&listener);
    let mut ups = 0;
    let mut up = |rig: &Rig, host: &mut UnixStream| {
        ups += 1;
        answer(host, &hello_ok());
        assert!(
            rig.wait_stderr(&format!("連上宿主（第 {ups} 次）")),
            "{case}：{}",
            rig.stderr_text()
        );
    };
    match earlier {
        Earlier::Nothing => {}
        Earlier::Rejected => {
            answer(
                &mut host,
                &HostMessage::Rejected {
                    code: RejectCode::RetryLater,
                    reason: "沒有登記".to_string(),
                },
            );
            (host, _) = accept_hello(&listener);
        }
        Earlier::HungUp => {
            up(&rig, &mut host);
            drop(host);
            (host, _) = accept_hello(&listener);
        }
    }
    if greeted {
        up(&rig, &mut host);
    }
    answer(
        &mut host,
        &HostMessage::Rejected {
            code: RejectCode::Quarantined,
            reason: "沒有登記".to_string(),
        },
    );
    drop(host);
    let line = "這個行程被隔離，不再連宿主（沒有登記）";
    assert!(rig.wait_stderr(line), "{case}：{}", rig.stderr_text());
    // 退避最多排到 400 ms：一秒夠它再連。
    std::thread::sleep(Duration::from_secs(1));
    assert!(listener.accept().is_err(), "{case}：停下之後又連了");
    let stderr = rig.stderr_text();
    assert_eq!(stderr.matches(line).count(), 1, "{case}：{stderr}");
    let retries = usize::from(!matches!(earlier, Earlier::Nothing));
    assert_eq!(
        stderr.matches("後重連").count(),
        retries,
        "{case}：{stderr}"
    );
    still_serving(&mut rig);
}

/// 宿主說這個行程被隔離了：記一行「不再連宿主」，之後不再連，照樣服務。第一條連線就收到、先失敗過、先連上又斷線過（宿主重起走的路），
/// 每一種都在連上之前、連上之後各一輪。
#[test]
fn it_says_once_that_it_stops_connecting_after_a_quarantine() {
    std::thread::scope(|scope| {
        for earlier in [Earlier::Nothing, Earlier::Rejected, Earlier::HungUp] {
            for greeted in [false, true] {
                scope.spawn(move || stops_once(earlier, greeted));
            }
        }
    });
}

#[test]
fn without_a_host_socket_it_never_connects() {
    let mut rig = launch("none", None);
    let listener = UnixListener::bind(host_socket(&rig)).unwrap();
    listener.set_nonblocking(true).unwrap();
    greet(&mut rig);
    still_serving(&mut rig);
    assert!(listener.accept().is_err(), "沒帶 --host-socket 卻連了宿主");
    assert!(!rig.stderr_text().contains("宿主"), "{}", rig.stderr_text());
}

#[test]
fn without_a_host_socket_an_mcp_probe_is_answered_at_once() {
    use nexus_sandbox_spawner::supervisor_protocol::McpProbeOutcome;
    let mut rig = launch("probe-none", None);
    greet(&mut rig);
    rig.command(&ConversationCommand::McpProbe {
        request: 3,
        name: b"docs".to_vec(),
    });
    assert_eq!(
        rig.next_but_heartbeats(),
        ConversationReport::McpProbed {
            request: 3,
            outcome: McpProbeOutcome::Failed {
                code: b"service_error".to_vec(),
                message: "組合行程沒帶 --host-socket，沒有宿主可問"
                    .as_bytes()
                    .to_vec(),
            },
        }
    );
    still_serving(&mut rig);
}
