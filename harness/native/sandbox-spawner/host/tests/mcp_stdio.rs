//! `nexus_host::mcp` 的 stdio：設定怎麼收、環境怎麼交給子行程、成功結果裡的憑證值遮掉、收線不留子行程。
//! 假 server 是一段 `/bin/sh`：照行讀 JSON-RPC、回罐頭回應，不依賴別的執行環境。

mod common;
/// spawner 在另一個 package，見 `spawner_common::built`。
#[cfg(target_os = "linux")]
#[path = "../../tests/common/mod.rs"]
mod spawner_common;

use std::path::Path;
use std::time::{Duration, Instant};

use nexus_host::mcp::bridge::{Bridge, Command, Outcome, CLOSE_WAIT};
use nexus_host::mcp::config::{Connection, Server, AUTHORIZATION_HEADERS};
use nexus_host::mcp::redact::Redactor;
use nexus_host::mcp::stderr_tail::{StderrTail, MAX_BYTES, MAX_LINES};
use nexus_host::mcp::stdio::{self, REAP_BUDGET, STDIN_GRACE, TERM_GRACE};
#[cfg(target_os = "linux")]
use nexus_host::mcp::wrap;
use serde_json::{json, Value};

const SECRET: &str = "FAKE-secret-value-0001";
const PLAIN: &str = "plain-value-xyz";

/// 一個回罐頭的 MCP server：`server/discover` 回「方法不存在」（退回 `initialize`），`tools/call` 把自己的環境回顯在文字裡。
const FAKE_SERVER: &str = r#"
echo $$ > "$PIDFILE"
# `HOLD_STDOUT`：第一代起一個握著 stdout 的子行程（不握 stdin、stderr），pid 寫進這個檔。
if [ -n "$HOLD_STDOUT" ] && [ ! -e "$HOLD_STDOUT" ]; then sleep 600 </dev/null 2>/dev/null & echo $! > "$HOLD_STDOUT"; fi
# `STDERR_LINE`：起來時在 stderr 寫一行。
if [ -n "$STDERR_LINE" ]; then echo "$STDERR_LINE" >&2; fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"server/discover"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Method not found"}}\n' "$id";;
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"fake","version":"0"}}}\n' "$id";;
    *'"method":"tools/list"'*)
      # `LIST_ERR_AFTER`：第一次（連線時）照回並留記號檔，之後每一次回 JSON-RPC 錯誤。
      if [ -n "$STALL_LIST" ]; then : > "$MARK";
      elif [ -n "$LIST_ERR_AFTER" ] && [ -e "$LIST_ERR_AFTER" ]; then
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32603,"message":"list failed"}}\n' "$id";
      else
      if [ -n "$LIST_ERR_AFTER" ]; then : > "$LIST_ERR_AFTER"; fi
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object"}},{"name":"arm","inputSchema":{"type":"object"}}]}}\n' "$id"; fi;;
    *'"method":"tools/call"'*)
      # `DIE_ON_CALL`：第一次收到呼叫就在 stderr 寫一行（帶憑證值），再 `kill -9` 自己。
      if [ -n "$DIE_ON_CALL" ] && [ ! -e "$DIE_ON_CALL" ]; then : > "$DIE_ON_CALL"; echo "dying token=$FAKE_SECRET" >&2; kill -9 $$; fi
      # 卡死：之後照讀 stdin、什麼都不回（`3>&1` 把宿主讀的 stdout 管線留著，宿主讀不到 EOF）。記號檔在了就不再卡，所以只有第一代卡。
      # 卡死之後讀到的 stdin 寫進 `STALL_LOG`（沒給就丟掉），測試數宿主又送了什麼。
      if [ -n "$STALL_ONCE" ] && [ ! -e "$STALL_ONCE" ]; then : > "$STALL_ONCE"; exec cat 3>&1 > "${STALL_LOG:-/dev/null}"; fi
      # 只有 `tools/call` 不回，別的照回：慢、但活著。
      if [ -n "$READ_IN" ]; then
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"in=%s out=%s"}],"isError":false}}\n' "$id" "$(cat "$READ_IN" 2>/dev/null || echo denied)" "$(cat "$READ_OUT" 2>/dev/null || echo denied)";
      elif [ -z "$MUTE_CALLS" ]; then
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"secret=%s plain=%s probe=%s"}],"isError":false}}\n' "$id" "$FAKE_SECRET" "$PLAIN" "${NEXUS_STDIO_TEST_PROBE-unset}"; fi
      # `NOREAD_ONCE`：名字是 `arm` 的那一次照回，回完之後再也不讀 stdin（不是 `cat`，stdin 沒人讀，宿主送的東西積在管線裡）。記號檔在了就不再卡。
      case "$line" in *'"name":"arm"'*)
        # `CLOSE_STDIN_THEN_EXIT`：先關掉 stdin（宿主再送就是 Broken pipe），過一下才結束，stdout 這時才 EOF。
        if [ -n "$CLOSE_STDIN_THEN_EXIT" ]; then exec 0<&-; : > "$CLOSE_STDIN_THEN_EXIT"; sleep 0.1; exit 1; fi
        # `NOREAD_NOISY`：同 `NOREAD_ONCE`，但先在 stderr 寫一行，收到 SIGTERM 再寫一行才結束。
        if [ -n "$NOREAD_NOISY" ] && [ ! -e "$NOREAD_NOISY" ]; then
          echo stuck >&2; trap 'echo late >&2; exit 0' TERM; : > "$NOREAD_NOISY"; while :; do sleep 0.05; done; fi
        if [ -n "$NOREAD_ONCE" ] && [ ! -e "$NOREAD_ONCE" ]; then : > "$NOREAD_ONCE"; exec sleep 600 3>&1 > /dev/null; fi;;
      esac;;
  esac
done
# 讀到 EOF 不結束：收到 SIGTERM 才留記號、結束。測「收線走 SIGTERM 梯度」用。
if [ -n "$HANG_ON_EOF" ]; then
  trap ': > "$TERM_MARK"; exit 0' TERM
  while :; do sleep 0.05; done
fi
"#;

fn pid_file(tag: &str) -> String {
    format!(
        "{}/nexus-host-stdio-{}-{tag}.pid",
        std::env::temp_dir().display(),
        std::process::id()
    )
}

/// 假 server 的設定。`PATH` 給 `sed` 用；`NEXUS_STDIO_TEST_PROBE` 故意不給（測試行程自己有設），驗證宿主沒有把自己的環境帶進去。
fn fake_config(pid_file: &str) -> Value {
    fake_config_with(pid_file, &[])
}

fn fake_config_with(pid_file: &str, extra_env: &[(&str, &str)]) -> Value {
    let mut config = json!({
        "serverName": "fake",
        "connection": {
            "transport": "stdio",
            "command": "/bin/sh",
            "args": ["-c", FAKE_SERVER],
            "env": {
                "PATH": "/usr/bin:/bin",
                "PIDFILE": pid_file,
                "FAKE_SECRET": SECRET,
                "PLAIN": PLAIN,
            },
            "credentialEnv": ["FAKE_SECRET"],
        },
    });
    for (name, value) in extra_env {
        config["connection"]["env"][*name] = json!(value);
    }
    config
}

fn parse_err(connection: Value) -> String {
    Server::parse(&json!({ "serverName": "a", "connection": connection })).expect_err("要拒絕")
}

#[test]
fn 設定_形狀與憑證值的檢查() {
    let ok = json!({
        "transport": "stdio", "command": "/bin/true", "args": ["a"], "cwd": "/",
        "env": { "PATH": "/bin", "TOKEN_X": "abcdefgh-1234" }, "credentialEnv": ["TOKEN_X"],
    });
    let server = Server::parse(&json!({ "serverName": "a", "connection": ok })).expect("收");
    let Connection::Stdio(stdio) = &server.connection else {
        panic!("要是 stdio");
    };
    assert_eq!(stdio.command, "/bin/true");
    assert_eq!(stdio.credential_env, ["TOKEN_X"]);

    let with = |patch: Value| {
        let mut connection = ok.clone();
        for (k, v) in patch.as_object().expect("物件") {
            connection[k] = v.clone();
        }
        parse_err(connection)
    };
    assert!(with(json!({ "command": "true" })).contains("connection.command"));
    assert!(with(json!({ "command": "/bin/tr\0ue" })).contains("connection.command"));
    assert!(with(json!({ "args": "a" })).contains("connection.args"));
    assert!(with(json!({ "args": [1] })).contains("connection.args"));
    assert!(with(json!({ "cwd": "relative" })).contains("connection.cwd"));
    assert!(with(json!({ "env": ["PATH"] })).contains("connection.env"));
    assert!(with(json!({ "env": { "A=B": "x" } })).contains("connection.env"));
    assert!(with(json!({ "env": { "A": 1 } })).contains("connection.env.A"));
    assert!(with(json!({ "extra": 1 })).contains("不認得的欄位 extra"));
    assert!(with(json!({ "credentialEnv": [1] })).contains("credentialEnv"));

    // 沒給 `credentialEnv` 整列拒絕：漏送會變成起不來，不是憑證靜靜沒被遮。給 `[]` 才是「沒有憑證」。
    let mut without = ok.clone();
    without
        .as_object_mut()
        .expect("物件")
        .remove("credentialEnv");
    let missing_field = parse_err(without);
    assert!(
        missing_field.contains("connection.credentialEnv"),
        "{missing_field}"
    );
    assert!(!missing_field.contains("abcdefgh-1234"), "{missing_field}");

    // 標成憑證的名字一定要在 env 裡。
    let missing = with(json!({ "credentialEnv": ["NOT_THERE"] }));
    assert!(
        missing.contains("NOT_THERE") && missing.contains("不在 connection.env"),
        "{missing}"
    );
    for (value, want) in [
        ("short", "不到 8"),
        ("a\0bcdefghij", "NUL"),
        ("   ", "空白"),
    ] {
        let err = with(json!({ "env": { "TOKEN_X": value }, "credentialEnv": ["TOKEN_X"] }));
        assert!(err.contains(want) && err.contains("TOKEN_X"), "{err}");
        assert!(
            !err.contains(value.trim()) || value.trim().is_empty(),
            "{err}"
        );
    }
    Server::parse(&json!({ "serverName": "a", "connection": with_short_literal() }))
        .expect("沒標成憑證的短值照收");
}

fn with_short_literal() -> Value {
    json!({ "transport": "stdio", "command": "/bin/true", "env": { "LANG": "C" }, "credentialEnv": [] })
}

#[test]
fn 只有標成憑證的值進遮蔽器() {
    let server = Server::parse(&fake_config("/tmp/x")).expect("收");
    assert_eq!(server.secrets(), [SECRET], "PATH、PLAIN 這類字面值不進");
    let shown = format!("{server:?}");
    assert!(
        !shown.contains(SECRET) && !shown.contains(PLAIN) && !shown.contains("-c"),
        "Debug 不印 env 的值與 args：{shown}"
    );
}

/// 還沒讀到 EOF 就取尾段：結尾是值的前幾個位元組，從一個到差一個就整個，前面有沒有別的字都遮。
#[test]
fn stderr_尾段_還沒_eof_時結尾的半個值一個字都不留() {
    for before in ["", "x", "x "] {
        for seen in 1..SECRET.len() {
            let tail = StderrTail::new([SECRET]);
            tail.push(format!("{before}{}", &SECRET[..seen]).as_bytes());
            assert_eq!(tail.text(), format!("{before}***"), "{seen} 個位元組");
        }
    }
}

/// 值的結尾又是自己的開頭：那幾個位元組同時算半個值，跟完整的那個合併，只換一次。
#[test]
fn stderr_尾段_半個值疊在完整的值上只換一次() {
    // 較長的那個讓完整的值還留在待遮的那一段裡。
    let tail = StderrTail::new(["FAKE-tail-FAKE", "another-much-longer-FAKE-value-0003"]);
    tail.push(b"x FAKE-tail-FAKE");
    assert_eq!(tail.text(), "x ***");
}

#[test]
fn 池的鍵_同一份成品同一把_換了憑證換一把() {
    let key = |config: Value| Server::parse(&config).expect("收").pool_key(true);
    let a = fake_config("/tmp/x");
    assert_eq!(key(a.clone()), key(a.clone()));
    let mut reordered = a.clone();
    reordered["connection"]["credentialEnv"] = json!(["FAKE_SECRET", "FAKE_SECRET"]);
    assert_eq!(
        key(a.clone()),
        key(reordered),
        "credentialEnv 重複的名字不改鍵"
    );
    let mut rotated = a.clone();
    rotated["connection"]["env"]["FAKE_SECRET"] = json!("FAKE-secret-value-0002");
    assert_ne!(key(a.clone()), key(rotated), "換了憑證是另一份");
    let mut unmarked = a.clone();
    unmarked["connection"]["credentialEnv"] = json!([]);
    assert_ne!(key(a), key(unmarked), "標不標成憑證是另一份");
}

mod bridge {
    use super::common::{client, wait_for};
    use super::*;

    pub(super) fn open(
        bridge: &Bridge,
        config: &Value,
    ) -> Result<nexus_host::mcp::bridge::Opened, String> {
        bridge.send(Command::Open {
            open: 1,
            server: Box::new(Server::parse(config).expect("設定")),
            elicitation: false,
        });
        match wait_for(bridge, |o| matches!(o, Outcome::Opened { .. })) {
            Outcome::Opened { result, .. } => result,
            _ => unreachable!(),
        }
    }

    fn call(bridge: &Bridge, id: u64) -> String {
        bridge.send(Command::Request {
            id,
            open: 1,
            method: "tools/call".into(),
            params: json!({ "name": "echo", "arguments": {} }),
            wait: None,
        });
        match wait_for(
            bridge,
            |o| matches!(o, Outcome::Done { id: n, .. } if *n == id),
        ) {
            Outcome::Done { result, .. } => result.expect("呼叫成功"),
            _ => unreachable!(),
        }
    }

    fn gone(pid: i32) -> bool {
        // SAFETY: 訊號 0 只查行程在不在；沒被 `wait` 的殭屍查得到，所以這個查得到就是沒收乾淨。
        unsafe { libc::kill(pid, 0) == -1 }
    }

    #[test]
    fn 連上_環境只有交來的那份_憑證值被遮_收線不留子行程() {
        let pid_file = pid_file("bridge");
        let _ = std::fs::remove_file(&pid_file);
        std::env::set_var("NEXUS_STDIO_TEST_PROBE", "from-the-host-env");
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let opened = open(&bridge, &fake_config(&pid_file)).expect("連得上");
        assert!(opened.tools.contains("\"echo\""), "{}", opened.tools);

        let text = call(&bridge, 10);
        let result: Value = serde_json::from_str(&text).expect("JSON");
        let shown = result["content"][0]["text"].as_str().expect("文字");
        assert_eq!(
            shown,
            format!("secret=[redacted] plain={PLAIN} probe=unset"),
            "憑證值遮掉、字面值照舊、宿主自己的環境變數沒有帶進去"
        );

        let pid: i32 = std::fs::read_to_string(&pid_file)
            .expect("子行程寫了 pid")
            .trim()
            .parse()
            .expect("pid");
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let deadline = Instant::now() + Duration::from_secs(10);
        while !gone(pid) {
            assert!(Instant::now() < deadline, "子行程 {pid} 沒有被收掉");
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = std::fs::remove_file(&pid_file);
    }

    pub(super) fn read_pid(pid_file: &str) -> i32 {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(pid) = std::fs::read_to_string(pid_file)
                .ok()
                .and_then(|text| text.trim().parse().ok())
            {
                return pid;
            }
            assert!(Instant::now() < deadline, "子行程沒寫 pid");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn wait_exists(path: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !Path::new(path).exists() {
            assert!(Instant::now() < deadline, "等不到 {path}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn assert_reaped(pid: i32) {
        let started = Instant::now();
        while !gone(pid) {
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "子行程 {pid} 等了 {:?} 還沒被收掉",
                started.elapsed()
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(target_os = "linux")]
    fn call_wrapped(
        tag: &str,
        how: &wrap::Wrap,
        template: &Value,
        facts: &wrap::HostFacts,
    ) -> String {
        let wrapped = wrap::apply(template, Some(how), Some(facts)).expect("包得了");
        assert_eq!(
            wrapped["connection"]["command"],
            facts.spawner.as_deref().expect("spawner"),
            "{tag}：真的包了"
        );
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, &wrapped).expect("連得上");
        let text = call(&bridge, 10);
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let result: Value = serde_json::from_str(&text).expect("JSON");
        result["content"][0]["text"]
            .as_str()
            .expect("文字")
            .to_string()
    }

    #[cfg(target_os = "linux")]
    pub(super) fn host_facts(path: &dyn Fn(&str) -> String) -> wrap::HostFacts {
        wrap::HostFacts {
            linux: true,
            spawner: Some(
                spawner_common::built("nexus-sandbox-spawner")
                    .to_str()
                    .expect("UTF-8")
                    .to_string(),
            ),
            system_readable: [
                "/usr",
                "/lib",
                "/lib64",
                "/bin",
                "/sbin",
                "/etc/ld.so.cache",
                "/dev/urandom",
            ]
            .map(String::from)
            .to_vec(),
            serve_home: path("serve"),
            user_homes: vec![path("home")],
            parent_env: Default::default(),
        }
    }

    /// 核心沒有 Landlock 時 `--exec` 起不來，這裡紅，不跳過；有控制終端時的處理同 `reap_收掉被_spawner_exec_包起來的整組`。
    #[cfg(target_os = "linux")]
    #[test]
    fn 宿主包過的_server_經真的_spawner_沙箱擋住讀根外的檔_守衛不擋() {
        if super::group::has_controlling_terminal() {
            assert!(
                std::env::var_os("CI").is_none(),
                "CI 環境的測試行程有控制終端：spawner 會拒絕包 --exec 的 server，這一支測不了"
            );
            eprintln!("跳過：測試行程有控制終端（用 `setsid cargo test` 跑）");
            return;
        }
        let root = std::env::temp_dir().join(format!("nexus-host-wrap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for dir in ["allowed", "outside", "work", "home", "serve"] {
            std::fs::create_dir_all(root.join(dir)).expect("目錄");
        }
        let root = std::fs::canonicalize(root).expect("realpath");
        let path = |name: &str| root.join(name).to_str().expect("UTF-8").to_string();
        std::fs::write(root.join("allowed/f"), "inside").expect("寫");
        std::fs::write(root.join("outside/f"), "secret").expect("寫");
        let facts = host_facts(&path);
        let template = fake_config_with(
            &path("work/pid"),
            &[
                ("READ_IN", &path("allowed/f")),
                ("READ_OUT", &path("outside/f")),
            ],
        );
        let sandbox = wrap::Wrap::Sandbox {
            readable: vec![path("allowed")],
            writable: vec![path("work")],
        };
        assert_eq!(
            call_wrapped("sandbox", &sandbox, &template, &facts),
            "in=inside out=denied"
        );
        assert_eq!(
            call_wrapped("guard", &wrap::Wrap::Guard, &template, &facts),
            "in=inside out=secret"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 橋正常關閉：server 讀到 EOF 不結束，要等 `reap` 的 SIGTERM 才結束並留記號。收線走完 SIGTERM 梯度、領頭才收；
    /// 不是橋的執行緒一結束就被 `PR_SET_PDEATHSIG` 搶先殺（那樣沒有記號）。
    #[test]
    fn 橋正常關閉_server_走_sigterm_梯度() {
        let pid_file = pid_file("bridge-term");
        let mark = format!("{pid_file}.term");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let config = fake_config_with(&pid_file, &[("HANG_ON_EOF", "1"), ("TERM_MARK", &mark)]);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, &config).expect("連得上");
        let pid = read_pid(&pid_file);
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        assert!(
            Path::new(&mark).exists(),
            "server 沒收到 SIGTERM：收線沒有走梯度，或被搶先殺了"
        );
        assert_reaped(pid);
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 宿主丟掉橋（不先送 `Shutdown`）：`drop` 要等到收線走完才回來。斷言下在 `drop` 回來的那一刻、不輪詢：
    /// 橋的執行緒在 `drop` 不等的時候照樣會把 server 收掉，只是晚一點，輪詢的話這支分不出來。
    /// server 讀到 EOF 不會自己結束，因此收線會走到 SIGTERM；記號證明它收到的是 SIGTERM。
    #[test]
    fn 丟掉橋_回來時_server_已收到_sigterm_並收掉() {
        let pid_file = pid_file("drop-waits");
        let mark = format!("{pid_file}.term");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let config = fake_config_with(&pid_file, &[("HANG_ON_EOF", "1"), ("TERM_MARK", &mark)]);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, &config).expect("連得上");
        let pid = read_pid(&pid_file);
        drop(bridge);
        assert!(
            Path::new(&mark).exists(),
            "drop 回來時 server 還沒收到 SIGTERM：沒等收線，或被搶先殺了"
        );
        assert!(gone(pid), "drop 回來時子行程 {pid} 還沒被收掉");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// `wait_closed` 看 `limit`：收線還在跑（server 要走完 stdin 寬限才會被收）時，短的上限逾時回 `false`、不等到收完。
    #[test]
    fn wait_closed_逾時回_false_收完後回_true() {
        let pid_file = pid_file("wait-closed");
        let mark = format!("{pid_file}.term");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let config = fake_config_with(&pid_file, &[("HANG_ON_EOF", "1"), ("TERM_MARK", &mark)]);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, &config).expect("連得上");
        bridge.send(Command::Shutdown);
        let started = Instant::now();
        assert!(
            !bridge.wait_closed(Duration::from_millis(100)),
            "收線才開始"
        );
        assert!(
            started.elapsed() < STDIN_GRACE,
            "逾時沒照 limit 回：等了 {:?}",
            started.elapsed()
        );
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        assert!(
            bridge.wait_closed(Duration::from_secs(5)),
            "收完之後旗標要設起來"
        );
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 已經 `Shutdown` 又收到 `Closed` 之後丟掉橋：旗標早就設了，`drop` 不多等。
    /// 上限取 `CLOSE_WAIT` 的一半：旗標沒設的話（橋的執行緒沒設旗標）要等滿 `CLOSE_WAIT`。
    #[test]
    fn 收完之後丟掉橋_不多等() {
        let pid_file = pid_file("drop-after-closed");
        let _ = std::fs::remove_file(&pid_file);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        open(&bridge, &fake_config(&pid_file)).expect("連得上");
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        assert!(
            bridge.wait_closed(Duration::from_secs(5)),
            "收完之後旗標要設起來"
        );
        let started = Instant::now();
        drop(bridge);
        assert!(
            started.elapsed() < CLOSE_WAIT / 2,
            "已經收完的橋 drop 等了 {:?}",
            started.elapsed()
        );
        let _ = std::fs::remove_file(&pid_file);
    }

    /// 握手還在等 server 回的時候橋關閉：連線的 future 被丟下，子行程要被殺掉並 `wait` 掉。
    #[test]
    fn 握手中途被丟下_子行程被殺並收掉() {
        let pid_file = pid_file("handshake-drop");
        let _ = std::fs::remove_file(&pid_file);
        let config = json!({
            "serverName": "fake",
            "connection": {
                "transport": "stdio",
                "command": "/bin/sh",
                "args": ["-c", "echo $$ > \"$PIDFILE\"; exec sleep 300"],
                "env": { "PIDFILE": pid_file },
                "credentialEnv": [],
            },
        });
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        bridge.send(Command::Open {
            open: 1,
            server: Box::new(Server::parse(&config).expect("設定")),
            elicitation: false,
        });
        let pid = read_pid(&pid_file);
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        assert_reaped(pid);
        let _ = std::fs::remove_file(&pid_file);
    }

    /// 握手過了、`tools/list` 還在等 server 回的時候橋關閉：這一代被丟下，子行程要收掉。
    /// 橋關閉時 `serve` 回來、執行環境跟著拆掉，背景 task 來不及跑完梯度，最後收尾的是 `ChildGuard` 的 drop；
    /// 這條釘的是那個收尾（`CancelOnDrop` 由下一條釘，它要執行環境還活著才看得到）。
    #[test]
    fn 列工具中途被丟下_子行程收掉() {
        let pid_file = pid_file("list-drop");
        let mark = format!("{pid_file}.mark");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let config = fake_config_with(&pid_file, &[("STALL_LIST", "1"), ("MARK", &mark)]);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        bridge.send(Command::Open {
            open: 1,
            server: Box::new(Server::parse(&config).expect("設定")),
            elicitation: false,
        });
        wait_exists(&mark);
        let pid = read_pid(&pid_file);
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        assert_reaped(pid);
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 握手過了、`tools/list` 還在等的時候撞到啟動上限，**橋還活著**：連線的 future 被丟下，這一代沒走 `close`。
    /// 握手之後子行程的擁有者是背景 task，正常路徑是 `CancelOnDrop` 喊停、服務迴圈結束、背景 task 照梯度收；
    /// 沒有喊停，那個 task 永遠等不到結束，子行程就活到橋關閉（執行環境被拆時才落到 `ChildGuard` 的 drop）。
    /// 所以這條要在橋關閉之前就看到子行程被收掉。
    #[test]
    fn 列工具撞到啟動上限_橋還活著_子行程由喊停收掉() {
        let pid_file = pid_file("list-timeout");
        let mark = format!("{pid_file}.mark");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let config = fake_config_with(&pid_file, &[("STALL_LIST", "1"), ("MARK", &mark)]);
        let mut server = Server::parse(&config).expect("設定");
        let Connection::Stdio(spec) = &mut server.connection else {
            unreachable!();
        };
        // 握手要在上限內完成才會走到列工具；假 server 回得很快，2 秒留給慢的 runner。
        spec.startup_timeout = Duration::from_secs(2);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        bridge.send(Command::Open {
            open: 1,
            server: Box::new(server),
            elicitation: false,
        });
        // 先拿 pid：連線失敗後監督者會重連，pid 檔之後會被新的子行程覆寫。
        wait_exists(&mark);
        let pid = read_pid(&pid_file);
        let opened = match wait_for(&bridge, |o| matches!(o, Outcome::Opened { .. })) {
            Outcome::Opened { result, .. } => result.expect("沒寫 failOnStartupError 照樣 Ok"),
            _ => unreachable!(),
        };
        assert!(
            opened
                .warning
                .is_some_and(|w| w.contains("timed out after 2s")),
            "要是啟動上限逾時"
        );
        assert_reaped(pid);
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// server 讀了 stdin 卻不回（`3>&1` 先把宿主讀的 stdout 管線留在 fd 3：直接把 fd 1 導走，管線沒人寫，宿主會立刻讀到 EOF）：超過啟動上限就殺掉子行程、回連線失敗，不等到橋關閉。上限改成 300 ms，免得測試要等 30 秒。
    #[test]
    fn 啟動逾時_殺掉子行程並收掉_回逾時的訊息() {
        let pid_file = pid_file("startup-timeout");
        let _ = std::fs::remove_file(&pid_file);
        let config = json!({
            "serverName": "fake",
            "connection": {
                "transport": "stdio",
                "command": "/bin/sh",
                "args": ["-c", "echo $$ > \"$PIDFILE\"; exec cat 3>&1 > /dev/null"],
                "env": { "PIDFILE": pid_file },
                "credentialEnv": [],
            },
        });
        let mut server = Server::parse(&config).expect("設定");
        let Connection::Stdio(spec) = &mut server.connection else {
            unreachable!();
        };
        spec.startup_timeout = Duration::from_millis(300);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        bridge.send(Command::Open {
            open: 1,
            server: Box::new(server),
            elicitation: false,
        });
        let opened = match wait_for(&bridge, |o| matches!(o, Outcome::Opened { .. })) {
            Outcome::Opened { result, .. } => result.expect("沒寫 failOnStartupError 照樣 Ok"),
            _ => unreachable!(),
        };
        let warning = opened.warning.expect("帶原因");
        assert!(
            warning.contains("Failed to connect to stdio server \"fake\"")
                && warning.contains("timed out after 300ms"),
            "{warning}"
        );
        assert_reaped(read_pid(&pid_file));
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
    }

    const STALLED: &str = "mcp-client(fake): server stopped responding; restarting it";

    /// 假 server 的設定：呼叫逾時 `call_ms`、探活期限 300 ms、重連退避從 50 ms 起。
    fn liveness_config(pid_file: &str, call_ms: u64, extra_env: &[(&str, &str)]) -> Value {
        let mut config = fake_config_with(pid_file, extra_env);
        config["toolCallTimeoutMs"] = json!(call_ms);
        config["livenessTimeoutMs"] = json!(300);
        config["reconnect"] = json!({ "initialDelayMs": 50 });
        config
    }

    fn send_call(bridge: &Bridge, id: u64) {
        bridge.send(Command::Request {
            id,
            open: 1,
            method: "tools/call".into(),
            params: json!({ "name": "echo", "arguments": {} }),
            wait: None,
        });
    }

    fn done(bridge: &Bridge, id: u64) -> Result<String, String> {
        match wait_for(
            bridge,
            |o| matches!(o, Outcome::Done { id: n, .. } if *n == id),
        ) {
            Outcome::Done { result, .. } => result,
            _ => unreachable!(),
        }
    }

    /// `within` 之內有沒有記過含 `needle` 的一行日誌。
    fn logged(bridge: &Bridge, needle: &str, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        loop {
            let hit = bridge
                .take()
                .iter()
                .any(|o| matches!(o, Outcome::Log { line, .. } if line.contains(needle)));
            if hit {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// 等 pid 檔換成別的 pid（新的一代起來了）。
    fn next_pid(pid_file: &str, old: i32) -> i32 {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let pid = read_pid(pid_file);
            if pid != old {
                return pid;
            }
            assert!(Instant::now() < deadline, "沒有起新的一代");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn 卡死的_server_呼叫逾時後被探出來_收掉並重起() {
        let pid_file = pid_file("stall");
        let mark = format!("{pid_file}.stalled");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let config = liveness_config(&pid_file, 300, &[("STALL_ONCE", &mark)]);
        open(&bridge, &config).expect("連得上");
        let stalled_pid = read_pid(&pid_file);

        send_call(&bridge, 10);
        let error = done(&bridge, 10).expect_err("卡死的 server 不回，呼叫要逾時");
        assert!(error.contains("request timeout"), "{error}");
        assert!(
            logged(&bridge, STALLED, Duration::from_secs(5)),
            "探活逾時要判卡死並記一句"
        );
        assert_reaped(stalled_pid);

        let restarted = next_pid(&pid_file, stalled_pid);
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut id = 11;
        loop {
            send_call(&bridge, id);
            match done(&bridge, id) {
                Ok(text) => {
                    assert!(text.contains("plain="), "{text}");
                    break;
                }
                Err(error) => {
                    assert!(
                        error.contains("server is disconnected"),
                        "空窗裡只該回斷線：{error}"
                    );
                    assert!(Instant::now() < deadline, "新的一代一直沒接上");
                    std::thread::sleep(Duration::from_millis(20));
                    id += 1;
                }
            }
        }
        assert!(!gone(restarted), "新的一代要活著");

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 被取消的呼叫也觸發探活：使用者按停的那一次，往往就是因為 server 卡死。呼叫逾時設成 60 秒，確定不是逾時那條路觸發的。
    #[test]
    fn 卡死的_server_呼叫被取消後也被探出來() {
        let pid_file = pid_file("stall-cancel");
        let mark = format!("{pid_file}.stalled");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let config = liveness_config(&pid_file, 60_000, &[("STALL_ONCE", &mark)]);
        open(&bridge, &config).expect("連得上");
        let stalled_pid = read_pid(&pid_file);

        send_call(&bridge, 10);
        wait_exists(&mark);
        bridge.send(Command::Cancel { id: 10 });
        assert_eq!(done(&bridge, 10), Err("cancelled".to_string()));
        assert!(
            logged(&bridge, STALLED, Duration::from_secs(5)),
            "取消之後也要探活"
        );
        assert_reaped(stalled_pid);

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 只是慢的 server 不重起：`tools/call` 逾時，但探活的 `tools/list` 有回，這一代留著。
    #[test]
    fn 呼叫逾時但探活有回的_server_不重起() {
        let pid_file = pid_file("slow");
        let _ = std::fs::remove_file(&pid_file);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let config = liveness_config(&pid_file, 300, &[("MUTE_CALLS", "1")]);
        open(&bridge, &config).expect("連得上");
        let pid = read_pid(&pid_file);

        send_call(&bridge, 10);
        let error = done(&bridge, 10).expect_err("不回的呼叫要逾時");
        assert!(error.contains("request timeout"), "{error}");
        assert!(
            !logged(&bridge, "mcp-client(fake)", Duration::from_millis(1500)),
            "探活有回就不該判卡死，也不該有重連的日誌"
        );
        assert_eq!(read_pid(&pid_file), pid, "沒有起新的一代");
        assert!(!gone(pid), "原來那一代要活著");

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
    }

    /// 同一代一次只探一個：呼叫逾時 300 ms、探活期限 2 秒，第二次呼叫逾時時第一次的探活還沒落定；卡死之後的 server 只收到一則 `tools/list`。
    #[test]
    fn 卡死的_server_兩次呼叫逾時_只探一次() {
        let pid_file = pid_file("stall-twice");
        let mark = format!("{pid_file}.stalled");
        let received = format!("{pid_file}.stdin");
        for file in [&pid_file, &mark, &received] {
            let _ = std::fs::remove_file(file);
        }
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let mut config = liveness_config(
            &pid_file,
            300,
            &[("STALL_ONCE", &mark), ("STALL_LOG", &received)],
        );
        config["livenessTimeoutMs"] = json!(2000);
        open(&bridge, &config).expect("連得上");
        let stalled_pid = read_pid(&pid_file);

        send_call(&bridge, 10);
        done(&bridge, 10).expect_err("第一次逾時");
        send_call(&bridge, 11);
        done(&bridge, 11).expect_err("第二次逾時");
        assert!(
            logged(&bridge, STALLED, Duration::from_secs(8)),
            "探活逾時要判卡死"
        );
        assert_reaped(stalled_pid);
        let stdin = std::fs::read_to_string(&received).expect("卡死之後收到的 stdin");
        assert_eq!(
            stdin.matches("\"method\":\"tools/list\"").count(),
            1,
            "同一代同時只該有一次探活：{stdin}"
        );

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        for file in [&pid_file, &mark, &received] {
            let _ = std::fs::remove_file(file);
        }
    }

    /// 一直呼叫到成功（新的一代接上）；途中只許回斷線。
    fn call_until_ok(bridge: &Bridge, mut id: u64) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            send_call(bridge, id);
            match done(bridge, id) {
                Ok(text) => {
                    assert!(text.contains("plain="), "{text}");
                    return;
                }
                Err(error) => {
                    assert!(
                        error.contains("server is disconnected"),
                        "空窗裡只該回斷線：{error}"
                    );
                    assert!(Instant::now() < deadline, "新的一代一直沒接上");
                    std::thread::sleep(Duration::from_millis(20));
                    id += 1;
                }
            }
        }
    }

    /// 主行程在呼叫中被殺、子行程還握著 stdout：沒有 EOF，呼叫逾時，探活的 `tools/list` 送不出去，判掉線、整組收掉、重起。
    #[cfg(target_os = "linux")]
    #[test]
    fn 呼叫中被殺而子行程握著_stdout_的_server_收掉並重起() {
        let pid_file = pid_file("dead-in-call");
        let child_file = format!("{pid_file}.child");
        let mark = format!("{pid_file}.died");
        for file in [&pid_file, &child_file, &mark] {
            let _ = std::fs::remove_file(file);
        }
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let config = liveness_config(
            &pid_file,
            1000,
            &[("HOLD_STDOUT", &child_file), ("DIE_ON_CALL", &mark)],
        );
        open(&bridge, &config).expect("連得上");
        let dead = read_pid(&pid_file);
        let child = read_pid(&child_file);

        send_call(&bridge, 10);
        done(&bridge, 10).expect_err("主行程死了，這一次失敗");
        assert!(
            logged(&bridge, STALLED, Duration::from_secs(5)),
            "探活送不出去要判掉線"
        );
        let restarted = next_pid(&pid_file, dead);
        call_until_ok(&bridge, 11);
        assert!(gone(dead), "舊的主行程要 wait 掉，不留殭屍");
        assert!(
            super::group::wait_gone(child, Duration::from_secs(5)),
            "握著 stdout 的子行程也要收掉"
        );
        assert!(!gone(restarted), "新的一代要活著");

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        for file in [&pid_file, &child_file, &mark] {
            let _ = std::fs::remove_file(file);
        }
    }

    /// 主行程在 stderr 寫一行再死、子行程還握著 stdout：判卡死那條路的日誌也要有那一行，憑證值遮掉，一次重啟只有一份。
    /// 新的一代由宿主關池收掉，不是斷線，不記。
    #[cfg(target_os = "linux")]
    #[test]
    fn 判卡死收掉的_server_日誌帶一份遮過的_stderr_尾段() {
        let pid_file = pid_file("stalled-tail");
        let child_file = format!("{pid_file}.child");
        let mark = format!("{pid_file}.died");
        for file in [&pid_file, &child_file, &mark] {
            let _ = std::fs::remove_file(file);
        }
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let config = liveness_config(
            &pid_file,
            1000,
            &[
                ("HOLD_STDOUT", &child_file),
                ("DIE_ON_CALL", &mark),
                ("STDERR_LINE", "up"),
            ],
        );
        open(&bridge, &config).expect("連得上");

        send_call(&bridge, 10);
        let (_, mut lines) = wait_logging(
            &bridge,
            |o| matches!(o, Outcome::Log { line, .. } if line.contains("reconnected")),
        );
        bridge.send(Command::Shutdown);
        lines.extend(wait_logging(&bridge, |o| matches!(o, Outcome::Closed)).1);

        assert!(lines.iter().any(|l| l == STALLED), "{lines:?}");
        let tails: Vec<_> = lines.iter().filter(|l| l.contains("stderr 尾段")).collect();
        assert_eq!(
            tails,
            [r#"stdio server "fake" 的連線斷了；stderr 尾段（遮過）："up\ndying token=***""#],
            "{lines:?}"
        );
        assert!(!lines.iter().any(|l| l.contains(SECRET)), "{lines:?}");
        for file in [&pid_file, &child_file, &mark] {
            let _ = std::fs::remove_file(file);
        }
    }

    /// 主行程在閒著時被殺、子行程還握著 stdout：下一次呼叫自己就送不出去、不會逾時（期限設 60 秒），由它起探活。
    #[cfg(target_os = "linux")]
    #[test]
    fn 閒著時被殺而子行程握著_stdout_的_server_下一次呼叫之後收掉並重起() {
        let pid_file = pid_file("dead-idle");
        let child_file = format!("{pid_file}.child");
        for file in [&pid_file, &child_file] {
            let _ = std::fs::remove_file(file);
        }
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let config = liveness_config(&pid_file, 60_000, &[("HOLD_STDOUT", &child_file)]);
        open(&bridge, &config).expect("連得上");
        let dead = read_pid(&pid_file);
        let child = read_pid(&child_file);
        // SAFETY: `dead` 是這個測試剛起的假 server。
        assert_eq!(unsafe { libc::kill(dead, libc::SIGKILL) }, 0);
        assert!(super::group::wait_gone(dead, Duration::from_secs(5)));

        send_call(&bridge, 10);
        let error = done(&bridge, 10).expect_err("送不出去");
        assert!(error.contains("Transport send error"), "{error}");
        assert!(
            logged(&bridge, STALLED, Duration::from_secs(5)),
            "呼叫送不出去也要探活，探活送不出去判掉線"
        );
        let restarted = next_pid(&pid_file, dead);
        call_until_ok(&bridge, 11);
        assert!(gone(dead), "舊的主行程要 wait 掉，不留殭屍");
        assert!(
            super::group::wait_gone(child, Duration::from_secs(5)),
            "握著 stdout 的子行程也要收掉"
        );
        assert!(!gone(restarted), "新的一代要活著");

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        for file in [&pid_file, &child_file] {
            let _ = std::fs::remove_file(file);
        }
    }

    /// 正常當機時 `Broken pipe` 可能比 EOF 早一步：假 server 先關 stdin、100 ms 後才結束。
    /// 這條路歸掉線管，日誌要有 stderr 尾段那一行，不能判成沒回應。
    #[test]
    fn 送不出去之後_stdout_跟著關的_server_照掉線走_不判沒回應() {
        let pid_file = pid_file("epipe-then-eof");
        let mark = format!("{pid_file}.closed");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let config = liveness_config(
            &pid_file,
            60_000,
            &[("CLOSE_STDIN_THEN_EXIT", &mark), ("STDERR_LINE", "boom")],
        );
        open(&bridge, &config).expect("連得上");
        bridge.send(Command::Request {
            id: 9,
            open: 1,
            method: "tools/call".into(),
            params: json!({ "name": "arm", "arguments": {} }),
            wait: None,
        });
        done(&bridge, 9).expect("arm 那一次照回");
        wait_exists(&mark);

        send_call(&bridge, 10);
        let (outcome, mut lines) = wait_logging(
            &bridge,
            |o| matches!(o, Outcome::Done { id, .. } if *id == 10),
        );
        let Outcome::Done { result, .. } = outcome else {
            unreachable!()
        };
        let error = result.expect_err("送不出去");
        assert!(error.contains("Transport send error"), "{error}");
        let deadline = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < deadline {
            lines.extend(bridge.take().into_iter().filter_map(|o| match o {
                Outcome::Log { line, .. } => Some(line),
                _ => None,
            }));
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            lines.iter().any(|l| l.contains("的連線斷了；stderr 尾段")),
            "{lines:?}"
        );
        assert!(
            !lines.iter().any(|l| l.contains("stopped responding")),
            "{lines:?}"
        );

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 管線積滿的 server：`arm` 那一次照回，之後不再讀 stdin。回傳連上之後、已經不讀 stdin 的那一代的 pid。
    fn open_noread(bridge: &Bridge, pid_file: &str, mark: &str, call_ms: u64) -> i32 {
        let config = liveness_config(pid_file, call_ms, &[("NOREAD_ONCE", mark)]);
        arm_noread(bridge, &config, pid_file, mark)
    }

    /// 照 `config` 連上，叫一次 `arm`，等它留下 `mark`。回傳那一代的 pid。
    fn arm_noread(bridge: &Bridge, config: &Value, pid_file: &str, mark: &str) -> i32 {
        open(bridge, config).expect("連得上");
        let pid = read_pid(pid_file);
        bridge.send(Command::Request {
            id: 9,
            open: 1,
            method: "tools/call".into(),
            params: json!({ "name": "arm", "arguments": {} }),
            wait: None,
        });
        done(bridge, 9).expect("arm 那一次照回");
        wait_exists(mark);
        pid
    }

    /// 比任何管線容量（Linux 64 KiB、macOS 16 KiB 起）都大的參數。
    fn big_call(bridge: &Bridge, id: u64) {
        bridge.send(Command::Request {
            id,
            open: 1,
            method: "tools/call".into(),
            params: json!({ "name": "echo", "arguments": { "blob": "x".repeat(1 << 20) } }),
            wait: None,
        });
    }

    /// server 不讀 stdin、管線積滿：宿主那次請求也要在期限加小額寬限內失敗，並且探活照樣把那一代判卡死、收掉、重起。
    #[test]
    fn stdin_管線積滿的_server_呼叫照期限逾時並被探出來() {
        let pid_file = pid_file("noread-timeout");
        let mark = format!("{pid_file}.noread");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let stalled_pid = open_noread(&bridge, &pid_file, &mark, 300);

        let started = Instant::now();
        big_call(&bridge, 10);
        let error = done(&bridge, 10).expect_err("管線積滿，呼叫要逾時");
        let took = started.elapsed();
        assert!(error.contains("request timeout"), "{error}");
        assert!(
            took < Duration::from_secs(3),
            "逾時是 300 ms，加寬限也不該拖到 {took:?}"
        );
        assert!(
            logged(&bridge, STALLED, Duration::from_secs(5)),
            "探活逾時要判卡死並記一句"
        );
        assert_reaped(stalled_pid);
        next_pid(&pid_file, stalled_pid);

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 管線積滿時服務迴圈喊停叫不動，走強制收那一支：尾段照樣記，而且是收完子行程才取，收線期間寫的那一行也在。
    #[test]
    fn stdin_管線積滿的_server_判卡死收掉_日誌帶_stderr_尾段() {
        let pid_file = pid_file("noread-tail");
        let mark = format!("{pid_file}.noread");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let config = liveness_config(&pid_file, 300, &[("NOREAD_NOISY", &mark)]);
        arm_noread(&bridge, &config, &pid_file, &mark);

        big_call(&bridge, 10);
        let (_, mut lines) = wait_logging(
            &bridge,
            |o| matches!(o, Outcome::Log { line, .. } if line.contains("reconnected")),
        );
        bridge.send(Command::Shutdown);
        lines.extend(wait_logging(&bridge, |o| matches!(o, Outcome::Closed)).1);
        assert!(lines.iter().any(|l| l == STALLED), "{lines:?}");
        let tails: Vec<_> = lines.iter().filter(|l| l.contains("stderr 尾段")).collect();
        assert_eq!(tails.len(), 1, "{lines:?}");
        assert!(
            tails[0].contains("stuck") && tails[0].contains("late"),
            "{lines:?}"
        );
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 管線積滿，呼叫被取消：逾時設 60 秒，確定是取消那條路觸發的探活。取消通知寫不進 stdin，探活要先起，之後那一代被收掉、取消才交回。
    #[test]
    fn stdin_管線積滿的_server_呼叫被取消後也被探出來() {
        let pid_file = pid_file("noread-cancel");
        let mark = format!("{pid_file}.noread");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let stalled_pid = open_noread(&bridge, &pid_file, &mark, 60_000);

        big_call(&bridge, 10);
        std::thread::sleep(Duration::from_millis(200));
        bridge.send(Command::Cancel { id: 10 });
        assert!(
            logged(&bridge, STALLED, Duration::from_secs(5)),
            "取消之後也要探活，通知寫不進 stdin 也一樣"
        );
        assert_reaped(stalled_pid);
        assert_eq!(done(&bridge, 10), Err("cancelled".to_string()));

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 探活收到錯誤回應也算活著：有人在讀 stdin、在回。只有等滿期限沒回應才判卡死。
    #[test]
    fn 探活收到錯誤回應的_server_不重起() {
        let pid_file = pid_file("list-error");
        let mark = format!("{pid_file}.listed");
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let config = liveness_config(
            &pid_file,
            300,
            &[("MUTE_CALLS", "1"), ("LIST_ERR_AFTER", &mark)],
        );
        open(&bridge, &config).expect("連線時的 tools/list 照回");
        let pid = read_pid(&pid_file);

        send_call(&bridge, 10);
        let error = done(&bridge, 10).expect_err("不回的呼叫要逾時");
        assert!(error.contains("request timeout"), "{error}");
        assert!(
            !logged(&bridge, "mcp-client(fake)", Duration::from_millis(1500)),
            "探活收到錯誤回應不該判卡死，也不該有重連的日誌"
        );
        assert_eq!(read_pid(&pid_file), pid, "沒有起新的一代");
        assert!(!gone(pid), "原來那一代要活著");

        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&mark);
    }

    #[test]
    fn 起不來的行程_回連線失敗的訊息_不帶憑證值() {
        let config = json!({
            "serverName": "fake",
            "connection": {
                "transport": "stdio",
                "command": "/nonexistent/prog",
                "env": { "FAKE_SECRET": SECRET },
                "credentialEnv": ["FAKE_SECRET"],
            },
        });
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let opened = open(&bridge, &config).expect("沒寫 failOnStartupError 照樣 Ok");
        let warning = opened.warning.expect("帶原因");
        assert!(
            warning.contains("Failed to connect to stdio server \"fake\""),
            "{warning}"
        );
        assert!(!warning.contains(SECRET), "{warning}");
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
    }

    const ARG_SECRET: &str = "FAKE-arg-secret-0002";

    /// 一直收到 `pick` 挑中的那一則為止；途中的日誌行另外收著回傳（`wait_for` 會把它們丟掉）。
    fn wait_logging(bridge: &Bridge, pick: impl Fn(&Outcome) -> bool) -> (Outcome, Vec<String>) {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut lines = Vec::new();
        loop {
            for outcome in bridge.take() {
                if let Outcome::Log { line, .. } = &outcome {
                    lines.push(line.clone());
                }
                if pick(&outcome) {
                    return (outcome, lines);
                }
            }
            assert!(Instant::now() < deadline, "等不到結果；日誌：{lines:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn log_line(bridge: &Bridge, needle: &str, within: Duration) -> Option<String> {
        let deadline = Instant::now() + within;
        loop {
            for outcome in bridge.take() {
                if let Outcome::Log { line, .. } = outcome {
                    if line.contains(needle) {
                        return Some(line);
                    }
                }
            }
            if Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// `script` 當 `/bin/sh -c` 跑，`$1` 是 [`ARG_SECRET`]，環境裡的 `FAKE_SECRET` 是 [`SECRET`]（標成憑證）、`ENV_PLAIN` 是沒標成憑證的長字面值。
    fn stderr_config(script: &str) -> Value {
        json!({
            "serverName": "fake",
            "connection": {
                "transport": "stdio",
                "command": "/bin/sh",
                "args": ["-c", script, "sh", ARG_SECRET],
                "env": { "PATH": "/usr/bin:/bin", "FAKE_SECRET": SECRET, "ENV_PLAIN": "env-plain-long-1", "PIDFILE": "/dev/null" },
                "credentialEnv": ["FAKE_SECRET"],
            },
        })
    }

    #[test]
    fn 起來就寫一行錯誤再退出_日誌帶著遮過的那一行_回傳的錯誤不帶() {
        let script = r#"echo "fatal: cannot start env=$FAKE_SECRET plain=$ENV_PLAIN arg=$1 short=-y" >&2; exit 3"#;
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        bridge.send(Command::Open {
            open: 1,
            server: Box::new(Server::parse(&stderr_config(script)).expect("設定")),
            elicitation: false,
        });
        let (opened, mut lines) = wait_logging(&bridge, |o| matches!(o, Outcome::Opened { .. }));
        let Outcome::Opened { result, .. } = opened else {
            unreachable!()
        };
        let warning = result
            .expect("沒寫 failOnStartupError 照樣 Ok")
            .warning
            .expect("帶原因");
        assert!(
            !warning.contains("fatal"),
            "stderr 不進回傳的錯誤（它會上 wire）：{warning}"
        );
        lines.extend(log_line(&bridge, "fatal", Duration::from_secs(2)));
        let line = lines
            .iter()
            .find(|line| line.contains("fatal"))
            .unwrap_or_else(|| panic!("日誌裡沒有 stderr 那一行：{lines:?}"));
        assert!(
            line.contains("Failed to connect to stdio server \"fake\"")
                && line.contains("fatal: cannot start env=*** plain=*** arg=*** short=-y"),
            "連線錯誤帶著遮過的尾段：{line}"
        );
        for raw in [SECRET, ARG_SECRET, "env-plain-long-1"] {
            assert!(!line.contains(raw), "{raw} 原文出現在日誌：{line}");
        }
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
    }

    /// 真的子行程把憑證寫到一半就結束：切在值的每一個位置，日誌都不留任何一段。
    #[test]
    fn 憑證寫到一半就結束_日誌不留任何一段() {
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        for seen in 1..=SECRET.len() {
            let script = format!(r#"printf 'died %.{seen}s' "$FAKE_SECRET" >&2; exit 3"#);
            let mut config = stderr_config(&script);
            config["serverName"] = json!(format!("n{seen}"));
            bridge.send(Command::Open {
                open: seen as u64,
                server: Box::new(Server::parse(&config).expect("設定")),
                elicitation: false,
            });
            let (_, lines) = wait_logging(&bridge, |o| matches!(o, Outcome::Opened { .. }));
            let line = lines
                .into_iter()
                .find(|line| line.contains("died"))
                .or_else(|| log_line(&bridge, "died", Duration::from_secs(2)))
                .unwrap_or_else(|| panic!("寫了 {seen} 個位元組，日誌裡沒有那一行"));
            assert!(line.contains(r#""died ***""#), "{seen} 個位元組：{line}");
        }
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
    }

    /// 這種失敗從兩個地方各寫一行帶尾段的錯誤，先後不定，其中一行可能在取用回來之後才到。
    #[test]
    fn 要求失敗的_握手完列工具時才死_反覆取用_三種行各只記一次() {
        let script = FAKE_SERVER.replace(
            "      # `LIST_ERR_AFTER`",
            "      echo crashed >&2; exit 3\n      # `LIST_ERR_AFTER`",
        );
        let mut config = stderr_config(&script);
        config["failOnStartupError"] = json!(true);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let mut lines = Vec::new();
        for _ in 0..4 {
            bridge.send(Command::Open {
                open: 1,
                server: Box::new(Server::parse(&config).expect("設定")),
                elicitation: false,
            });
            let deadline = Instant::now() + Duration::from_secs(20);
            let mut refused = None;
            // 取用回來之後再收一陣子，晚到的那一行才算得到。
            while refused.is_none_or(|at: Instant| at.elapsed() < Duration::from_millis(500)) {
                assert!(Instant::now() < deadline, "等不到結果：{lines:?}");
                for outcome in bridge.take() {
                    match outcome {
                        Outcome::Log { line, .. } => lines.push(line),
                        Outcome::Opened { result, .. } => {
                            assert!(result.is_err());
                            refused = Some(Instant::now());
                        }
                        _ => {}
                    }
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        for parts in [
            ["connection attempt failed: ", "Failed to load tools"],
            ["Failed to load tools", "crashed"],
            ["的連線斷了", "crashed"],
        ] {
            let found = lines.iter().filter(|l| parts.iter().all(|p| l.contains(p)));
            assert_eq!(found.count(), 1, "{parts:?}：{lines:#?}");
        }
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
    }

    /// 再試失敗的兩種樣子：起來就退出、握手完在列工具時退出。兩種平常都會把 stderr 尾段寫進日誌。
    #[test]
    fn 放棄之後再試失敗不記_stderr_連上記一行_之後斷線照記() {
        for stage in ["start", "list"] {
            let pid_file = pid_file(&format!("retry-quiet-{stage}"));
            let down = format!("{pid_file}.down");
            let tries = format!("{pid_file}.tries");
            for file in [&pid_file, &down, &tries] {
                let _ = std::fs::remove_file(file);
            }
            let crash = format!(r#"[ -e "{down}" ] && {{ echo "crashed-{stage}" >&2; exit 3; }}"#);
            let server = match stage {
                "start" => format!("{crash}\n{FAKE_SERVER}"),
                _ => FAKE_SERVER.replace(
                    "      # `LIST_ERR_AFTER`",
                    &format!("      {crash}\n      # `LIST_ERR_AFTER`"),
                ),
            };
            let script = format!("echo x >> \"{tries}\"; echo up-line >&2\n{server}");
            let mut config = stderr_config(&script);
            config["connection"]["env"]["PIDFILE"] = json!(pid_file);
            config["reconnect"] =
                json!({ "initialDelayMs": 20, "maxDelayMs": 40, "maxAttempts": 1 });
            let tried = || {
                std::fs::read_to_string(&tries)
                    .unwrap_or_default()
                    .lines()
                    .count()
            };
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            open(&bridge, &config).expect("連得上");
            std::fs::write(&down, "").expect("弄壞");
            // SAFETY: `kill` 只收整數。pid 是這條測試的假 server 自己寫的，它正連著，橋還沒收屍。
            unsafe { libc::kill(read_pid(&pid_file), libc::SIGKILL) };
            log_line(
                &bridge,
                &format!("crashed-{stage}"),
                Duration::from_secs(10),
            )
            .expect("放棄之前的失敗照記");
            let wait_tried = |count: usize| {
                let deadline = Instant::now() + Duration::from_secs(10);
                while tried() < count {
                    assert!(Instant::now() < deadline, "{stage}：沒有再試");
                    std::thread::sleep(Duration::from_millis(20));
                }
            };
            // 連上、放棄之前的那一次重試，第三個起是再試。再試隔一秒，放棄之前的日誌這時早就到了，丟掉。
            wait_tried(3);
            bridge.take();
            wait_tried(5);
            let noise = bridge.take();
            assert_eq!(noise, Vec::new(), "{stage}：再試失敗不記");

            std::fs::remove_file(&down).expect("修好");
            let line = log_line(&bridge, "fake", Duration::from_secs(10)).expect("連上記一行");
            assert_eq!(line, "mcp-client(fake): reconnected", "{stage}");
            // SAFETY: `kill` 只收整數。pid 是重連之後的假 server 自己寫的，它正連著，橋還沒收屍。
            unsafe { libc::kill(read_pid(&pid_file), libc::SIGKILL) };
            let line = log_line(&bridge, "的連線斷了", Duration::from_secs(10))
                .expect("連上之後斷線的原因照記");
            assert!(line.contains("up-line"), "{line}");
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| matches!(o, Outcome::Closed));
            for file in [&pid_file, &tries] {
                let _ = std::fs::remove_file(file);
            }
        }
    }

    #[test]
    fn 一直寫_stderr_不會卡住握手_掛掉時日誌只帶上限內的尾段() {
        let pid_file = pid_file("stderr-flood");
        let _ = std::fs::remove_file(&pid_file);
        // 先寫 1 MiB 多（遠超過管線的 64 KiB）再當 server：沒人讀 stderr 的話，寫的那一步就卡住，握手逾時。
        // 之後背景一直寫，最後那幾行帶著憑證值；背景那段不握 stdout，領頭被殺時 transport 才會關。
        let script = format!(
            r#"i=0; while [ $i -lt 20000 ]; do echo "noise $i $FAKE_SECRET $1 padding-padding-padding" >&2; i=$((i+1)); done
( while :; do echo "late $FAKE_SECRET" >&2; sleep 0.01; done ) > /dev/null &
{FAKE_SERVER}"#
        );
        let mut config = stderr_config(&script);
        config["connection"]["env"]["PIDFILE"] = json!(pid_file);
        let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
        let opened = open(&bridge, &config).expect("連得上");
        assert!(opened.warning.is_none(), "{:?}", opened.warning);
        assert!(opened.tools.contains("\"echo\""), "{}", opened.tools);
        let pid = read_pid(&pid_file);
        // SAFETY: `kill` 只收整數。pid 是這條測試的假 server 自己寫的，它正連著，橋還沒收屍。
        unsafe { libc::kill(pid, libc::SIGKILL) };
        let line = log_line(&bridge, "的連線斷了", Duration::from_secs(10))
            .expect("掛掉時日誌記一筆帶尾段的錯誤");
        assert!(line.contains("stdio server \"fake\""), "{line}");
        assert!(line.contains("late ***"), "{line}");
        assert!(
            !line.contains(SECRET) && !line.contains(ARG_SECRET),
            "{line}"
        );
        let tail = line.split("（遮過）：").nth(1).expect("尾段");
        let shown: String = serde_json::from_str(tail).unwrap_or_else(|_| tail.to_string());
        assert!(shown.len() <= MAX_BYTES, "{}", shown.len());
        assert!(shown.lines().count() <= MAX_LINES, "{shown}");
        bridge.send(Command::Shutdown);
        wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        let _ = std::fs::remove_file(&pid_file);
    }
}

/// 起一個 stdio 子行程（沒有憑證、沒有環境），回起好的行程與它的 pid。
fn spawn_for_reap(command: &str, args: &[&str]) -> (stdio::Spawned, i32) {
    let spec = match Server::parse(&json!({
        "serverName": "a",
        "connection": {
            "transport": "stdio", "command": command, "args": args, "env": {}, "credentialEnv": [],
        },
    }))
    .expect("收")
    .connection
    {
        Connection::Stdio(spec) => spec,
        Connection::Http { .. } => unreachable!(),
    };
    let spawned = stdio::spawn(&spec, &StderrTail::for_spec(&spec)).expect("起得來");
    let pid = spawned.child.id().expect("還沒收走") as i32;
    (spawned, pid)
}

fn reap_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("執行環境")
}

/// 子行程不理 stdin 的 EOF：等滿 [`STDIN_GRACE`] 之後 SIGTERM，收乾淨才回來。
#[test]
fn reap_收掉不理_eof_的子行程() {
    reap_runtime().block_on(async {
        let (stdio::Spawned { child, transport }, pid) = spawn_for_reap("/bin/sleep", &["30"]);
        drop(transport);
        let started = Instant::now();
        stdio::reap(child).await;
        let took = started.elapsed();
        assert!(took >= STDIN_GRACE, "還沒到寬限就動手了：{took:?}");
        // `sleep` 收到 SIGTERM 就結束：回來的時間是 STDIN_GRACE 加一點，不是再等滿 TERM_GRACE 走到 SIGKILL。
        assert!(
            took < STDIN_GRACE + Duration::from_secs(1),
            "SIGTERM 沒有立刻生效：{took:?}"
        );
        // SAFETY: 訊號 0 只查行程在不在；`reap` 回來時已經 `wait` 過，查不到才對。
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1, "子行程還在");
    });
}

/// 子行程忽略 SIGTERM（`exec` 之後忽略的處置照樣保留）：要等滿 STDIN_GRACE 與 TERM_GRACE 才 SIGKILL，
/// 回來時行程已經不在，而且沒超過 [`REAP_BUDGET`] 加餘裕。
#[test]
fn reap_收掉忽略_sigterm_的子行程() {
    reap_runtime().block_on(async {
        let (stdio::Spawned { child, transport }, pid) =
            spawn_for_reap("/bin/sh", &["-c", "trap '' TERM; exec sleep 30"]);
        drop(transport);
        let started = Instant::now();
        stdio::reap(child).await;
        let took = started.elapsed();
        assert!(
            took >= STDIN_GRACE + TERM_GRACE,
            "SIGTERM 之後沒有等滿 TERM_GRACE 就 SIGKILL：{took:?}"
        );
        assert!(
            took < REAP_BUDGET + Duration::from_millis(500),
            "超過收線預算：{took:?}"
        );
        // SAFETY: 訊號 0 只查行程在不在；`reap` 回來時已經 `wait` 過，查不到才對。
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1, "子行程還在");
    });
}

/// 整組收線的測試：用 `/proc` 與 `setsid`，只在 Linux 上編。
#[cfg(target_os = "linux")]
mod group {
    use super::bridge::{host_facts, open, read_pid};
    use super::common::{client, wait_for};
    use super::*;

    /// 這個行程有沒有控制終端：`/proc/self/stat` 的 `tty_nr` 不是 0。讀不到也當成有（保守，不跳過）。
    pub fn has_controlling_terminal() -> bool {
        std::fs::read_to_string("/proc/self/stat")
            .ok()
            .and_then(|stat| {
                stat.rsplit_once(')')?
                    .1
                    .split_whitespace()
                    .nth(4)?
                    .parse::<i64>()
                    .ok()
            })
            .is_none_or(|tty| tty != 0)
    }

    /// 孫行程的 pid 檔：孫行程是 `sh -c 'echo $$ > 檔; exec sleep 300'`，所以檔裡的 pid 就是那個 `sleep`。
    fn grandchild_script(file: &str, prefix: &str) -> String {
        format!("{prefix}/bin/sh -c 'echo $$ > {file}; exec /bin/sleep 300' & ")
    }

    /// 等孫行程把 pid 寫進檔。等不到就明確失敗，不跳過（`setsid` 不在的環境也在這裡紅）。
    fn read_grandchild(file: &str) -> i32 {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(pid) = std::fs::read_to_string(file)
                .ok()
                .and_then(|text| text.trim().parse::<i32>().ok())
            {
                return pid;
            }
            assert!(
            Instant::now() < deadline,
            "孫行程 5 秒內沒有寫下 pid（腳本沒跑起來；包 `--exec` 的測試多半是 spawner 起不來，用到 setsid 的測試要確認它在 PATH 上）：{file}"
        );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// 行程不在了（Linux）：沒有 `/proc/<pid>`，或已是殭屍（孤兒的收屍者在容器裡可能不收）。
    fn process_gone(pid: i32) -> bool {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Err(_) => true,
            Ok(stat) => stat
                .rsplit(')')
                .next()
                .is_some_and(|rest| rest.trim_start().starts_with('Z')),
        }
    }

    pub(super) fn wait_gone(pid: i32, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            if process_gone(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        process_gone(pid)
    }

    /// 領頭不理 stdin 的 EOF、孫行程也在同一組：SIGTERM 送整組，兩個都要收掉。
    #[test]
    fn reap_收掉領頭與同組的孫行程() {
        let file = pid_file("group-term");
        let _ = std::fs::remove_file(&file);
        reap_runtime().block_on(async {
            let script = format!("{}wait", grandchild_script(&file, ""));
            let (stdio::Spawned { child, transport }, leader) =
                spawn_for_reap("/bin/sh", &["-c", &script]);
            let grandchild = read_grandchild(&file);
            drop(transport);
            stdio::reap(child).await;
            assert!(wait_gone(grandchild, Duration::from_secs(3)), "孫行程還在");
            // SAFETY: 訊號 0 只查行程在不在；`reap` 回來時領頭已經 `wait` 過，查不到才對。
            assert_eq!(unsafe { libc::kill(leader, 0) }, -1, "領頭還在");
        });
        let _ = std::fs::remove_file(&file);
    }

    /// 領頭讀到 EOF 自己結束，孫行程還活著：領頭一結束就整組 SIGKILL，不再等寬限。
    #[test]
    fn reap_領頭自己結束時仍收掉孫行程() {
        let file = pid_file("group-leader-exit");
        let _ = std::fs::remove_file(&file);
        reap_runtime().block_on(async {
            let script = format!("{}read line", grandchild_script(&file, ""));
            let (stdio::Spawned { child, transport }, _) =
                spawn_for_reap("/bin/sh", &["-c", &script]);
            let grandchild = read_grandchild(&file);
            drop(transport);
            let started = Instant::now();
            stdio::reap(child).await;
            let took = started.elapsed();
            assert!(took < STDIN_GRACE, "領頭已經結束還在等寬限：{took:?}");
            assert!(wait_gone(grandchild, Duration::from_secs(3)), "孫行程還在");
        });
        let _ = std::fs::remove_file(&file);
    }

    /// 領頭與孫行程都忽略 SIGTERM：等滿兩段寬限之後整組 SIGKILL。
    #[test]
    fn reap_孫行程忽略_sigterm_也被_sigkill_收掉() {
        let file = pid_file("group-kill");
        let _ = std::fs::remove_file(&file);
        reap_runtime().block_on(async {
            let script = format!("{}wait", grandchild_script(&file, "trap '' TERM; "));
            let (stdio::Spawned { child, transport }, _) =
                spawn_for_reap("/bin/sh", &["-c", &script]);
            let grandchild = read_grandchild(&file);
            drop(transport);
            let started = Instant::now();
            stdio::reap(child).await;
            let took = started.elapsed();
            assert!(
                took >= STDIN_GRACE + TERM_GRACE,
                "SIGTERM 之後沒有等滿 TERM_GRACE 就 SIGKILL：{took:?}"
            );
            assert!(
                took < REAP_BUDGET + Duration::from_millis(500),
                "超過收線預算：{took:?}"
            );
            assert!(wait_gone(grandchild, Duration::from_secs(3)), "孫行程還在");
        });
        let _ = std::fs::remove_file(&file);
    }

    /// guard 被丟下（例如連線的 future 在握手中途被丟下）：drop 把整組收掉。
    #[test]
    fn drop_守衛時整組收掉() {
        let file = pid_file("group-drop");
        let _ = std::fs::remove_file(&file);
        reap_runtime().block_on(async {
            let script = format!("{}wait", grandchild_script(&file, ""));
            let (spawned, leader) = spawn_for_reap("/bin/sh", &["-c", &script]);
            let grandchild = read_grandchild(&file);
            drop(spawned);
            assert!(wait_gone(grandchild, Duration::from_secs(3)), "孫行程還在");
            assert!(wait_gone(leader, Duration::from_secs(3)), "領頭還在");
        });
        let _ = std::fs::remove_file(&file);
    }

    /// 領頭先結束、孫行程還在時 drop：一樣整組收掉（不能因為領頭已結束就放過孫行程）。
    #[test]
    fn drop_守衛時領頭已結束仍收掉孫行程() {
        let file = pid_file("group-drop-exited");
        let _ = std::fs::remove_file(&file);
        reap_runtime().block_on(async {
            let script = grandchild_script(&file, "");
            let (spawned, leader) = spawn_for_reap("/bin/sh", &["-c", &format!("{script}exit 0")]);
            let grandchild = read_grandchild(&file);
            // 領頭已結束但還沒被 `wait`（殭屍）。
            let deadline = Instant::now() + Duration::from_secs(3);
            while !std::fs::read_to_string(format!("/proc/{leader}/stat")).is_ok_and(|stat| {
                stat.rsplit(')')
                    .next()
                    .is_some_and(|r| r.trim_start().starts_with('Z'))
            }) {
                assert!(Instant::now() < deadline, "領頭沒有結束");
                std::thread::sleep(Duration::from_millis(20));
            }
            drop(spawned);
            assert!(wait_gone(grandchild, Duration::from_secs(3)), "孫行程還在");
        });
        let _ = std::fs::remove_file(&file);
    }

    /// 起行程的執行緒結束，領頭收到 SIGKILL（`PR_SET_PDEATHSIG`）。server 沒包 spawner、這條路上也沒有別人送訊號，所以領頭死了只能是宿主自己設的這個設定；
    /// 只殺領頭：孫行程還在（靠監督行程掃 session，不在這裡）。
    #[test]
    fn spawn_起行程的執行緒結束_領頭被殺_孫行程還在() {
        let file = pid_file("pdeathsig");
        let _ = std::fs::remove_file(&file);
        let script = format!("{}wait", grandchild_script(&file, "trap '' TERM; "));
        let spawner = {
            let file = file.clone();
            std::thread::spawn(move || {
                let runtime = reap_runtime();
                // 管線登記在這個執行環境上，在它還在的時候放掉。
                let (child, leader) = runtime.block_on(async {
                    let (stdio::Spawned { child, transport }, leader) =
                        spawn_for_reap("/bin/sh", &["-c", &script]);
                    drop(transport);
                    (child, leader)
                });
                // 孫行程要在這條執行緒結束之前就起來，不然領頭可能還沒 fork 就被殺。
                let grandchild = read_grandchild(&file);
                (child, leader, grandchild)
            })
        };
        let (child, leader, grandchild) = spawner.join().expect("起行程的執行緒");
        assert!(
            wait_gone(leader, Duration::from_secs(3)),
            "起行程的執行緒結束了，領頭還在"
        );
        assert!(!process_gone(grandchild), "孫行程不該跟著死");
        // 收尾：整組 SIGKILL，孫行程也收掉。
        drop(child);
        assert!(wait_gone(grandchild, Duration::from_secs(3)), "孫行程還在");
        let _ = std::fs::remove_file(&file);
    }

    /// `reap` 的 SIGTERM 也送給孫行程，不只領頭：領頭與孫行程之後都會被 SIGKILL，所以要靠孫行程自己在收到 SIGTERM 時留記號才看得出來。
    /// 領頭忽略 SIGTERM，孫行程有整段 [`TERM_GRACE`] 寫記號（領頭一收到就死的話，下一次輪詢就 SIGKILL，記號時有時無）。
    #[test]
    fn reap_的_sigterm_也送給孫行程() {
        let file = pid_file("group-sigterm");
        let mark = format!("{file}.term");
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_file(&mark);
        reap_runtime().block_on(async {
            // 領頭要在孫行程起來「之後」才忽略 SIGTERM：忽略的處置會傳給孫行程，而「起動時就被忽略」的訊號 shell 沒辦法再設 trap。
            let script = format!(
                "/bin/sh -c 'echo $$ > {file}; trap \": > {mark}\" TERM; while :; do sleep 0.05; done' & trap '' TERM; wait"
            );
            let (stdio::Spawned { child, transport }, _) =
                spawn_for_reap("/bin/sh", &["-c", &script]);
            let grandchild = read_grandchild(&file);
            // 讓孫行程裝好 trap（pid 寫完之後才裝）。
            std::thread::sleep(Duration::from_millis(300));
            drop(transport);
            stdio::reap(child).await;
            assert!(
                Path::new(&mark).exists(),
                "孫行程沒收到 SIGTERM：收線只對領頭送了"
            );
            assert!(wait_gone(grandchild, Duration::from_secs(3)), "孫行程還在");
        });
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_file(&mark);
    }

    /// 測試行程裡沒有人替別人收屍（`mcp/stdio.rs`「領頭不先收屍」的前提）：SIGCHLD 沒被設成忽略，領頭結束之後一直是殭屍、直到自己 `wait`。
    /// 真的宿主由 `host.rs` 的 `領頭被殺後一直是殭屍_關宿主時整組收掉` 與忽略 SIGCHLD 起宿主的那一條看。
    #[test]
    fn 領頭結束後一直是殭屍_sigchld_沒被忽略() {
        let ignored = std::fs::read_to_string("/proc/self/status")
            .expect("讀 /proc/self/status")
            .lines()
            .find_map(|line| line.strip_prefix("SigIgn:"))
            .map(|hex| u64::from_str_radix(hex.trim(), 16).expect("SigIgn 是十六進位"))
            .expect("有 SigIgn");
        assert_eq!(
            ignored & (1 << (libc::SIGCHLD - 1)),
            0,
            "SIGCHLD 被設成忽略"
        );
        reap_runtime().block_on(async {
            let (spawned, leader) = spawn_for_reap("/bin/sh", &["-c", "exit 0"]);
            let zombie = || {
                std::fs::read_to_string(format!("/proc/{leader}/stat")).is_ok_and(|stat| {
                    stat.rsplit(')')
                        .next()
                        .is_some_and(|rest| rest.trim_start().starts_with('Z'))
                })
            };
            let deadline = Instant::now() + Duration::from_secs(3);
            while !zombie() {
                assert!(
                    Instant::now() < deadline,
                    "領頭沒有變成殭屍（被別人收了？）"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
            std::thread::sleep(Duration::from_millis(500));
            assert!(zombie(), "領頭在沒人 wait 的時候不見了：有人替它收屍");
            drop(spawned);
        });
    }

    /// 子行程自成一組、留在宿主的 session：領頭是組長，組不是宿主的；session 還是宿主的（不是自己的）。
    #[test]
    fn spawn_子行程自成一組但留在宿主的_session() {
        reap_runtime().block_on(async {
            let (stdio::Spawned { child, transport }, pid) = spawn_for_reap("/bin/sleep", &["30"]);
            // SAFETY: 只查行程群組 id。
            let (group, own) = unsafe { (libc::getpgid(pid), libc::getpgid(0)) };
            assert_eq!(group, pid, "子行程不是自己那一組的領頭");
            assert_ne!(group, own, "子行程跟宿主同一組");
            // SAFETY: 只查 session id。
            let (session, own_session) = unsafe { (libc::getsid(pid), libc::getsid(0)) };
            assert_eq!(session, own_session, "子行程自己開了 session");
            assert_ne!(session, pid, "子行程成了 session 長");
            drop(transport);
            stdio::reap(child).await;
        });
    }

    /// 被 spawner 的單次模式包起來的 server：`--exec` 的 `setsid` 在領頭是組長、不是 session 長時回 `EPERM`，
    /// 沒有控制終端就留在宿主的 session 裡跑。起得來、孫行程也收得掉。核心沒有 Landlock 時 `--exec` 起不來，這裡紅，不跳過。
    /// 測試行程有控制終端時（從終端機直接跑 `cargo test`）spawner 會拒絕，這條跳過並印原因；`CI` 有設時不跳過、直接紅。
    #[test]
    fn reap_收掉被_spawner_exec_包起來的整組() {
        // 測試行程自己有控制終端時（從終端機直接跑 `cargo test`），spawner 照設計拒絕：跳過並說明原因。
        // `CI` 有設就不跳過、直接往下跑到紅，免得 CI 上靜靜跳過；要在終端機跑它用 `setsid cargo test`（`docs/internals/mcp-host.md`）。
        if has_controlling_terminal() {
            assert!(
                std::env::var_os("CI").is_none(),
                "CI 環境的測試行程有控制終端：spawner 會拒絕包 --exec 的 server，這一支測不了"
            );
            eprintln!("跳過：測試行程有控制終端，spawner 的 --exec 會拒絕留在這個 session（用 `setsid cargo test` 跑）");
            return;
        }
        let file = pid_file("group-exec");
        let _ = std::fs::remove_file(&file);
        let dir = std::path::Path::new(&file).parent().unwrap();
        let write_root = std::fs::canonicalize(dir).expect("寫根");
        let spawner = spawner_common::built("nexus-sandbox-spawner");
        let mut args: Vec<String> = vec!["--exec".into()];
        for root in ["/usr", "/bin", "/lib", "/lib64"] {
            if let Ok(real) = std::fs::canonicalize(root) {
                args.extend(["--read".into(), real.to_string_lossy().into_owned()]);
            }
        }
        args.extend(["--write".into(), write_root.to_string_lossy().into_owned()]);
        let script = format!("{}wait", grandchild_script(&file, ""));
        args.extend(["--".into(), "/bin/sh".into(), "-c".into(), script]);
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        reap_runtime().block_on(async {
            let (stdio::Spawned { child, transport }, _) =
                spawn_for_reap(spawner.to_str().unwrap(), &args);
            let grandchild = read_grandchild(&file);
            drop(transport);
            stdio::reap(child).await;
            assert!(wait_gone(grandchild, Duration::from_secs(3)), "孫行程還在");
        });
        let _ = std::fs::remove_file(&file);
    }

    /// 被 spawner 的 `--guard` 包起來的 server：guard 不 `setsid`，整組照樣收得掉。
    #[test]
    fn reap_收掉被_spawner_guard_包起來的整組() {
        let file = pid_file("group-guard");
        let _ = std::fs::remove_file(&file);
        let spawner = spawner_common::built("nexus-sandbox-spawner");
        let script = format!("{}wait", grandchild_script(&file, ""));
        reap_runtime().block_on(async {
            let (stdio::Spawned { child, transport }, _) = spawn_for_reap(
                spawner.to_str().unwrap(),
                &["--guard", "--", "/bin/sh", "-c", &script],
            );
            let grandchild = read_grandchild(&file);
            drop(transport);
            stdio::reap(child).await;
            assert!(wait_gone(grandchild, Duration::from_secs(3)), "孫行程還在");
        });
        let _ = std::fs::remove_file(&file);
    }

    /// 負向：孫行程自己 `setsid` 換了組，收不到。這是接受的限制（`docs/internals/mcp-host.md` 寫明），測試釘住行為，也防止哪天誤以為收得到。
    /// `setsid` 不在 PATH 上時紅（[`read_grandchild`] 等不到 pid），不跳過。
    #[test]
    fn reap_孫行程自己_setsid_收不到() {
        let file = pid_file("group-setsid");
        let _ = std::fs::remove_file(&file);
        reap_runtime().block_on(async {
            let script = format!("{}wait", grandchild_script(&file, "setsid "));
            let (stdio::Spawned { child, transport }, _) =
                spawn_for_reap("/bin/sh", &["-c", &script]);
            let grandchild = read_grandchild(&file);
            drop(transport);
            stdio::reap(child).await;
            let survived = !process_gone(grandchild);
            // SAFETY: 清掉這個測試自己造出來的行程，不留洩漏。
            unsafe { libc::kill(grandchild, libc::SIGKILL) };
            assert!(
                survived,
                "換了組的孫行程被收掉了：group 收得到的範圍變了，文件要跟著改"
            );
        });
        let _ = std::fs::remove_file(&file);
    }

    /// 照抄一份，不從被測的 crate 取。
    const STDIO_OOM_SCORE_ADJ: i32 = 800;

    fn oom_score_adj(pid: i32) -> i32 {
        std::fs::read_to_string(format!("/proc/{pid}/oom_score_adj"))
            .expect("讀得到 oom_score_adj")
            .trim()
            .parse()
            .expect("數字")
    }

    #[test]
    fn 三種起法的_server_與子行程都調高_oom_score_adj_宿主不動() {
        if has_controlling_terminal() {
            assert!(
                std::env::var_os("CI").is_none(),
                "CI 環境的測試行程有控制終端：spawner 會拒絕包 --exec 的 server，這一支測不了"
            );
            eprintln!("跳過：測試行程有控制終端（用 `setsid cargo test` 跑）");
            return;
        }
        let me = std::process::id() as i32;
        let baseline = oom_score_adj(me);
        assert!(baseline < STDIO_OOM_SCORE_ADJ, "{baseline}");
        let root = std::env::temp_dir().join(format!("nexus-host-oom-{me}"));
        let _ = std::fs::remove_dir_all(&root);
        for dir in ["work", "home", "serve"] {
            std::fs::create_dir_all(root.join(dir)).expect("目錄");
        }
        let root = std::fs::canonicalize(root).expect("realpath");
        let path = |name: &str| root.join(name).to_str().expect("UTF-8").to_string();
        let facts = host_facts(&path);
        let sandbox = wrap::Wrap::Sandbox {
            readable: vec![],
            writable: vec![path("work")],
        };
        for (tag, how) in [
            ("direct", None),
            ("guard", Some(wrap::Wrap::Guard)),
            ("exec", Some(sandbox)),
        ] {
            let server_file = path(&format!("work/{tag}.pid"));
            let child_file = path(&format!("work/{tag}-child.pid"));
            let mut config = fake_config(&server_file);
            config["connection"]["args"] = json!([
                "-c",
                format!("{}{FAKE_SERVER}", grandchild_script(&child_file, ""))
            ]);
            if let Some(how) = &how {
                config = wrap::apply(&config, Some(how), Some(&facts)).expect("包得了");
                assert_eq!(
                    config["connection"]["command"],
                    facts.spawner.as_deref().expect("spawner"),
                    "{tag}：真的包了"
                );
            }
            let bridge = Bridge::start(client(), Vec::new()).expect("起橋");
            open(&bridge, &config).expect("連得上");
            let server = read_pid(&server_file);
            let grandchild = read_grandchild(&child_file);
            assert_eq!(oom_score_adj(server), STDIO_OOM_SCORE_ADJ, "{tag}：server");
            assert_eq!(
                oom_score_adj(grandchild),
                STDIO_OOM_SCORE_ADJ,
                "{tag}：server 起的子行程"
            );
            assert_eq!(oom_score_adj(me), baseline, "{tag}：宿主被動到了");
            bridge.send(Command::Shutdown);
            wait_for(&bridge, |o| matches!(o, Outcome::Closed));
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    const OOM_CHILD: &str = "NEXUS_STDIO_TEST_OOM_CHILD";

    fn in_oom_child() -> bool {
        std::env::var_os(OOM_CHILD).is_some()
    }

    /// 在另一個行程裡只跑 `group::{name}`：`oom_score_adj`、環境變數與 [`stdio::configure`] 都是整個行程的，不能在平行跑的測試行程裡改。
    fn run_alone(
        name: &str,
        inherit_oom_score_adj: Option<&'static str>,
        env: &[(&str, &str)],
    ) -> String {
        use std::os::unix::process::CommandExt;
        let mut command = std::process::Command::new(std::env::current_exe().expect("測試執行檔"));
        command
            .args(["--exact", &format!("group::{name}"), "--nocapture"])
            .env(OOM_CHILD, "1")
            .envs(env.iter().copied());
        if let Some(value) = inherit_oom_score_adj {
            // SAFETY: 閉包在 fork 之後只做 `open`、`write`、`close`，成功時不配置記憶體；路徑是以 NUL 結尾的字面值，`value` 在 fork 之前就備好。
            unsafe {
                command.pre_exec(move || {
                    let fd = libc::open(c"/proc/self/oom_score_adj".as_ptr(), libc::O_WRONLY);
                    if fd < 0 || libc::write(fd, value.as_ptr().cast(), value.len()) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    libc::close(fd);
                    Ok(())
                });
            }
        }
        let output = command.output().expect("起得來");
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        assert!(output.status.success(), "{stdout}{stderr}");
        assert!(stdout.contains("1 passed"), "沒跑到那一支：{stdout}");
        stderr
    }

    /// 等到 `pid` 真的換成 `cmdline` 那支程式：沒回報錯誤就死在 `exec` 之前的子行程，`spawn` 照樣回成功，殭屍的 `oom_score_adj` 也照樣讀得到。
    fn wait_until_exec(pid: i32, cmdline: &[u8]) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            let now = std::fs::read(format!("/proc/{pid}/cmdline")).expect("讀得到 cmdline");
            if now == cmdline {
                return;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "server 沒跑起來：cmdline 是 {:?}",
                String::from_utf8_lossy(&now)
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    fn spawned_oom_score_adj(count: usize) -> Vec<i32> {
        reap_runtime().block_on(async {
            let mut values = Vec::new();
            for _ in 0..count {
                let (stdio::Spawned { child, transport }, pid) =
                    spawn_for_reap("/bin/sleep", &["30"]);
                wait_until_exec(pid, b"/bin/sleep\x0030\x00");
                values.push(oom_score_adj(pid));
                drop(transport);
                drop(child);
            }
            values
        })
    }

    #[test]
    fn 繼承的_oom_score_adj_更高時不往下調() {
        if in_oom_child() {
            assert_eq!(oom_score_adj(std::process::id() as i32), 900);
            assert_eq!(spawned_oom_score_adj(1), [900]);
            return;
        }
        let stderr = run_alone("繼承的_oom_score_adj_更高時不往下調", Some("900"), &[]);
        assert!(!stderr.contains("寫不進去"), "寫得進去不記：{stderr}");
    }

    #[test]
    fn 繼承的_oom_score_adj_較低時調高() {
        if in_oom_child() {
            let own = oom_score_adj(std::process::id() as i32);
            assert!((1..STDIO_OOM_SCORE_ADJ).contains(&own), "{own}");
            assert_eq!(spawned_oom_score_adj(1), [STDIO_OOM_SCORE_ADJ]);
            return;
        }
        // 只往上調：沒有 `CAP_SYS_RESOURCE` 的行程調不到 `oom_score_adj_min` 以下，而那個值讀不到。
        let inherit = (oom_score_adj(std::process::id() as i32) < 100).then_some("100");
        run_alone("繼承的_oom_score_adj_較低時調高", inherit, &[]);
    }

    #[cfg(feature = "test-hooks")]
    #[test]
    fn oom_score_adj_寫不進去照起_只記一行() {
        if in_oom_child() {
            let own = oom_score_adj(std::process::id() as i32);
            assert_eq!(spawned_oom_score_adj(2), [own, own]);
            return;
        }
        // 目錄讀得開、寫不開：只有不存在的路徑的話，探測開成唯讀也看不出來。
        let dir = std::env::temp_dir();
        for (path, errno) in [
            ("/nonexistent/oom_score_adj", libc::ENOENT),
            (dir.to_str().expect("UTF-8"), libc::EISDIR),
        ] {
            let stderr = run_alone(
                "oom_score_adj_寫不進去照起_只記一行",
                None,
                &[("NEXUS_SPAWNER_TEST_OOM_SCORE_ADJ_PATH", path)],
            );
            assert_eq!(
                stderr
                    .matches(&format!("oom_score_adj 寫不進去（errno {errno}）"))
                    .count(),
                1,
                "{stderr}"
            );
        }
    }

    #[test]
    fn 監督行程起的宿主_server_調高_oom_score_adj() {
        if in_oom_child() {
            stdio::configure(None, None);
            assert_eq!(spawned_oom_score_adj(1), [STDIO_OOM_SCORE_ADJ]);
            return;
        }
        run_alone("監督行程起的宿主_server_調高_oom_score_adj", None, &[]);
    }

    /// `--mcp-groups-file` 只有不經監督行程起的宿主會帶（CLI `--composition`、macOS 原生 serve）：那條路上對話行程沒有調高，server 也不調，
    /// 不然沒吃記憶體的 server 會排在吃記憶體的對話前面。
    #[test]
    fn 不經監督行程起的宿主_server_的_oom_score_adj_照繼承的() {
        if in_oom_child() {
            let own = oom_score_adj(std::process::id() as i32);
            assert!(own < STDIO_OOM_SCORE_ADJ, "{own}");
            let groups =
                std::env::temp_dir().join(format!("nexus-host-oom-groups-{}", std::process::id()));
            stdio::configure(Some(groups.clone()), None);
            assert_eq!(spawned_oom_score_adj(1), [own]);
            let _ = std::fs::remove_file(groups);
            return;
        }
        run_alone(
            "不經監督行程起的宿主_server_的_oom_score_adj_照繼承的",
            None,
            &[],
        );
    }
}

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../credentials-vectors.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("讀樣本檔")).expect("樣本檔是 JSON")
}

fn parse_connection(connection: &Value) -> Result<Server, String> {
    Server::parse(&json!({ "serverName": "a", "connection": connection }))
}

/// TS 的 `hostStdioConnection` 輸出的那一列，宿主一律收（TS 的 `mcp-host-stdio-row.test.ts` 跑同一份 `stdioRow`）。
#[test]
fn 樣本_stdio_row_ts_交出的列宿主收得下() {
    let doc = vectors();
    let mut seen = 0;
    for vector in doc["stdioRow"].as_array().expect("stdioRow") {
        let name = vector["name"].as_str().expect("name");
        let Some(row) = vector["ts"].get("row") else {
            assert!(
                vector["ts"]["error"].is_string(),
                "{name}：要有 row 或 error"
            );
            continue;
        };
        let server = parse_connection(row).unwrap_or_else(|e| panic!("{name}：{e}"));
        let Connection::Stdio(stdio) = &server.connection else {
            panic!("{name}：要是 stdio");
        };
        assert_eq!(
            stdio.credential_env,
            row["credentialEnv"]
                .as_array()
                .expect("credentialEnv")
                .iter()
                .map(|v| v.as_str().expect("字串").to_string())
                .collect::<Vec<_>>(),
            "{name}"
        );
        seen += 1;
    }
    assert!(seen >= 5, "有 row 的樣本太少：{seen}");
}

#[test]
fn 樣本_stdio_host_宿主自己的拒絕() {
    let doc = vectors();
    for vector in doc["stdioHost"].as_array().expect("stdioHost") {
        let name = vector["name"].as_str().expect("name");
        let result = parse_connection(&vector["connection"]);
        match vector["error"].as_str() {
            None => {
                result.unwrap_or_else(|e| panic!("{name}：{e}"));
            }
            Some(want) => {
                let err = result.err().unwrap_or_else(|| panic!("{name}：要拒絕"));
                assert!(err.contains(want), "{name}：{err} 不含 {want}");
            }
        }
    }
}

/// TS 的 `hostHttpConnection` 輸出的 HTTP 那一列，宿主一律收；用宿主自己收的秘密建遮蔽器，對每筆回顯遮出來的字要等於 `expect`
/// （TS 的 `mcp-host-http-row.test.ts` 跑同一份 `httpRow`，用 `redactorFor` 比同一個 `expect`）。
#[test]
fn 樣本_http_row_宿主收得下_遮出來的字與_ts_相同() {
    let doc = vectors();
    let mut seen = 0;
    for vector in doc["httpRow"].as_array().expect("httpRow") {
        let name = vector["name"].as_str().expect("name");
        let Some(row) = vector["ts"].get("row") else {
            assert!(
                vector["ts"]["error"].is_string(),
                "{name}：要有 row 或 error"
            );
            continue;
        };
        let server = parse_connection(row).unwrap_or_else(|e| panic!("{name}：{e}"));
        let redactor = Redactor::new(server.secrets());
        for echo in vector["echoes"].as_array().unwrap_or(&Vec::new()) {
            let text = echo["text"].as_str().expect("text");
            let got = match echo["scope"].as_str().expect("scope") {
                "result" => redactor.redact_text(text),
                "error" => redactor.scrub_text(text),
                other => panic!("{name}：認不得的 scope {other}"),
            };
            assert_eq!(
                got,
                echo["expect"].as_str().expect("expect"),
                "{name}：{text}"
            );
        }
        seen += 1;
    }
    assert!(seen >= 10, "有 row 的樣本太少：{seen}");
}

#[test]
fn 樣本_http_host_宿主自己的拒絕() {
    let doc = vectors();
    for vector in doc["httpHost"].as_array().expect("httpHost") {
        let name = vector["name"].as_str().expect("name");
        let result = parse_connection(&vector["connection"]);
        match vector["error"].as_str() {
            None => {
                result.unwrap_or_else(|e| panic!("{name}：{e}"));
            }
            Some(want) => {
                let err = result.err().unwrap_or_else(|| panic!("{name}：要拒絕"));
                assert!(err.contains(want), "{name}：{err} 不含 {want}");
                assert!(!err.contains("FAKE-"), "{name}：訊息不能含值：{err}");
            }
        }
    }
}

/// 授權 header 的名單與 TS 的 `AUTHORIZATION_HEADER_NAMES` 對同一行樣本。
#[test]
fn 樣本_授權_header_的名單() {
    let doc = vectors();
    let names: Vec<&str> = doc["credentialHeaderNames"]
        .as_array()
        .expect("credentialHeaderNames")
        .iter()
        .map(|v| v.as_str().expect("字串"))
        .collect();
    assert_eq!(names, AUTHORIZATION_HEADERS);
}

/// TS 的 `mcpHostRow` 交出的整份 `server`（`mcp-host-row-vectors.json`，TS 的 `mcp-host-row-service.test.ts` 跑同一份），宿主一律收，
/// 名稱、工具呼叫時限、`failOnStartupError`、指引上限、重連、反問、`url`、`cwd`、`command` 解出來等於樣本寫的。有 `relativeCommand` 的案例：`command` 等於 `cwd` 接上它，也就是宿主起子行程的目錄就是 TS 解相對路徑的基準。
#[test]
fn 樣本_host_row_ts_交出的整份_server_宿主收得下_值對得上() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../mcp-host-row-vectors.json");
    let doc: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("讀樣本檔")).expect("JSON");
    let (mut http, mut stdio, mut relative) = (0, 0, 0);
    for case in doc["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().expect("name");
        let row = &case["server"];
        let server = Server::parse(row).unwrap_or_else(|e| panic!("{name}：{e}"));
        assert_eq!(server.name, row["serverName"], "{name}");
        assert_eq!(
            server.tool_call_timeout.as_millis() as u64,
            row["toolCallTimeoutMs"]
                .as_u64()
                .expect("toolCallTimeoutMs"),
            "{name}"
        );
        assert_eq!(
            server.connect_timeout.as_millis() as u64,
            row["connectTimeoutMs"].as_u64().unwrap_or(30_000),
            "{name}"
        );
        assert_eq!(
            server.max_instruction_bytes as u64,
            row["maxInstructionBytes"]
                .as_u64()
                .expect("maxInstructionBytes"),
            "{name}"
        );
        assert_eq!(
            server.fail_on_startup_error, row["failOnStartupError"],
            "{name}"
        );
        assert_eq!(server.elicitation, row["elicitation"], "{name}");
        let reconnect = &row["reconnect"];
        assert_eq!(server.reconnect.enabled, reconnect["enabled"], "{name}");
        assert_eq!(
            server.reconnect.initial_delay_ms, reconnect["initialDelayMs"],
            "{name}"
        );
        assert_eq!(
            server.reconnect.max_delay_ms, reconnect["maxDelayMs"],
            "{name}"
        );
        assert_eq!(
            server.reconnect.max_attempts, reconnect["maxAttempts"],
            "{name}"
        );
        match &server.connection {
            Connection::Http { url, .. } => {
                assert_eq!(url.as_str(), row["connection"]["url"], "{name}");
                http += 1;
            }
            Connection::Stdio(child) => {
                let cwd = child
                    .cwd
                    .as_deref()
                    .unwrap_or_else(|| panic!("{name}：要有 cwd"));
                assert_eq!(cwd, row["connection"]["cwd"], "{name}");
                assert_eq!(child.command, row["connection"]["command"], "{name}");
                if let Some(written) = case["relativeCommand"].as_str() {
                    // `components()` 會略過路徑中間的 `.`，`./bin/server` 與 `bin/server` 接出來相同。
                    let joined: std::path::PathBuf =
                        Path::new(cwd).join(written).components().collect();
                    assert_eq!(Path::new(&child.command), joined, "{name}");
                    relative += 1;
                }
                stdio += 1;
            }
        }
    }
    assert!(
        http >= 2 && stdio >= 4 && relative >= 3,
        "樣本太少：http {http}、stdio {stdio}、相對 command {relative}"
    );
}
