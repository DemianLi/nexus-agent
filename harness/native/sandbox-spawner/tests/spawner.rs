//! 真的 spawner、真的核心。只在 Linux 跑；核心沒有 Landlock 時整組跳過，
//! 但設了 `NEXUS_REQUIRE_LANDLOCK=1`（CI）就改成紅，免得跳過看起來跟綠燈一樣。
//!
//! 需要 `--features test-hooks`（partial 那條用它把 ABI 壓低，啟動前訊號那條用它延後子行程的 setsid，子行程 panic 那幾條用它讓子行程故意 panic）。

#![cfg(target_os = "linux")]

mod common;

use nexus_sandbox_spawner::protocol::{self, Event, FailKind, Mode, Request, Spawn};
use std::io::{Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixDatagram;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

const SPAWNER: &str = env!("CARGO_BIN_EXE_nexus-sandbox-spawner");

/// 探針複製到暫存目錄再用：建置目錄可能在 virtiofs 之類的掛載上（Docker Desktop 的 bind mount），Landlock 在那裡授權不到。
/// 設了 `NEXUS_SPAWNER_TEST_PROBE` 就用它指的那支（見 [`glibc_probe`]）；沒設就用 spawner 旁邊那支。
/// 用外部的 `cp` 複製：寫入的 fd 若開在測試行程裡，別的測試執行緒這時 fork 出去的子行程會帶著它，exec 探針就拿到 ETXTBSY。
fn probe() -> PathBuf {
    static COPY: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    COPY.get_or_init(|| {
        let built = match std::env::var_os("NEXUS_SPAWNER_TEST_PROBE") {
            Some(path) => glibc_probe(PathBuf::from(path)),
            None => Path::new(SPAWNER).parent().unwrap().join("examples/probe"),
        };
        let dir = temp_dir("probe");
        let copy = dir.join("probe");
        assert!(Command::new("cp")
            .arg(&built)
            .arg(&copy)
            .status()
            .unwrap()
            .success());
        copy
    })
    .clone()
}

/// 指定的 probe 要是動態連結的 glibc 版、spawner 要是靜態連結的（出貨的 musl 版就是），不是就紅：不然驗的不是「出貨的 spawner 起主機上的 glibc 程式」，卻是綠的。
fn glibc_probe(path: PathBuf) -> PathBuf {
    let loader = elf_interpreter(&path);
    assert!(
        loader.as_deref().is_some_and(|l| l.contains("/ld-linux")),
        "NEXUS_SPAWNER_TEST_PROBE 指的 {} 不是 glibc 版（動態載入器 {loader:?}）",
        path.display()
    );
    let own = elf_interpreter(Path::new(SPAWNER));
    assert_eq!(own, None, "{SPAWNER} 不是靜態連結的（出貨的 musl 版是）");
    // CI 核對 `probe：` 這一行。直接寫 stderr：`eprintln!` 在測試綠的時候會被收走。
    let used = format!(
        "probe：{}（glibc，{}）\nspawner：{SPAWNER}（靜態連結，沒有動態載入器）\n",
        path.display(),
        loader.unwrap()
    );
    std::io::stderr().write_all(used.as_bytes()).unwrap();
    path
}

/// ELF（64 位元、little-endian）的 `PT_INTERP`；靜態連結的執行檔沒有。
fn elf_interpreter(path: &Path) -> Option<String> {
    let elf = std::fs::read(path).unwrap_or_else(|e| panic!("讀不到 {}：{e}", path.display()));
    assert!(
        elf.starts_with(b"\x7fELF\x02\x01"),
        "{} 不是 64 位元的 ELF",
        path.display()
    );
    let half = |at: usize| usize::from(u16::from_le_bytes(elf[at..at + 2].try_into().unwrap()));
    let xword = |at: usize| u64::from_le_bytes(elf[at..at + 8].try_into().unwrap()) as usize;
    let (table, entry_size, entries) = (xword(32), half(54), half(56));
    (0..entries)
        .map(|i| table + i * entry_size)
        .find(|&at| elf[at..at + 4] == libc::PT_INTERP.to_le_bytes())
        .map(|at| {
            let (offset, size) = (xword(at + 8), xword(at + 32));
            String::from_utf8_lossy(&elf[offset..offset + size])
                .trim_end_matches('\0')
                .to_string()
        })
}

fn readable() -> Vec<Vec<u8>> {
    let mut roots: Vec<Vec<u8>> = ["/usr", "/bin", "/lib", "/lib64", "/etc", "/proc"]
        .iter()
        .filter(|p| Path::new(p).exists())
        .map(|p| p.as_bytes().to_vec())
        .collect();
    roots.push(
        probe()
            .parent()
            .unwrap()
            .to_str()
            .unwrap()
            .as_bytes()
            .to_vec(),
    );
    roots
}

fn temp_dir(tag: &str) -> PathBuf {
    fresh_dir(temp_name(tag))
}

static NEXT_TEMP: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

fn temp_name(tag: &str) -> PathBuf {
    let n = NEXT_TEMP.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    std::env::temp_dir().join(format!("nexus-spawner-{tag}-{}-{n}", common::me()))
}

fn fresh_dir(dir: PathBuf) -> PathBuf {
    if let Err(e) = std::fs::create_dir(&dir) {
        panic!("暫存目錄 {} 建不起來：{e}", dir.display());
    }
    dir
}

#[test]
fn temp_names_are_counted_and_never_repeat() {
    let before = NEXT_TEMP.load(std::sync::atomic::Ordering::SeqCst);
    let threads: Vec<_> = (0..8)
        .map(|_| std::thread::spawn(|| (0..100).map(|_| temp_name("uniq")).collect::<Vec<_>>()))
        .collect();
    let mut all: Vec<PathBuf> = threads
        .into_iter()
        .flat_map(|t| t.join().unwrap())
        .collect();
    let after = NEXT_TEMP.load(std::sync::atomic::Ordering::SeqCst);
    assert!(after - before >= 800, "計數只前進了 {}", after - before);
    for name in &all {
        let last = name.to_str().unwrap().rsplit('-').next().unwrap();
        let n: u32 = last
            .parse()
            .unwrap_or_else(|_| panic!("{} 的結尾不是數字", name.display()));
        assert!(
            (before..after).contains(&n),
            "{} 的結尾不是這段期間取的號（{before}..{after}）",
            name.display()
        );
    }
    let total = all.len();
    all.sort();
    all.dedup();
    assert_eq!(all.len(), total, "有兩次 temp_name 拿到同一個名字");
}

#[test]
#[should_panic(expected = "建不起來")]
fn a_temp_dir_that_already_exists_is_an_error() {
    let dir = temp_dir("exists");
    fresh_dir(dir);
}

/// 一個跑著的 spawner。
struct Spawner {
    child: Child,
    stdin: ChildStdin,
    stdout: ChildStdout,
    socket: PathBuf,
    events: Vec<Event>,
    /// `Ready` 帶來的 Landlock ABI；沒有 `Ready` 就是 0。
    landlock_abi: u32,
}

/// 起 spawner，回它和第一筆事件（`Ready` 或 `Unavailable`）。`outer` 是在 exec spawner 之前先裝的外層過濾器（測試設施專用）。
fn start_with(envs: &[(&str, &str)], outer: Option<Vec<libc::sock_filter>>) -> (Spawner, Event) {
    let dir = temp_dir("sock");
    let socket = dir.join("s");
    let mut cmd = Command::new(SPAWNER);
    cmd.arg("--listen")
        .arg(&socket)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    cmd.env("SPAWNER_OWN_ENV", "leak");
    for (k, v) in envs {
        cmd.env(k, v);
    }
    if let Some(filter) = outer {
        // SAFETY: 閉包在 fork 之後只做兩個 `prctl`；`filter` 在 fork 之前就配置好、由閉包持有，`fprog` 的指標與長度都出自它，核心在 `prctl` 裡就複製走。
        unsafe {
            cmd.pre_exec(move || {
                let fprog = libc::sock_fprog {
                    len: filter.len() as u16,
                    filter: filter.as_ptr() as *mut _,
                };
                if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
                    || libc::prctl(
                        libc::PR_SET_SECCOMP,
                        libc::SECCOMP_MODE_FILTER,
                        &fprog as *const _,
                    ) != 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    let mut child = cmd.spawn().unwrap();
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut s = Spawner {
        child,
        stdin,
        stdout,
        socket,
        events: Vec::new(),
        landlock_abi: 0,
    };
    let first = s.next_event();
    if let Event::Ready { landlock_abi, .. } = first {
        s.landlock_abi = landlock_abi;
    }
    (s, first)
}

impl Spawner {
    fn next_event(&mut self) -> Event {
        let mut len = [0u8; 4];
        self.stdout
            .read_exact(&mut len)
            .expect("spawner 的 stdout 斷了");
        let mut payload = vec![0u8; u32::from_le_bytes(len) as usize];
        self.stdout.read_exact(&mut payload).unwrap();
        protocol::decode_event(&payload).unwrap()
    }

    /// 等到 `id` 的下一筆事件；別的 id 的事件先收著。
    fn event_for(&mut self, id: u32) -> Event {
        if let Some(i) = self.events.iter().position(|e| event_id(e) == Some(id)) {
            return self.events.remove(i);
        }
        loop {
            let e = self.next_event();
            if event_id(&e) == Some(id) {
                return e;
            }
            self.events.push(e);
        }
    }

    fn send(&mut self, request: &Request) {
        self.stdin
            .write_all(&protocol::frame(&protocol::encode_request(request)))
            .unwrap();
    }

    fn connect(&self, id: u32, fd: u32) -> UnixStream {
        let mut s = UnixStream::connect(&self.socket).unwrap();
        s.write_all(&[id.to_le_bytes(), fd.to_le_bytes()].concat())
            .unwrap();
        s
    }

    /// 送一個要求、接上 stdout（與 stdin，要的話），回 stdout 的連線與 `Started`／`Failed`。
    fn launch(&mut self, spawn: Spawn) -> (Option<UnixStream>, Option<UnixStream>, Event) {
        let id = spawn.id;
        let pipes = spawn.pipes;
        self.send(&Request::Spawn(spawn));
        let stdin = (pipes & 1 != 0).then(|| self.connect(id, 0));
        let stdout = (pipes & 2 != 0).then(|| self.connect(id, 1));
        let event = self.event_for(id);
        (stdin, stdout, event)
    }

    /// 跑完一支指令，回 stdout 與結束事件。
    fn run(&mut self, spawn: Spawn) -> (String, Event) {
        let id = spawn.id;
        let (_, stdout, started) = self.launch(spawn);
        assert!(matches!(started, Event::Started { .. }), "{started:?}");
        let mut out = String::new();
        stdout.unwrap().read_to_string(&mut out).unwrap();
        (out, self.event_for(id))
    }
}

fn event_id(e: &Event) -> Option<u32> {
    match e {
        Event::Started { id, .. } | Event::Failed { id, .. } | Event::Exited { id, .. } => {
            Some(*id)
        }
        _ => None,
    }
}

fn bytes(s: &str) -> Vec<u8> {
    s.as_bytes().to_vec()
}

fn request(id: u32, ws: &Path, argv: &[&str]) -> Spawn {
    Spawn {
        id,
        mode: Mode::WorkspaceWrite,
        pipes: 0b010,
        cwd: bytes(ws.to_str().unwrap()),
        readable: readable(),
        writable: vec![bytes(ws.to_str().unwrap())],
        argv: argv.iter().map(|a| bytes(a)).collect(),
        env: vec![bytes("PATH=/usr/bin:/bin")],
    }
}

fn ready_or_skip(s: Spawner, first: Event) -> Option<Spawner> {
    match first {
        Event::Ready { .. } => Some(s),
        Event::Unavailable { .. }
            if std::env::var("NEXUS_REQUIRE_LANDLOCK").as_deref() != Ok("1") =>
        {
            eprintln!("跳過：這個核心沒有 Landlock（{first:?}）");
            None
        }
        other => panic!("spawner 沒有準備好：{other:?}"),
    }
}

/// 起一個正常的 spawner；啟動失敗（`Unavailable`）時回 None（`NEXUS_REQUIRE_LANDLOCK=1` 時直接紅）；核心沒有 Landlock 不算啟動失敗，子行程照常 panic。
fn start() -> Option<Spawner> {
    let (s, first) = start_with(&[], None);
    if let Event::Ready {
        filter_insns,
        landlock_abi,
    } = first
    {
        assert!(filter_insns > 10 && landlock_abi >= 1);
    }
    ready_or_skip(s, first)
}

macro_rules! spawner {
    () => {
        match start() {
            Some(s) => s,
            None => return,
        }
    };
}

fn probe_line(s: &mut Spawner, id: u32, ws: &Path, args: &[&str]) -> String {
    let p = probe();
    let argv: Vec<&str> = std::iter::once(p.to_str().unwrap())
        .chain(args.iter().copied())
        .collect();
    let (out, exit) = s.run(request(id, ws, &argv));
    assert!(
        matches!(exit, Event::Exited { code: 0, .. }),
        "{args:?}: {exit:?}"
    );
    out.trim().to_string()
}

/// 還活著（存在、而且不是等人收屍的殭屍）。容器裡的 PID 1 不一定會收孤兒，殭屍不算活著。
fn alive(pid: &str) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .map(|stat| {
            stat.rsplit(") ")
                .next()
                .is_some_and(|rest| !rest.starts_with('Z'))
        })
        .unwrap_or(false)
}

/// 訊號送出之後要一小段時間才生效：行程先關掉檔案（讀的一方因此看到 EOF），之後才變成殭屍。
fn dies_soon(pid: &str) -> bool {
    let deadline = Instant::now() + Duration::from_secs(2);
    while alive(pid) {
        if Instant::now() > deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

fn errno_line(e: i32) -> String {
    format!("errno={e}")
}

#[test]
fn s5_writes_inside_the_workspace_and_blocks_outside_secret_tcp_and_udp() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let outside = temp_dir("outside");
    std::fs::write(outside.join("token"), "secret").unwrap();
    let inside = ws.join("t");
    assert_eq!(
        probe_line(&mut s, 1, &ws, &["write", inside.to_str().unwrap()]),
        "ok"
    );
    assert_eq!(std::fs::read_to_string(&inside).unwrap(), "x");
    assert_eq!(
        probe_line(
            &mut s,
            2,
            &ws,
            &["write", outside.join("w").to_str().unwrap()]
        ),
        errno_line(libc::EACCES)
    );
    assert_eq!(
        probe_line(
            &mut s,
            3,
            &ws,
            &["read", outside.join("token").to_str().unwrap()]
        ),
        errno_line(libc::EACCES)
    );
    assert_eq!(
        probe_line(&mut s, 4, &ws, &["tcp"]),
        errno_line(libc::EACCES)
    );
    assert_eq!(
        probe_line(&mut s, 5, &ws, &["udp"]),
        errno_line(libc::EACCES)
    );
    assert_eq!(
        probe_line(&mut s, 6, &ws, &["udp6"]),
        errno_line(libc::EACCES)
    );
}

#[test]
fn read_only_mode_ignores_the_writable_roots() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let p = probe();
    let target = ws.join("t");
    let mut r = request(
        1,
        &ws,
        &[p.to_str().unwrap(), "write", target.to_str().unwrap()],
    );
    r.mode = Mode::ReadOnly;
    r.readable.push(bytes(ws.to_str().unwrap()));
    let (out, _) = s.run(r);
    assert_eq!(out.trim(), errno_line(libc::EACCES));
    assert!(!target.exists());
}

#[test]
fn s1_rules_fire_inside_the_child() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let eperm = errno_line(libc::EPERM);
    let cases: Vec<(&str, String)> = vec![
        ("unix", eperm.clone()),
        ("vsock", eperm.clone()),
        ("socketpair", "ok".into()),
        ("uring", errno_line(libc::EACCES)),
        ("uring-enter", eperm.clone()),
        ("uring-register", eperm.clone()),
        ("unshare", eperm.clone()),
        ("setns", eperm.clone()),
        ("clone-newuser", eperm.clone()),
        ("clone3", errno_line(libc::ENOSYS)),
        ("thread", "ok".into()),
    ];
    for (i, (what, want)) in cases.iter().enumerate() {
        assert_eq!(
            &probe_line(&mut s, 10 + i as u32, &ws, &[what]),
            want,
            "{what}"
        );
    }
    // mount 系列 10 條：參數全是 -1，沒被擋的話核心回的是 EBADF／EINVAL／EFAULT，不是 EPERM。
    for (i, nr) in nexus_sandbox_spawner::seccomp::MOUNT_SYSCALLS
        .iter()
        .enumerate()
    {
        assert_eq!(
            probe_line(&mut s, 100 + i as u32, &ws, &["syscall", &nr.to_string()]),
            eperm,
            "nr {nr}"
        );
    }
}

#[cfg(target_arch = "x86_64")]
#[test]
fn x32_and_i386_calls_kill_the_child() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let p = probe();
    for (id, what) in [(1, "x32"), (2, "i386")] {
        let (_, exit) = s.run(request(id, &ws, &[p.to_str().unwrap(), what]));
        assert_eq!(
            exit,
            Event::Exited {
                id,
                code: -1,
                signal: libc::SIGSYS
            },
            "{what}"
        );
    }
}

/// 宿主的 socket 是 pathname Unix socket，Landlock（ABI 6）管不到 `connect()`；擋住工具的是 seccomp：`socket(AF_UNIX)` 回 EPERM。
/// 這裡連的是一個活著、握過手的宿主，表上也登記了這個 token。
#[test]
fn a_tool_cannot_reach_a_live_host_socket() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let socket = temp_dir("run").join("host.sock");
    let mut host = common::host::HostProc::start(&socket);
    let token = "00112233445566778899aabbccddeeff";
    host.grant(
        std::process::id(),
        token,
        nexus_sandbox_spawner::supervisor_protocol::Role::Conversation,
        "a",
    );
    // 跟探針同一個理由複製一份，放在探針的目錄（可讀清單裡有它）。
    let client = probe().parent().unwrap().join("host_client");
    assert!(Command::new("cp")
        .arg(common::host::example("host_client"))
        .arg(&client)
        .status()
        .unwrap()
        .success());
    let (out, exit) = s.run(request(
        1,
        &ws,
        &[client.to_str().unwrap(), socket.to_str().unwrap(), token],
    ));
    assert!(matches!(exit, Event::Exited { code: 0, .. }), "{exit:?}");
    assert_eq!(out.trim(), format!("host error {}", libc::EPERM));
    assert!(
        host.reports_so_far().is_empty(),
        "連都連不上，宿主不會有回報"
    );
}

#[test]
fn stdin_and_stdout_reach_the_child_and_the_exit_code_comes_back() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let mut r = request(1, &ws, &["/bin/sh", "-c", "cat; exit 3"]);
    r.pipes = 0b011;
    let (stdin, stdout, started) = s.launch(r);
    assert!(
        matches!(
            started,
            Event::Started {
                id: 1,
                partial: false,
                ..
            }
        ),
        "{started:?}"
    );
    let mut stdin = stdin.unwrap();
    stdin.write_all(b"a\tb\nc").unwrap();
    drop(stdin);
    let mut out = String::new();
    stdout.unwrap().read_to_string(&mut out).unwrap();
    assert_eq!(out, "a\tb\nc");
    assert_eq!(
        s.event_for(1),
        Event::Exited {
            id: 1,
            code: 3,
            signal: 0
        }
    );
}

#[test]
fn the_child_gets_exactly_the_requested_environment() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let mut r = request(1, &ws, &["env"]);
    r.env.push(bytes("ONLY=this"));
    let (out, _) = s.run(r);
    let mut lines: Vec<&str> = out.lines().collect();
    lines.sort();
    assert_eq!(lines, vec!["ONLY=this", "PATH=/usr/bin:/bin"]);
}

#[test]
fn a_missing_start_dir_is_not_reported_as_sandbox_unavailable() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let mut r = request(1, &ws, &["/bin/true"]);
    r.cwd = bytes(ws.join("gone").to_str().unwrap());
    let (_, _, event) = s.launch(r);
    assert!(
        matches!(
            event,
            Event::Failed {
                id: 1,
                kind: FailKind::StartDir,
                errno: libc::ENOENT,
                ..
            }
        ),
        "{event:?}"
    );
}

#[test]
fn an_unopenable_grant_fails_closed_instead_of_shrinking() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let mut r = request(1, &ws, &["/bin/true"]);
    r.writable.push(bytes(ws.join("missing").to_str().unwrap()));
    let (_, _, event) = s.launch(r);
    assert!(
        matches!(
            event,
            Event::Failed {
                id: 1,
                kind: FailKind::SandboxUnavailable,
                ..
            }
        ),
        "{event:?}"
    );
}

#[test]
fn exec_failures_carry_the_execvp_errno() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    std::fs::write(ws.join("not-exec"), "#!/bin/sh\n").unwrap();
    let cases = [
        (1, "no-such-tool".to_string(), libc::ENOENT),
        (
            2,
            ws.join("not-exec").to_str().unwrap().to_string(),
            libc::EACCES,
        ),
    ];
    for (id, argv0, want) in cases {
        let (_, _, event) = s.launch(request(id, &ws, &[&argv0]));
        assert!(
            matches!(event, Event::Failed { kind: FailKind::Exec, errno, .. } if errno == want),
            "{argv0}: {event:?}"
        );
    }
    // 沒有 `/` 的 argv[0] 照要求帶來的 PATH 找。
    let (out, _) = s.run(request(3, &ws, &["echo", "found"]));
    assert_eq!(out, "found\n");
}

#[test]
fn signals_reach_the_whole_group_and_the_group_dies_with_the_leader() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    // leader 收到 SIGTERM 後還活 3 秒：背景成員要在這段時間內就死，才證明訊號送到了整個群組，而不是 leader 結束時順便收掉。
    let (_, stdout, _) = s.launch(request(
        1,
        &ws,
        &[
            "/bin/sh",
            "-c",
            "trap 'sleep 3' TERM; sleep 100 & echo $!; wait",
        ],
    ));
    let mut stdout = stdout.unwrap();
    let mut line = [0u8; 32];
    let n = stdout.read(&mut line).unwrap();
    let background: i32 = String::from_utf8_lossy(&line[..n]).trim().parse().unwrap();
    // 等背景成員 exec 成 sleep 再送：dash fork 出來、還沒清掉 trap 的那一小段，SIGTERM 會被 trap 接走、清 trap 時丟掉。
    let deadline = Instant::now() + Duration::from_secs(5);
    while std::fs::read_to_string(format!("/proc/{background}/comm"))
        .map_or(true, |c| c.trim() != "sleep")
    {
        assert!(Instant::now() < deadline, "背景成員沒有 exec 成 sleep");
        std::thread::sleep(Duration::from_millis(5));
    }
    s.send(&Request::Signal {
        id: 1,
        signo: libc::SIGTERM,
    });
    assert!(dies_soon(&background.to_string()), "背景成員還在");
    assert!(matches!(s.event_for(1), Event::Exited { id: 1, .. }));

    // leader 自己先結束：留在背景的成員一起收掉，stdout 也因此關上（沒收掉的話 sleep 抓著 stdout，讀到期限就紅）。
    let (_, stdout, _) = s.launch(request(2, &ws, &["/bin/sh", "-c", "sleep 100 & echo $!"]));
    let mut stdout = stdout.unwrap();
    stdout
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut out = String::new();
    stdout.read_to_string(&mut out).expect("stdout 沒有關上");
    assert_eq!(
        s.event_for(2),
        Event::Exited {
            id: 2,
            code: 0,
            signal: 0
        }
    );
    assert!(dies_soon(out.trim()), "背景成員還在");
}

#[test]
fn protocol_errors_get_a_failed_event() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let (_, _, event) = s.launch(Spawn {
        argv: vec![],
        ..request(1, &ws, &[])
    });
    assert!(
        matches!(
            event,
            Event::Failed {
                id: 1,
                kind: FailKind::Protocol,
                ..
            }
        ),
        "{event:?}"
    );
    let (_, _, event) = s.launch(Spawn {
        argv: vec![b"a\0b".to_vec()],
        ..request(2, &ws, &[])
    });
    assert!(
        matches!(
            event,
            Event::Failed {
                id: 2,
                kind: FailKind::Protocol,
                ..
            }
        ),
        "{event:?}"
    );
    let (_, _, event) = s.launch(Spawn {
        argv: vec![vec![]],
        ..request(4, &ws, &[])
    });
    assert!(
        matches!(
            event,
            Event::Failed {
                id: 4,
                kind: FailKind::Protocol,
                ..
            }
        ),
        "{event:?}"
    );
    // 同一個 id 還在跑時再要一次。
    let (_, _, started) = s.launch(request(3, &ws, &["sleep", "100"]));
    assert!(matches!(started, Event::Started { .. }));
    let (_, _, event) = s.launch(request(3, &ws, &["/bin/true"]));
    assert!(
        matches!(
            event,
            Event::Failed {
                id: 3,
                kind: FailKind::Protocol,
                ..
            }
        ),
        "{event:?}"
    );
}

#[test]
fn connections_from_another_process_are_rejected_and_the_request_times_out() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    s.send(&Request::Spawn(request(1, &ws, &["/bin/true"])));
    // 別的行程替 id 1 接 stdout：spawner 核 SO_PEERCRED 的 pid 不是自己的父行程，直接關掉。
    let mut intruder = Command::new(probe())
        .args(["connect", s.socket.to_str().unwrap(), "1", "1"])
        .spawn()
        .unwrap();
    let started = Instant::now();
    let event = s.event_for(1);
    intruder.kill().ok();
    intruder.wait().ok();
    assert!(
        matches!(
            event,
            Event::Failed {
                id: 1,
                kind: FailKind::Protocol,
                ..
            }
        ),
        "{event:?}"
    );
    assert!(
        started.elapsed() >= Duration::from_secs(4),
        "應該是等到期限才失敗"
    );
}

#[test]
fn many_concurrent_spawns_all_finish() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let mut outs = Vec::new();
    for id in 0..32 {
        let (_, stdout, started) = s.launch(request(id, &ws, &["echo", &id.to_string()]));
        assert!(matches!(started, Event::Started { .. }), "{started:?}");
        outs.push((id, stdout.unwrap()));
    }
    for (id, mut stdout) in outs {
        let mut out = String::new();
        stdout.read_to_string(&mut out).unwrap();
        assert_eq!(out, format!("{id}\n"));
        assert_eq!(
            s.event_for(id),
            Event::Exited {
                id,
                code: 0,
                signal: 0
            }
        );
    }
    // fork 之後子行程會配置記憶體，只有單執行緒才安全：跑過一輪之後 spawner 還是只有一條執行緒。
    let status = std::fs::read_to_string(format!("/proc/{}/status", s.child.id())).unwrap();
    assert!(status.lines().any(|l| l == "Threads:\t1"), "{status}");
}

#[test]
fn partial_landlock_still_runs_and_says_so() {
    let (mut s, first) = start_with(&[("NEXUS_SPAWNER_TEST_ABI_CAP", "3")], None);
    if !matches!(first, Event::Ready { .. }) {
        assert_ne!(
            std::env::var("NEXUS_REQUIRE_LANDLOCK").as_deref(),
            Ok("1"),
            "{first:?}"
        );
        return;
    }
    assert!(
        matches!(
            first,
            Event::Ready {
                landlock_abi: 3,
                ..
            }
        ),
        "{first:?}"
    );
    let ws = temp_dir("ws");
    let (_, stdout, started) = s.launch(request(1, &ws, &["echo", "hi"]));
    assert!(
        matches!(started, Event::Started { partial: true, .. }),
        "{started:?}"
    );
    let mut out = String::new();
    stdout.unwrap().read_to_string(&mut out).unwrap();
    assert_eq!(out, "hi\n");
    // 全權模式不上 Landlock，談不上部分生效。
    let (_, _, started) = s.launch(full_access(2, &ws, &["echo", "hi"]));
    assert!(
        matches!(
            started,
            Event::Started {
                id: 2,
                partial: false,
                ..
            }
        ),
        "{started:?}"
    );
}

/// 測試設施的外層過濾器：`nr` 這條 syscall（第一個參數等於 `arg0` 時）回 `err`，其餘放行。
fn outer_filter(nr: i64, arg0: Option<u32>, err: i32) -> Vec<libc::sock_filter> {
    let f = |code: u16, jt: u8, jf: u8, k: u32| libc::sock_filter { code, jt, jf, k };
    let ret = 0x0005_0000 | err as u32;
    match arg0 {
        None => vec![
            f(0x20, 0, 0, 0),
            f(0x15, 0, 1, nr as u32),
            f(0x06, 0, 0, ret),
            f(0x06, 0, 0, 0x7fff_0000),
        ],
        Some(v) => vec![
            f(0x20, 0, 0, 0),
            f(0x15, 0, 3, nr as u32),
            f(0x20, 0, 0, 16),
            f(0x15, 0, 1, v),
            f(0x06, 0, 0, ret),
            f(0x06, 0, 0, 0x7fff_0000),
        ],
    }
}

/// 全權模式的要求：不帶讀根、寫根，工作目錄是 `ws`。
fn full_access(id: u32, ws: &Path, argv: &[&str]) -> Spawn {
    Spawn {
        mode: Mode::FullAccess,
        readable: Vec::new(),
        writable: Vec::new(),
        ..request(id, ws, argv)
    }
}

/// 全權模式不上 Landlock：工作區外寫得進、讀得到；seccomp 照樣擋網路與 namespace。
fn assert_full_access_skips_landlock_but_not_seccomp(s: &mut Spawner) {
    let ws = temp_dir("ws");
    let outside = temp_dir("outside");
    std::fs::write(outside.join("token"), "secret").unwrap();
    let p = probe();
    let p = p.to_str().unwrap();
    let target = outside.join("w");
    let (_, stdout, started) =
        s.launch(full_access(1, &ws, &[p, "write", target.to_str().unwrap()]));
    assert!(
        matches!(
            started,
            Event::Started {
                id: 1,
                partial: false,
                ..
            }
        ),
        "{started:?}"
    );
    let mut out = String::new();
    stdout.unwrap().read_to_string(&mut out).unwrap();
    assert_eq!(out.trim(), "ok");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "x");
    let (out, _) = s.run(full_access(
        2,
        &ws,
        &[p, "read", outside.join("token").to_str().unwrap()],
    ));
    assert_eq!(out.trim(), "ok");
    for (id, what) in [(3, "tcp"), (4, "udp")] {
        let (out, _) = s.run(full_access(id, &ws, &[p, what]));
        assert_eq!(out.trim(), errno_line(libc::EACCES), "{what}");
    }
    let (out, _) = s.run(full_access(5, &ws, &[p, "unshare"]));
    assert_eq!(out.trim(), errno_line(libc::EPERM));
}

#[test]
fn full_access_skips_landlock_but_keeps_seccomp() {
    let mut s = spawner!();
    assert_full_access_skips_landlock_but_not_seccomp(&mut s);
}

#[test]
fn without_landlock_only_full_access_starts() {
    let (mut s, first) = start_with(
        &[],
        Some(outer_filter(
            libc::SYS_landlock_create_ruleset,
            None,
            libc::ENOSYS,
        )),
    );
    assert!(
        matches!(
            first,
            Event::Ready {
                landlock_abi: 0,
                ..
            }
        ),
        "{first:?}"
    );
    let ws = temp_dir("ws");
    for (id, mode) in [(10, Mode::ReadOnly), (11, Mode::WorkspaceWrite)] {
        let (_, _, event) = s.launch(Spawn {
            mode,
            ..request(id, &ws, &["/bin/true"])
        });
        assert!(
            matches!(
                event,
                Event::Failed {
                    kind: FailKind::SandboxUnavailable,
                    errno: libc::ENOSYS,
                    ..
                }
            ),
            "{mode:?}: {event:?}"
        );
    }
    assert_full_access_skips_landlock_but_not_seccomp(&mut s);
}

/// 訊號只送得到同一個 Landlock domain 裡的行程（ABI 6 起）；ABI 壓到 5 就沒有這一層。
#[test]
fn abi_6_keeps_signals_inside_the_tool() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let (out, _) = s.run(request(
        1,
        &ws,
        &["/bin/sh", "-c", "sleep 1 & kill -0 $! && echo ok"],
    ));
    assert_eq!(out.trim(), "ok", "同一個 domain 裡的後代要送得到");
    let abi = s.landlock_abi;
    if abi < 6 {
        assert_ne!(
            std::env::var("NEXUS_REQUIRE_LANDLOCK").as_deref(),
            Ok("1"),
            "Landlock ABI 是 {abi}，要 6"
        );
        eprintln!("跳過：這個核心的 Landlock ABI 是 {abi}，沒有訊號 scope");
        return;
    }
    let spawner_pid = s.child.id().to_string();
    let me = std::process::id().to_string();
    for (id, target) in [(2, &spawner_pid), (3, &me)] {
        assert_eq!(
            probe_line(&mut s, id, &ws, &["kill", target]),
            errno_line(libc::EPERM),
            "{target}"
        );
    }
    let (mut capped, first) = start_with(&[("NEXUS_SPAWNER_TEST_ABI_CAP", "5")], None);
    assert!(
        matches!(
            first,
            Event::Ready {
                landlock_abi: 5,
                ..
            }
        ),
        "{first:?}"
    );
    assert_eq!(probe_line(&mut capped, 4, &ws, &["kill", &me]), "ok");
}

/// 開著的 fd。
fn open_fds(pid: u32) -> Vec<i32> {
    std::fs::read_dir(format!("/proc/{pid}/fd"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_str().unwrap().parse().unwrap())
        .collect()
}

#[test]
fn running_out_of_fds_for_dev_null_fails_with_resource_and_leaks_nothing() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    let pid = s.child.id();
    let before = open_fds(pid);
    // 新開的 fd 取最小的空號，所以上限設在第二個空號之上：只開得了兩個，三個 /dev/null 開到第三個失敗。
    // 開著的 fd 中間可能有空號（CI 的 runner 上就有），不能用「最大的 fd 之上留兩格」。硬上限不動：降了之後一般使用者調不回來。
    let second_free = (0..).filter(|fd| !before.contains(fd)).nth(1).unwrap();
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `pid` 是自己起的 spawner，還沒收屍；`limit` 是這個 frame 上的 `rlimit`，不用的那個指標給空的。
    unsafe {
        assert_eq!(
            libc::prlimit(
                pid as libc::pid_t,
                libc::RLIMIT_NOFILE,
                std::ptr::null(),
                &mut limit
            ),
            0
        );
        limit.rlim_cur = (second_free + 1) as libc::rlim_t;
        assert_eq!(
            libc::prlimit(
                pid as libc::pid_t,
                libc::RLIMIT_NOFILE,
                &limit,
                std::ptr::null_mut()
            ),
            0
        );
    }
    let (_, _, event) = s.launch(Spawn {
        pipes: 0,
        ..request(1, &ws, &["/bin/true"])
    });
    assert!(
        matches!(&event, Event::Failed { id: 1, kind: FailKind::Resource, errno: libc::EMFILE, detail } if detail == b"open /dev/null"),
        "{event:?}"
    );
    assert_eq!(open_fds(pid).len(), before.len());
}

#[test]
fn kernel_without_pidfd_open_means_unavailable_at_startup() {
    let filter = outer_filter(libc::SYS_pidfd_open, None, libc::ENOSYS);
    let (mut s, first) = start_with(&[], Some(filter));
    assert!(
        matches!(&first, Event::Unavailable { errno: libc::ENOSYS, detail } if detail.starts_with(b"pidfd_open")),
        "{first:?}"
    );
    assert_eq!(s.child.wait().unwrap().code(), Some(125));
}

#[test]
fn pidfd_open_failing_for_other_reasons_is_not_unavailable_at_startup() {
    let filter = outer_filter(libc::SYS_pidfd_open, None, libc::EMFILE);
    let (_s, first) = start_with(&[], Some(filter));
    assert!(matches!(first, Event::Ready { .. }), "{first:?}");
}

#[test]
fn seccomp_that_cannot_be_installed_means_unavailable() {
    let filter = outer_filter(
        libc::SYS_prctl,
        Some(libc::PR_SET_SECCOMP as u32),
        libc::EINVAL,
    );
    let (mut s, first) = start_with(&[], Some(filter));
    if matches!(&first, Event::Unavailable { detail, .. } if detail.starts_with("Landlock".as_bytes()))
    {
        assert_ne!(std::env::var("NEXUS_REQUIRE_LANDLOCK").as_deref(), Ok("1"));
        return;
    }
    assert!(
        matches!(&first, Event::Unavailable { errno: libc::EINVAL, detail } if detail.starts_with(b"seccomp")),
        "{first:?}"
    );
    assert_eq!(s.child.wait().unwrap().code(), Some(125));
}

#[test]
fn closing_stdin_or_sigterm_kills_every_running_tool() {
    for how in ["eof", "sigterm"] {
        let mut s = spawner!();
        let ws = temp_dir("ws");
        // 看背景成員：leader 有 PDEATHSIG，spawner 一死它就跟著死；背景成員只有群組 SIGKILL 收得掉。
        let (_, stdout, _) = s.launch(request(
            1,
            &ws,
            &["/bin/sh", "-c", "sleep 100 & echo $!; wait"],
        ));
        let mut line = [0u8; 32];
        let n = stdout.unwrap().read(&mut line).unwrap();
        let pid = String::from_utf8_lossy(&line[..n]).trim().to_string();
        if how == "eof" {
            drop(s.stdin);
        } else {
            // SAFETY: `kill` 只收整數。`s.child` 是自己起的 spawner，還沒收屍，pid 不會被重用。
            unsafe { libc::kill(s.child.id() as i32, libc::SIGTERM) };
            // 還在跑的工具照樣收到結局。
            assert_eq!(
                s.event_for(1),
                Event::Exited {
                    id: 1,
                    code: -1,
                    signal: libc::SIGKILL
                }
            );
        }
        assert_eq!(
            exits_within(&mut s.child, Duration::from_secs(5)),
            Some(0),
            "{how}"
        );
        assert!(dies_soon(&pid), "{how}：工具還在");
    }
}

#[test]
fn a_signal_sent_before_start_arrives_after_start() {
    // 子行程在 setsid 之前先睡 0.3 秒：這時對群組送訊號一定打不到（ESRCH），要等 Started 才送。
    let (mut s, first) = start_with(&[("NEXUS_SPAWNER_TEST_CHILD_DELAY_US", "300000")], None);
    if !matches!(first, Event::Ready { .. }) {
        assert_ne!(
            std::env::var("NEXUS_REQUIRE_LANDLOCK").as_deref(),
            Ok("1"),
            "{first:?}"
        );
        return;
    }
    let ws = temp_dir("ws");
    // 要求與訊號同一次寫進去：spawner 處理訊號時，子行程還在 Launching。訊號弄丟的話，sleep 5 會自己正常結束。
    let spawn = Request::Spawn(Spawn {
        pipes: 0,
        ..request(1, &ws, &["sleep", "5"])
    });
    let signal = Request::Signal {
        id: 1,
        signo: libc::SIGTERM,
    };
    let bytes = [
        protocol::frame(&protocol::encode_request(&spawn)),
        protocol::frame(&protocol::encode_request(&signal)),
    ]
    .concat();
    s.stdin.write_all(&bytes).unwrap();
    assert!(matches!(s.event_for(1), Event::Started { id: 1, .. }));
    assert_eq!(
        s.event_for(1),
        Event::Exited {
            id: 1,
            code: -1,
            signal: libc::SIGTERM
        }
    );
}

/// 起一個「第一個子行程會在 `when`（early／late）panic」的 spawner；核心沒有 Landlock 時回 None（`NEXUS_REQUIRE_LANDLOCK=1` 時直接紅）。
fn start_panicking(when: &str) -> Option<Spawner> {
    let (s, first) = start_with(&[("NEXUS_SPAWNER_TEST_CHILD_PANIC", when)], None);
    ready_or_skip(s, first)
}

/// 子行程 panic 要報成 `Failed`（`Resource`、說明含 `panic`），不是 `Started` 加 `Exited`。
fn assert_failed_with_panic(event: &Event) {
    match event {
        Event::Failed {
            id: 1,
            kind: FailKind::Resource,
            detail,
            ..
        } => assert!(
            String::from_utf8_lossy(detail).contains("panic"),
            "說明沒有 panic：{event:?}"
        ),
        other => panic!("子行程 panic 沒有被報成 Failed：{other:?}"),
    }
}

/// panic 之後同一個 spawner 還能正常起工具；第一個要求（id 1）之後沒有再冒出 `Started`、`Exited`。
fn assert_spawner_still_works_and_id_1_stays_failed(s: &mut Spawner) {
    let ws = temp_dir("ws");
    let (out, exit) = s.run(request(2, &ws, &["/bin/echo", "ok"]));
    assert_eq!(out.trim(), "ok");
    assert!(
        matches!(exit, Event::Exited { id: 2, code: 0, .. }),
        "{exit:?}"
    );
    assert!(
        s.events.iter().all(|e| event_id(e) != Some(1)),
        "id 1 還有後續事件：{:?}",
        s.events
    );
}

fn a_child_panicking_at_is_a_failed_start(when: &str) {
    let Some(mut s) = start_panicking(when) else {
        return;
    };
    let ws = temp_dir("ws");
    let (_, _, event) = s.launch(request(1, &ws, &["/bin/true"]));
    assert_failed_with_panic(&event);
    assert_spawner_still_works_and_id_1_stays_failed(&mut s);
}

#[test]
fn a_child_panicking_before_setsid_is_a_failed_start() {
    a_child_panicking_at_is_a_failed_start("early");
}

#[test]
fn a_child_panicking_after_the_status_fd_moved_is_a_failed_start() {
    a_child_panicking_at_is_a_failed_start("late");
}

#[test]
fn a_child_panic_message_does_not_reach_the_tools_stderr() {
    let Some(mut s) = start_panicking("late") else {
        return;
    };
    let ws = temp_dir("ws");
    s.send(&Request::Spawn(Spawn {
        pipes: 0b100,
        ..request(1, &ws, &["/bin/true"])
    }));
    let mut stderr = s.connect(1, 2);
    let event = s.event_for(1);
    assert_failed_with_panic(&event);
    let mut text = String::new();
    stderr.read_to_string(&mut text).unwrap();
    assert_eq!(text, "", "panic 訊息印進了工具的 stderr");
}

/// 沒有 `test-hooks` 的建置（出貨的那種）不讀 `NEXUS_SPAWNER_TEST_CHILD_PANIC`。CI 只用 `--features test-hooks` 跑測試，
/// 這支只在不帶那個 feature 時編進來：本機 `cargo test --test spawner the_child_panic_switch_is_inert` 才會跑到。
#[cfg(not(feature = "test-hooks"))]
#[test]
fn the_child_panic_switch_is_inert_without_test_hooks() {
    let Some(mut s) = start_panicking("late") else {
        return;
    };
    let ws = temp_dir("ws");
    let (out, exit) = s.run(request(1, &ws, &["/bin/echo", "ok"]));
    assert_eq!(out.trim(), "ok");
    assert!(
        matches!(exit, Event::Exited { id: 1, code: 0, .. }),
        "{exit:?}"
    );
}

/// 等 spawner 自己結束，最多 `limit`；回結束碼。
fn exits_within(child: &mut Child, limit: Duration) -> Option<i32> {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait().unwrap() {
            return Some(status.code().unwrap_or(-1));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    child.kill().ok();
    None
}

#[test]
fn an_undecodable_frame_ends_the_spawner_and_its_tools() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    // 看背景成員：leader 有 PDEATHSIG，spawner 只要結束它就會死，分不出有沒有收尾。
    let (_, stdout, _) = s.launch(request(
        1,
        &ws,
        &["/bin/sh", "-c", "sleep 100 & echo $!; wait"],
    ));
    let mut line = [0u8; 32];
    let n = stdout.unwrap().read(&mut line).unwrap();
    let pid = String::from_utf8_lossy(&line[..n]).trim().to_string();
    s.stdin.write_all(&protocol::frame(b"Z")).unwrap();
    assert_eq!(exits_within(&mut s.child, Duration::from_secs(5)), Some(0));
    assert!(dies_soon(&pid), "工具還在");
}

fn send_true(stdin: &mut ChildStdin, id: u32, ws: &Path) {
    let spawn = Request::Spawn(Spawn {
        pipes: 0,
        ..request(id, ws, &["/bin/true"])
    });
    let _ = stdin.write_all(&protocol::frame(&protocol::encode_request(&spawn)));
}

/// 一直送是因為讀端可能還有副本：同一個測試行程裡別的執行緒 fork 之後、exec 之前，子行程握著它，那段期間事件照樣寫得出去。
fn spawns_until_it_exits(
    child: &mut Child,
    stdin: &mut ChildStdin,
    ws: &Path,
    first_id: u32,
    limit: Duration,
) -> Option<i32> {
    let deadline = Instant::now() + limit;
    let mut id = first_id;
    while Instant::now() < deadline {
        send_true(stdin, id, ws);
        id += 1;
        let step = Instant::now() + Duration::from_millis(100);
        while Instant::now() < step {
            if let Some(status) = child.try_wait().unwrap() {
                return Some(status.code().unwrap_or(-1));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    child.kill().ok();
    None
}

#[test]
fn losing_the_event_channel_ends_the_spawner() {
    let Spawner {
        mut child,
        mut stdin,
        stdout,
        ..
    } = spawner!();
    drop(stdout);
    let ws = temp_dir("ws");
    assert_eq!(
        spawns_until_it_exits(&mut child, &mut stdin, &ws, 1, Duration::from_secs(5)),
        Some(0)
    );
}

#[test]
fn a_reader_that_outlives_the_first_events_still_ends_the_spawner() {
    let Spawner {
        mut child,
        mut stdin,
        stdout,
        ..
    } = spawner!();
    let ws = temp_dir("ws");
    let start = Instant::now();
    let closer = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        drop(stdout);
    });
    let code = spawns_until_it_exits(&mut child, &mut stdin, &ws, 1, Duration::from_secs(5));
    closer.join().unwrap();
    assert_eq!(code, Some(0));
    assert!(
        start.elapsed() >= Duration::from_millis(300),
        "讀端還在時 spawner 就結束了"
    );
}

#[test]
fn a_signal_sent_while_waiting_for_stdio_arrives_after_start() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    // stdout 還沒接上，spawner 還沒 fork；訊號弄丟的話，sleep 5 會自己正常結束。
    s.send(&Request::Spawn(request(1, &ws, &["sleep", "5"])));
    s.send(&Request::Signal {
        id: 1,
        signo: libc::SIGTERM,
    });
    let _stdout = s.connect(1, 1);
    assert!(matches!(s.event_for(1), Event::Started { id: 1, .. }));
    assert_eq!(
        s.event_for(1),
        Event::Exited {
            id: 1,
            code: -1,
            signal: libc::SIGTERM
        }
    );
}

#[test]
fn a_request_still_waiting_for_stdio_fails_when_the_spawner_stops() {
    let mut s = spawner!();
    let ws = temp_dir("ws");
    s.send(&Request::Spawn(request(1, &ws, &["/bin/true"])));
    // 等這筆要求進了 spawner 再叫它結束：先跑完一筆不接 stdio 的，控制通道是依序處理的。
    s.send(&Request::Spawn(Spawn {
        pipes: 0,
        ..request(2, &ws, &["/bin/true"])
    }));
    assert!(matches!(s.event_for(2), Event::Started { id: 2, .. }));
    assert!(matches!(
        s.event_for(2),
        Event::Exited { id: 2, code: 0, .. }
    ));
    // SAFETY: `kill` 只收整數。`s.child` 是自己起的 spawner，還沒收屍，pid 不會被重用。
    unsafe { libc::kill(s.child.id() as i32, libc::SIGTERM) };
    assert!(matches!(
        s.event_for(1),
        Event::Failed {
            id: 1,
            kind: FailKind::Resource,
            ..
        }
    ));
    assert_eq!(exits_within(&mut s.child, Duration::from_secs(5)), Some(0));
}

/// 單次模式起探針。結果是印出來的那一行與結束碼。
fn exec_probe(envs: &[(&str, &str)], ws: &Path, args: &[&str]) -> (String, Option<i32>) {
    let mut cmd = exec_cmd();
    cmd.arg("--write").arg(ws).arg("--").arg(probe()).args(args);
    cmd.envs(envs.iter().copied())
        .current_dir(ws)
        .stderr(Stdio::null());
    let out = cmd.output().unwrap();
    (
        String::from_utf8_lossy(&out.stdout).trim().to_string(),
        out.status.code(),
    )
}

fn exec_cmd() -> Command {
    let mut cmd = Command::new(SPAWNER);
    cmd.arg("--exec");
    for root in exec_readable() {
        cmd.arg("--read").arg(String::from_utf8(root).unwrap());
    }
    cmd
}

/// 單次模式只收 realpath：`/bin`、`/lib` 在多數發行版是連結。
fn exec_readable() -> Vec<Vec<u8>> {
    let mut roots: Vec<Vec<u8>> = readable()
        .iter()
        .map(|root| {
            let path = Path::new(std::str::from_utf8(root).unwrap());
            std::fs::canonicalize(path)
                .unwrap()
                .to_str()
                .unwrap()
                .as_bytes()
                .to_vec()
        })
        .collect();
    roots.sort();
    roots.dedup();
    roots
}

#[test]
fn exec_mode_enforces_the_same_rules_as_the_daemon() {
    let Some(mut s) = start() else { return };
    let ws = temp_dir("ws");
    let outside = temp_dir("outside");
    let token = outside.join("token");
    std::fs::write(&token, "secret").unwrap();
    let (inside, out) = (ws.join("f"), token.to_str().unwrap());
    let inside = inside.to_str().unwrap();
    std::fs::write(inside, "x").unwrap();
    let cases: Vec<Vec<&str>> = vec![
        vec!["tcp"],
        vec!["udp"],
        vec!["unix"],
        vec!["socketpair"],
        vec!["vsock"],
        vec!["uring"],
        vec!["unshare"],
        vec!["setns"],
        vec!["clone-newuser"],
        vec!["clone3"],
        vec!["read", out],
        vec!["write", out],
        vec!["read", inside],
        vec!["write", inside],
    ];
    for (i, case) in cases.iter().enumerate() {
        let daemon = probe_line(&mut s, 100 + i as u32, &ws, case);
        let (once, code) = exec_probe(&[], &ws, case);
        assert_eq!(once, daemon, "{case:?}");
        assert_eq!(code, Some(0), "{case:?}");
    }
    assert!(probe_line(&mut s, 99, &ws, &["read", out]).starts_with("errno="));
}

#[test]
fn exec_mode_refuses_to_run_without_landlock() {
    let ws = temp_dir("ws");
    let (out, code) = exec_probe(&[("NEXUS_SPAWNER_TEST_ABI_CAP", "0")], &ws, &["tcp"]);
    assert_eq!((out.as_str(), code), ("", Some(125)));
}

#[test]
fn exec_mode_refuses_to_run_without_seccomp() {
    let ws = temp_dir("ws");
    let filter = outer_filter(
        libc::SYS_prctl,
        Some(libc::PR_SET_SECCOMP as u32),
        libc::EINVAL,
    );
    let mut cmd = Command::new(SPAWNER);
    cmd.args(["--exec", "--"])
        .arg(probe())
        .arg("tcp")
        .current_dir(&ws)
        .stderr(Stdio::null());
    // SAFETY: 閉包在 fork 之後只做兩個 `prctl`；`filter` 在 fork 之前就配置好、由閉包持有，`fprog` 的指標與長度都出自它，核心在 `prctl` 裡就複製走。
    unsafe {
        cmd.pre_exec(move || {
            let fprog = libc::sock_fprog {
                len: filter.len() as u16,
                filter: filter.as_ptr() as *mut _,
            };
            libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
            libc::prctl(
                libc::PR_SET_SECCOMP,
                libc::SECCOMP_MODE_FILTER,
                &fprog as *const _,
            );
            Ok(())
        });
    }
    let out = cmd.output().unwrap();
    assert_eq!((out.stdout.len(), out.status.code()), (0, Some(125)));
}

#[test]
fn exec_mode_refuses_a_root_it_cannot_open_and_bad_usage() {
    let ws = temp_dir("ws");
    let run = |args: &[&str]| {
        let out = Command::new(SPAWNER)
            .args(args)
            .current_dir(&ws)
            .stderr(Stdio::null())
            .output()
            .unwrap();
        (out.stdout.len(), out.status.code())
    };
    let p = probe();
    let p = p.to_str().unwrap();
    assert_eq!(
        run(&["--exec", "--read", "/no/such/root", "--", p, "tcp"]),
        (0, Some(125))
    );
    assert_eq!(run(&["--exec", "--bogus", "--", p]), (0, Some(125)));
    assert_eq!(run(&["--exec", p]), (0, Some(125)));
    assert_eq!(run(&["--exec", "--"]), (0, Some(125)));
}

#[test]
fn exec_mode_replaces_itself_and_keeps_stdio() {
    let mut cmd = exec_cmd();
    let mut child = cmd
        .args(["--", "/bin/cat"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"hello").unwrap();
    let out = child.wait_with_output().unwrap();
    assert_eq!(
        (out.stdout.as_slice(), out.status.code()),
        (b"hello".as_slice(), Some(0))
    );
}

#[test]
fn exec_mode_refuses_a_root_that_is_not_a_realpath() {
    let ws = temp_dir("ws");
    let link = ws.join("link");
    std::os::unix::fs::symlink(temp_dir("outside"), &link).unwrap();
    let out = Command::new(SPAWNER)
        .args(["--exec", "--read"])
        .arg(&link)
        .arg("--")
        .arg(probe())
        .arg("tcp")
        .stderr(Stdio::null())
        .output()
        .unwrap();
    assert_eq!((out.stdout.len(), out.status.code()), (0, Some(125)));
}

#[test]
fn exec_mode_detaches_like_a_daemon_child() {
    let ws = temp_dir("ws");
    let (line, code) = exec_probe(&[], &ws, &["pdeathsig"]);
    assert_eq!((line.as_str(), code), ("sig=9", Some(0)));
    let mut cmd = exec_cmd();
    cmd.args([
        "--",
        "/bin/sh",
        "-c",
        "cat /proc/self/stat; grep SigIgn /proc/$$/status; ls /proc/$$/fd",
    ]);
    // SAFETY: 閉包在 fork 之後只呼叫 `dup2`，只收整數，不配置記憶體。fd 9 沒有 CLOEXEC，exec 之後還在，驗得出 close_range。
    unsafe {
        cmd.pre_exec(|| {
            libc::dup2(2, 9);
            Ok(())
        });
    }
    let out = cmd.output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    let mut fields = text.lines().next().unwrap().split(' ');
    let session = fields.nth(5).unwrap();
    // SAFETY: `getsid` 只收整數，只查詢；0 是自己。
    assert_ne!(session, unsafe { libc::getsid(0) }.to_string());
    let ignored = text
        .lines()
        .find_map(|line| line.strip_prefix("SigIgn:\t"))
        .unwrap();
    let sigpipe = 1u64 << (libc::SIGPIPE - 1);
    assert_eq!(
        u64::from_str_radix(ignored, 16).unwrap() & sigpipe,
        0,
        "{text}"
    );
    assert!(!text.lines().any(|line| line == "9"), "{text}");
}

/// `/proc/self/stat` 那一行的 session 欄（`)` 之後第 4 個欄位）。
fn stat_session(text: &str) -> libc::pid_t {
    text.lines()
        .next()
        .unwrap()
        .rsplit_once(')')
        .unwrap()
        .1
        .split_whitespace()
        .nth(3)
        .unwrap()
        .parse()
        .unwrap()
}

/// 讓 `--exec` 的 spawner 是組長、但不是 session 長，而且 session 是外層的（宿主起 MCP server 的樣子）：
/// 外層 `pgexec` 自成 session（`controlling` 時再接上一個 pty 當控制終端），先 `setpgid` 成組長再 exec spawner。
/// 回 (外層 `pgexec` 的 pid（它是 session 長，spawner 是它 fork 出來的子行程）、spawner 的結束碼、spawner 裡 exec 出來的 `cat /proc/self/stat` 輸出、stderr)。
fn exec_as_group_leader(controlling: bool) -> (libc::pid_t, Option<i32>, String, String) {
    let pgexec = Path::new(SPAWNER).parent().unwrap().join("examples/pgexec");
    let mut cmd = Command::new(pgexec);
    cmd.args([SPAWNER, "--exec"]);
    for root in exec_readable() {
        cmd.arg("--read").arg(String::from_utf8(root).unwrap());
    }
    cmd.args(["--", "/bin/sh", "-c", "cat /proc/self/stat"]);
    let slave = controlling.then(|| {
        // SAFETY: `master` 與 `slave` 開成功才往下用；`ptsname_r` 的指標與長度出自同一個 `name`，成功時以 NUL 結尾，`open` 才讀它。
        unsafe {
            let master = libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY);
            assert!(master >= 0 && libc::grantpt(master) == 0 && libc::unlockpt(master) == 0);
            let mut name = [0 as libc::c_char; 128];
            assert_eq!(libc::ptsname_r(master, name.as_mut_ptr(), name.len()), 0);
            let slave = libc::open(name.as_ptr(), libc::O_RDWR | libc::O_NOCTTY);
            assert!(slave >= 0);
            (master, slave)
        }
    });
    let slave_fd = slave.map(|(_, slave)| slave);
    // SAFETY: 閉包在 fork 之後只呼叫 `setsid`、`dup2`、`ioctl`，只收整數，不配置記憶體；`slave_fd` 由外層握著，spawn 時還開著。
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if let Some(fd) = slave_fd {
                libc::dup2(fd, 0);
                if libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let outer = child.id() as libc::pid_t;
    let out = child.wait_with_output().unwrap();
    if let Some((master, slave)) = slave {
        // SAFETY: `close` 只收整數。兩個 fd 都是上面開的，沒有別人持有，關了就不再用。
        unsafe {
            libc::close(slave);
            libc::close(master);
        }
    }
    (
        outer,
        out.status.code(),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

/// 呼叫端把它放成組長、沒有控制終端：`--exec` 起得來，留在呼叫端的 session 裡（不自己開新的）。
#[test]
fn p1_exec_stays_in_the_callers_session_when_it_is_only_a_group_leader() {
    let (outer, code, stdout, stderr) = exec_as_group_leader(false);
    assert_eq!(code, Some(0), "{stderr}");
    assert_eq!(stat_session(&stdout), outer, "{stdout}");
}

/// 同一種起法，但呼叫端的 session 有控制終端：拒絕（125），說明原因，沒有 exec。
#[test]
fn p2_exec_refuses_a_group_leader_whose_session_has_a_controlling_terminal() {
    let (_, code, stdout, stderr) = exec_as_group_leader(true);
    assert_eq!(code, Some(125), "{stdout}{stderr}");
    assert!(stdout.is_empty(), "{stdout}");
    assert!(stderr.contains("控制終端"), "{stderr}");
}

/// 呼叫端已經讓它當 session 長：放行，session 就是它自己。
#[test]
fn p3_exec_accepts_a_caller_that_already_made_it_session_leader() {
    let mut cmd = exec_cmd();
    cmd.args(["--", "/bin/sh", "-c", "cat /proc/self/stat"]);
    // SAFETY: 閉包在 fork 之後只呼叫 `setsid`，不配置記憶體。
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id() as libc::pid_t;
    let out = child.wait_with_output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(stat_session(&stdout), pid, "{stdout}");
}

#[test]
fn exec_mode_says_so_when_landlock_is_partial() {
    let ws = temp_dir("ws");
    let mut cmd = exec_cmd();
    cmd.env("NEXUS_SPAWNER_TEST_ABI_CAP", "3");
    let out = cmd
        .arg("--write")
        .arg(&ws)
        .arg("--")
        .arg(probe())
        .arg("tcp")
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&out.stderr).contains("部分強制"));
}

fn stderr_writes(cmd: &mut Command, limit: Duration) -> Result<Vec<String>, Vec<String>> {
    let (read, write) = UnixDatagram::pair().expect("socketpair");
    read.set_read_timeout(Some(Duration::from_millis(20)))
        .expect("read timeout");
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(OwnedFd::from(write)))
        .spawn()
        .expect("spawn");
    let deadline = Instant::now() + limit;
    let mut writes = Vec::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let exited = child.try_wait().expect("try_wait").is_some();
        match read.recv(&mut buffer) {
            Ok(n) => writes.push(String::from_utf8_lossy(&buffer[..n]).into_owned()),
            Err(_) if exited => return Ok(writes),
            Err(_) => {}
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(writes);
        }
    }
}

#[test]
fn the_stderr_reader_ends_a_hung_child_at_the_limit() {
    let started = Instant::now();
    let mut cmd = Command::new("sleep");
    cmd.arg("60");
    assert!(stderr_writes(&mut cmd, Duration::from_millis(300)).is_err());
    assert!(started.elapsed() < Duration::from_secs(20));
}

#[test]
fn every_exec_and_guard_message_is_one_write() {
    let ws = temp_dir("ws");
    let mut partial = exec_cmd();
    partial.env("NEXUS_SPAWNER_TEST_ABI_CAP", "3");
    partial
        .arg("--write")
        .arg(&ws)
        .args(["--", "/no/such/program"]);
    let mut bad_usage = Command::new(SPAWNER);
    bad_usage.args(["--exec", "--no-such-flag"]);
    let mut guard_usage = Command::new(SPAWNER);
    guard_usage.arg("--guard");
    let mut guard_exec = Command::new(SPAWNER);
    guard_exec.args(["--guard", "--", "/no/such/program"]);
    for (mut cmd, expected) in [
        (partial, vec!["部分強制", "exec："]),
        (bad_usage, vec![""]),
        (guard_usage, vec!["--guard 的用法"]),
        (guard_exec, vec!["exec："]),
    ] {
        let writes =
            stderr_writes(&mut cmd, Duration::from_secs(30)).expect("子行程沒在時限內結束");
        assert_eq!(writes.len(), expected.len(), "一行分幾次寫：{writes:?}");
        for (write, part) in writes.iter().zip(expected) {
            assert!(
                write.starts_with("nexus-sandbox-spawner: ")
                    && write.ends_with('\n')
                    && write.contains(part),
                "{writes:?}"
            );
        }
    }
}

#[test]
fn guard_mode_replaces_itself_and_keeps_stdio_path_and_session() {
    // `$$` 是 exec 之後的 pid：要等於 spawn 拿到的 pid，呼叫端的訊號才送得到。stat 第 6 欄是 session。
    let mut child = Command::new(SPAWNER)
        .args([
            "--guard",
            "--",
            "sh",
            "-c",
            "echo $$; cut -d' ' -f6 /proc/self/stat; grep SigIgn /proc/$$/status; cat",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id().to_string();
    child.stdin.take().unwrap().write_all(b"hello").unwrap();
    let out = child.wait_with_output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(
        (lines[0], out.status.code()),
        (pid.as_str(), Some(0)),
        "{text}"
    );
    // SAFETY: `getsid` 只收整數，只查詢；0 是自己。
    assert_eq!(lines[1], unsafe { libc::getsid(0) }.to_string(), "{text}");
    let ignored = lines[2].strip_prefix("SigIgn:\t").unwrap();
    assert_eq!(
        u64::from_str_radix(ignored, 16).unwrap() & (1u64 << (libc::SIGPIPE - 1)),
        0,
        "{text}"
    );
    assert_eq!(lines[3], "hello", "{text}");
}

#[test]
fn guard_mode_sets_pdeathsig() {
    let out = Command::new(SPAWNER)
        .args(["--guard", "--"])
        .arg(probe())
        .arg("pdeathsig")
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "sig=9");
}

#[test]
fn guard_mode_dies_with_a_killed_caller() {
    // sh 是呼叫端：它印出背景那支的 pid 就等著，測試 SIGKILL 它，背景那支不理 stdin，只能靠 PDEATHSIG 走。
    let script = format!("{SPAWNER} --guard -- sleep 30 >/dev/null 2>&1 & echo $!; wait");
    let mut caller = Command::new("sh")
        .args(["-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    std::io::BufRead::read_line(
        &mut std::io::BufReader::new(caller.stdout.take().unwrap()),
        &mut line,
    )
    .unwrap();
    let pid = line.trim().to_string();
    let comm = format!("/proc/{pid}/comm");
    let deadline = Instant::now() + Duration::from_secs(5);
    while std::fs::read_to_string(&comm).map_or(true, |name| name.trim() != "sleep") {
        assert!(Instant::now() < deadline, "guard 沒有 exec 成 sleep");
        std::thread::sleep(Duration::from_millis(10));
    }
    caller.kill().unwrap();
    caller.wait().unwrap();
    let gone = |stat: Option<String>| {
        stat.is_none_or(|text| {
            text.rsplit(") ")
                .next()
                .is_some_and(|tail| tail.starts_with('Z'))
        })
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    while !gone(std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()) {
        assert!(Instant::now() < deadline, "呼叫端死了，guard 的行程還在");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn guard_mode_reports_exec_failures_and_bad_usage() {
    let code = |args: &[&str]| {
        Command::new(SPAWNER)
            .args(args)
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .code()
    };
    assert_eq!(code(&["--guard", "--", "/no/such/program"]), Some(127));
    assert_eq!(code(&["--guard", "--", "/etc/hostname"]), Some(126));
    assert_eq!(code(&["--guard", "--"]), Some(125));
    assert_eq!(code(&["--guard", "true"]), Some(125));
}

fn flock_on(lock: Option<&std::fs::File>) -> std::process::Output {
    lock_mode("--flock", lock)
}

fn lock_mode(mode: &str, lock: Option<&std::fs::File>) -> std::process::Output {
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;
    let raw = lock.map(AsRawFd::as_raw_fd);
    let mut command = Command::new(SPAWNER);
    command.arg(mode).stdin(Stdio::null());
    // SAFETY: 閉包在 fork 之後只呼叫 async-signal-safe 的 `dup2`、`fcntl`、`close`，只收整數，不配置記憶體；`raw` 由 `lock` 握著，spawn 時還開著。
    unsafe {
        command.pre_exec(move || {
            let ok = match raw {
                // 把手剛好就是 3 時 dup2 什麼都不做，close-on-exec 還在。
                Some(3) => libc::fcntl(3, libc::F_SETFD, 0) == 0,
                Some(fd) => libc::dup2(fd, 3) == 3,
                None => {
                    libc::close(3) == 0
                        || std::io::Error::last_os_error().raw_os_error() == Some(libc::EBADF)
                }
            };
            if ok {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        });
    }
    command.output().unwrap()
}

struct ForkedCopy {
    pid: libc::pid_t,
    release: Option<std::io::PipeWriter>,
}

impl ForkedCopy {
    fn new() -> Self {
        use std::os::fd::AsRawFd;
        let (reader, writer) = std::io::pipe().unwrap();
        let (r, w) = (reader.as_raw_fd(), writer.as_raw_fd());
        // SAFETY: 測試行程有別的執行緒，所以子行程只走下面那個區塊，只呼叫 async-signal-safe 的函式，不配置記憶體，也不會離開它。
        let pid = unsafe { libc::fork() };
        assert!(pid >= 0, "fork: {}", std::io::Error::last_os_error());
        if pid == 0 {
            // SAFETY: 這裡是子行程，`r`、`w` 是它自己那一份副本；`read` 寫進本地的一個位元組，長度給 1；`_exit` 不跑解構，`reader`、`writer` 不會被再關一次。
            unsafe {
                libc::close(w);
                let mut byte = 0u8;
                libc::read(r, (&raw mut byte).cast(), 1);
                libc::_exit(0);
            }
        }
        ForkedCopy {
            pid,
            release: Some(writer),
        }
    }
}

impl Drop for ForkedCopy {
    fn drop(&mut self) {
        self.release.take();
        // SAFETY: `self.pid` 是自己 fork 的子行程，只在這裡收屍；狀態指標給空的表示不要。
        unsafe { libc::waitpid(self.pid, std::ptr::null_mut(), 0) };
    }
}

#[test]
fn flock_mode_leaves_the_lock_with_the_caller() {
    use std::os::fd::AsRawFd;
    let path = std::env::temp_dir().join(format!("spawner-flock-{}", std::process::id()));
    let held = std::fs::File::create(&path).unwrap();
    assert_eq!(flock_on(Some(&held)).status.code(), Some(0));

    // 拿鎖的行程結束了，鎖還在呼叫端的把手上。
    let other = std::fs::File::create(&path).unwrap();
    assert_eq!(flock_on(Some(&other)).status.code(), Some(10));

    // 別的測試執行緒 fork 出、還沒 exec 的子行程也會握著 held 的副本；這裡自己 fork 一個，只關自己的 fd 就放不掉鎖。
    let copy = ForkedCopy::new();
    // SAFETY: `flock` 只收整數；`held` 是活著的 `File`。
    assert_eq!(unsafe { libc::flock(held.as_raw_fd(), libc::LOCK_UN) }, 0);
    drop(held);
    assert_eq!(flock_on(Some(&other)).status.code(), Some(0));
    drop(copy);
    std::fs::remove_file(&path).unwrap();
}

#[test]
fn funlock_mode_releases_while_the_fd_stays_open() {
    let path = std::env::temp_dir().join(format!("spawner-funlock-{}", std::process::id()));
    let held = std::fs::File::create(&path).unwrap();
    let other = std::fs::File::create(&path).unwrap();
    assert_eq!(flock_on(Some(&held)).status.code(), Some(0));
    assert_eq!(flock_on(Some(&other)).status.code(), Some(10));
    assert_eq!(lock_mode("--funlock", Some(&held)).status.code(), Some(0));
    assert_eq!(flock_on(Some(&other)).status.code(), Some(0));
    std::fs::remove_file(&path).unwrap();
}

#[test]
fn funlock_mode_reports_errors_as_errno() {
    let out = lock_mode("--funlock", None);
    assert_eq!(out.status.code(), Some(11));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        libc::EBADF.to_string()
    );
}

#[test]
fn flock_mode_reports_other_errors_as_errno() {
    let out = flock_on(None);
    assert_eq!(out.status.code(), Some(11));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        libc::EBADF.to_string()
    );
}
