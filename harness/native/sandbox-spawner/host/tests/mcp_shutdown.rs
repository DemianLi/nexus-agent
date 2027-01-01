//! 丟掉橋時還有解析主機名的阻塞執行緒在跑，或橋的執行緒自己卡住：等多久、記不記「沒收完」、stdio server 收不收得掉。
//! 每一支都在另一個行程裡單獨跑（[`alone`]）：日誌直接寫 stderr，卡住的執行緒與訊號處理也是整個行程的。
#![cfg(target_os = "linux")]

mod common;

use std::ffi::{c_char, c_int, c_void};
use std::path::{Path, PathBuf};
use std::process::Command as Process;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use nexus_host::mcp::bridge::{Action, Bridge, Command, Outcome, CLOSE_WAIT};
use nexus_host::mcp::config::Server;
use nexus_sandbox_spawner::supervisor::sweep::read_member;
use serde_json::{json, Value};

const ALONE: &str = "NEXUS_SHUTDOWN_TEST_ALONE";
/// `Bridge` 丟掉時等不到橋收完記的那一行。
const GAVE_UP: &str = "橋沒在 5500 ms 內收完，不再等";

static RESOLVING: AtomicBool = AtomicBool::new(false);
static RESOLVED: AtomicBool = AtomicBool::new(false);
static BRIDGE_STUCK: AtomicBool = AtomicBool::new(false);
static BRIDGE_FREED: AtomicBool = AtomicBool::new(false);

/// 蓋掉這個測試執行檔裡 libc 的 `getaddrinfo`：解析任何主機名都卡 20 秒才失敗，不碰網路。
#[no_mangle]
extern "C" fn getaddrinfo(
    _node: *const c_char,
    _service: *const c_char,
    _hints: *const c_void,
    _result: *mut *mut c_void,
) -> c_int {
    RESOLVING.store(true, Ordering::SeqCst);
    std::thread::sleep(Duration::from_secs(20));
    RESOLVED.store(true, Ordering::SeqCst);
    libc::EAI_FAIL
}

/// 在另一個行程裡只跑 `name` 這一支，回它的 stderr；已經在那個行程裡就回 `None`，由呼叫端往下跑。
fn alone(name: &str) -> Option<String> {
    if std::env::var_os(ALONE).is_some() {
        return None;
    }
    let output = Process::new(std::env::current_exe().expect("測試執行檔"))
        .args(["--exact", name, "--nocapture"])
        .env(ALONE, "1")
        .output()
        .expect("起得來");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(output.status.success(), "{stdout}{stderr}");
    assert!(stdout.contains("1 passed"), "沒跑到那一支：{stdout}");
    Some(stderr)
}

fn wait_until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "等不到：{what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn open(bridge: &Bridge, open: u64, connection: Value) {
    let config = json!({ "serverName": format!("s{open}"), "connection": connection });
    bridge.send(Command::Open {
        open,
        server: Box::new(Server::parse(&config).expect("設定")),
        elicitation: false,
    });
}

/// 一座橋，它的阻塞執行緒正卡在解析主機名。
fn resolving_bridge() -> Bridge {
    let bridge = Bridge::start(common::client(), Vec::new()).expect("起橋");
    open(
        &bridge,
        1,
        json!({ "transport": "http", "url": "http://stuck.nexus.test/mcp" }),
    );
    wait_until("開始解析主機名", || RESOLVING.load(Ordering::SeqCst));
    bridge
}

fn timed_drop(bridge: Bridge) -> Duration {
    let started = Instant::now();
    drop(bridge);
    started.elapsed()
}

#[test]
fn 解析卡住時丟掉橋_馬上回來() {
    if alone("解析卡住時丟掉橋_馬上回來").is_some() {
        return;
    }
    let took = timed_drop(resolving_bridge());
    assert!(took < Duration::from_secs(1), "丟掉橋等了 {took:?}");
    assert!(!RESOLVED.load(Ordering::SeqCst), "解析要還卡著");
}

#[test]
fn 解析卡住時丟掉橋_不記沒收完() {
    if let Some(stderr) = alone("解析卡住時丟掉橋_不記沒收完") {
        assert!(!stderr.contains(GAVE_UP), "{stderr}");
        return;
    }
    drop(resolving_bridge());
    assert!(!RESOLVED.load(Ordering::SeqCst), "解析要還卡著");
}

/// 起一個同組的子行程；握手照回，收到 `tools/list` 留下記號、不回。
const STALLS_ON_LIST: &str = r#"
sleep 60 </dev/null >/dev/null 2>&1 &
echo "$$ $!" > "$DIR/pids"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"server/discover"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Method not found"}}\n' "$id";;
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"fake","version":"0"}}}\n' "$id";;
    *'"method":"tools/list"'*) : > "$DIR/listing";;
  esac
done
"#;

/// 不在了，或已經結束、等人收屍或正在被收（孤兒的收屍者在容器裡可能不收）。
fn gone(pid: &str) -> bool {
    read_member(pid.parse().expect("pid"))
        .expect("讀行程狀態")
        .is_none_or(|member| member.dead())
}

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("nexus-host-shutdown-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("目錄");
    dir
}

/// server 還沒連上，收它的是丟 runtime 時被丟掉的非同步任務（`ChildGuard` 對整組 SIGKILL），所以那一步不能排在等解析之後。
#[test]
fn 解析卡住時丟掉橋_正在列工具的_server_與它的子行程都收掉() {
    if alone("解析卡住時丟掉橋_正在列工具的_server_與它的子行程都收掉").is_some()
    {
        return;
    }
    let dir = temp_dir();
    let bridge = resolving_bridge();
    open(
        &bridge,
        2,
        json!({
            "transport": "stdio",
            "command": "/bin/sh",
            "args": ["-c", STALLS_ON_LIST],
            "env": { "PATH": "/usr/bin:/bin", "DIR": dir },
            "credentialEnv": [],
        }),
    );
    let listing = dir.join("listing");
    wait_until("server 收到 tools/list", || Path::new(&listing).exists());
    let pids = std::fs::read_to_string(dir.join("pids")).expect("pid");
    let pids: Vec<&str> = pids.split_whitespace().collect();
    assert_eq!(pids.len(), 2, "server 與它的子行程：{pids:?}");
    for pid in &pids {
        assert!(!gone(pid), "丟掉橋之前 {pid} 要活著");
    }
    drop(bridge);
    // SIGKILL 送出後行程還要一兩毫秒才結束，所以輪詢。
    let deadline = Instant::now() + Duration::from_secs(1);
    let left = loop {
        let left: Vec<_> = pids.iter().filter(|pid| !gone(pid)).collect();
        if left.is_empty() || Instant::now() >= deadline {
            break left;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    assert!(left.is_empty(), "橋回來 1 秒後還活著：{left:?}（{pids:?}）");
    assert!(!RESOLVED.load(Ordering::SeqCst), "解析要還卡著");
    let _ = std::fs::remove_dir_all(&dir);
}

extern "C" fn hold_this_thread(_signal: c_int) {
    BRIDGE_STUCK.store(true, Ordering::SeqCst);
    // SAFETY: `sleep` 可以在訊號處理裡呼叫。
    unsafe { libc::sleep(8) };
    BRIDGE_FREED.store(true, Ordering::SeqCst);
}

/// 這條執行緒正停在 `epoll_wait`，而且沒有設期限（沒有計時器在等）。
/// `/proc/<pid>/task/<tid>/syscall` 的欄位是系統呼叫的號碼、六個引數、sp、pc；沒停下來時整行是 `running`，停在系統呼叫以外時號碼是 -1、沒有引數。
fn parked(syscall: &str) -> bool {
    let fields: Vec<&str> = syscall.split_whitespace().collect();
    let number = fields.first().and_then(|number| number.parse().ok());
    #[cfg(target_arch = "x86_64")]
    let waits = [libc::SYS_epoll_wait, libc::SYS_epoll_pwait];
    #[cfg(not(target_arch = "x86_64"))]
    let waits = [libc::SYS_epoll_pwait];
    // 期限是 C 的 int，-1 在高 32 位可能補 0 也可能補 1。
    number.is_some_and(|number| waits.contains(&number))
        && fields
            .get(4)
            .is_some_and(|timeout| timeout.ends_with("ffffffff"))
}

#[test]
fn 沒有期限的_epoll_wait_才算閒著() {
    let line = |number: libc::c_long, timeout: &str| {
        format!("{number} 0x3 0x7f00 0x400 {timeout} 0x0 0x8 0x7ffc 0x7f89\n")
    };
    assert!(parked(&line(libc::SYS_epoll_pwait, "0xffffffffffffffff")));
    assert!(parked(&line(libc::SYS_epoll_pwait, "0xffffffff")));
    #[cfg(target_arch = "x86_64")]
    assert!(parked(&line(libc::SYS_epoll_wait, "0xffffffff")));
    assert!(!parked(&line(libc::SYS_epoll_pwait, "0x0")), "只看一眼");
    assert!(!parked(&line(libc::SYS_epoll_pwait, "0x3e8")), "有計時器");
    assert!(!parked(&line(libc::SYS_futex, "0xffffffff")), "在等鎖");
    assert!(!parked("running\n"));
    assert!(!parked("-1 0x7ffc 0x7f89\n"), "停在系統呼叫以外");
}

/// 等橋的執行緒閒下來，再只讓它收到訊號，在處理函式裡睡 8 秒。
///
/// 閒著時它沒有握著鎖。停在別的地方，它可能正握著收件匣或記憶體配置的鎖（musl 整個行程共用一把），
/// 主執行緒要用就得等它醒，測到的就不是上限。呼叫前不能留著會自己醒來的工作。
// 只裝 SIGUSR1 的處理函式，不動 SIGCHLD，不會讓核心自動收別人的子行程。
#[allow(clippy::disallowed_methods)]
fn hold_bridge_thread() {
    let task = std::fs::read_dir("/proc/self/task")
        .expect("執行緒清單")
        .map(|entry| entry.expect("執行緒").path())
        .find(|task| {
            std::fs::read_to_string(task.join("comm"))
                .is_ok_and(|name| name.trim() == "nexus-host-mcp")
        })
        .expect("橋的執行緒");
    wait_until("橋的執行緒閒下來", || {
        parked(&std::fs::read_to_string(task.join("syscall")).expect("讀執行緒的系統呼叫"))
    });
    let tid: libc::pid_t = task
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.parse().ok())
        .expect("tid");
    let handler = hold_this_thread as extern "C" fn(c_int);
    // SAFETY: 處理函式只寫原子變數、呼叫 `sleep`；`tid` 是這個行程裡活著的執行緒。
    unsafe {
        assert_ne!(
            libc::signal(libc::SIGUSR1, handler as libc::sighandler_t),
            libc::SIG_ERR
        );
        assert_eq!(
            libc::syscall(libc::SYS_tgkill, libc::getpid(), tid, libc::SIGUSR1),
            0
        );
    }
    wait_until("橋的執行緒卡住", || {
        BRIDGE_STUCK.load(Ordering::SeqCst)
    });
}

#[test]
fn 橋的執行緒卡住時丟掉橋_等滿上限並記一行() {
    if let Some(stderr) = alone("橋的執行緒卡住時丟掉橋_等滿上限並記一行") {
        assert_eq!(stderr.matches(GAVE_UP).count(), 1, "{stderr}");
        return;
    }
    assert_eq!(CLOSE_WAIT, Duration::from_millis(5500));
    let bridge = Bridge::start(common::client(), Vec::new()).expect("起橋");
    // 執行緒的名字是它自己起來之後才設的：等它處理過一個命令。池是空的，所以這個命令不會留下連線或計時器。
    bridge.send(Command::Control {
        id: 1,
        server: "none".into(),
        action: Action::Status,
    });
    common::wait_for(&bridge, |outcome| matches!(outcome, Outcome::Done { .. }));
    hold_bridge_thread();
    let took = timed_drop(bridge);
    assert!(took >= Duration::from_millis(5500), "只等了 {took:?}");
    assert!(
        !BRIDGE_FREED.load(Ordering::SeqCst),
        "要在橋的執行緒還卡著時放行，等了 {took:?}"
    );
}
