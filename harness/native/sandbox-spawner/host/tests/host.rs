//! 真的 `nexus-host`：測試站在監督行程的位置握手、送身分表，再從各種客戶端連它的 socket。
//!
//! 多數情境由測試行程自己當客戶端（把自己的 pid 登記上去）；要另一個 pid 的用 `examples/host_client`。

#![cfg_attr(not(target_os = "linux"), allow(dead_code, unused_imports))]

#[path = "../../tests/common/mod.rs"]
mod common;
/// 本機 HTTPS 與假 MCP server（`host/tests/common/`）。
#[path = "common/mod.rs"]
mod tls_common;

use common::host::{example, ignores_sigchld, unregistered, violation, HostProc, GRANTED};
use common::{me, temp_dir};
use nexus_host::host_protocol::{
    decode_host_message, encode_client_message, hello, HostMessage, RejectCode,
    HOST_PROTOCOL_VERSION, MAX_FRAME,
};
use nexus_host::json::{self, Value};
use nexus_sandbox_spawner::protocol::frame;
use nexus_sandbox_spawner::supervisor::sweep::read_member;
use nexus_sandbox_spawner::supervisor_protocol::{HostCommand, HostReport, Role, PROTOCOL_VERSION};
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// spawner 在另一個 package，見 `common::built`。
fn spawner() -> std::path::PathBuf {
    common::built("nexus-sandbox-spawner")
}
const TOKEN: &str = "00112233445566778899aabbccddeeff";
const OTHER: &str = "ffeeddccbbaa99887766554433221100";

fn started(tag: &str) -> (PathBuf, HostProc) {
    let socket = temp_dir("nhost", tag).join("host.sock");
    let host = HostProc::start(&socket);
    (socket, host)
}

fn connect(socket: &Path) -> UnixStream {
    let stream = UnixStream::connect(socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream
}

/// 測試行程自己連上、送這些位元組，回宿主的回答；宿主沒回答就斷了回 `None`。
fn exchange(socket: &Path, bytes: &[u8]) -> (UnixStream, Option<HostMessage>) {
    let mut stream = UnixStream::connect(socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream.write_all(bytes).unwrap();
    let reply = read_message(&mut stream);
    (stream, reply)
}

fn read_message(stream: &mut UnixStream) -> Option<HostMessage> {
    let mut head = [0u8; 4];
    stream.read_exact(&mut head).ok()?;
    let mut payload = vec![0u8; u32::from_le_bytes(head) as usize];
    stream.read_exact(&mut payload).ok()?;
    Some(decode_host_message(&payload).unwrap())
}

fn hello_frame(token: &str) -> Vec<u8> {
    frame(&encode_client_message(&hello(token)))
}

fn newer_hello_frame(token: &str) -> Vec<u8> {
    frame(&encode_client_message(
        &nexus_host::host_protocol::ClientMessage::Hello {
            version: HOST_PROTOCOL_VERSION + 1,
            token: token.into(),
        },
    ))
}

/// 前面那些連線都沒報任何東西：送一條壞框，下一筆回報就要是它的 `violation`。多報的不管是哪一種，都排在它前面、先被讀到。
/// 壞框會撤掉測試行程的 pid，所以放在測試最後。`generation` 是那時表上測試行程那一筆的序號，沒有是 0。
fn assert_nothing_reported_before_a_bad_frame(socket: &Path, host: &mut HostProc, generation: u32) {
    let (_, reply) = exchange(socket, &frame(&[0xff]));
    let Some(HostMessage::Rejected { reason, .. }) = reply else {
        panic!("{reply:?}")
    };
    assert_eq!(host.report(), Some(violation(me(), generation, &reason)));
}

fn rejected(reason: &str) -> Option<HostMessage> {
    Some(HostMessage::Rejected {
        code: RejectCode::RetryLater,
        reason: reason.into(),
    })
}

fn quarantined(reason: &str) -> Option<HostMessage> {
    Some(HostMessage::Rejected {
        code: RejectCode::Quarantined,
        reason: reason.into(),
    })
}

fn accepted() -> Option<HostMessage> {
    Some(HostMessage::Hello {
        version: HOST_PROTOCOL_VERSION,
    })
}

/// 斷線了：讀逾時之前讀到 EOF，或對方重設連線。逾時（還連著）與讀到資料都不算。
fn closed(stream: &mut UnixStream) -> bool {
    let mut buf = [0u8; 1];
    match stream.read(&mut buf) {
        Ok(n) => n == 0,
        Err(err) => err.kind() == std::io::ErrorKind::ConnectionReset,
    }
}

/// 這個行程累計用掉的 CPU（clock tick，一般是 10 ms）。
fn cpu_ticks(pid: u32) -> u64 {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    let fields: Vec<&str> = stat.rsplit_once(") ").unwrap().1.split(' ').collect();
    // 括號後第 12、13 欄是 utime、stime（stat 的第 14、15 欄）。
    fields[11].parse::<u64>().unwrap() + fields[12].parse::<u64>().unwrap()
}

/// 開檔數用完：排著的連線接下來就關，宿主不空轉；fd 空出來之後照常收連線。每條連線佔 2 個 fd：剩 1 個時 accept 成功、
/// 複製 fd 失敗，連線當場關掉，碰不到 EMFILE；所以兩個相鄰的上限各跑一次，其中一個剩 0 個、一定走到 EMFILE。
#[cfg(target_os = "linux")]
#[test]
fn running_out_of_fds_closes_queued_connections_instead_of_spinning() {
    for limit in [12, 13] {
        out_of_fds_at(limit);
    }
}

fn out_of_fds_at(limit: u64) {
    let dir = temp_dir("nhost", "emfile");
    let socket = dir.join("host.sock");
    let mut host = HostProc::start_with_open_file_limit(&socket, limit);
    let mut streams: Vec<UnixStream> = (0..8)
        .map(|_| UnixStream::connect(&socket).unwrap())
        .collect();
    std::thread::sleep(Duration::from_millis(200));
    let pid = host.child.id();
    let before = cpu_ticks(pid);
    std::thread::sleep(Duration::from_secs(1));
    let spent = cpu_ticks(pid) - before;
    assert!(spent < 20, "上限 {limit}：宿主 1 秒內用了 {spent} 個 tick");

    for stream in &streams {
        stream
            .set_read_timeout(Some(Duration::from_millis(1000)))
            .unwrap();
    }
    let shed = streams
        .iter_mut()
        .rev()
        .take(4)
        .map(closed)
        .filter(|&c| c)
        .count();
    assert_eq!(shed, 4, "上限 {limit}：排在後面的連線沒被關掉");

    drop(streams);
    host.grant(me(), TOKEN, Role::Conversation, "a");
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let (_stream, reply) = exchange(&socket, &hello_frame(TOKEN));
        if reply == accepted() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "上限 {limit}：fd 空出來之後還是收不了連線：{reply:?}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 違規帶回那條連線所屬那一筆的序號：送過 `hello` 的是驗它時那一筆的，表上那個 pid 之後換了一筆也一樣；還沒送的是表上現在那一筆的。
#[test]
fn a_violation_carries_the_generation_of_the_grant_it_belongs_to() {
    let (socket, mut host) = started("gen");
    host.grant_as(me(), 41, TOKEN, Role::Conversation, "a");
    let (mut stream, reply) = exchange(&socket, &hello_frame(TOKEN));
    assert_eq!(reply, accepted());
    host.grant_as(me(), 42, TOKEN, Role::Conversation, "a");
    stream.write_all(&hello_frame(TOKEN)).unwrap();
    assert_eq!(read_message(&mut stream), quarantined("重複的 hello"));
    assert_eq!(host.report(), Some(violation(me(), 41, "重複的 hello")));

    host.grant_as(me(), 43, TOKEN, Role::Conversation, "a");
    let (_, reply) = exchange(&socket, &hello_frame(OTHER));
    assert_eq!(reply, quarantined("token 不對"));
    assert_eq!(host.report(), Some(violation(me(), 43, "token 不對")));
}

/// 一段時間內沒有任何回應、也沒斷線：讀逾時（還連著）才算，讀到資料或 EOF 都不算。
fn silent_for(stream: &mut UnixStream, wait: Duration) -> bool {
    stream.set_read_timeout(Some(wait)).unwrap();
    let mut buf = [0u8; 1];
    matches!(
        stream.read(&mut buf),
        Err(err) if matches!(err.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut)
    )
}

/// 身分表到齊（`Synced`）之前宿主不讀連線：`hello` 先到也不回，也不報；表（`grant`）來了還是不回；`Synced` 到了才照一般的規則驗：表上有這個 pid，接受。
#[test]
fn a_hello_is_not_answered_until_the_table_is_synced() {
    let dir = temp_dir("nhost", "synced");
    let socket = dir.join("host.sock");
    let mut host = HostProc::spawn(&socket);
    host.ready_without_table();
    let mut stream = UnixStream::connect(&socket).unwrap();
    stream.write_all(&hello_frame(TOKEN)).unwrap();
    let wait = Duration::from_millis(300);
    assert!(silent_for(&mut stream, wait), "表還沒到就回了");
    assert_eq!(host.reports_so_far(), vec![], "表還沒到就報了");
    host.grant(me(), TOKEN, Role::Conversation, "a");
    assert!(silent_for(&mut stream, wait), "只有 grant 還不算到齊");
    host.command(&HostCommand::Synced);
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    assert_eq!(read_message(&mut stream), accepted());
}

/// 空表也要等 `Synced`：到了之後，表上沒有的 pid 才回「沒有登記」、報 `unregistered`。
#[test]
fn an_empty_table_is_also_waited_for_and_then_rejects() {
    let dir = temp_dir("nhost", "synced-empty");
    let socket = dir.join("host.sock");
    let mut host = HostProc::spawn(&socket);
    host.ready_without_table();
    let mut stream = UnixStream::connect(&socket).unwrap();
    stream.write_all(&hello_frame(TOKEN)).unwrap();
    assert!(
        silent_for(&mut stream, Duration::from_millis(300)),
        "表還沒到就回了"
    );
    host.command(&HostCommand::Synced);
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    assert_eq!(read_message(&mut stream), rejected("沒有登記"));
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
}

/// 表一直不來：宿主不自己放行、不報，等了 `HELLO_TIMEOUT` 的連線被斷，斷之前沒回任何框。
#[test]
fn a_connection_waiting_for_a_table_that_never_comes_is_dropped_silently() {
    let dir = temp_dir("nhost", "synced-never");
    let socket = dir.join("host.sock");
    let mut host = HostProc::spawn(&socket);
    host.ready_without_table();
    let mut stream = UnixStream::connect(&socket).unwrap();
    stream.write_all(&hello_frame(TOKEN)).unwrap();
    stream
        .set_read_timeout(Some(nexus_host::host::HELLO_TIMEOUT * 3))
        .unwrap();
    let started = Instant::now();
    assert_eq!(read_message(&mut stream), None, "斷之前不該回任何框");
    assert!(started.elapsed() >= nexus_host::host::HELLO_TIMEOUT / 2);
    assert_eq!(host.reports_so_far(), vec![], "不該報 unregistered");
}

#[test]
fn handshake_then_eof_removes_the_socket_and_exits_0() {
    let (socket, mut host) = started("eof");
    host.close_stdin();
    assert!(host.wait().success());
    assert!(!socket.exists());
}

#[test]
fn a_wrong_supervisor_hello_exits_3_before_binding() {
    for version in [PROTOCOL_VERSION + 1, PROTOCOL_VERSION - 1] {
        let dir = temp_dir("nhost", "ver");
        let socket = dir.join("host.sock");
        let mut host = HostProc::spawn(&socket);
        assert_eq!(
            host.report(),
            Some(HostReport::Hello {
                version: PROTOCOL_VERSION
            })
        );
        host.command(&HostCommand::Hello { version });
        assert_eq!(host.wait().code(), Some(3), "{version}");
        assert!(!socket.exists());
    }
}

#[test]
fn a_granted_pid_with_its_token_gets_hello_and_a_second_hello_is_a_violation() {
    let (socket, mut host) = started("ok");
    host.grant(me(), TOKEN, Role::Conversation, "a");
    let (mut stream, reply) = exchange(&socket, &hello_frame(TOKEN));
    assert_eq!(reply, accepted());
    stream.write_all(&hello_frame(TOKEN)).unwrap();
    assert_eq!(read_message(&mut stream), quarantined("重複的 hello"));
    assert!(closed(&mut stream));
    assert_eq!(
        host.report(),
        Some(violation(me(), GRANTED, "重複的 hello"))
    );
    // 隔離：同一個 pid 再連，表上已經沒有它。
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        rejected("沒有登記")
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
}

#[test]
fn a_wrong_token_or_version_quarantines_the_pid_and_drops_its_other_connections() {
    let (socket, mut host) = started("token");
    host.grant(me(), TOKEN, Role::Front, "");
    let (mut first, reply) = exchange(&socket, &hello_frame(TOKEN));
    assert_eq!(reply, accepted());
    assert_eq!(
        exchange(&socket, &hello_frame(OTHER)).1,
        quarantined("token 不對")
    );
    assert_eq!(host.report(), Some(violation(me(), GRANTED, "token 不對")));
    assert!(closed(&mut first), "隔離時它其他驗過身分的連線要一起斷");
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        rejected("沒有登記")
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));

    host.grant(me(), TOKEN, Role::Front, "");
    assert_eq!(
        exchange(&socket, &newer_hello_frame(TOKEN)).1,
        quarantined("版本不對")
    );
    assert_eq!(host.report(), Some(violation(me(), GRANTED, "版本不對")));
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        rejected("沒有登記"),
        "版本不對也撤 pid"
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
}

#[test]
fn every_invalid_vector_is_rejected_and_the_host_keeps_serving() {
    let vectors = json::parse(include_bytes!("../../host-vectors.json")).unwrap();
    let (socket, mut host) = started("invalid");
    let unhex = |hex: &str| -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    };
    let text =
        |entry: &Value, key: &str| entry.get(key).and_then(Value::as_str).unwrap().to_string();
    for entry in vectors
        .get("invalidMessages")
        .and_then(Value::as_array)
        .unwrap()
    {
        host.grant(me(), TOKEN, Role::Conversation, "a");
        let reason = text(entry, "error");
        let (mut stream, reply) = exchange(&socket, &frame(&unhex(&text(entry, "hex"))));
        assert_eq!(reply, quarantined(&reason), "{}", text(entry, "name"));
        assert!(closed(&mut stream));
        assert_eq!(host.report(), Some(violation(me(), GRANTED, &reason)));
        assert_eq!(
            exchange(&socket, &hello_frame(TOKEN)).1,
            rejected("沒有登記"),
            "{}：pid 撤掉了",
            text(entry, "name")
        );
        assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    }
    for entry in vectors
        .get("invalidFrames")
        .and_then(Value::as_array)
        .unwrap()
    {
        if text(entry, "expect") != "error" {
            continue;
        }
        host.grant(me(), TOKEN, Role::Conversation, "a");
        let (_, reply) = exchange(&socket, &unhex(&text(entry, "hex")));
        assert_eq!(reply, quarantined("框太大"), "{}", text(entry, "name"));
        assert_eq!(host.report(), Some(violation(me(), GRANTED, "框太大")));
        assert_eq!(
            exchange(&socket, &hello_frame(TOKEN)).1,
            rejected("沒有登記"),
            "{}：pid 撤掉了",
            text(entry, "name")
        );
        assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    }
    // 剛好等於上限的框照收：內容是一份合法的 hello，後面補空白補到上限。
    host.grant(me(), TOKEN, Role::Conversation, "a");
    let mut payload = encode_client_message(&hello(TOKEN));
    payload.resize(MAX_FRAME, b' ');
    assert_eq!(exchange(&socket, &frame(&payload)).1, accepted());
    assert!(
        host.child.try_wait().unwrap().is_none(),
        "宿主不因為任何一條連線結束"
    );
}

/// 監督行程收屍之前就把撤銷寫進 pipe；之後才來的連線，不論宿主那時正在做什麼，都要被拒。
#[test]
fn a_hello_after_a_revoke_is_always_rejected() {
    let (socket, mut host) = started("revoke");
    for round in 0..200 {
        host.grant(me(), TOKEN, Role::Conversation, "a");
        let (mut live, reply) = exchange(&socket, &hello_frame(TOKEN));
        assert_eq!(reply, accepted(), "第 {round} 輪");
        host.command(&HostCommand::Revoke { pid: me() });
        assert_eq!(
            exchange(&socket, &hello_frame(TOKEN)).1,
            rejected("沒有登記"),
            "第 {round} 輪"
        );
        assert!(
            closed(&mut live),
            "撤銷時它驗過身分的連線要一起斷（第 {round} 輪）"
        );
        assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    }
    assert_nothing_reported_before_a_bad_frame(&socket, &mut host, 0);
}

/// 撤銷只斷已經驗過身分的連線；連上了、還沒送 `hello` 的，等它送來時一律回 `rejected`，不是不吭聲地斷掉。
#[test]
fn a_revoke_leaves_connections_that_have_not_said_hello_to_be_rejected() {
    let (socket, mut host) = started("pending");
    for round in 0..50 {
        host.grant(me(), TOKEN, Role::Conversation, "a");
        let mut pending = connect(&socket);
        // 後連的這條拿到回答時，先連的那條已經 accept 了（backlog 先進先出）：這裡測的是撤銷時已經 accept 的；
        // 還在 backlog 的見 `a_connection_still_in_the_backlog_at_a_revoke_is_not_verified_against_a_later_grant`。
        let (mut live, reply) = exchange(&socket, &hello_frame(TOKEN));
        assert_eq!(reply, accepted(), "第 {round} 輪");
        host.command(&HostCommand::Revoke { pid: me() });
        assert!(closed(&mut live), "驗過身分的要斷（第 {round} 輪）");
        pending.write_all(&hello_frame(TOKEN)).unwrap();
        assert_eq!(
            read_message(&mut pending),
            rejected("沒有登記"),
            "第 {round} 輪"
        );
        assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    }
}

/// 撤銷之前就連上、還沒送 `hello` 的連線，之後同一個 pid 號碼重新登記（pid 被重用）也不算數：它的 `hello` 一律被拒，
/// 不照新的那一筆驗，免得舊行程留下的連線冒充新行程，或送錯 token 害新行程被隔離。
#[test]
fn a_connection_from_before_a_revoke_is_not_verified_against_a_later_grant() {
    let (socket, mut host) = started("reuse");
    for round in 0..50 {
        host.grant(me(), TOKEN, Role::Conversation, "a");
        let mut pending = connect(&socket);
        // 後連的這條拿到回答時，先連的那條已經 accept 了（backlog 先進先出）：這裡測的是撤銷時已經 accept 的；
        // 還在 backlog 的見 `a_connection_still_in_the_backlog_at_a_revoke_is_not_verified_against_a_later_grant`。
        let (mut live, reply) = exchange(&socket, &hello_frame(TOKEN));
        assert_eq!(reply, accepted(), "第 {round} 輪");
        host.command(&HostCommand::Revoke { pid: me() });
        assert!(closed(&mut live), "第 {round} 輪");
        host.grant(me(), TOKEN, Role::Conversation, "b");
        pending.write_all(&hello_frame(TOKEN)).unwrap();
        assert_eq!(
            read_message(&mut pending),
            rejected("沒有登記"),
            "第 {round} 輪"
        );
        assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    }
}

/// 撤過的連線送來壞框，也只回 `rejected`、報 `unregistered`：不報違規，也不撤同一個 pid 號碼後來的登記，
/// 免得舊行程留下的連線害新行程被隔離。
#[test]
fn a_bad_frame_on_a_revoked_connection_leaves_a_later_grant_alone() {
    let (socket, mut host) = started("revoked-garbage");
    for round in 0..50 {
        host.grant(me(), TOKEN, Role::Conversation, "a");
        let mut pending = connect(&socket);
        let (mut live, reply) = exchange(&socket, &hello_frame(TOKEN));
        assert_eq!(reply, accepted(), "第 {round} 輪");
        host.command(&HostCommand::Revoke { pid: me() });
        assert!(closed(&mut live), "第 {round} 輪");
        host.grant(me(), OTHER, Role::Conversation, "b");
        pending.write_all(&frame(&[0xff])).unwrap();
        let Some(HostMessage::Rejected { code, reason }) = read_message(&mut pending) else {
            panic!("第 {round} 輪")
        };
        assert_eq!(code, RejectCode::RetryLater);
        assert_eq!(
            unregistered(host.report()),
            Some((me(), reason)),
            "第 {round} 輪"
        );
        let (_later, reply) = exchange(&socket, &hello_frame(OTHER));
        assert_eq!(reply, accepted(), "後來的登記還在（第 {round} 輪）");
    }
}

/// 連線數滿了、還排在 listen backlog 裡沒 accept 的連線，撤銷或隔離時也算舊行程的：之後同一個 pid 號碼重新登記，它的 `hello` 照樣被拒。
#[test]
fn a_connection_still_in_the_backlog_at_a_revoke_is_not_verified_against_a_later_grant() {
    raise_fd_limit();
    for (command, reply) in [
        (HostCommand::Revoke { pid: me() }, rejected("沒有登記")),
        (
            HostCommand::Quarantine { pid: me() },
            quarantined("沒有登記"),
        ),
    ] {
        let (socket, mut host) = started("backlog");
        host.grant(me(), TOKEN, Role::Conversation, "a");
        let mut full: Vec<UnixStream> = (0..nexus_host::host::MAX_CONNECTIONS)
            .map(|n| {
                let (stream, hello) = exchange(&socket, &hello_frame(TOKEN));
                assert_eq!(hello, accepted(), "第 {n} 條");
                stream
            })
            .collect();
        // 宿主滿了不 accept：這條停在 backlog。
        let mut queued = connect(&socket);
        host.command(&command);
        host.grant(me(), OTHER, Role::Conversation, "b");
        for stream in &mut full {
            assert!(closed(stream));
        }
        queued.write_all(&hello_frame(OTHER)).unwrap();
        assert_eq!(read_message(&mut queued), reply);
        assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    }
}

/// 宿主一起來就把開檔數的軟上限拉到硬上限：每條連線佔兩個 fd，撤銷時收 backlog 也要收得完，不能靠啟動它的那一方替它拉。
#[cfg(target_os = "linux")]
#[test]
fn the_host_raises_its_open_file_soft_limit_to_the_hard_limit() {
    use std::os::unix::process::CommandExt;
    let dir = temp_dir("nhost", "nofile");
    let mut cmd = Command::new(common::host::host());
    cmd.arg("--socket")
        .arg(dir.join("host.sock"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    // SAFETY: 閉包在 fork 之後只做 `getrlimit`、`setrlimit` 兩個系統呼叫，不配置記憶體、不拿鎖；`rlimit` 只有整數欄位，全零是合法的值。
    unsafe {
        cmd.pre_exec(|| {
            let mut limit: libc::rlimit = std::mem::zeroed();
            libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit);
            limit.rlim_cur = limit.rlim_max.min(64);
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
            Ok(())
        });
    }
    let mut child = cmd.spawn().unwrap();
    // 第一框 `hello` 送出來時，上限已經拉好了。
    let mut head = [0u8; 4];
    child
        .stdout
        .as_mut()
        .unwrap()
        .read_exact(&mut head)
        .unwrap();
    let limits = std::fs::read_to_string(format!("/proc/{}/limits", child.id())).unwrap();
    let line = limits
        .lines()
        .find(|l| l.starts_with("Max open files"))
        .unwrap()
        .to_string();
    let _ = child.kill();
    let _ = child.wait();
    let fields: Vec<&str> = line.split_whitespace().collect();
    assert_eq!(fields[3], fields[4], "{line}");
}

/// 測試行程要開上千條連線：軟上限拉到硬上限（宿主自己會拉）。
fn raise_fd_limit() {
    // SAFETY: `rlimit` 只有整數欄位，全零是合法的值；`limit` 活過兩個呼叫，改的是這個行程自己的上限。
    unsafe {
        let mut limit: libc::rlimit = std::mem::zeroed();
        assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit), 0);
        limit.rlim_cur = limit.rlim_max;
        assert_eq!(libc::setrlimit(libc::RLIMIT_NOFILE, &limit), 0);
    }
}

/// `unregistered` 帶宿主替每條連線編的號，依 accept 的順序遞增，監督行程的警告與宿主自己的 log 才對得起來。
#[test]
fn unregistered_reports_number_each_connection() {
    let (socket, mut host) = started("conn-id");
    let mut ids = Vec::new();
    for _ in 0..3 {
        assert_eq!(
            exchange(&socket, &hello_frame(TOKEN)).1,
            rejected("沒有登記")
        );
        match host.report() {
            Some(HostReport::Unregistered { pid, conn, .. }) => {
                assert_eq!(pid, me());
                ids.push(conn);
            }
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(ids, [1, 2, 3]);
}

/// A⁰（README〈連線身分的狀態表〉）：宿主讀不到連線那一端的 pid。要 `--features test-hooks`（`NEXUS_HOST_TEST_NO_PEER_PID`），
/// CI 會帶；不帶時這幾支會紅，不會跳過。開關是整個宿主行程的，這個宿主的每一條連線都是 A⁰，所以測試行程雖然登記在表上、
/// 連的又是自己，也查不到表：讀得到 pid 的對照連線另開一個宿主（上面那些測試）。
mod peer_pid_unreadable {
    use super::*;

    /// 測試行程登記在表上、token 對：讀得到 pid 的話 `hello` 會被放行。
    fn started(tag: &str) -> (PathBuf, HostProc) {
        let dir = temp_dir("nhost", tag);
        let socket = dir.join("host.sock");
        let mut host = HostProc::start_without_peer_pid(&socket);
        host.grant(me(), TOKEN, Role::Conversation, "a");
        (socket, host)
    }

    /// 壞框：A⁰ 的 `violation` 帶 pid 0、序號 0（沒 `hello` 的連線用 pid 查表，查不到就是 0），也沒有 pid 可撤。
    fn assert_a_bad_frame_is_the_next_report(socket: &Path, host: &mut HostProc) {
        let (mut stream, reply) = exchange(socket, &frame(&[0xff]));
        let Some(HostMessage::Rejected { code, reason }) = reply else {
            panic!("{reply:?}")
        };
        assert_eq!(code, RejectCode::RetryLater);
        assert_eq!(host.report(), Some(violation(0, 0, &reason)));
        assert!(closed(&mut stream));
    }

    #[test]
    fn a_hello_with_the_right_token_is_not_registered_and_reports_pid_0() {
        let (socket, mut host) = started("a0-hello");
        let (mut stream, reply) = exchange(&socket, &hello_frame(TOKEN));
        assert_eq!(reply, rejected("沒有登記"));
        assert!(closed(&mut stream));
        assert_eq!(unregistered(host.report()), Some((0, "沒有登記".into())));
    }

    /// 不看 token 與版本：先看連線的狀態。
    #[test]
    fn a_hello_with_a_wrong_token_or_version_is_also_not_registered() {
        let (socket, mut host) = started("a0-wrong");
        for bytes in [hello_frame(OTHER), newer_hello_frame(TOKEN)] {
            assert_eq!(exchange(&socket, &bytes).1, rejected("沒有登記"));
            assert_eq!(unregistered(host.report()), Some((0, "沒有登記".into())));
        }
        assert_a_bad_frame_is_the_next_report(&socket, &mut host);
    }

    #[test]
    fn a_bad_frame_is_a_violation_of_pid_0_with_nothing_to_revoke() {
        let (socket, mut host) = started("a0-bad-frame");
        assert_a_bad_frame_is_the_next_report(&socket, &mut host);
        // 沒有 pid 可撤：表上測試行程那一筆（型別守，見 README n1）不在這裡驗；下一條連線照樣是 A⁰。
        assert_eq!(
            exchange(&socket, &hello_frame(TOKEN)).1,
            rejected("沒有登記")
        );
        assert_eq!(unregistered(host.report()), Some((0, "沒有登記".into())));
    }

    /// 先在另一條連線送 `hello`，確認開關生效（開關是整個宿主的）：連線自己斷時，不管讀不讀得到 pid 都不報，單看 EOF 分不出開關有沒有開。
    #[test]
    fn a_connection_that_closes_reports_nothing() {
        let (socket, mut host) = started("a0-eof");
        let mut stream = connect(&socket);
        stream.write_all(&hello_frame(TOKEN)).unwrap();
        assert_eq!(read_message(&mut stream), rejected("沒有登記"));
        assert_eq!(unregistered(host.report()), Some((0, "沒有登記".into())));
        drop(stream);
        let silent = UnixStream::connect(&socket).unwrap();
        drop(silent);
        assert_a_bad_frame_is_the_next_report(&socket, &mut host);
    }
}

/// 同一個 pid 再登記一次（對話行程綁了 thread）：整筆換掉。還沒送 `hello` 的照新的那一筆驗，驗過身分的照樣連著，舊 token 不再算數。
/// 連上之後才到的登記也算：驗 `hello` 之前先讀乾淨控制通道。
#[test]
fn a_regrant_replaces_the_token_and_keeps_verified_connections() {
    let (socket, mut host) = started("regrant");
    let mut early = connect(&socket);
    // 後連的拿到回答時，先連的 `early` 已經 accept 了：登記到的時候它是 pid 不在表上的連線，不是還在 backlog。
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        rejected("沒有登記")
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    host.grant(me(), TOKEN, Role::Conversation, "");
    let (mut verified, reply) = exchange(&socket, &hello_frame(TOKEN));
    assert_eq!(reply, accepted());
    let mut pending = connect(&socket);
    assert_eq!(exchange(&socket, &hello_frame(TOKEN)).1, accepted());
    host.grant(me(), OTHER, Role::Conversation, "a");
    early.write_all(&hello_frame(OTHER)).unwrap();
    assert_eq!(read_message(&mut early), accepted(), "連上之後才到的登記");
    pending.write_all(&hello_frame(OTHER)).unwrap();
    assert_eq!(
        read_message(&mut pending),
        accepted(),
        "還沒送 hello 的照新的那一筆驗"
    );
    verified
        .set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    let mut buf = [0u8; 1];
    assert!(
        matches!(verified.read(&mut buf), Err(err) if err.kind() == std::io::ErrorKind::WouldBlock),
        "驗過身分的照樣連著"
    );
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        quarantined("token 不對")
    );
    assert_eq!(host.report(), Some(violation(me(), GRANTED, "token 不對")));
}

/// pid 不在表上、還沒送 `hello` 的連線，撤銷時也記成撤過：之後同一個號碼登記了，它也不照那一筆驗。
#[test]
fn a_connection_from_a_pid_not_on_the_table_is_also_marked_by_a_revoke() {
    let (socket, mut host) = started("unknown-revoked");
    let mut pending = connect(&socket);
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        rejected("沒有登記")
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    host.command(&HostCommand::Revoke { pid: me() });
    host.grant(me(), TOKEN, Role::Conversation, "a");
    pending.write_all(&hello_frame(TOKEN)).unwrap();
    assert_eq!(read_message(&mut pending), rejected("沒有登記"));
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        accepted(),
        "撤銷之後才連的照新的那一筆驗"
    );
}

/// pid 不在表上、也沒被撤過的連線送壞框，是違規：報 `violation`，不是 `unregistered`（只有 `hello` 才問表）。
#[test]
fn a_bad_frame_from_a_pid_that_is_not_on_the_table_is_a_violation() {
    let (socket, mut host) = started("unknown-garbage");
    let mut pending = connect(&socket);
    // 這條拿到回答時，先連的 `pending` 已經 accept 了：宿主自己撤 pid 不收 backlog，還在 backlog 的不會記成撤過。
    let (mut stream, reply) = exchange(&socket, &frame(&[0xff]));
    let Some(HostMessage::Rejected { code, reason }) = reply else {
        panic!("{reply:?}")
    };
    assert_eq!(code, RejectCode::RetryLater);
    assert!(closed(&mut stream));
    assert_eq!(host.report(), Some(violation(me(), 0, &reason)));
    // 表上沒有它可以拿掉；撤 pid 看得到的是同一個 pid 還沒送 `hello` 的連線記成撤過，之後登記了也不照那一筆驗。
    host.grant(me(), TOKEN, Role::Conversation, "a");
    pending.write_all(&hello_frame(TOKEN)).unwrap();
    assert_eq!(read_message(&mut pending), rejected("沒有登記"));
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        accepted(),
        "身分到了之後新的連線收"
    );
}

/// 驗過身分之後送壞框：違規，那個 pid 撤掉，之後再連回 `沒有登記`。
#[test]
fn a_bad_frame_after_hello_quarantines_the_pid() {
    let (socket, mut host) = started("verified-garbage");
    host.grant(me(), TOKEN, Role::Conversation, "a");
    let (mut stream, reply) = exchange(&socket, &hello_frame(TOKEN));
    assert_eq!(reply, accepted());
    stream.write_all(&frame(&[0xff])).unwrap();
    let Some(HostMessage::Rejected { code, reason }) = read_message(&mut stream) else {
        panic!()
    };
    assert_eq!(code, RejectCode::Quarantined);
    assert!(closed(&mut stream));
    assert_eq!(host.report(), Some(violation(me(), GRANTED, &reason)));
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        rejected("沒有登記")
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
}

/// 監督行程說隔離了（`quarantine`）：它驗過身分的連線斷掉，之後送什麼都回 `quarantined`；收屍前的 `revoke` 之後忘掉，同一個 pid 號碼的
/// 新行程在自己的身分到之前連，回 `retry_later`，到了就連得上。
#[test]
fn a_quarantined_pid_is_told_so_until_it_is_revoked() {
    let (socket, mut host) = started("quarantine");
    host.grant(me(), TOKEN, Role::Conversation, "a");
    let (mut live, reply) = exchange(&socket, &hello_frame(TOKEN));
    assert_eq!(reply, accepted());
    host.command(&HostCommand::Quarantine { pid: me() });
    for _ in 0..3 {
        assert_eq!(
            exchange(&socket, &hello_frame(TOKEN)).1,
            quarantined("沒有登記")
        );
        assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    }
    assert!(closed(&mut live));
    let (_, reply) = exchange(&socket, &frame(&[0xff]));
    let Some(HostMessage::Rejected { code, reason }) = reply else {
        panic!("{reply:?}")
    };
    assert_eq!(code, RejectCode::Quarantined);
    assert_eq!(host.report(), Some(violation(me(), 0, &reason)));

    host.command(&HostCommand::Revoke { pid: me() });
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        rejected("沒有登記")
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    host.grant(me(), OTHER, Role::Conversation, "b");
    assert_eq!(exchange(&socket, &hello_frame(OTHER)).1, accepted());

    // 新行程自己再被隔離，跟第一次一樣。
    host.command(&HostCommand::Quarantine { pid: me() });
    assert_eq!(
        exchange(&socket, &hello_frame(OTHER)).1,
        quarantined("沒有登記")
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
}

/// 另一個 pid 的客戶端：起來先等 [`Other::hello`]，才連上、送 `hello`（token 是 [`OTHER`]）。
struct Other(std::process::Child);

impl Other {
    fn start(socket: &Path) -> Other {
        let child = Command::new(example("host_client"))
            .arg("--wait-stdin")
            .arg(socket)
            .arg(OTHER)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        Other(child)
    }

    fn pid(&self) -> u32 {
        self.0.id()
    }

    /// 宿主回它什麼（`examples/host_client.rs` 印的那一行）。
    fn hello(mut self) -> String {
        self.0.stdin.take().unwrap().write_all(b"go\n").unwrap();
        let out = self.0.wait_with_output().unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }
}

/// 送一個壞框，回宿主拒絕它的 `code`；回報的 `violation` 帶測試行程的 pid 與 `generation`。
fn bad_frame_code(socket: &Path, host: &mut HostProc, generation: u32) -> RejectCode {
    let (_, reply) = exchange(socket, &frame(&[0xff]));
    let Some(HostMessage::Rejected { code, reason }) = reply else {
        panic!("{reply:?}")
    };
    assert_eq!(host.report(), Some(violation(me(), generation, &reason)));
    code
}

/// 別的行程登記了、被隔離了，都不算到這個行程頭上：它的身分還沒到，`hello` 與壞框都回 `retry_later`，身分到了就連得上。
#[test]
fn a_pid_waiting_for_its_identity_is_not_judged_by_another_process() {
    let (socket, mut host) = started("other-waiting");
    let other = Other::start(&socket);
    host.grant_as(other.pid(), 7, OTHER, Role::Composition, "b");
    for quarantine in [false, true] {
        if quarantine {
            host.command(&HostCommand::Quarantine { pid: other.pid() });
        }
        assert_eq!(
            exchange(&socket, &hello_frame(OTHER)).1,
            rejected("沒有登記")
        );
        assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
        assert_eq!(
            bad_frame_code(&socket, &mut host, 0),
            RejectCode::RetryLater,
            "別人隔離了：{quarantine}"
        );
    }
    host.grant(me(), TOKEN, Role::Conversation, "a");
    assert_eq!(exchange(&socket, &hello_frame(TOKEN)).1, accepted());
    let pid = other.pid();
    assert_eq!(other.hello(), "host rejected 沒有登記（quarantined）");
    assert_eq!(unregistered(host.report()), Some((pid, "沒有登記".into())));
    // 先前回過它 `retry_later`，不影響身分到了之後的違規。
    assert_eq!(
        bad_frame_code(&socket, &mut host, GRANTED),
        RejectCode::Quarantined
    );
}

/// 撤銷、隔離別的行程，不動這個行程的登記與連線（驗過身分的、還沒送 `hello` 的）；這個行程違規，也不動別人的登記。
#[test]
fn withdrawing_one_pid_leaves_the_other_ones_grant_and_connections() {
    for command in [
        |pid| HostCommand::Revoke { pid },
        |pid| HostCommand::Quarantine { pid },
    ] {
        let (socket, mut host) = started("other-withdrawn");
        let (gone, other) = (Other::start(&socket), Other::start(&socket));
        host.grant(gone.pid(), OTHER, Role::Conversation, "gone");
        host.grant(other.pid(), OTHER, Role::Composition, "b");
        host.grant(me(), TOKEN, Role::Conversation, "a");
        let mut pending = connect(&socket);
        // 這條拿到回答時，先連的 `pending` 已經 accept 了。
        let (mut live, reply) = exchange(&socket, &hello_frame(TOKEN));
        assert_eq!(reply, accepted());
        host.command(&command(gone.pid()));
        pending.write_all(&hello_frame(TOKEN)).unwrap();
        assert_eq!(read_message(&mut pending), accepted());
        assert!(
            silent_for(&mut live, Duration::from_millis(300)),
            "驗過身分的照樣連著"
        );
        assert_eq!(
            bad_frame_code(&socket, &mut host, GRANTED),
            RejectCode::Quarantined
        );
        assert_eq!(other.hello(), "host hello");
    }
}

/// 隔離到自己的 `revoke` 為止：別的行程登記、收屍，都不會讓宿主忘掉它。後來才隔離的也記得住。
#[test]
fn a_quarantine_outlives_the_grants_and_revokes_of_other_pids() {
    let (socket, mut host) = started("other-revoked");
    let (other, later) = (Other::start(&socket), Other::start(&socket));
    host.grant(me(), TOKEN, Role::Conversation, "a");
    host.command(&HostCommand::Quarantine { pid: me() });
    host.command(&HostCommand::Quarantine { pid: later.pid() });
    for command in [
        HostCommand::Quarantine { pid: other.pid() },
        HostCommand::Revoke { pid: other.pid() },
    ] {
        host.command(&command);
        assert_eq!(
            exchange(&socket, &hello_frame(TOKEN)).1,
            quarantined("沒有登記"),
            "{command:?} 之後"
        );
        assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    }
    host.grant(other.pid(), OTHER, Role::Conversation, "b");
    assert_eq!(
        bad_frame_code(&socket, &mut host, 0),
        RejectCode::Quarantined
    );
    assert_eq!(other.hello(), "host hello", "它自己的隔離撤掉了");
    let pid = later.pid();
    assert_eq!(later.hello(), "host rejected 沒有登記（quarantined）");
    assert_eq!(unregistered(host.report()), Some((pid, "沒有登記".into())));
}

/// 連線自己斷（pid 不在表上的、還沒送 `hello` 的、驗過身分的、撤過的）：什麼都不報，表上那一筆不動。撤兩次跟撤一次一樣。
#[test]
fn a_connection_that_closes_reports_nothing_and_leaves_the_grant() {
    let (socket, mut host) = started("eof");
    drop(UnixStream::connect(&socket).unwrap());
    // 宿主讀到上一條的 EOF 不會晚於驗這一條的 `hello`：上一條斷的時候 pid 確實不在表上。
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        rejected("沒有登記")
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    host.grant(me(), TOKEN, Role::Conversation, "a");
    drop(UnixStream::connect(&socket).unwrap());
    let (verified, reply) = exchange(&socket, &hello_frame(TOKEN));
    assert_eq!(reply, accepted());
    drop(verified);
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        accepted(),
        "表上那一筆還在"
    );
    let revoked = UnixStream::connect(&socket).unwrap();
    let mut twice = connect(&socket);
    assert_eq!(exchange(&socket, &hello_frame(TOKEN)).1, accepted());
    host.command(&HostCommand::Revoke { pid: me() });
    host.command(&HostCommand::Revoke { pid: me() });
    host.grant(me(), TOKEN, Role::Conversation, "a");
    // 宿主驗 `twice` 之前先讀乾淨控制通道：它拿到回答時，上面三筆都生效了，之後才連的不會被那兩筆 `revoke` 從 backlog 收走。
    twice.write_all(&hello_frame(TOKEN)).unwrap();
    assert_eq!(
        read_message(&mut twice),
        rejected("沒有登記"),
        "撤兩次照舊是撤過的，不照新的那一筆驗"
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    drop(revoked);
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        accepted(),
        "撤過的連線斷了不撤新的那一筆"
    );
    assert_nothing_reported_before_a_bad_frame(&socket, &mut host, GRANTED);
}

/// 驗 `hello` 先看連線的狀態，再比版本與 token：pid 不在表上、撤過的連線送錯版本與 token 照樣是「沒有登記」，
/// 驗過的連線再送一次 `hello`，版本與 token 都錯也是「重複的 hello」。
#[test]
fn a_hello_is_judged_by_the_connection_state_before_its_version_or_token() {
    let (socket, mut host) = started("hello-order");
    assert_eq!(
        exchange(&socket, &newer_hello_frame(OTHER)).1,
        rejected("沒有登記"),
        "pid 不在表上"
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));

    host.grant(me(), TOKEN, Role::Conversation, "a");
    let (mut verified, reply) = exchange(&socket, &hello_frame(TOKEN));
    assert_eq!(reply, accepted());
    let mut pending = connect(&socket);
    // 這條拿到回答時，先連的 `pending` 已經 accept 了：宿主自己撤 pid 不收 backlog，還在 backlog 的不會記成撤過。
    assert_eq!(exchange(&socket, &hello_frame(TOKEN)).1, accepted());
    verified.write_all(&newer_hello_frame(OTHER)).unwrap();
    assert_eq!(read_message(&mut verified), quarantined("重複的 hello"));
    assert_eq!(
        host.report(),
        Some(violation(me(), GRANTED, "重複的 hello"))
    );

    host.grant(me(), TOKEN, Role::Conversation, "a");
    pending.write_all(&newer_hello_frame(OTHER)).unwrap();
    assert_eq!(
        read_message(&mut pending),
        rejected("沒有登記"),
        "撤過的連線"
    );
    assert_eq!(unregistered(host.report()), Some((me(), "沒有登記".into())));
    assert_eq!(
        exchange(&socket, &hello_frame(TOKEN)).1,
        accepted(),
        "不撤表上那一筆"
    );
}

/// 出廠預設下沒宣告 sandbox 的 MCP stdio 伺服器跑在 `--guard` 底下，沒有 seccomp，連得到 socket；就算拿到了別人的 token，
/// 它的 pid 不在表上，照樣被拒。
#[cfg(target_os = "linux")]
#[test]
fn an_unsandboxed_mcp_server_with_a_stolen_token_is_rejected() {
    let (socket, mut host) = started("guard");
    let mut legit = Command::new(example("host_client"))
        .arg("--wait-stdin")
        .arg(&socket)
        .arg(TOKEN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    host.grant(legit.id(), TOKEN, Role::Conversation, "a");

    let guard = Command::new(spawner())
        .args(["--guard", "--"])
        .arg(example("host_client"))
        .arg(&socket)
        .arg(TOKEN)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let guard_pid = guard.id();
    let out = guard.wait_with_output().unwrap();
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        "host rejected 沒有登記"
    );
    assert_eq!(
        unregistered(host.report()),
        Some((guard_pid, "沒有登記".into()))
    );

    legit.stdin.take().unwrap().write_all(b"go\n").unwrap();
    let out = legit.wait_with_output().unwrap();
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        "host hello",
        "被偷的 token 沒有讓正主被隔離"
    );
    assert!(host.reports_so_far().is_empty());
}

#[test]
fn a_client_that_never_says_hello_is_dropped() {
    let (socket, mut host) = started("silent");
    let mut stream = UnixStream::connect(&socket).unwrap();
    stream
        .set_read_timeout(Some(nexus_host::host::HELLO_TIMEOUT * 3))
        .unwrap();
    let mut buf = [0u8; 1];
    assert_eq!(
        stream.read(&mut buf).unwrap(),
        0,
        "超過 HELLO_TIMEOUT 要被斷"
    );
    assert_nothing_reported_before_a_bad_frame(&socket, &mut host, 0);
}

/// `--plugins` 的清單（`src/host/plugins.rs`）。`test-echo` 只在 `test-hooks` 的建置裡有。
mod plugins {
    use super::*;
    use nexus_host::host::EXIT_CONFIG;

    fn host_with(tag: &str, list: Option<&str>) -> (PathBuf, PathBuf) {
        let dir = temp_dir("nhost", tag);
        let plugins = dir.join("host-plugins.json");
        if let Some(list) = list {
            std::fs::write(&plugins, list).unwrap();
        }
        (dir.join("host.sock"), plugins)
    }

    /// 宿主換完 `hello` 就以設定壞了結束：不送 `ready`、不綁 socket。回它的 stderr。
    fn refused(socket: &Path, plugins: &Path) -> String {
        let mut host = HostProc::spawn_with_plugins(socket, plugins);
        host.hello_only();
        assert_eq!(host.wait().code(), Some(EXIT_CONFIG));
        let Some(HostReport::ConfigBroken { reason }) = host.report() else {
            panic!("要 config-broken")
        };
        assert_eq!(host.report(), None, "設定壞了不送 ready");
        assert!(!socket.exists());
        let stderr = host.stderr();
        let reason = String::from_utf8(reason).expect("config-broken 的原因是 UTF-8");
        assert!(
            stderr.contains(&reason),
            "config-broken 帶的是 log 那句：{reason}\n{stderr}"
        );
        stderr
    }

    #[test]
    fn a_listed_plugin_is_mounted_before_ready() {
        let (socket, plugins) = host_with(
            "plugins-ok",
            Some(r#"[{"name":"test-echo","config":{"greeting":"早"}}]"#),
        );
        let host = HostProc::start_with_plugins(&socket, &plugins);
        let stderr = host.stderr();
        assert!(stderr.contains("test-echo apply：早"), "{stderr}");
        assert!(
            stderr.contains("插件 test-echo：Loading → Active"),
            "{stderr}"
        );
    }

    #[test]
    fn a_missing_list_is_an_empty_tree() {
        let (socket, plugins) = host_with("plugins-missing", None);
        let host = HostProc::start_with_plugins(&socket, &plugins);
        let stderr = host.stderr();
        assert!(stderr.contains("不存在，不掛插件"), "{stderr}");
        assert!(!stderr.contains("test-echo"), "{stderr}");
    }

    #[test]
    fn a_list_that_cannot_be_read_stops_the_host() {
        let (socket, plugins) = host_with("plugins-unreadable", None);
        std::fs::create_dir(&plugins).unwrap();
        let stderr = refused(&socket, &plugins);
        assert!(
            stderr.contains("插件清單壞了") && stderr.contains("讀不了"),
            "{stderr}"
        );
    }

    #[test]
    fn a_malformed_list_stops_the_host() {
        let (socket, plugins) =
            host_with("plugins-bad", Some(r#"[{"name":"test-echo","confg":{}}]"#));
        let stderr = refused(&socket, &plugins);
        assert!(
            stderr.contains("插件清單壞了") && stderr.contains("confg"),
            "{stderr}"
        );
    }

    #[test]
    fn intercept_stops_the_host_and_points_to_binding_params() {
        let (socket, plugins) = host_with(
            "plugins-intercept",
            Some(r#"[{"name":"test-echo","intercept":{}}]"#),
        );
        let stderr = refused(&socket, &plugins);
        assert!(
            stderr.contains("intercept 不做") && stderr.contains("/issues/3407"),
            "{stderr}"
        );
    }

    #[test]
    fn a_config_the_plugin_refuses_leaves_the_host_up_without_it() {
        let (socket, plugins) = host_with(
            "plugins-config",
            Some(r#"[{"name":"test-echo","config":{"greeting":1}}]"#),
        );
        let host = HostProc::start_with_plugins(&socket, &plugins);
        let stderr = host.stderr();
        assert!(
            stderr.contains("插件 test-echo 沒掛：設定不合法：greeting 必須是字串"),
            "{stderr}"
        );
        assert!(!stderr.contains("test-echo apply"), "{stderr}");
    }
}

/// 控制通道的版本是 3：客戶端送 3 進來，宿主判版本不對（報 violation），不當成這一版。
#[test]
fn a_hello_with_the_control_channel_version_is_a_version_mismatch() {
    let (socket, mut host) = started("old-version");
    host.grant(me(), TOKEN, Role::Conversation, "a");
    let old = frame(&encode_client_message(
        &nexus_host::host_protocol::ClientMessage::Hello {
            version: 3,
            token: TOKEN.into(),
        },
    ));
    assert_eq!(exchange(&socket, &old).1, quarantined("版本不對"));
    assert_eq!(host.report(), Some(violation(me(), GRANTED, "版本不對")));
}

/// 驗過身分的連線上的呼叫（`src/host/calls.rs`）。服務是 `test-echo/echo`（`src/host/test_plugin.rs`）。
mod calls {
    use super::*;
    use nexus_host::host::calls::MAX_CALLS;
    use nexus_host::host_protocol::{CallError, ClientMessage, ErrorCode, Side};

    const ECHO: &str = "test-echo/echo";

    /// 掛著 `test-echo` 的宿主，測試行程已經登記。
    fn host(tag: &str) -> (HostProc, PathBuf) {
        let dir = temp_dir("nhost", tag);
        let plugins = dir.join("host-plugins.json");
        std::fs::write(&plugins, r#"[{"name":"test-echo"}]"#).unwrap();
        let socket = dir.join("host.sock");
        let mut host = HostProc::start_with_plugins(&socket, &plugins);
        host.grant(me(), TOKEN, Role::Conversation, "a");
        (host, socket)
    }

    fn connect(socket: &Path) -> UnixStream {
        let (stream, reply) = exchange(socket, &hello_frame(TOKEN));
        assert_eq!(reply, accepted());
        stream
    }

    fn send(stream: &mut UnixStream, message: &ClientMessage) {
        stream
            .write_all(&frame(&encode_client_message(message)))
            .unwrap();
    }

    fn call(stream: &mut UnixStream, id: u64, method: &str, payload: &str) {
        call_to(stream, id, ECHO, method, payload);
    }

    fn call_to(stream: &mut UnixStream, id: u64, service: &str, method: &str, payload: &str) {
        send(
            stream,
            &ClientMessage::Call {
                side: Side::Client,
                id,
                service: service.into(),
                method: method.into(),
                payload: json::parse(payload.as_bytes()).unwrap(),
            },
        );
    }

    fn cancel(stream: &mut UnixStream, id: u64) {
        send(
            stream,
            &ClientMessage::Cancel {
                side: Side::Client,
                id,
            },
        );
    }

    fn ok(id: u64, value: &str) -> Option<HostMessage> {
        Some(HostMessage::Result {
            side: Side::Client,
            id,
            outcome: Ok(json::parse(value.as_bytes()).unwrap()),
        })
    }

    /// 下一框是 `id` 的失敗結果，回它的錯誤碼。
    fn error_code(stream: &mut UnixStream, id: u64) -> ErrorCode {
        match read_message(stream) {
            Some(HostMessage::Result {
                side: Side::Client,
                id: got,
                outcome: Err(CallError { code, .. }),
            }) if got == id => code,
            other => panic!("要 {id} 的失敗結果，收到 {other:?}"),
        }
    }

    fn cancels(stream: &mut UnixStream, id: u64) -> i64 {
        call(stream, id, "cancels", "null");
        match read_message(stream) {
            Some(HostMessage::Result {
                outcome: Ok(value), ..
            }) if value.is_i64() => value.as_i64().unwrap(),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_call_gets_exactly_one_result_and_errors_keep_the_connection() {
        let (_host, socket) = host("call-basic");
        let mut stream = connect(&socket);
        call(&mut stream, 1, "echo", r#"{"a":[1,null,true],"b":"字"}"#);
        assert_eq!(
            read_message(&mut stream),
            ok(1, r#"{"a":[1,null,true],"b":"字"}"#)
        );
        call_to(&mut stream, 2, "nope", "m", "null");
        assert_eq!(error_code(&mut stream, 2), ErrorCode::UnknownService);
        call(&mut stream, 3, "nope", "null");
        assert_eq!(error_code(&mut stream, 3), ErrorCode::UnknownMethod);
        call(&mut stream, 4, "fail", "null");
        assert_eq!(error_code(&mut stream, 4), ErrorCode::ServiceError);
        call(&mut stream, 5, "reject", "null");
        assert_eq!(error_code(&mut stream, 5), ErrorCode::BadPayload);
        // 結束了的 id 可以再用。
        call(&mut stream, 1, "echo", "7");
        assert_eq!(read_message(&mut stream), ok(1, "7"));
    }

    #[test]
    fn a_stream_sends_numbered_chunks_then_its_result() {
        let (_host, socket) = host("call-stream");
        let mut stream = connect(&socket);
        call(&mut stream, 9, "stream", r#"{"count":3}"#);
        for seq in 0..3 {
            assert_eq!(
                read_message(&mut stream),
                Some(HostMessage::Chunk {
                    side: Side::Client,
                    id: 9,
                    seq,
                    payload: Value::from(seq),
                })
            );
        }
        assert_eq!(read_message(&mut stream), ok(9, "3"));
    }

    #[test]
    fn a_stream_that_pushed_chunks_and_is_still_pending_is_polled_again_next_round() {
        let (_host, socket) = host("call-drip");
        let mut stream = connect(&socket);
        let started = std::time::Instant::now();
        // 服務每步只推一塊、不寫時限也不用喚醒 fd：宿主不在下一輪再 poll 的話，推完第一塊就一直掛著，讀到逾時。
        call(&mut stream, 4, "drip", r#"{"count":5}"#);
        for seq in 0..5 {
            assert_eq!(
                read_message(&mut stream),
                Some(HostMessage::Chunk {
                    side: Side::Client,
                    id: 4,
                    seq,
                    payload: Value::from(seq),
                })
            );
        }
        assert_eq!(read_message(&mut stream), ok(4, "5"));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_pending_call_finishes_on_the_deadline_the_service_asks_for() {
        let (_host, socket) = host("call-wait");
        let mut stream = connect(&socket);
        let started = std::time::Instant::now();
        call(&mut stream, 1, "wait", r#"{"ms":200}"#);
        assert_eq!(read_message(&mut stream), ok(1, r#""done""#));
        assert!(started.elapsed() >= Duration::from_millis(200));
    }

    #[test]
    fn a_call_finished_on_another_thread_wakes_the_host_through_its_fd() {
        let (_host, socket) = host("call-later");
        let mut stream = connect(&socket);
        let started = std::time::Instant::now();
        // 服務不寫時限：宿主沒被喚醒 fd 叫醒的話，這一次會一直掛著，讀到逾時。
        call(&mut stream, 1, "later", r#"{"ms":200}"#);
        call(&mut stream, 2, "later", r#"{"ms":50}"#);
        // 宿主卡住超過兩者的差時，兩個會在同一輪做完，先後不定：只比收齊了沒有。
        let got = [read_message(&mut stream), read_message(&mut stream)];
        for id in [1, 2] {
            assert!(got.contains(&ok(id, r#""later""#)), "{got:?}");
        }
        assert!(started.elapsed() >= Duration::from_millis(200));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_cancel_ends_the_call_once_and_a_late_cancel_gets_nothing() {
        let (_host, socket) = host("call-cancel");
        let mut stream = connect(&socket);
        call(&mut stream, 1, "hang", "null");
        cancel(&mut stream, 1);
        assert_eq!(error_code(&mut stream, 1), ErrorCode::Cancelled);
        // 已經結束的與從沒開始的：都不回，下一框就是後面那次呼叫的。
        cancel(&mut stream, 1);
        cancel(&mut stream, 99);
        assert_eq!(cancels(&mut stream, 2), 1);
    }

    #[test]
    fn closing_the_connection_cancels_its_calls_in_the_service() {
        let (_host, socket) = host("call-drop");
        let mut first = connect(&socket);
        call(&mut first, 1, "hang", "null");
        call(&mut first, 2, "hang", "null");
        let mut second = connect(&socket);
        assert_eq!(cancels(&mut second, 1), 0);
        drop(first);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut id = 2;
        while cancels(&mut second, id) != 2 {
            assert!(std::time::Instant::now() < deadline, "斷線之後兩次都要取消");
            std::thread::sleep(Duration::from_millis(20));
            id += 1;
        }
    }

    #[test]
    fn calls_over_the_limit_are_busy_and_the_rest_keep_running() {
        let (_host, socket) = host("call-busy");
        let mut stream = connect(&socket);
        for id in 0..MAX_CALLS as u64 {
            call(&mut stream, id, "hang", "null");
        }
        call(&mut stream, 1000, "echo", "null");
        assert_eq!(error_code(&mut stream, 1000), ErrorCode::Busy);
        cancel(&mut stream, 0);
        assert_eq!(error_code(&mut stream, 0), ErrorCode::Cancelled);
        call(&mut stream, 1001, "echo", "null");
        assert_eq!(read_message(&mut stream), ok(1001, "null"));
    }

    #[test]
    fn oversized_results_and_chunks_become_too_large() {
        let (_host, socket) = host("call-large");
        let mut stream = connect(&socket);
        call(&mut stream, 1, "big", "null");
        assert_eq!(error_code(&mut stream, 1), ErrorCode::TooLarge);
        call(&mut stream, 2, "big-chunk", "null");
        assert_eq!(error_code(&mut stream, 2), ErrorCode::TooLarge);
        call(&mut stream, 3, "unary-chunk", "null");
        assert_eq!(error_code(&mut stream, 3), ErrorCode::ServiceError);
        assert_eq!(
            cancels(&mut stream, 4),
            2,
            "宿主收尾時，掛著的那兩次要在服務那邊取消"
        );
    }

    #[test]
    fn an_event_goes_only_to_the_connection_the_service_names() {
        let (_host, socket) = host("call-event");
        let mut first = connect(&socket);
        let mut second = connect(&socket);
        call(&mut first, 1, "emit", r#"{"n":1}"#);
        let event = Some(HostMessage::Event {
            service: ECHO.into(),
            topic: "ping".into(),
            payload: json::parse(br#"{"n":1}"#).unwrap(),
        });
        assert_eq!(read_message(&mut first), ok(1, "null"));
        assert_eq!(read_message(&mut first), event);
        // 第二條沒收到事件：它的下一框就是它自己這次呼叫的結果。
        call(&mut second, 2, "echo", "2");
        assert_eq!(read_message(&mut second), ok(2, "2"));
    }

    /// 不讀回答的連線，宿主也不再讀它：送的一方卡住，別的連線照常；讀走之後每個 `id` 照樣剛好一框。
    #[test]
    fn a_connection_that_does_not_read_is_not_read_either() {
        // 十萬個呼叫的回答遠超過 OUTBOX_PAUSE 加兩邊 socket 的緩衝，宿主不停讀就一定送得完。
        const CALLS: u64 = 100_000;
        let (_host, socket) = host("call-backpressure");
        let mut stream = connect(&socket);
        let frames: Vec<u8> = (0..CALLS)
            .flat_map(|id| {
                frame(&encode_client_message(&ClientMessage::Call {
                    side: Side::Client,
                    id,
                    service: "nope".into(),
                    method: "m".into(),
                    payload: Value::Null,
                }))
            })
            .collect();
        stream.set_nonblocking(true).unwrap();
        let mut sent = 0;
        let mut progressed = Instant::now();
        while sent < frames.len() && progressed.elapsed() < Duration::from_secs(1) {
            match stream.write(&frames[sent..]) {
                Ok(n) => {
                    sent += n;
                    progressed = Instant::now();
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(err) => panic!("{err}"),
            }
        }
        assert!(
            sent < frames.len(),
            "宿主一直在讀：{CALLS} 個呼叫全送出去了"
        );

        let mut other = connect(&socket);
        call(&mut other, 1, "echo", "1");
        assert_eq!(read_message(&mut other), ok(1, "1"));

        stream.set_nonblocking(false).unwrap();
        let mut writer = stream.try_clone().unwrap();
        let rest = std::thread::spawn(move || writer.write_all(&frames[sent..]).unwrap());
        for id in 0..CALLS {
            assert_eq!(error_code(&mut stream, id), ErrorCode::UnknownService);
        }
        rest.join().unwrap();
    }

    /// 事件排到上限就斷掉那條連線，不悄悄丟；上限以內的照送，別的連線不受影響。
    #[test]
    fn a_connection_whose_events_pile_up_is_dropped() {
        let (_host, socket) = host("call-event-limit");
        let mut small = connect(&socket);
        call(&mut small, 1, "burst", r#"{"count":5,"bytes":200000}"#);
        assert_eq!(read_message(&mut small), ok(1, "null"));
        for _ in 0..5 {
            assert!(matches!(
                read_message(&mut small),
                Some(HostMessage::Event { .. })
            ));
        }

        let mut flooded = connect(&socket);
        call(&mut flooded, 1, "burst", r#"{"count":20,"bytes":200000}"#);
        // 先不讀：宿主一口氣排 20 個事件，排到上限時這條連線還沒讀走多少。
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(read_message(&mut flooded), ok(1, "null"));
        let mut events = 0;
        while let Some(message) = read_message(&mut flooded) {
            assert!(matches!(message, HostMessage::Event { .. }), "{message:?}");
            events += 1;
        }
        assert!(events < 20, "20 個事件全送到了");

        call(&mut small, 2, "echo", "2");
        assert_eq!(read_message(&mut small), ok(2, "2"));
    }

    #[test]
    fn chunks_of_one_step_past_the_bound_end_the_call() {
        let (_host, socket) = host("call-flood");
        let mut stream = connect(&socket);
        call(&mut stream, 3, "flood", "null");
        // flood 一步推五塊、每塊約 250 KB：前四塊加起來還在 OUTBOX_PAUSE 以內照送，第五塊起不送。
        for seq in 0..4 {
            assert!(matches!(
                read_message(&mut stream),
                Some(HostMessage::Chunk { id: 3, seq: got, .. }) if got == seq
            ));
        }
        assert_eq!(error_code(&mut stream, 3), ErrorCode::ServiceError);
        assert_eq!(
            cancels(&mut stream, 4),
            1,
            "超過上限收尾時，還掛著的 flood 要在服務那邊取消"
        );
    }

    #[test]
    fn an_empty_tree_answers_unknown_service() {
        let (socket, mut host) = started("call-empty");
        host.grant(me(), TOKEN, Role::Conversation, "a");
        let mut stream = connect(&socket);
        call(&mut stream, 1, "echo", "null");
        assert_eq!(error_code(&mut stream, 1), ErrorCode::UnknownService);
    }

    /// 違規之後宿主撤掉這個 pid，所以每一種各用一個宿主。
    fn violates(tag: &str, script: impl FnOnce(&Path) -> UnixStream, reason: &str) {
        let (mut host, socket) = host(tag);
        let mut stream = script(&socket);
        assert_eq!(read_message(&mut stream), quarantined(reason));
        assert!(closed(&mut stream));
        assert_eq!(host.report(), Some(violation(me(), GRANTED, reason)));
    }

    #[test]
    fn a_call_before_hello_is_a_violation() {
        violates(
            "call-early",
            |socket| {
                let mut stream = UnixStream::connect(socket).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .unwrap();
                call(&mut stream, 1, "echo", "null");
                stream
            },
            "還沒 hello",
        );
    }

    #[test]
    fn a_call_from_the_host_side_is_a_violation() {
        violates(
            "call-side",
            |socket| {
                let mut stream = connect(socket);
                send(
                    &mut stream,
                    &ClientMessage::Cancel {
                        side: Side::Host,
                        id: 1,
                    },
                );
                stream
            },
            "宿主還不收反方向的呼叫",
        );
    }

    #[test]
    fn reusing_a_running_id_is_a_violation() {
        violates(
            "call-dup",
            |socket| {
                let mut stream = connect(socket);
                call(&mut stream, 1, "hang", "null");
                call(&mut stream, 1, "echo", "null");
                stream
            },
            "重複的呼叫編號",
        );
    }

    /// 插件 `mcp`（`src/mcp/service.rs`）：對本機 HTTPS 的假 MCP server，經宿主連線 open、call。
    mod mcp {
        use super::*;
        use crate::tls_common::fake_mcp::{big_text, handler, stall_initialize, FakeMcp, Sessions};
        use crate::tls_common::{
            fixture, ConnectProxy, PlainServer, ProxyMode, RefusedPort, Request, Response,
            TlsServer,
        };
        use nexus_host::mcp::service::{
            NO_ROOTS, NO_ROOTS_PROXY, PIECES_PER_STEP, PIECE_BYTES, SERVICE,
        };
        use serde_json::json;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        struct Fake {
            port: u16,
            log: Arc<Mutex<Vec<Request>>>,
        }

        fn fake(tools: &[&str]) -> Fake {
            let log: Arc<Mutex<Vec<Request>>> = Arc::default();
            let server =
                TlsServer::start(handler(FakeMcp::with_tools(false, tools), Arc::clone(&log)));
            Fake {
                port: server.port,
                log,
            }
        }

        /// 掛著 `mcp` 的宿主，根憑證是夾具的 CA。
        fn host(tag: &str) -> (HostProc, PathBuf) {
            host_with(tag, serde_json::json!({ "roots": fixture("ca-a.pem") }))
        }

        /// 掛著 `mcp` 的宿主，插件的設定是 `config`。
        fn host_with(tag: &str, config: Value) -> (HostProc, PathBuf) {
            let dir = temp_dir("nhost", tag);
            let plugins = dir.join("host-plugins.json");
            let list = serde_json::json!([{ "name": "mcp", "config": config }]);
            std::fs::write(&plugins, list.to_string()).unwrap();
            let socket = dir.join("host.sock");
            let mut host = HostProc::start_with_plugins(&socket, &plugins);
            host.grant(me(), TOKEN, Role::Conversation, "a");
            (host, socket)
        }

        fn server(port: u16) -> String {
            at(&format!("https://localhost:{port}/mcp"), json!({}))
        }

        /// `open` 的酬載：一台網址是 `url` 的 HTTP server，`extra` 的欄位併進 `server`。
        fn at(url: &str, extra: Value) -> String {
            let mut server = json!({
                "serverName": "fake",
                "connection": { "transport": "http", "url": url },
            });
            for (key, value) in extra.as_object().expect("物件") {
                server[key] = value.clone();
            }
            json!({ "server": server }).to_string()
        }

        type Piece = (u64, Value);

        /// 讀 `id` 的塊，直到 `stop` 說停（open 的 `ready`）或收到 `id` 的結果。別的 id 的框不該出現。
        fn read_pieces(
            stream: &mut UnixStream,
            id: u64,
            stop: impl Fn(&Value) -> bool,
        ) -> (Vec<Piece>, Option<Result<Value, CallError>>) {
            let mut pieces = Vec::new();
            loop {
                match read_message(stream) {
                    Some(HostMessage::Chunk {
                        id: got,
                        seq,
                        payload,
                        ..
                    }) if got == id => {
                        let done = stop(&payload);
                        pieces.push((seq, payload));
                        if done {
                            return (pieces, None);
                        }
                    }
                    Some(HostMessage::Result {
                        id: got, outcome, ..
                    }) if got == id => return (pieces, Some(outcome)),
                    other => panic!("要 {id} 的框，收到 {other:?}"),
                }
            }
        }

        /// 對話行程那一側該做的拼回：序號要從 0 連續，字串塊接起來，塊數與位元組數要對上 `summary`。
        fn reassemble(pieces: &[Piece], summary: &Value) -> Result<String, String> {
            let mut text = String::new();
            for (i, (seq, payload)) in pieces.iter().enumerate() {
                if *seq != i as u64 {
                    return Err(format!("第 {i} 塊的序號是 {seq}"));
                }
                text.push_str(payload.as_str().ok_or("不是字串塊")?);
            }
            if summary["chunks"].as_u64() != Some(pieces.len() as u64)
                || summary["bytes"].as_u64() != Some(text.len() as u64)
            {
                return Err(format!(
                    "{} 塊 {} 位元組，對不上 {summary}",
                    pieces.len(),
                    text.len()
                ));
            }
            Ok(text)
        }

        /// open 到 `ready`，回拼好的清單文件。
        fn open(stream: &mut UnixStream, id: u64, port: u16) -> Value {
            open_with(stream, id, &server(port))
        }

        /// 同 [`open`]，`payload` 是整份 `open` 的酬載。
        fn open_with(stream: &mut UnixStream, id: u64, payload: &str) -> Value {
            call_to(stream, id, SERVICE, "open", payload);
            let (mut pieces, outcome) = read_pieces(stream, id, |p| p.get("ready").is_some());
            assert_eq!(outcome, None, "open 不該收尾");
            let (_, ready) = pieces.pop().unwrap();
            let text = reassemble(&pieces, &ready["ready"]).expect("清單拼得回來");
            serde_json::from_str(&text).expect("清單是 JSON")
        }

        fn call_tool(stream: &mut UnixStream, id: u64, open: u64, name: &str, arguments: Value) {
            call_params(
                stream,
                id,
                open,
                &serde_json::json!({ "name": name, "arguments": arguments }),
            );
        }

        /// 一次 `tools/call`，`params` 整份由呼叫端給（反問的第二輪要帶 `inputResponses`、`requestState`）。
        fn call_params(stream: &mut UnixStream, id: u64, open: u64, params: &Value) {
            let payload = serde_json::json!({
                "open": open,
                "method": "tools/call",
                "params": params.to_string(),
            });
            call_to(stream, id, SERVICE, "call", &payload.to_string());
        }

        /// 讀 `id` 這次 `call` 的結果，拼回成 JSON。
        fn result_of(stream: &mut UnixStream, id: u64) -> Value {
            let (pieces, outcome) = read_pieces(stream, id, |_| false);
            let summary = outcome.expect("要收尾").expect("成功");
            let text = reassemble(&pieces, &summary).expect("拼得回來");
            serde_json::from_str(&text).expect("結果是 JSON")
        }

        /// `open` 以錯收尾：回錯誤碼與訊息。
        fn open_refused(stream: &mut UnixStream, id: u64, payload: &str) -> CallError {
            call_to(stream, id, SERVICE, "open", payload);
            let (pieces, outcome) = read_pieces(stream, id, |p| p.get("ready").is_some());
            assert!(pieces.is_empty(), "被拒的 open 不送塊：{pieces:?}");
            outcome.expect("要收尾").expect_err("要被拒")
        }

        fn cancelled_notices(log: &Mutex<Vec<Request>>) -> usize {
            log.lock()
                .unwrap()
                .iter()
                .filter(|r| String::from_utf8_lossy(&r.body).contains("notifications/cancelled"))
                .count()
        }

        /// 掛著 `mcp`、帶 `--mcp-composition-only` 的宿主，表上本測試行程的角色是 `role`。`servers` 是 `fake` 這一列的範本，指到 `port`。
        fn composition_only_host(tag: &str, role: Role) -> (HostProc, PathBuf) {
            composition_only_host_with(tag, role, json!({}))
        }

        /// 同 [`composition_only_host`]，`extra` 的欄位併進插件的設定（`servers`、`credentials`）。
        fn composition_only_host_with(tag: &str, role: Role, extra: Value) -> (HostProc, PathBuf) {
            let dir = temp_dir("nhost", tag);
            let plugins = dir.join("host-plugins.json");
            let mut config = json!({ "roots": fixture("ca-a.pem") });
            for (key, value) in extra.as_object().expect("物件") {
                config[key] = value.clone();
            }
            let list = serde_json::json!([{ "name": "mcp", "config": config }]);
            std::fs::write(&plugins, list.to_string()).unwrap();
            let socket = dir.join("host.sock");
            let mut host =
                HostProc::start_with_plugins_and(&socket, &plugins, &["--mcp-composition-only"]);
            host.grant_as(me(), 9, TOKEN, role, "a");
            (host, socket)
        }

        /// 一台指到 `port` 的 http server 的範本，授權 header 引用憑證 `FAKE_TOKEN`。
        fn named_row(port: u16) -> Value {
            json!({ "server": {
                "serverName": "fake",
                "connection": {
                    "transport": "http",
                    "url": format!("https://localhost:{port}/mcp"),
                    "headers": { "Authorization": { "credential": "FAKE_TOKEN", "prefix": "Bearer " } },
                },
            } })
        }

        fn open_name(name: &str) -> String {
            json!({ "name": name }).to_string()
        }

        /// 受管憑證檔（權限 0600）。
        fn credentials_file(tag: &str, body: &str) -> PathBuf {
            use std::os::unix::fs::PermissionsExt;
            let path = temp_dir("ncred", tag).join(".credentials.yaml");
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
            path
        }

        #[test]
        fn 帶_mcp_composition_only_時組合行程經名字_open_再_call_放行() {
            let fake = fake(&["a"]);
            let creds = credentials_file(
                "comp-call",
                "version: 1\nrefs:\n  FAKE_TOKEN: token-0123456789\n",
            );
            let (_host, socket) = composition_only_host_with(
                "mcp-roles-comp",
                Role::Composition,
                json!({ "servers": { "fake": named_row(fake.port) }, "credentials": creds }),
            );
            let mut stream = connect(&socket);
            assert_eq!(
                open_with(&mut stream, 1, &open_name("fake"))["tools"][0]["name"],
                "a"
            );
            call_tool(&mut stream, 2, 1, "a", json!({}));
            result_of(&mut stream, 2);
            call_to(
                &mut stream,
                3,
                SERVICE,
                "call",
                r#"{"open":99,"method":"tools/call","params":"{}"}"#,
            );
            let (_, outcome) = read_pieces(&mut stream, 3, |_| false);
            assert_eq!(
                outcome.expect("要收尾").expect_err("沒有綁定").code,
                ErrorCode::BadPayload,
                "server 那一側的錯跟 denied 分得開"
            );
        }

        #[test]
        fn 帶_mcp_composition_only_時不是物件的設定照舊被拒收_不會被改成合法() {
            let dir = temp_dir("nhost", "mcp-bad-config");
            let plugins = dir.join("host-plugins.json");
            std::fs::write(&plugins, r#"[{"name":"mcp","config":[]}]"#).unwrap();
            let socket = dir.join("host.sock");
            let mut host =
                HostProc::start_with_plugins_and(&socket, &plugins, &["--mcp-composition-only"]);
            host.grant_as(me(), 9, TOKEN, Role::Composition, "a");
            let mut stream = connect(&socket);
            let refused = open_refused(&mut stream, 1, &open_name("fake"));
            assert_eq!(
                refused.code,
                ErrorCode::UnknownService,
                "壞設定的 mcp 不該掛起來：{refused:?}"
            );
        }

        #[test]
        fn 帶_mcp_composition_only_時對話行程叫_mcp_client_被拒_連線不斷_稽核有一筆() {
            let fake = fake(&["a"]);
            let (mut host, socket) = composition_only_host("mcp-roles-conv", Role::Conversation);
            let mut stream = connect(&socket);
            let refused = open_refused(&mut stream, 1, &server(fake.port));
            assert_eq!(refused.code, ErrorCode::Denied, "{refused:?}");
            call_to(
                &mut stream,
                2,
                SERVICE,
                "call",
                r#"{"open":1,"method":"tools/call","params":"{}"}"#,
            );
            let (_, outcome) = read_pieces(&mut stream, 2, |_| false);
            assert_eq!(
                outcome.expect("要收尾").expect_err("被拒").code,
                ErrorCode::Denied
            );
            for method in ["open", "call"] {
                match host.report() {
                    Some(HostReport::Denied {
                        pid,
                        generation,
                        service,
                        method: got,
                    }) => {
                        assert_eq!((pid, generation), (me(), 9));
                        assert_eq!(service, SERVICE.as_bytes());
                        assert_eq!(got, method.as_bytes());
                    }
                    other => panic!("要 denied，收到 {other:?}"),
                }
            }
        }

        #[test]
        fn 帶_mcp_composition_only_時_open_只收名字_整列_server_被拒() {
            let fake = fake(&["a"]);
            let (_host, socket) = composition_only_host_with(
                "mcp-names-only",
                Role::Composition,
                json!({ "servers": { "fake": named_row(fake.port) } }),
            );
            let mut stream = connect(&socket);
            let refused = open_refused(&mut stream, 1, &server(fake.port));
            assert_eq!(refused.code, ErrorCode::BadPayload, "{refused:?}");
            assert!(
                refused.message.contains("只收 server 的名字"),
                "{refused:?}"
            );
            assert!(
                fake.log.lock().unwrap().is_empty(),
                "被拒的 open 不該連到 server"
            );
        }

        #[test]
        fn open_的名字不認得_或那一列不能用_回的錯分得開_也不連線() {
            let fake = fake(&["a"]);
            let wrapped = json!({ "server": {
                "serverName": "boxed",
                "connection": { "transport": "stdio", "command": "/bin/sh", "env": {} },
            }, "wrap": "sandbox" });
            let (_host, socket) = composition_only_host_with(
                "mcp-names-unavailable",
                Role::Composition,
                json!({ "servers": { "fake": named_row(fake.port), "boxed": wrapped } }),
            );
            let mut stream = connect(&socket);
            let unknown = open_refused(&mut stream, 1, &open_name("nope"));
            assert_eq!(unknown.code, ErrorCode::BadPayload, "{unknown:?}");
            assert!(unknown.message.contains("nope"), "{unknown:?}");
            let boxed = open_refused(&mut stream, 2, &open_name("boxed"));
            assert_eq!(boxed.code, ErrorCode::ServiceError, "{boxed:?}");
            assert!(boxed.message.contains("沒有沙箱"), "{boxed:?}");
            let both = open_refused(
                &mut stream,
                3,
                &json!({ "name": "fake", "server": {} }).to_string(),
            );
            assert_eq!(both.code, ErrorCode::BadPayload, "{both:?}");
            for (id, field, value) in [
                (4, "mustConnect", json!(true)),
                (5, "elicitation", json!(1)),
            ] {
                let refused = open_refused(
                    &mut stream,
                    id,
                    &json!({ "name": "fake", field: value }).to_string(),
                );
                assert_eq!(refused.code, ErrorCode::BadPayload, "{refused:?}");
                assert!(refused.message.contains(field), "{refused:?}");
            }
            assert!(fake.log.lock().unwrap().is_empty(), "這幾次都不該連線");
        }

        #[test]
        fn 憑證由宿主從受管檔讀_沒有的名字以憑證名報錯_改了檔下一次_open_就用新的() {
            let fake = fake(&["a"]);
            let creds = credentials_file("cred", "version: 1\nrefs:\n  OTHER: other-0123456789\n");
            let (_host, socket) = composition_only_host_with(
                "mcp-names-credentials",
                Role::Composition,
                json!({ "servers": { "fake": named_row(fake.port) }, "credentials": creds }),
            );
            let mut stream = connect(&socket);
            let missing = open_refused(&mut stream, 1, &open_name("fake"));
            assert_eq!(missing.code, ErrorCode::ServiceError, "{missing:?}");
            assert!(missing.message.contains("FAKE_TOKEN"), "{missing:?}");
            assert!(!missing.message.contains("other-0123456789"), "{missing:?}");

            std::fs::write(
                &creds,
                "version: 1\nrefs:\n  FAKE_TOKEN: \"  token-0123456789  \"\n",
            )
            .unwrap();
            assert_eq!(
                open_with(&mut stream, 2, &open_name("fake"))["tools"][0]["name"],
                "a"
            );
            let log = fake.log.lock().unwrap();
            let authorization: Vec<_> = log
                .iter()
                .filter_map(|r| r.header("authorization"))
                .collect();
            assert!(!authorization.is_empty(), "沒送授權 header");
            assert!(
                authorization
                    .iter()
                    .all(|a| *a == "Bearer token-0123456789"),
                "{authorization:?}"
            );
        }

        #[test]
        fn 憑證太短_與同一個_header_寫兩次_照訊息改就連得上() {
            let fake = fake(&["a"]);
            let creds = credentials_file(
                "advice",
                "version: 1\nrefs:\n  SHORT: FAKE123\n  FAKE_TOKEN: token-0123456789\n",
            );
            let row = |headers: Value| {
                let mut row = named_row(fake.port);
                row["server"]["connection"]["headers"] = headers;
                row
            };
            let reference = |name: &str| json!({ "credential": name, "prefix": "Bearer " });
            let (_host, socket) = composition_only_host_with(
                "mcp-names-advice",
                Role::Composition,
                json!({
                    "servers": {
                        "short": row(json!({ "Authorization": reference("SHORT") })),
                        "twice": row(json!({
                            "Authorization": reference("FAKE_TOKEN"),
                            "authorization": reference("FAKE_TOKEN"),
                        })),
                        "fixed": row(json!({ "Authorization": reference("FAKE_TOKEN") })),
                    },
                    "credentials": creds,
                }),
            );
            let mut stream = connect(&socket);
            for (call, name, expect) in [
                (1, "short", "請換成較長的憑證。"),
                (2, "twice", "是同一個 header 寫了兩次"),
            ] {
                let refused = open_refused(&mut stream, call, &open_name(name));
                assert_eq!(refused.code, ErrorCode::ServiceError, "{refused:?}");
                assert!(refused.message.contains(expect), "{refused:?}");
                for absent in ["字面值", "credentialHeaders", "FAKE123", "token-0123456789"] {
                    assert!(!refused.message.contains(absent), "{refused:?}");
                }
            }
            assert!(fake.log.lock().unwrap().is_empty(), "被拒的列不該連線");
            assert_eq!(
                open_with(&mut stream, 3, &open_name("fixed"))["tools"][0]["name"],
                "a"
            );
        }

        #[test]
        fn 授權_header_寫成字串的列開不起來_照訊息改成憑證引用就連得上() {
            for header in ["Authorization", "Proxy-Authorization"] {
                let fake = fake(&["a"]);
                let creds = credentials_file(
                    "literal",
                    "version: 1\nrefs:\n  FAKE_TOKEN: token-0123456789\n",
                );
                let row = |value: Value| {
                    let mut row = named_row(fake.port);
                    row["server"]["connection"]["headers"] = json!({ header: value });
                    row
                };
                let (_host, socket) = composition_only_host_with(
                    "mcp-names-literal",
                    Role::Composition,
                    json!({
                        "servers": {
                            "literal": row(json!("Bearer literal-token-0123")),
                            "fixed": row(json!({ "credential": "FAKE_TOKEN", "prefix": "Bearer " })),
                        },
                        "credentials": creds,
                    }),
                );
                let mut stream = connect(&socket);
                let refused = open_refused(&mut stream, 1, &open_name("literal"));
                assert_eq!(refused.code, ErrorCode::ServiceError, "{refused:?}");
                let form = format!("{header}: {{ credential: <名字>, prefix: 'Bearer ' }}");
                assert!(refused.message.contains(&form), "{refused:?}");
                assert!(!refused.message.contains("literal-token"), "{refused:?}");
                assert!(
                    !refused.message.contains("credentialHeaders"),
                    "{refused:?}"
                );
                assert!(fake.log.lock().unwrap().is_empty(), "被拒的列不該連線");

                assert_eq!(
                    open_with(&mut stream, 2, &open_name("fixed"))["tools"][0]["name"],
                    "a"
                );
                let log = fake.log.lock().unwrap();
                let sent: Vec<_> = log
                    .iter()
                    .filter_map(|r| r.header(&header.to_ascii_lowercase()))
                    .collect();
                assert!(!sent.is_empty(), "沒送 {header}");
                assert!(
                    sent.iter().all(|a| *a == "Bearer token-0123456789"),
                    "{sent:?}"
                );
            }
        }

        #[test]
        fn 沒帶_mcp_composition_only_時_整列_server_與名字兩條路都通() {
            let fake = fake(&["a"]);
            let creds = credentials_file(
                "both",
                "version: 1\nrefs:\n  FAKE_TOKEN: token-0123456789\n",
            );
            let dir = temp_dir("nhost", "mcp-names-default");
            let plugins = dir.join("host-plugins.json");
            let config = json!({
                "roots": fixture("ca-a.pem"),
                "servers": { "fake": named_row(fake.port) },
                "credentials": creds,
            });
            std::fs::write(
                &plugins,
                json!([{ "name": "mcp", "config": config }]).to_string(),
            )
            .unwrap();
            let socket = dir.join("host.sock");
            let mut host = HostProc::start_with_plugins(&socket, &plugins);
            host.grant(me(), TOKEN, Role::Conversation, "a");
            let mut stream = connect(&socket);
            assert_eq!(open(&mut stream, 1, fake.port)["tools"][0]["name"], "a");
            assert_eq!(
                open_with(&mut stream, 2, &open_name("fake"))["tools"][0]["name"],
                "a"
            );
        }

        /// 第一條連線每次叫不同的方法名；後兩條各反覆叫同一個真的方法，中間穿插新連線的 `after-N`，回報才認得出是第幾次。
        /// 宿主先回客戶端再送回報，所以讀到回覆時回報可能還沒到：要的逐則等，沒有多出來的靠最後那條壞框的 `violation` 排在所有回報後面來驗。
        #[test]
        fn 同一條連線反覆被拒_稽核只寫第_1_2_4_8_16_次_每次都照樣回_denied() {
            fn denied(stream: &mut UnixStream, id: u64, method: &str) {
                call_to(stream, id, SERVICE, method, "{}");
                let (pieces, outcome) = read_pieces(stream, id, |_| false);
                assert!(pieces.is_empty(), "{method}：{pieces:?}");
                let refused = outcome.expect("要收尾").expect_err("要被拒");
                assert_eq!(refused.code, ErrorCode::Denied, "{method}：{refused:?}");
            }
            let (mut host, socket) = composition_only_host("mcp-denied-cap", Role::Conversation);
            let mut first = connect(&socket);
            for id in 1..=20 {
                denied(&mut first, id, &format!("first-{id}"));
            }
            for method in ["open", "call"] {
                let mut again = connect(&socket);
                for id in 1..=20 {
                    denied(&mut again, id, method);
                    if [2, 3, 4, 7, 8, 15, 16].contains(&id) {
                        denied(&mut connect(&socket), 1, &format!("after-{id}"));
                    }
                }
            }
            let mut expected = vec!["first-1", "first-2", "first-4", "first-8", "first-16"];
            for method in ["open", "call"] {
                expected.extend([method, method, "after-2", "after-3", method, "after-4"]);
                expected.extend(["after-7", method, "after-8", "after-15", method, "after-16"]);
            }
            for expected in expected {
                match host.report() {
                    Some(HostReport::Denied { method, .. }) => {
                        assert_eq!(String::from_utf8_lossy(&method), expected);
                    }
                    other => panic!("要 {expected} 的 denied，收到 {other:?}"),
                }
            }
            assert_nothing_reported_before_a_bad_frame(&socket, &mut host, 9);
        }

        #[test]
        fn 沒帶_mcp_composition_only_時對話行程照舊放行() {
            let fake = fake(&["a"]);
            let (_host, socket) = host("mcp-roles-default");
            let mut stream = connect(&socket);
            assert_eq!(open(&mut stream, 1, fake.port)["tools"][0]["name"], "a");
        }

        /// 收尾的值裡宿主判的失敗：沒有塊，`code` 是哪一種。
        fn failure_of(stream: &mut UnixStream, id: u64) -> Value {
            let (pieces, outcome) = read_pieces(stream, id, |_| false);
            assert!(pieces.is_empty(), "失敗不送塊：{pieces:?}");
            outcome.expect("要收尾").expect("放在回應值裡，不是錯")
        }

        /// 對話行程帶著等重連的額度叫：放棄之後工具不藏，第一次呼叫在額度用完時回失敗與帳，server 好了之後同一個綁定直接叫得到。
        #[test]
        fn 放棄之後_掛著的_open_不藏工具_帶額度的呼叫自己重連() {
            let sessions: Arc<Sessions> = Arc::default();
            let mut fake = FakeMcp::with_tools(false, &["a"]);
            fake.sessions = Some(Arc::clone(&sessions));
            let server = TlsServer::start(handler(fake, Arc::default()));
            let payload = at(
                &format!("https://localhost:{}/mcp", server.port),
                // 自動再試隔 `maxDelayMs`：調大，恢復才只可能來自第二條連線的取用。
                json!({ "reconnect": { "initialDelayMs": 20, "maxDelayMs": 600_000, "maxAttempts": 1 } }),
            );
            let (_host, socket) = host("mcp-visibility");
            let mut stream = connect(&socket);
            assert_eq!(open_with(&mut stream, 1, &payload)["hidden"], false);
            let call_waiting = |stream: &mut UnixStream, id: u64, turn: u64, ms: u64| {
                let params = json!({ "name": "a", "arguments": {} }).to_string();
                let payload = json!({
                    "open": 1, "method": "tools/call", "params": params,
                    "wait": { "turn": turn, "ms": ms },
                });
                call_to(stream, id, SERVICE, "call", &payload.to_string());
            };

            sessions.reject_all();
            sessions.forget();
            call_waiting(&mut stream, 2, 1, 1500);
            let ended = failure_of(&mut stream, 2);
            assert_eq!(ended["failure"]["code"], "unreachable", "{ended}");
            assert_eq!(ended["wait"]["leftMs"], 0, "{ended}");
            assert!(ended["wait"]["waitedMs"].as_u64() >= Some(1000), "{ended}");
            let mut second = connect(&socket);
            assert_eq!(
                open_with(&mut second, 1, &payload)["hidden"],
                false,
                "放棄了也不藏"
            );

            sessions.accept_again();
            call_waiting(&mut stream, 3, 2, 5000);
            let (pieces, outcome) = read_pieces(&mut stream, 3, |p| p.get("state").is_some());
            assert!(
                pieces.iter().all(|(_, piece)| piece.is_string()),
                "掛著的 open 沒有收到藏起：{pieces:?}"
            );
            let ended = outcome.expect("要收尾").expect("成功");
            assert_eq!(ended.get("failure"), None, "{ended}");
            assert!(ended["wait"]["leftMs"].as_u64() > Some(0), "{ended}");
        }

        #[test]
        fn call_的_wait_形狀不對就拒() {
            let fake = fake(&["a"]);
            let (_host, socket) = host("mcp-wait-shape");
            let mut stream = connect(&socket);
            open(&mut stream, 1, fake.port);
            for (id, wait) in [
                (2, json!({ "turn": 1 })),
                (3, json!({ "turn": 1, "ms": -1 })),
                (4, json!({ "turn": 1, "ms": 1, "x": 1 })),
                (5, json!(7)),
            ] {
                let payload =
                    json!({ "open": 1, "method": "tools/call", "params": "{}", "wait": wait });
                call_to(&mut stream, id, SERVICE, "call", &payload.to_string());
                let (_, outcome) = read_pieces(&mut stream, id, |_| false);
                let refused = outcome.expect("要收尾").expect_err("要拒");
                assert_eq!(refused.code, ErrorCode::BadPayload, "{refused:?}");
            }
        }

        /// 假 server 收過幾次 `initialize`：一次連線嘗試一次。
        fn initializes(log: &Mutex<Vec<Request>>) -> usize {
            log.lock()
                .unwrap()
                .iter()
                .filter(|r| String::from_utf8_lossy(&r.body).contains(r#""initialize""#))
                .count()
        }

        /// 只重試一次就放棄、放棄後隔一秒（下限）再試的一列。
        fn gives_up_fast() -> Value {
            json!({ "reconnect": { "initialDelayMs": 20, "maxDelayMs": 40, "maxAttempts": 1 } })
        }

        /// 等到 `count` 不變滿 2.5 秒（再試的間隔是一秒）；10 秒內一直在變就 panic。
        fn assert_settles(count: impl Fn() -> usize, what: &str) {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let before = count();
                std::thread::sleep(Duration::from_millis(2500));
                if count() == before {
                    return;
                }
                assert!(Instant::now() < deadline, "還一直在試：{what}");
            }
        }

        /// 對話關掉（取消掛著的 `open`）或對話行程不見（連線斷了）之後，放棄的那一份不再試。
        #[test]
        fn 最後一個_open_取消或斷線之後_放棄的那一份不再試() {
            for by_cancel in [true, false] {
                let log: Arc<Mutex<Vec<Request>>> = Arc::default();
                let sessions: Arc<Sessions> = Arc::default();
                let mut fake = FakeMcp::with_tools(false, &["a"]);
                fake.sessions = Some(Arc::clone(&sessions));
                let server = TlsServer::start(handler(fake, Arc::clone(&log)));
                let payload = at(
                    &format!("https://localhost:{}/mcp", server.port),
                    gives_up_fast(),
                );
                let (_host, socket) = host(&format!("mcp-unused-{by_cancel}"));
                let mut stream = connect(&socket);
                assert_eq!(open_with(&mut stream, 1, &payload)["hidden"], false);
                sessions.reject_all();
                sessions.forget();
                call_tool(&mut stream, 2, 1, "a", json!({}));
                assert_eq!(failure_of(&mut stream, 2)["failure"]["code"], "unreachable");
                // 只重試一次、隔 20 ms：半秒後已經放棄。
                std::thread::sleep(Duration::from_millis(500));
                let given_up = initializes(&log);
                let deadline = Instant::now() + Duration::from_secs(10);
                while initializes(&log) == given_up {
                    assert!(Instant::now() < deadline, "還有對話開著就再試");
                    std::thread::sleep(Duration::from_millis(20));
                }

                if by_cancel {
                    cancel(&mut stream, 1);
                } else {
                    drop(stream);
                }
                assert_settles(|| initializes(&log), &format!("取消：{by_cancel}"));
            }
        }

        /// 取用還沒落定，對話就關了：之後才落定的那個綁定當場放掉，放棄的那一份不再試。
        #[test]
        fn open_還在等連線就取消_之後放棄的那一份不再試() {
            let log: Arc<Mutex<Vec<Request>>> = Arc::default();
            let sessions: Arc<Sessions> = Arc::default();
            sessions.reject_all();
            let mut fake = FakeMcp::with_tools(false, &["a"]);
            fake.sessions = Some(sessions);
            let stuck = Arc::new(AtomicBool::new(true));
            let server = TlsServer::start(stall_initialize(
                handler(fake, Arc::clone(&log)),
                Arc::clone(&stuck),
                true,
            ));
            let payload = at(
                &format!("https://localhost:{}/mcp", server.port),
                gives_up_fast(),
            );
            let (_host, socket) = host("mcp-cancel-early");
            let mut stream = connect(&socket);
            call_to(&mut stream, 1, SERVICE, "open", &payload);
            cancel(&mut stream, 1);
            assert_eq!(error_code(&mut stream, 1), ErrorCode::Cancelled);

            // 宿主已經處理完取消，握手才放行：第一次與重試都失敗，放棄。
            stuck.store(false, Ordering::SeqCst);
            let deadline = Instant::now() + Duration::from_secs(10);
            while initializes(&log) < 2 {
                assert!(Instant::now() < deadline, "第一次失敗後要重試一次");
                std::thread::sleep(Duration::from_millis(20));
            }
            assert_settles(|| initializes(&log), "取用落定之前就取消");
        }

        /// 清單太大、`open` 以錯收尾的對話沒拿到工具：它的綁定放掉，放棄的那一份不再試。
        #[cfg(target_os = "linux")]
        #[test]
        fn 清單太大而_open_以錯收尾_之後放棄的那一份不再試() {
            // 每起一次記一行。第一次列兩頁、各 9 MiB（一則回應沒超過上限，合起來超過），列完一秒後退出；之後一起來就退出。
            const SERVER: &str = r#"
echo start >> "$STARTS"
[ "$(wc -l < "$STARTS")" -gt 1 ] && exit 1
page() {
  printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"%s","description":"' "$1" "$2"
  head -c 9437184 /dev/zero | tr '\0' x
  printf '","inputSchema":{"type":"object"}}]%s}}\n' "$3"
}
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"server/discover"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Method not found"}}\n' "$id";;
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"fake","version":"0"}}}\n' "$id";;
    *'"cursor":"2"'*) page "$id" b ''; sleep 1; exit 0;;
    *'"method":"tools/list"'*) page "$id" a ',"nextCursor":"2"';;
  esac
done
"#;
            let starts = temp_dir("nhost", "mcp-huge-list").join("starts");
            // 目錄只用 pid 命名：同一個 pid 的舊檔還在，第一次起就會被數成第二次。
            let _ = std::fs::remove_file(&starts);
            let mut row = json!({
                "serverName": "fake",
                "connection": {
                    "transport": "stdio",
                    "command": "/bin/sh",
                    "args": ["-c", SERVER],
                    "env": { "PATH": "/usr/bin:/bin", "STARTS": starts },
                    "credentialEnv": [],
                },
            });
            row["reconnect"] = gives_up_fast()["reconnect"].clone();
            let (_host, socket) = host("mcp-huge-list-host");
            let mut stream = connect(&socket);
            let refused = open_refused(&mut stream, 1, &json!({ "server": row }).to_string());
            assert_eq!(refused.code, ErrorCode::ServiceError, "{refused:?}");

            let started = || std::fs::read_to_string(&starts).unwrap().lines().count();
            let deadline = Instant::now() + Duration::from_secs(10);
            while started() < 2 {
                assert!(Instant::now() < deadline, "掉線後要重連一次");
                std::thread::sleep(Duration::from_millis(20));
            }
            assert_settles(started, "清單太大");
        }

        fn host_as(tag: &str, role: Role) -> (HostProc, PathBuf) {
            let dir = temp_dir("nhost", tag);
            let plugins = dir.join("host-plugins.json");
            let list = json!([{ "name": "mcp", "config": { "roots": fixture("ca-a.pem") } }]);
            std::fs::write(&plugins, list.to_string()).unwrap();
            let socket = dir.join("host.sock");
            let mut host = HostProc::start_with_plugins(&socket, &plugins);
            host.grant(me(), TOKEN, role, "a");
            (host, socket)
        }

        fn probe(stream: &mut UnixStream, id: u64, name: &str) -> Result<Value, CallError> {
            let payload = json!({ "name": name, "elicitation": true }).to_string();
            call_to(stream, id, SERVICE, "probe", &payload);
            let (pieces, outcome) = read_pieces(stream, id, |_| false);
            assert!(pieces.is_empty(), "probe 不送塊：{pieces:?}");
            outcome.expect("要收尾")
        }

        /// 一台指到 `port` 的 http server 的範本，不帶憑證，`extra` 的欄位併進 `server`。
        fn plain_row(port: u16, extra: Value) -> Value {
            let mut server = json!({
                "serverName": "fake",
                "connection": { "transport": "http", "url": format!("https://localhost:{port}/mcp") },
                "reconnect": { "enabled": false },
            });
            for (key, value) in extra.as_object().expect("物件") {
                server[key] = value.clone();
            }
            json!({ "server": server })
        }

        #[test]
        fn 前台叫_probe_連得上回_null_連不上帶原因_寫了_fail_on_startup_error_回服務錯() {
            let fake = fake(&["a"]);
            let refused_port = RefusedPort::hold();
            let servers = json!({
                "up": plain_row(fake.port, json!({ "serverName": "up" })),
                "down": plain_row(refused_port.port, json!({ "serverName": "down" })),
                "strict": plain_row(refused_port.port, json!({ "serverName": "strict", "failOnStartupError": true })),
            });
            let (_host, socket) = composition_only_host_with(
                "mcp-probe-front",
                Role::Front,
                json!({ "servers": servers }),
            );
            let mut stream = connect(&socket);
            assert_eq!(probe(&mut stream, 1, "up"), Ok(json!({ "warning": null })));
            let down = probe(&mut stream, 2, "down").expect("沒寫 failOnStartupError：照樣回");
            let warning = down["warning"].as_str().expect("有原因");
            assert!(warning.contains("Failed to connect"), "{warning}");
            let refused = probe(&mut stream, 3, "strict").expect_err("寫了 failOnStartupError");
            assert_eq!(refused.code, ErrorCode::ServiceError, "{refused:?}");
            assert!(refused.message.contains("Failed to connect"), "{refused:?}");
            let refused = probe(&mut stream, 4, "nobody").expect_err("表裡沒有");
            assert_eq!(refused.code, ErrorCode::BadPayload, "{refused:?}");
            call_to(&mut stream, 5, SERVICE, "probe", r#"{"server":{}}"#);
            let (_, outcome) = read_pieces(&mut stream, 5, |_| false);
            assert_eq!(
                outcome.expect("要收尾").expect_err("不收整列").code,
                ErrorCode::BadPayload
            );
            let report = control(&mut stream, 6, "up", "status").expect("查得到");
            assert_eq!(report[0]["status"], "connected", "{report}");
            for (id, payload) in [(7, r#"{}"#), (8, r#"{"name":"up","elicitation":1}"#)] {
                call_to(&mut stream, id, SERVICE, "probe", payload);
                let (_, outcome) = read_pieces(&mut stream, id, |_| false);
                assert_eq!(
                    outcome.expect("要收尾").expect_err(payload).code,
                    ErrorCode::BadPayload,
                    "{payload}"
                );
            }
        }

        /// 寫了 `elicitation: false` 的列，試連與對話帶 `elicitation: true` 也是同一份連線。
        #[test]
        fn probe_與_open_共用同一份_列關掉反問時也一樣() {
            let fake = fake(&["a"]);
            let dir = temp_dir("nhost", "mcp-probe-shared");
            let plugins = dir.join("host-plugins.json");
            let row = plain_row(fake.port, json!({ "elicitation": false }));
            let list = json!([{ "name": "mcp", "config": { "roots": fixture("ca-a.pem"), "servers": { "fake": row } } }]);
            std::fs::write(&plugins, list.to_string()).unwrap();
            let socket = dir.join("host.sock");
            let mut host = HostProc::start_with_plugins(&socket, &plugins);
            host.grant(me(), TOKEN, Role::Front, "");
            let mut stream = connect(&socket);
            assert_eq!(
                probe(&mut stream, 1, "fake"),
                Ok(json!({ "warning": null }))
            );
            let mut other = connect(&socket);
            open_with(
                &mut other,
                1,
                &json!({ "name": "fake", "elicitation": true }).to_string(),
            );
            let report = control(&mut stream, 2, "fake", "status").expect("查得到");
            assert_eq!(report.as_array().map(Vec::len), Some(1), "{report}");
        }

        #[test]
        fn probe_https_的列而宿主沒設根憑證_回服務錯() {
            let fake = fake(&["a"]);
            let dir = temp_dir("nhost", "mcp-probe-no-roots");
            let plugins = dir.join("host-plugins.json");
            let servers = json!({ "up": plain_row(fake.port, json!({ "serverName": "up" })) });
            let list = json!([{ "name": "mcp", "config": { "servers": servers } }]);
            std::fs::write(&plugins, list.to_string()).unwrap();
            let socket = dir.join("host.sock");
            let mut host = HostProc::start_with_plugins(&socket, &plugins);
            host.grant(me(), TOKEN, Role::Front, "");
            let mut stream = connect(&socket);
            let refused = probe(&mut stream, 1, "up").expect_err("沒有根憑證");
            assert_eq!(refused.code, ErrorCode::ServiceError, "{refused:?}");
            assert!(refused.message.contains(NO_ROOTS), "{refused:?}");
        }

        #[test]
        fn probe_不啟用停用中的() {
            let fake = fake(&["a"]);
            let refused_port = RefusedPort::hold();
            let servers = json!({
                "up": plain_row(fake.port, json!({ "serverName": "up" })),
                "down": plain_row(refused_port.port, json!({ "serverName": "down" })),
            });
            let (_host, socket) = composition_only_host_with(
                "mcp-probe-disabled",
                Role::Front,
                json!({ "servers": servers }),
            );
            let mut stream = connect(&socket);
            let mut id = 0;
            let mut next = || {
                id += 1;
                id
            };
            probe(&mut stream, next(), "up").expect("先開出那一份");
            probe(&mut stream, next(), "down").expect("先開出那一份");
            for name in ["up", "down"] {
                control(&mut stream, next(), name, "disable").expect("停用");
            }
            assert_eq!(
                probe(&mut stream, next(), "up"),
                Ok(json!({ "warning": null })),
                "連上過的：清單還在，不算連不上"
            );
            let down = probe(&mut stream, next(), "down").expect("照樣回");
            assert!(
                down["warning"]
                    .as_str()
                    .is_some_and(|w| w.contains("disabled")),
                "{down}"
            );
            for name in ["up", "down"] {
                let report = control(&mut stream, next(), name, "status").expect("查得到");
                assert_eq!(report[0]["status"], "disabled", "{report}");
            }
        }

        /// 握手卡住的 HTTP server：試連與對話的 `open` 都在宿主的取用上限（5 秒）回來，寫不寫 `failOnStartupError` 都一樣；
        /// server 恢復回應後，下一次 `open` 拿得到工具。
        #[test]
        fn 握手卡住時_probe_與_open_都照上限回_server_恢復後下一次_open_有工具() {
            for fail_on_startup_error in [false, true] {
                let stuck = Arc::new(AtomicBool::new(true));
                let server_side = TlsServer::start(stall_initialize(
                    handler(FakeMcp::with_tools(false, &["a"]), Arc::default()),
                    Arc::clone(&stuck),
                    true,
                ));
                let row = plain_row(
                    server_side.port,
                    json!({ "failOnStartupError": fail_on_startup_error }),
                );
                let (_host, socket) = composition_only_host_with(
                    &format!("mcp-probe-hang-{fail_on_startup_error}"),
                    Role::Front,
                    json!({ "servers": { "fake": row } }),
                );
                let (_other, open_socket) = composition_only_host_with(
                    &format!("mcp-open-hang-{fail_on_startup_error}"),
                    Role::Composition,
                    json!({ "servers": { "fake": plain_row(server_side.port, json!({ "failOnStartupError": fail_on_startup_error })) } }),
                );
                let mut front = connect(&socket);
                let mut composition = connect(&open_socket);
                let within = |started: Instant| {
                    let took = started.elapsed();
                    assert!(
                        (Duration::from_secs(4)..Duration::from_secs(8)).contains(&took),
                        "failOnStartupError={fail_on_startup_error}：{took:?}"
                    );
                };

                let started = Instant::now();
                let probed = probe(&mut front, 1, "fake");
                within(started);
                let reason = match probed {
                    Ok(report) => {
                        assert!(!fail_on_startup_error);
                        report["warning"].as_str().expect("有原因").to_string()
                    }
                    Err(refused) => {
                        assert!(fail_on_startup_error);
                        refused.message
                    }
                };
                assert!(reason.contains("still connecting after 5000ms"), "{reason}");

                let started = Instant::now();
                if fail_on_startup_error {
                    let refused = open_refused(&mut composition, 1, &open_name("fake"));
                    assert!(refused.message.contains("still connecting"), "{refused:?}");
                } else {
                    let listed = open_with(&mut composition, 1, &open_name("fake"));
                    assert_eq!(listed["tools"], json!([]));
                    assert!(listed["warning"].is_string(), "{listed}");
                }
                within(started);

                stuck.store(false, Ordering::SeqCst);
                let listed = open_with(&mut composition, 2, &open_name("fake"));
                assert_eq!(listed["warning"], Value::Null, "{listed}");
                assert_eq!(listed["tools"][0]["name"], "a", "{listed}");
            }
        }

        fn control(
            stream: &mut UnixStream,
            id: u64,
            server: &str,
            action: &str,
        ) -> Result<Value, CallError> {
            let payload = json!({ "server": server, "action": action }).to_string();
            call_to(stream, id, SERVICE, "control", &payload);
            let (pieces, outcome) = read_pieces(stream, id, |_| false);
            assert!(pieces.is_empty(), "control 不送塊：{pieces:?}");
            outcome.expect("要收尾")
        }

        #[test]
        fn 前台叫_control_停用與啟用_掛著的_open_收到藏起與放回_狀態照池回() {
            let fake = fake(&["a"]);
            let (_host, socket) = host_as("mcp-control-front", Role::Front);
            let mut admin = connect(&socket);
            assert_eq!(
                control(&mut admin, 1, "fake", "status"),
                Ok(json!([])),
                "還沒開過：空的"
            );
            let mut stream = connect(&socket);
            assert_eq!(open(&mut stream, 1, fake.port)["hidden"], false);
            let state = |stream: &mut UnixStream| {
                let (pieces, outcome) = read_pieces(stream, 1, |p| p.get("state").is_some());
                assert_eq!(outcome, None, "open 不收尾");
                pieces.last().expect("有一塊").1.clone()
            };
            let report = control(&mut admin, 2, "fake", "status").expect("查得到");
            assert_eq!(report[0]["status"], "connected", "{report}");
            assert_eq!(report.as_array().map(Vec::len), Some(1), "{report}");

            let report = control(&mut admin, 3, "fake", "disable").expect("停用");
            assert_eq!(report[0]["status"], "disabled", "{report}");
            assert_eq!(state(&mut stream), json!({ "state": { "hidden": true } }));
            call_tool(&mut stream, 2, 1, "a", json!({}));
            let refused = failure_of(&mut stream, 2);
            assert_eq!(refused["failure"]["code"], "disabled", "{refused}");

            control(&mut admin, 4, "fake", "enable").expect("啟用");
            assert_eq!(state(&mut stream), json!({ "state": { "hidden": false } }));
            let connected = (100..300).any(|id| {
                std::thread::sleep(Duration::from_millis(20));
                control(&mut admin, id, "fake", "status").expect("查得到")[0]["status"]
                    == "connected"
            });
            assert!(connected, "啟用之後連得回來");
            call_tool(&mut stream, 3, 1, "a", json!({}));
            result_of(&mut stream, 3);
            control(&mut admin, 5, "fake", "reconnect").expect("重連");

            let refused = control(&mut admin, 6, "nobody", "disable").expect_err("沒有這台");
            assert!(refused.message.contains("nobody"), "{refused:?}");
            let refused = control(&mut admin, 7, "fake", "pause").expect_err("沒有這個動作");
            assert_eq!(refused.code, ErrorCode::BadPayload, "{refused:?}");
            call_to(
                &mut admin,
                8,
                SERVICE,
                "control",
                r#"{"server":"fake","action":"status","extra":1}"#,
            );
            let (_, outcome) = read_pieces(&mut admin, 8, |_| false);
            assert_eq!(
                outcome.expect("要收尾").expect_err("多的欄位").code,
                ErrorCode::BadPayload
            );
        }

        #[test]
        fn control_只收前台_帶不帶_mcp_composition_only_都一樣_被拒的寫稽核() {
            for (tag, role, only) in [
                ("mcp-control-conv", Role::Conversation, false),
                ("mcp-control-conv-only", Role::Conversation, true),
                ("mcp-control-comp", Role::Composition, false),
                ("mcp-control-comp-only", Role::Composition, true),
            ] {
                let (mut host, socket) = if only {
                    composition_only_host(tag, role)
                } else {
                    host_as(tag, role)
                };
                let mut stream = connect(&socket);
                let refused = control(&mut stream, 1, "fake", "status").expect_err(tag);
                assert_eq!(refused.code, ErrorCode::Denied, "{tag}：{refused:?}");
                assert_eq!(
                    refused.message, "mcp/client/control 只收前台的呼叫",
                    "{tag}"
                );
                match host.report() {
                    Some(HostReport::Denied {
                        service, method, ..
                    }) => {
                        assert_eq!(service, SERVICE.as_bytes(), "{tag}");
                        assert_eq!(method, b"control", "{tag}");
                    }
                    other => panic!("{tag}：要 denied，收到 {other:?}"),
                }
                let refused = probe(&mut stream, 2, "fake").expect_err(tag);
                assert_eq!(refused.code, ErrorCode::Denied, "{tag}：{refused:?}");
                assert_eq!(refused.message, "mcp/client/probe 只收前台的呼叫", "{tag}");
            }
        }

        #[test]
        fn 帶_mcp_composition_only_時前台叫得到_control_叫不到_open() {
            let fake = fake(&["a"]);
            let (_host, socket) = composition_only_host("mcp-control-front-only", Role::Front);
            let mut stream = connect(&socket);
            assert_eq!(control(&mut stream, 1, "fake", "status"), Ok(json!([])));
            let refused = open_refused(&mut stream, 2, &server(fake.port));
            assert_eq!(refused.code, ErrorCode::Denied, "{refused:?}");
            assert_eq!(refused.message, "mcp/client 只收組合行程的呼叫");
        }

        #[test]
        fn open_送清單_call_的大結果分多步送_拼得回來() {
            let fake = fake(&["a", "big"]);
            let (_host, socket) = host("mcp-open-call");
            let mut stream = connect(&socket);
            let listed = open(&mut stream, 1, fake.port);
            let names: Vec<&str> = listed["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t["name"].as_str().unwrap())
                .collect();
            assert_eq!(names, ["a", "big"]);
            assert_eq!(listed["warning"], Value::Null);

            // 每塊 32 KiB、一步四塊：600 KiB 要分好幾步，而且有切點落在三位元組字元中間。
            let bytes = 600 * 1024;
            call_tool(
                &mut stream,
                2,
                1,
                "big",
                serde_json::json!({ "bytes": bytes }),
            );
            let (pieces, outcome) = read_pieces(&mut stream, 2, |_| false);
            let summary = outcome.expect("要收尾").expect("成功");
            assert!(pieces.len() > PIECES_PER_STEP, "{} 塊", pieces.len());
            assert!(pieces
                .iter()
                .all(|(_, p)| p.as_str().is_some_and(|s| s.len() <= PIECE_BYTES)));
            let text = reassemble(&pieces, &summary).expect("拼得回來");
            let result: Value = serde_json::from_str(&text).expect("結果是 JSON");
            assert_eq!(result["content"][0]["text"], big_text(bytes).as_str());

            // 掉一塊、換兩塊的順序，拼回時都要抓得到。
            let mut missing = pieces.clone();
            missing.remove(3);
            assert!(reassemble(&missing, &summary).is_err());
            let mut swapped = pieces.clone();
            swapped.swap(1, 2);
            assert!(reassemble(&swapped, &summary).is_err());

            // 綁定還掛著：同一條連線可以再 call。
            call_tool(&mut stream, 3, 1, "a", serde_json::json!({}));
            let (pieces, outcome) = read_pieces(&mut stream, 3, |_| false);
            let text = reassemble(&pieces, &outcome.unwrap().unwrap()).unwrap();
            assert!(text.contains(r#"\"a\":{}"#), "{text}");
        }

        #[test]
        fn 參數不合與沒有綁定_回參數錯() {
            let fake = fake(&["a"]);
            let (_host, socket) = host("mcp-bad");
            let mut stream = connect(&socket);
            call_to(
                &mut stream,
                1,
                SERVICE,
                "open",
                r#"{"server":{"serverName":"x"}}"#,
            );
            assert_eq!(error_code(&mut stream, 1), ErrorCode::BadPayload);
            // 綁定還沒開：
            call_tool(&mut stream, 2, 9, "a", serde_json::json!({}));
            assert_eq!(error_code(&mut stream, 2), ErrorCode::BadPayload);
            open(&mut stream, 3, fake.port);
            let bad = [
                r#"{"open":3,"method":"tools/list","params":"{}"}"#,
                r#"{"open":3,"method":"tools/call","params":"{"}"#,
                r#"{"open":3,"method":"tools/call","params":{}}"#,
                r#"{"open":3,"method":"tools/call","params":"{}","x":1}"#,
            ];
            for (i, payload) in bad.iter().enumerate() {
                let id = 10 + i as u64;
                call_to(&mut stream, id, SERVICE, "call", payload);
                assert_eq!(
                    error_code(&mut stream, id),
                    ErrorCode::BadPayload,
                    "{payload}"
                );
            }
            // 綁定只在開它的那一條連線上：
            let mut other = connect(&socket);
            call_tool(&mut other, 1, 3, "a", serde_json::json!({}));
            assert_eq!(error_code(&mut other, 1), ErrorCode::BadPayload);
        }

        #[test]
        fn 取消與斷線_都告訴_server_不用做了() {
            let fake = fake(&["slow"]);
            let (_host, socket) = host("mcp-cancel");
            let mut stream = connect(&socket);
            open(&mut stream, 1, fake.port);
            call_tool(&mut stream, 2, 1, "slow", serde_json::json!({}));
            std::thread::sleep(Duration::from_millis(300));
            cancel(&mut stream, 2);
            assert_eq!(error_code(&mut stream, 2), ErrorCode::Cancelled);

            // 中途斷線：宿主取消還在跑的 call，橋送 `notifications/cancelled`；綁定跟著放掉。
            call_tool(&mut stream, 3, 1, "slow", serde_json::json!({}));
            std::thread::sleep(Duration::from_millis(300));
            drop(stream);
            let deadline = Instant::now() + Duration::from_secs(5);
            while cancelled_notices(&fake.log) < 2 {
                assert!(Instant::now() < deadline, "取消與斷線各要送一則");
                std::thread::sleep(Duration::from_millis(20));
            }
            // 連線池照留那一份：新連線再 open 不用重新握手。
            let handshakes = |log: &Mutex<Vec<Request>>| {
                log.lock()
                    .unwrap()
                    .iter()
                    .filter(|r| String::from_utf8_lossy(&r.body).contains(r#""initialize""#))
                    .count()
            };
            let before = handshakes(&fake.log);
            let mut again = connect(&socket);
            open(&mut again, 1, fake.port);
            assert_eq!(handshakes(&fake.log), before);
        }

        #[test]
        fn 超過一則回應上限的結果_算結果不能用_連線照用() {
            let fake = fake(&["big", "a"]);
            let (_host, socket) = host("mcp-huge");
            let mut stream = connect(&socket);
            open(&mut stream, 1, fake.port);
            call_tool(
                &mut stream,
                2,
                1,
                "big",
                serde_json::json!({ "bytes": 17 * 1024 * 1024 }),
            );
            let failure = &failure_of(&mut stream, 2)["failure"];
            assert_eq!(failure["code"], "unusable", "{failure}");
            assert!(
                failure["message"].as_str().is_some_and(|m| m.ends_with(
                    "response exceeded the size limit of 16 MiB — this call failed; the connection stays up"
                )),
                "{failure}"
            );
            // 單次失敗不判掉線：同一代照用，不重新握手。
            call_tool(&mut stream, 3, 1, "a", serde_json::json!({}));
            let (pieces, outcome) = read_pieces(&mut stream, 3, |_| false);
            reassemble(&pieces, &outcome.unwrap().unwrap()).unwrap();
            let handshakes = fake
                .log
                .lock()
                .unwrap()
                .iter()
                .filter(|r| String::from_utf8_lossy(&r.body).contains(r#""initialize""#))
                .count();
            assert_eq!(handshakes, 1);
        }

        /// 新協定每次請求帶 client 能力的 `_meta` 鍵。
        const CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";
        /// [`asking`] 第一輪給的 `requestState`。
        const STATE: &str = "state-1";

        fn question() -> Value {
            json!({
                "method": "elicitation/create",
                "params": {
                    "mode": "form",
                    "message": "請問怎麼稱呼？",
                    "requestedSchema": {
                        "type": "object",
                        "properties": { "name": { "type": "string", "title": "名字" } },
                        "required": ["name"]
                    }
                }
            })
        }

        fn text_result(text: &str) -> Value {
            json!({
                "resultType": "complete",
                "content": [{ "type": "text", "text": text }],
                "isError": false,
            })
        }

        /// 會反問的新協定假 server（HTTPS）。握手與清單照 [`FakeMcp`]；`tools/call` 看請求決定怎麼回：
        /// `_meta` 沒帶反問能力回「沒問」；帶了、還沒有答案回 `input_required`（題目 [`question`]、`requestState` 是 [`STATE`]）；
        /// 帶了答案回「答：」加答案裡的名字。`log` 只記 `tools/call`。
        fn asking() -> Fake {
            let log: Arc<Mutex<Vec<Request>>> = Arc::default();
            let base = handler(FakeMcp::with_tools(true, &["ask"]), Arc::default());
            let seen = Arc::clone(&log);
            let server = TlsServer::start(Arc::new(move |request: &Request| {
                let message: Value = serde_json::from_slice(&request.body).unwrap_or_default();
                if message["method"] != "tools/call" {
                    return base(request);
                }
                seen.lock().unwrap().push(request.clone());
                let params = &message["params"];
                let result = if !params["_meta"][CAPABILITIES]["elicitation"].is_object() {
                    text_result("沒問")
                } else if params.get("inputResponses").is_none() {
                    json!({
                        "resultType": "input_required",
                        "inputRequests": { "q1": question() },
                        "requestState": STATE,
                    })
                } else {
                    let name = params["inputResponses"]["q1"]["content"]["name"]
                        .as_str()
                        .unwrap_or("?");
                    text_result(&format!("答：{name}"))
                };
                let body = json!({ "jsonrpc": "2.0", "id": message["id"], "result": result });
                Response::new(200, "application/json", body.to_string())
            }));
            Fake {
                port: server.port,
                log,
            }
        }

        /// [`asking`] 那台 server 的 `open` 酬載，`elicitation` 是這次取用開不開反問。
        fn asking_server(port: u16, elicitation: bool) -> String {
            json!({
                "server": {
                    "serverName": "fake",
                    "connection": { "transport": "http", "url": format!("https://localhost:{port}/mcp") },
                },
                "elicitation": elicitation,
            })
            .to_string()
        }

        /// server 收到的每一次 `tools/call` 的 `params`，依序。
        fn tool_calls(log: &Mutex<Vec<Request>>) -> Vec<Value> {
            log.lock()
                .unwrap()
                .iter()
                .map(|r| serde_json::from_slice::<Value>(&r.body).expect("JSON")["params"].clone())
                .collect()
        }

        fn answer() -> Value {
            json!({ "q1": { "action": "accept", "content": { "name": "小明" } } })
        }

        /// 真宿主接會反問的假 server：第一輪拿到題目與 `requestState`；帶答案與同一份 `requestState` 再叫一次，拿到最終結果。
        /// server 兩輪收到的都帶反問能力，第二輪的答案與狀態逐欄位等於送的。
        #[test]
        fn 反問_一次呼叫問一題_答完拿到結果() {
            let fake = asking();
            let (_host, socket) = host("mcp-ask");
            let mut stream = connect(&socket);
            let listed = open_with(&mut stream, 1, &asking_server(fake.port, true));
            assert_eq!(listed["tools"][0]["name"], "ask", "{listed}");

            let arguments = json!({ "topic": "天氣" });
            call_params(
                &mut stream,
                2,
                1,
                &json!({ "name": "ask", "arguments": arguments }),
            );
            let first = result_of(&mut stream, 2);
            assert_eq!(first["resultType"], "input_required", "{first}");
            assert_eq!(
                first["inputRequests"],
                json!({ "q1": question() }),
                "{first}"
            );
            assert_eq!(first["requestState"], STATE, "{first}");

            call_params(
                &mut stream,
                3,
                1,
                &json!({
                    "name": "ask",
                    "arguments": arguments,
                    "inputResponses": answer(),
                    "requestState": first["requestState"],
                }),
            );
            let second = result_of(&mut stream, 3);
            assert_eq!(second["content"][0]["text"], "答：小明", "{second}");

            let calls = tool_calls(&fake.log);
            assert_eq!(calls.len(), 2, "server 收到兩次 tools/call：{calls:?}");
            for call in &calls {
                assert_eq!(
                    call["_meta"][CAPABILITIES],
                    json!({ "elicitation": { "form": {}, "url": {} } }),
                    "每一輪都帶反問能力：{call}"
                );
                assert_eq!(call["name"], "ask", "{call}");
                assert_eq!(call["arguments"], arguments, "{call}");
            }
            assert!(calls[0].get("inputResponses").is_none(), "{}", calls[0]);
            assert_eq!(calls[1]["inputResponses"], answer(), "{}", calls[1]);
            assert_eq!(calls[1]["requestState"], STATE, "{}", calls[1]);
        }

        /// `open` 沒開反問：`tools/call` 不帶反問能力，同一台 server 不問、直接回結果。
        #[test]
        fn open_沒開反問_呼叫不帶反問能力_server_不問() {
            let fake = asking();
            let (_host, socket) = host("mcp-no-elicitation");
            let mut stream = connect(&socket);
            open_with(&mut stream, 1, &asking_server(fake.port, false));
            call_params(
                &mut stream,
                2,
                1,
                &json!({ "name": "ask", "arguments": {} }),
            );
            let result = result_of(&mut stream, 2);
            assert_eq!(result["content"][0]["text"], "沒問", "{result}");
            let calls = tool_calls(&fake.log);
            assert_eq!(calls.len(), 1, "{calls:?}");
            assert!(
                calls[0]["_meta"][CAPABILITIES]["elicitation"].is_null(),
                "{}",
                calls[0]
            );
        }

        #[test]
        fn 列關掉反問時_open_開反問也不帶反問能力() {
            let fake = asking();
            let (_host, socket) = host("mcp-row-no-elicitation");
            let mut stream = connect(&socket);
            let mut payload: Value = serde_json::from_str(&asking_server(fake.port, true)).unwrap();
            payload["server"]["elicitation"] = json!(false);
            open_with(&mut stream, 1, &payload.to_string());
            call_params(
                &mut stream,
                2,
                1,
                &json!({ "name": "ask", "arguments": {} }),
            );
            let result = result_of(&mut stream, 2);
            assert_eq!(result["content"][0]["text"], "沒問", "{result}");
        }

        /// 等答時宿主被殺：補起的宿主上沒有舊的綁定編號，帶著它送第二輪會被拒，server 收不到；
        /// 重新 `open` 之後，帶答案與原本那份 `requestState` 的第二輪經新的綁定送到 server，拿到最終結果。
        #[test]
        fn 反問_等答時宿主被殺_補起後第二輪經新的綁定送到() {
            let fake = asking();
            let (old, socket) = host("mcp-ask-old");
            let mut stream = connect(&socket);
            open_with(&mut stream, 1, &asking_server(fake.port, true));
            call_params(
                &mut stream,
                2,
                1,
                &json!({ "name": "ask", "arguments": {} }),
            );
            let first = result_of(&mut stream, 2);
            assert_eq!(first["resultType"], "input_required", "{first}");
            drop(old);
            assert_eq!(read_message(&mut stream), None, "宿主被殺，舊連線要斷");

            let (_new, socket) = host("mcp-ask-new");
            let mut stream = connect(&socket);
            let second = json!({
                "name": "ask",
                "arguments": {},
                "inputResponses": answer(),
                "requestState": first["requestState"],
            });
            call_params(&mut stream, 2, 1, &second);
            assert_eq!(error_code(&mut stream, 2), ErrorCode::BadPayload);
            assert_eq!(
                tool_calls(&fake.log).len(),
                1,
                "帶舊編號的第二輪不該送到 server"
            );

            open_with(&mut stream, 3, &asking_server(fake.port, true));
            call_params(&mut stream, 4, 3, &second);
            let result = result_of(&mut stream, 4);
            assert_eq!(result["content"][0]["text"], "答：小明", "{result}");
            let calls = tool_calls(&fake.log);
            assert_eq!(calls.len(), 2, "{calls:?}");
            assert_eq!(calls[1]["inputResponses"], answer(), "{}", calls[1]);
            assert_eq!(calls[1]["requestState"], STATE, "{}", calls[1]);
        }

        /// 一台 stdio 的假 server：把自己的 pid 寫進 `$PIDFILE`，握手走舊協定，`tools/call` 回 `from-stdio`。
        const STDIO_SERVER: &str = r#"
echo $$ > "$PIDFILE"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"server/discover"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Method not found"}}\n' "$id";;
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"fake","version":"0"}}}\n' "$id";;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object"}}]}}\n' "$id";;
    *'"method":"tools/call"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"from-stdio"}],"isError":false}}\n' "$id";;
  esac
done
"#;

        /// [`STDIO_SERVER`] 的 `open` 酬載。
        fn stdio_server(pid_file: &Path) -> String {
            json!({
                "server": {
                    "serverName": "fake",
                    "connection": {
                        "transport": "stdio",
                        "command": "/bin/sh",
                        "args": ["-c", STDIO_SERVER],
                        "env": { "PATH": "/usr/bin:/bin", "PIDFILE": pid_file },
                        "credentialEnv": [],
                    },
                },
            })
            .to_string()
        }

        fn parent_of(pid: u32) -> u32 {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).expect("行程還在");
            let after_name = &stat[stat.rfind(')').expect("stat 的格式") + 1..];
            after_name
                .split_whitespace()
                .nth(1)
                .and_then(|ppid| ppid.parse().ok())
                .expect("ppid")
        }

        /// open 一列 [`STDIO_SERVER`]、叫一次工具，確認結果來自它，而且它是 `host` 的子行程。
        fn assert_stdio_works(host: &HostProc, stream: &mut UnixStream, tag: &str) {
            let pid_file = temp_dir("nhost", tag).join("server.pid");
            let listed = open_with(stream, 20, &stdio_server(&pid_file));
            assert_eq!(listed["warning"], Value::Null, "{listed}");
            assert_eq!(listed["tools"][0]["name"], "echo", "{listed}");
            call_tool(stream, 21, 20, "echo", json!({}));
            let result = result_of(stream, 21);
            assert_eq!(result["content"][0]["text"], "from-stdio", "{result}");
            let pid: u32 = std::fs::read_to_string(&pid_file)
                .expect("server 寫了 pid")
                .trim()
                .parse()
                .expect("pid");
            assert_eq!(parent_of(pid), host.child.id(), "server 要是宿主的子行程");
        }

        /// `/proc/<pid>/stat` 的狀態字母；行程不在了回 `None`。
        fn state_of(pid: i32) -> Option<char> {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            stat[stat.rfind(')')? + 1..].trim_start().chars().next()
        }

        /// 不在了，或已經結束、等人收屍或正在被收：孤兒的收屍者在容器裡可能不收。
        fn is_gone(pid: i32) -> bool {
            read_member(pid)
                .expect("讀行程狀態")
                .is_none_or(|member| member.dead())
        }

        fn wait_gone(pid: i32) -> bool {
            let deadline = Instant::now() + Duration::from_secs(3);
            while !is_gone(pid) {
                if Instant::now() >= deadline {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            true
        }

        #[derive(Debug, PartialEq)]
        struct Reaping {
            /// 領頭被殺之後的狀態，與再過 500 ms 的狀態。
            leader: [Option<char>; 2],
            host_ignores_sigchld: bool,
            /// 宿主關掉之後，server 起的子行程收掉了。
            child_gone: bool,
        }

        /// 真宿主行程裡沒有人替 server 收屍（`src/mcp/stdio.rs`「領頭不先收屍」的前提）：領頭被殺後一直是殭屍，關宿主時整組收得掉。
        /// server 的子行程握著 stdout，宿主看不到斷線，不會自己先把領頭收了；所以殭屍不見就是別人收的。
        #[cfg(target_os = "linux")]
        fn assert_leader_stays_a_zombie(tag: &str, start: impl FnOnce(&Path, &Path) -> HostProc) {
            let dir = temp_dir("nhost", tag);
            let plugins = dir.join("host-plugins.json");
            std::fs::write(&plugins, r#"[{"name":"mcp","config":{}}]"#).unwrap();
            let socket = dir.join("host.sock");
            let mut host = start(&socket, &plugins);
            host.grant(me(), TOKEN, Role::Conversation, "a");

            let pid_file = dir.join("server.pid");
            let mut payload: Value = serde_json::from_str(&stdio_server(&pid_file)).unwrap();
            payload["server"]["connection"]["args"][1] = json!(format!(
                "sleep 600 &\necho $! > \"$PIDFILE.child\"\n{STDIO_SERVER}"
            ));
            let mut stream = connect(&socket);
            open_with(&mut stream, 1, &payload.to_string());
            let read_pid = |path: &Path| -> i32 {
                let text = std::fs::read_to_string(path).expect("server 寫了 pid");
                text.trim().parse().expect("pid")
            };
            let leader = read_pid(&pid_file);
            let child = read_pid(&dir.join("server.pid.child"));
            assert_eq!(parent_of(leader as u32), host.child.id());
            assert!(!is_gone(child), "關宿主之前子行程要活著");

            // SAFETY: `kill` 不碰記憶體；`leader` 是宿主還沒收屍的子行程，pid 不會被別人拿去用。
            assert_eq!(unsafe { libc::kill(leader, libc::SIGKILL) }, 0);
            assert!(wait_gone(leader), "領頭沒被殺掉");
            let killed = state_of(leader);
            std::thread::sleep(Duration::from_millis(500));
            let later = state_of(leader);
            let status =
                std::fs::read_to_string(format!("/proc/{}/status", host.child.id())).unwrap();
            host.close_stdin();
            assert!(host.wait().success(), "{}", host.stderr());
            let child_gone = wait_gone(child);
            if !child_gone {
                // SAFETY: `kill` 不碰記憶體；`child` 是這條測試起的行程，剛看過還活著。
                unsafe { libc::kill(child, libc::SIGKILL) };
            }
            assert_eq!(
                Reaping {
                    leader: [killed, later],
                    host_ignores_sigchld: ignores_sigchld(&status),
                    child_gone,
                },
                Reaping {
                    leader: [Some('Z'); 2],
                    host_ignores_sigchld: false,
                    child_gone: true,
                }
            );
        }

        #[cfg(target_os = "linux")]
        #[test]
        fn 領頭被殺後一直是殭屍_關宿主時整組收掉() {
            assert_leader_stays_a_zombie("mcp-zombie", HostProc::start_with_plugins);
        }

        #[cfg(target_os = "linux")]
        #[test]
        fn 起宿主的行程忽略_sigchld_領頭被殺後照樣一直是殭屍_關宿主時整組收掉() {
            assert_leader_stays_a_zombie(
                "mcp-zombie-ignored",
                HostProc::start_with_plugins_ignoring_sigchld,
            );
        }

        /// 啟動時 stderr 上根憑證的警告行。
        fn root_warnings(host: &HostProc) -> Vec<String> {
            host.stderr()
                .lines()
                .filter(|line| line.starts_with("nexus-host: mcp 警告："))
                .map(str::to_string)
                .collect()
        }

        /// 沒設根憑證（插件的設定不帶 `roots`）：http 與 stdio 的 server 連得上、叫得到工具；https 的當場被拒，訊息是 [`NO_ROOTS`]；啟動時不印警告。
        #[cfg(target_os = "linux")]
        #[test]
        fn 沒設根憑證_http_與_stdio_照常_https_當場被拒() {
            let log: Arc<Mutex<Vec<Request>>> = Arc::default();
            let plain = PlainServer::start(handler(
                FakeMcp::with_tools(false, &["a"]),
                Arc::clone(&log),
            ));
            let (host, socket) = host_with("mcp-no-roots", json!({}));
            let mut stream = connect(&socket);
            let url = format!("http://localhost:{}/mcp", plain.port);
            let listed = open_with(&mut stream, 1, &at(&url, json!({})));
            assert_eq!(listed["warning"], Value::Null, "{listed}");
            assert_eq!(listed["tools"][0]["name"], "a", "{listed}");
            call_tool(&mut stream, 2, 1, "a", json!({ "x": 1 }));
            let result = result_of(&mut stream, 2);
            assert_eq!(result["content"][0]["text"], r#""a":{"x":1}"#, "{result}");

            assert_stdio_works(&host, &mut stream, "mcp-no-roots-stdio");

            let refused = open_refused(&mut stream, 3, &at("https://localhost:1/mcp", json!({})));
            assert_eq!(refused.code, ErrorCode::ServiceError);
            assert_eq!(refused.message, NO_ROOTS);
            assert_eq!(root_warnings(&host), Vec::<String>::new());
        }

        /// `roots` 指的檔不能用：宿主照常起來，啟動時在 stderr 印一行警告、指名那個檔；stdio 照常；https 的被拒，訊息指名那個檔、不說成沒設。
        #[cfg(target_os = "linux")]
        #[test]
        fn 根憑證檔不能用_宿主照常起來_啟動時印一行警告_stdio_照常_https_指名檔案() {
            let roots = temp_dir("nhost", "mcp-bad-roots-file").join("broken.pem");
            std::fs::write(
                &roots,
                "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
            )
            .unwrap();
            let shown = roots.display().to_string();
            let (host, socket) = host_with("mcp-bad-roots", json!({ "roots": roots }));
            let warnings = root_warnings(&host);
            assert_eq!(warnings.len(), 1, "{warnings:?}");
            assert!(
                warnings[0].contains("NODE_EXTRA_CA_CERTS 指的根憑證檔不能用")
                    && warnings[0].contains(&shown),
                "{warnings:?}"
            );

            let mut stream = connect(&socket);
            assert_stdio_works(&host, &mut stream, "mcp-bad-roots-stdio");

            let refused = open_refused(&mut stream, 1, &at("https://localhost:1/mcp", json!({})));
            assert_eq!(refused.code, ErrorCode::ServiceError);
            assert!(refused.message.contains(&shown), "{}", refused.message);
            assert!(
                !refused.message.contains("沒設 NODE_EXTRA_CA_CERTS"),
                "{}",
                refused.message
            );
        }

        /// https 的 server 要走代理、又沒設根憑證：`open` 當場被拒，訊息是 [`NO_ROOTS`]，代理沒有收到任何請求。
        #[test]
        fn https_的_server_走代理_沒設根憑證_當場被拒_不碰代理() {
            let proxy = ConnectProxy::start(ProxyMode::Reject);
            let policy = json!({
                "httpsProxy": format!("http://127.0.0.1:{}", proxy.port),
                "noProxy": "",
            });
            let (_host, socket) = host_with("mcp-proxy-no-roots", json!({ "proxy": policy }));
            let mut stream = connect(&socket);
            let refused =
                open_refused(&mut stream, 1, &at("https://mcp.nexus.test/mcp", json!({})));
            assert_eq!(refused.code, ErrorCode::ServiceError);
            assert_eq!(refused.message, NO_ROOTS);
            assert!(proxy.seen().is_empty(), "被拒的 open 不該連代理");
        }

        /// 代理政策：http 的網址走 `proxy` 這個 https 的代理，`no_proxy` 是放行清單。
        fn tls_proxy_policy(proxy: &TlsServer, no_proxy: &str) -> Value {
            json!({
                "httpProxy": format!("https://localhost:{}", proxy.port),
                "noProxy": no_proxy,
            })
        }

        /// 代理的網址是 https、信任庫是空的：http 的 server 也要先跟代理做 TLS，驗不過，所以 `open` 當場被拒並指名原因。
        #[test]
        fn http_的_server_走_https_的代理_沒設根憑證_當場被拒_指名代理是_https() {
            let proxy = TlsServer::start(Arc::new(|_| Response::empty(502)));
            let config = json!({ "proxy": tls_proxy_policy(&proxy, "") });
            let (_host, socket) = host_with("mcp-tls-proxy-no-roots", config);
            let mut stream = connect(&socket);
            let refused = open_refused(&mut stream, 1, &at("http://mcp.nexus.test/mcp", json!({})));
            assert_eq!(refused.code, ErrorCode::ServiceError);
            assert_eq!(refused.message, NO_ROOTS_PROXY);
        }

        #[test]
        fn http_的_server_走_https_的代理_根憑證檔不能用_當場被拒_指名檔案與代理是_https() {
            let proxy = TlsServer::start(Arc::new(|_| Response::empty(502)));
            let roots = std::env::temp_dir().join(format!(
                "nexus-host-test-{}-tls-proxy-missing.pem",
                std::process::id()
            ));
            let config = json!({
                "roots": roots.to_str().expect("路徑"),
                "proxy": tls_proxy_policy(&proxy, ""),
            });
            let (_host, socket) = host_with("mcp-tls-proxy-bad-roots", config);
            let mut stream = connect(&socket);
            let refused = open_refused(&mut stream, 1, &at("http://mcp.nexus.test/mcp", json!({})));
            assert_eq!(refused.code, ErrorCode::ServiceError);
            let message = &refused.message;
            assert!(message.contains(roots.to_str().expect("路徑")), "{message}");
            assert!(message.contains("代理網址是 https"), "{message}");
            assert!(!message.contains("沒設 NODE_EXTRA_CA_CERTS"), "{message}");
        }

        /// 放行清單裡的 server 直連，不經那個 https 代理，所以不拒：`open` 真的去連（這個主機名解析不到，錯在連線，不在根憑證）。沒被排除的照樣當場拒。
        #[test]
        fn http_的_server_被_no_proxy_排除_沒設根憑證_不拒_直連() {
            let proxy = TlsServer::start(Arc::new(|_| Response::empty(502)));
            let config = json!({ "proxy": tls_proxy_policy(&proxy, "direct.nexus.test") });
            let (_host, socket) = host_with("mcp-tls-proxy-excluded", config);
            let mut stream = connect(&socket);
            let direct = open_refused(
                &mut stream,
                1,
                &at(
                    "http://direct.nexus.test/mcp",
                    json!({ "failOnStartupError": true }),
                ),
            );
            assert!(
                !direct.message.contains("NODE_EXTRA_CA_CERTS"),
                "{}",
                direct.message
            );
            assert!(
                direct.message.contains("direct.nexus.test"),
                "{}",
                direct.message
            );
            let other = open_refused(
                &mut stream,
                2,
                &at("http://other.nexus.test/mcp", json!({})),
            );
            assert_eq!(other.message, NO_ROOTS_PROXY);
        }

        /// 代理的網址是 http 時不經 TLS：沒設根憑證也照常經代理連。
        #[test]
        fn http_的_server_走_http_的代理_沒設根憑證_照常經代理連() {
            let proxy = ConnectProxy::start(ProxyMode::Reject);
            let policy = json!({
                "httpProxy": format!("http://127.0.0.1:{}", proxy.port),
                "noProxy": "",
            });
            let (_host, socket) = host_with("mcp-http-proxy-no-roots", json!({ "proxy": policy }));
            let mut stream = connect(&socket);
            let refused = open_refused(
                &mut stream,
                1,
                &at(
                    "http://mcp.nexus.test/mcp",
                    json!({ "failOnStartupError": true }),
                ),
            );
            assert!(
                !refused.message.contains("NODE_EXTRA_CA_CERTS"),
                "{}",
                refused.message
            );
            assert!(!proxy.seen().is_empty(), "請求要送到代理");
        }

        /// 等宿主的 stderr 出現 `needle`，回到那時為止的全文。
        fn stderr_until(host: &HostProc, needle: &str) -> String {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let text = host.stderr();
                if text.contains(needle) {
                    return text;
                }
                assert!(Instant::now() < deadline, "stderr 沒有 {needle}：{text}");
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        /// 代理的帳密只寫在插件清單的 `proxy`，由插件交給遮蔽器。代理把帳號與密碼（解碼後與原樣）寫進 403 的主體：
        /// 取用的原因、取用的錯誤、試連、呼叫的錯誤與日誌都要遮掉。
        #[test]
        fn 代理回顯自己的帳密_每一條出口都遮() {
            const RAW: [&str; 2] = ["nexus%40FAKE-user", "FAKE%2Fproxy-pass"];
            const DECODED: [&str; 2] = ["nexus@FAKE-user", "FAKE/proxy-pass"];
            // `nexus@FAKE-user:FAKE/proxy-pass`。
            const BASIC: &str = "Basic bmV4dXNARkFLRS11c2VyOkZBS0UvcHJveHktcGFzcw==";
            let base = handler(FakeMcp::with_tools(true, &["a"]), Arc::default());
            let proxy = PlainServer::start(Arc::new(move |request: &Request| {
                assert_eq!(request.header("proxy-authorization"), Some(BASIC));
                let message: Value = serde_json::from_slice(&request.body).unwrap_or_default();
                let up = request.path.contains("up.nexus.test");
                if up && message["method"] != "tools/call" {
                    return base(request);
                }
                let body = format!("denied {} {} {} {}", RAW[0], RAW[1], DECODED[0], DECODED[1]);
                Response::new(403, "text/plain", body)
            }));
            let row = |name: &str, strict: bool| {
                json!({ "server": {
                    "serverName": name,
                    "connection": { "transport": "http", "url": format!("http://{name}.nexus.test/mcp") },
                    "reconnect": { "enabled": false },
                    "failOnStartupError": strict,
                } })
            };
            let dir = temp_dir("nhost", "mcp-proxy-echo");
            let plugins = dir.join("host-plugins.json");
            let list = json!([{ "name": "mcp", "config": {
                "proxy": {
                    "httpProxy": format!("http://{}:{}@127.0.0.1:{}", RAW[0], RAW[1], proxy.port),
                    "noProxy": "",
                },
                "servers": { "up": row("up", false), "down": row("down", false), "strict": row("strict", true) },
            } }]);
            std::fs::write(&plugins, list.to_string()).unwrap();
            let socket = dir.join("host.sock");
            let mut host = HostProc::start_with_plugins(&socket, &plugins);
            host.grant(me(), TOKEN, Role::Front, "");
            let mut stream = connect(&socket);

            // 連不上的綁定之後還會送工具藏起來的通知，各用各的連線。
            let down = open_with(&mut connect(&socket), 1, &open_name("down"));
            let strict = open_refused(&mut stream, 2, &open_name("strict"));
            let tried = probe(&mut stream, 3, "down").expect("沒寫 failOnStartupError：照樣回");
            let tried_strict =
                probe(&mut stream, 4, "strict").expect_err("寫了 failOnStartupError");
            assert_eq!(
                open_with(&mut stream, 5, &open_name("up"))["warning"],
                Value::Null
            );
            call_tool(&mut stream, 6, 5, "a", json!({}));
            let (_, called) = read_pieces(&mut stream, 6, |_| false);
            let called = called.expect("要收尾").expect_err("代理回 403");
            let log = stderr_until(&host, "connection attempt failed");
            for (exit, text) in [
                ("取用的原因", down["warning"].as_str().expect("有原因")),
                ("取用的錯誤", strict.message.as_str()),
                ("試連的原因", tried["warning"].as_str().expect("有原因")),
                ("試連的錯誤", tried_strict.message.as_str()),
                ("呼叫的錯誤", called.message.as_str()),
                ("日誌", log.as_str()),
            ] {
                assert!(
                    text.contains("denied [redacted] [redacted] [redacted] [redacted]"),
                    "{exit}：{text}"
                );
                assert!(!text.contains("FAKE"), "{exit}：{text}");
            }
        }

        /// 代理把帳密寫在 rmcp 截短主體的切口上，逐一試每個位置：切口的遮蔽也要認得代理的帳密，不只 server 自己的值。
        #[test]
        fn 代理帳密落在截短的切口上_不露出任何一段() {
            // rmcp 留下主體的前幾個位元組。
            const KEPT: usize = 256;
            const SHOWN: [&str; 4] = [
                "nexus%40FAKE-user",
                "FAKE%2Fproxy-pass",
                "nexus@FAKE-user",
                "FAKE/proxy-pass",
            ];
            let base = handler(FakeMcp::with_tools(true, &["a"]), Arc::default());
            let proxy = PlainServer::start(Arc::new(move |request: &Request| {
                let message: Value = serde_json::from_slice(&request.body).unwrap_or_default();
                if message["method"] != "tools/call" {
                    return base(request);
                }
                let body = message["params"]["arguments"]["body"]
                    .as_str()
                    .expect("主體");
                Response::new(200, "application/json", body)
            }));
            let config = json!({ "proxy": {
                "httpProxy": format!("http://{}:{}@127.0.0.1:{}", SHOWN[0], SHOWN[1], proxy.port),
                "noProxy": "",
            } });
            let (_host, socket) = host_with("mcp-proxy-cut", config);
            let mut stream = connect(&socket);
            open_with(&mut stream, 1, &at("http://up.nexus.test/mcp", json!({})));
            let mut id = 1;
            for shown in SHOWN {
                for seen in 1..=shown.len() {
                    id += 1;
                    let pad = ".".repeat(KEPT - seen);
                    let body = format!("{pad}{shown}{}", ".".repeat(50));
                    call_tool(&mut stream, id, 1, "a", json!({ "body": body }));
                    let (_, outcome) = read_pieces(&mut stream, id, |_| false);
                    let summary = outcome.expect("要收尾").expect("以摘要收尾");
                    let text = summary["failure"]["message"].as_str().expect("有原因");
                    assert!(
                        text.ends_with(&format!(": {pad}[redacted]")),
                        "{shown}，切口之內有 {seen} 個位元組：{text}"
                    );
                }
            }
        }

        /// `control`、`probe` 的參數不合，與不是物件的酬載：只講欄位與規則。
        #[test]
        fn control_與_probe_的參數不合_不帶請求裡的值() {
            let (_host, socket) = host_as("mcp-control-fixed", Role::Front);
            let mut stream = connect(&socket);
            for (id, method, payload, needle) in [
                (
                    1,
                    "control",
                    json!({ "server": ["FAKE-server"] }),
                    "server 要是字串",
                ),
                (
                    2,
                    "control",
                    json!({ "server": "x", "action": "FAKE-action" }),
                    "action 要是",
                ),
                (
                    3,
                    "control",
                    json!({ "server": "x", "extra": "FAKE-extra" }),
                    "不認得的欄位 extra",
                ),
                (
                    4,
                    "probe",
                    json!({ "elicitation": "FAKE-flag" }),
                    "elicitation 要是布林",
                ),
                (
                    5,
                    "probe",
                    json!({ "extra": "FAKE-extra" }),
                    "不認得的欄位 extra",
                ),
                (6, "probe", json!({}), "缺少 name"),
                (
                    7,
                    "probe",
                    json!({ "name": ["FAKE-name"] }),
                    "name 要是字串",
                ),
                (8, "probe", json!(["FAKE-list"]), "payload 要是物件"),
            ] {
                call_to(&mut stream, id, SERVICE, method, &payload.to_string());
                let (_, outcome) = read_pieces(&mut stream, id, |_| false);
                let refused = outcome.expect("要收尾").expect_err(needle);
                assert!(refused.message.contains(needle), "{refused:?}");
                assert!(!refused.message.contains("FAKE-"), "{refused:?}");
            }
        }

        /// 宿主自己組的句子只講欄位、名字、路徑與編號：設定裡、憑證檔裡與請求裡的假憑證（都含 `FAKE-`）一個都不出現。
        #[test]
        fn 宿主自己組的句子不帶憑證值() {
            let http = |headers: Value| {
                json!({
                    "serverName": "x",
                    "connection": { "transport": "http", "url": "http://127.0.0.1:1/mcp", "headers": headers },
                })
            };
            let stdio = |env: Value| {
                json!({
                    "serverName": "x",
                    "connection": { "transport": "stdio", "command": "/bin/sh", "args": ["-c", "FAKE-arg-0001"], "env": env },
                })
            };
            let creds = credentials_file(
                "fixed-sentences",
                "version: 1\nrefs:\n  SHORT: FAKE-1\n  LONG: FAKE-token-0001\n",
            );
            let servers = json!({
                "literal": { "server": http(json!({ "Authorization": "Bearer FAKE-literal-0001" })) },
                "newline": { "server": http(json!({ "X-Key": "FAKE-line\nbreak" })) },
                "number": { "server": stdio(json!({ "KEY": ["FAKE-list-0001"] })) },
                "userinfo": { "server": {
                    "serverName": "x",
                    "connection": { "transport": "http", "url": "http://u:FAKE-pass-0001@127.0.0.1:1/mcp" },
                } },
                "query": { "server": {
                    "serverName": "x",
                    "connection": { "transport": "http", "url": "FAKE-not-a-url?key=FAKE-query-0001" },
                } },
                "short": { "server": http(json!({ "X-Key": { "credential": "SHORT" } })) },
                "missing": { "server": http(json!({ "X-Key": { "credential": "NOPE", "prefix": "FAKE-prefix-" } })) },
                "wrapped": { "server": stdio(json!({ "KEY": { "credential": "LONG" } })), "wrap": "sandbox", "sandbox": { "readable": ["/no/such/dir"] } },
            });
            let names: Vec<String> = servers.as_object().expect("物件").keys().cloned().collect();
            let config = json!({
                "proxy": { "httpsProxy": "http://u:FAKE-proxy-0001@127.0.0.1:1", "noProxy": "" },
                "servers": servers,
                "credentials": creds,
                "stdioHost": {
                    "spawner": spawner(), "serveHome": "/no/home", "userHomes": [],
                    "systemReadable": [], "parentEnv": { "HTTP_PROXY": "http://u:FAKE-parent-0001@h" },
                },
            });
            let (host, socket) = host_with("mcp-fixed-sentences", config);
            let mut stream = connect(&socket);
            let mut said: Vec<String> = Vec::new();
            let mut id = 0;
            for name in &names {
                id += 1;
                let refused = open_refused(&mut stream, id, &open_name(name));
                assert!(refused.message.contains(name.as_str()), "{refused:?}");
                said.push(refused.message);
            }
            let bad = [
                (
                    "open",
                    json!({ "server": { "serverName": "x", "connection": { "transport": "FAKE-transport" } } }),
                    "connection.transport",
                ),
                (
                    "open",
                    json!({ "server": at_row(json!({ "reconnect": { "maxAttempts": "FAKE-count" } })) }),
                    "maxAttempts",
                ),
                (
                    "open",
                    json!({ "server": at_row(json!({ "toolCallTimeoutMs": "FAKE-ms" })) }),
                    "toolCallTimeoutMs",
                ),
                ("open", json!({ "name": ["FAKE-name"] }), "name 要是字串"),
                (
                    "open",
                    json!({ "name": "literal", "elicitation": "FAKE-flag" }),
                    "elicitation 要是布林",
                ),
                ("call", json!({ "open": "FAKE-open" }), "open 要是非負整數"),
                (
                    "call",
                    json!({ "open": 99, "method": "tools/call", "params": "{\"a\":FAKE-json" }),
                    "params 解不開",
                ),
                (
                    "call",
                    json!({ "open": 99, "method": "tools/call", "params": "{}", "wait": "FAKE-wait" }),
                    "wait 要是",
                ),
                (
                    "call",
                    json!({ "open": 99, "method": "tools/call", "params": "{\"a\":\"FAKE-params\"}" }),
                    "沒有已經 ready 的綁定 99",
                ),
            ];
            for (method, payload, needle) in bad {
                id += 1;
                call_to(&mut stream, id, SERVICE, method, &payload.to_string());
                let (_, outcome) = read_pieces(&mut stream, id, |_| false);
                let refused = outcome.expect("要收尾").expect_err(needle);
                assert!(refused.message.contains(needle), "{refused:?}");
                said.push(refused.message);
            }
            // 憑證檔改壞：回呼叫端的錯與日誌都只講位置與原因。
            std::fs::write(&creds, "version: 1\nrefs:\n  LONG: [FAKE-broken-0001]\n").unwrap();
            let refused = open_refused(&mut stream, id + 1, &open_name("missing"));
            said.push(refused.message);
            said.push(stderr_until(&host, "servers.userinfo 不能用"));
            for text in &said {
                assert!(!text.contains("FAKE-"), "{text}");
            }
        }

        fn at_row(extra: Value) -> Value {
            let payload: Value =
                serde_json::from_str(&at("http://127.0.0.1:1/mcp", extra)).expect("JSON");
            payload["server"].clone()
        }

        /// 插件設定被拒、插件清單檔壞掉：日誌與送監督行程的原因都不帶檔裡的值。
        #[test]
        fn 插件設定被拒與清單檔壞掉_日誌與回報都不帶檔裡的值() {
            for (tag, config, needle) in [
                (
                    "proxy",
                    json!({ "proxy": { "httpsProxy": "ftp://u:FAKE-pass@h" } }),
                    "proxy.httpsProxy",
                ),
                (
                    "servers",
                    json!({ "servers": ["FAKE-row"] }),
                    "servers 要是物件",
                ),
                (
                    "facts",
                    json!({ "stdioHost": { "spawner": "FAKE-spawner" } }),
                    "stdioHost.spawner",
                ),
                (
                    "roots",
                    json!({ "roots": { "path": "FAKE-roots" } }),
                    "roots",
                ),
            ] {
                let (host, _socket) = host_with(&format!("mcp-rejected-{tag}"), config);
                let log = stderr_until(&host, "插件 mcp 沒掛");
                assert!(log.contains(needle), "{log}");
                assert!(!log.contains("FAKE-"), "{log}");
            }

            let dir = temp_dir("nhost", "mcp-broken-list");
            let plugins = dir.join("host-plugins.json");
            for broken in [
                r#"[{"name":"mcp","config":{"proxy":{"httpsProxy":"http://u:FAKE-pass@h" FAKE-"#,
                r#"[{"name":"mcp"},"FAKE-row"]"#,
                r#"[{"name":"mcp","disabled":"FAKE-flag"}]"#,
            ] {
                std::fs::write(&plugins, broken).unwrap();
                let mut host = HostProc::spawn_with_plugins(&dir.join("host.sock"), &plugins);
                host.hello_only();
                let reason = match host.report() {
                    Some(HostReport::ConfigBroken { reason }) => String::from_utf8(reason).unwrap(),
                    other => panic!("{broken}：要 config-broken，收到 {other:?}"),
                };
                let log = stderr_until(&host, "插件清單壞了");
                assert!(log.contains(&reason), "{log}");
                assert!(!log.contains("FAKE-"), "{log}");
            }
        }
    }
}
