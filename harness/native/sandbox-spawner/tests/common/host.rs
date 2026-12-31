//! 測試站在監督行程的位置起真的 `nexus-host`：握手、送身分表、讀它的回報。

use nexus_sandbox_spawner::protocol::{frame, take_frame};
use nexus_sandbox_spawner::supervisor_protocol::{
    decode_host_report, encode_host_command, HostCommand, HostReport, Role, PROTOCOL_VERSION,
};
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

/// 宿主的執行檔，照 [`super::built`] 從 target 目錄找：這份 common 兩個 package 的測試都會編，不能用 `CARGO_BIN_EXE_*`。
pub fn host() -> PathBuf {
    super::built("nexus-host")
}

/// [`HostProc::grant`] 送的序號。
pub const GRANTED: u32 = 1;

fn stderr_path(socket: &Path) -> PathBuf {
    PathBuf::from(format!("{}.stderr", socket.display()))
}

pub fn example(name: &str) -> PathBuf {
    super::built("examples").join(name)
}

pub struct HostProc {
    pub child: Child,
    pub socket: PathBuf,
    stdin: Option<ChildStdin>,
    stdout: ChildStdout,
    inbox: Vec<u8>,
}

impl HostProc {
    /// 起宿主、還沒握手。
    pub fn spawn(socket: &Path) -> HostProc {
        HostProc::spawn_with(socket, Command::new(host()))
    }

    /// 同 [`HostProc::start`]，但宿主的開檔數軟硬上限都是 `limit`：它拉不高，連線到一定數量開檔數就會用完。
    pub fn start_with_open_file_limit(socket: &Path, limit: u64) -> HostProc {
        let mut command = Command::new(host());
        // SAFETY: 閉包在 fork 之後只呼叫 `setrlimit`，讀的是閉包自己堆疊上的 `rlimit`，不配置記憶體、不拿鎖。
        unsafe {
            command.pre_exec(move || {
                let rlimit = libc::rlimit {
                    rlim_cur: limit,
                    rlim_max: limit,
                };
                if libc::setrlimit(libc::RLIMIT_NOFILE, &rlimit) == 0 {
                    Ok(())
                } else {
                    Err(std::io::Error::last_os_error())
                }
            });
        }
        let mut host = HostProc::spawn_with(socket, command);
        host.handshake();
        host
    }

    /// 帶 `args` 起宿主、還沒握手，它的 stderr 接到 `stderr`。
    pub fn spawn_with_stderr(socket: &Path, args: &[&str], stderr: Stdio) -> HostProc {
        let mut command = Command::new(host());
        command.args(args).stderr(stderr);
        HostProc::spawn_with(socket, command)
    }

    /// 帶 `--plugins <plugins>` 起宿主、還沒握手；stderr 寫到 `<socket>.stderr`，用 [`HostProc::stderr`] 讀。
    pub fn spawn_with_plugins(socket: &Path, plugins: &Path) -> HostProc {
        let mut command = Command::new(host());
        command
            .arg("--plugins")
            .arg(plugins)
            .stderr(std::fs::File::create(stderr_path(socket)).unwrap());
        HostProc::spawn_with(socket, command)
    }

    /// 同 [`HostProc::start_with_plugins`]，另外多帶 `extra` 的參數。
    pub fn start_with_plugins_and(socket: &Path, plugins: &Path, extra: &[&str]) -> HostProc {
        let mut command = Command::new(host());
        command
            .arg("--plugins")
            .arg(plugins)
            .args(extra)
            .stderr(std::fs::File::create(stderr_path(socket)).unwrap());
        let mut host = HostProc::spawn_with(socket, command);
        host.handshake();
        host
    }

    /// 同 [`HostProc::start`]，但宿主讀不到任何連線的 pid（A⁰，`NEXUS_HOST_TEST_NO_PEER_PID`，只在 `test-hooks` 的建置裡認）：
    /// 開關是整個宿主行程的，它的每一條連線都是 A⁰。
    pub fn start_without_peer_pid(socket: &Path) -> HostProc {
        let mut command = Command::new(host());
        command.env("NEXUS_HOST_TEST_NO_PEER_PID", "1");
        let mut host = HostProc::spawn_with(socket, command);
        host.handshake();
        host
    }

    /// 同 [`HostProc::spawn_with_plugins`]，握手、等到 `ready`。
    pub fn start_with_plugins(socket: &Path, plugins: &Path) -> HostProc {
        let mut host = HostProc::spawn_with_plugins(socket, plugins);
        host.handshake();
        host
    }

    /// 同 [`HostProc::start_with_plugins`]，但宿主是在 SIGCHLD 被設成忽略的行程裡 exec 的：忽略會跟著 exec 傳下去。
    /// 不用 `sh` 的 `trap ''`：dash 一定自己接 SIGCHLD，設不成忽略。先用同樣的起法起一次 `cat`，確認真的傳得下去。
    pub fn start_with_plugins_ignoring_sigchld(socket: &Path, plugins: &Path) -> HostProc {
        let ignoring = || {
            let mut command = Command::new("env");
            command.arg("--ignore-signal=CHLD");
            command
        };
        let probe = ignoring()
            .args(["cat", "/proc/self/status"])
            .output()
            .unwrap();
        assert!(probe.status.success(), "{probe:?}");
        assert!(ignores_sigchld(&String::from_utf8(probe.stdout).unwrap()));
        let mut command = ignoring();
        command
            .arg(host())
            .arg("--plugins")
            .arg(plugins)
            .stderr(std::fs::File::create(stderr_path(socket)).unwrap());
        let mut host = HostProc::spawn_with(socket, command);
        host.handshake();
        host
    }

    /// 等宿主的 `hello`、回它監督行程的 `hello`，不等 `ready`。
    pub fn hello_only(&mut self) {
        assert_eq!(
            self.report(),
            Some(HostReport::Hello {
                version: PROTOCOL_VERSION
            })
        );
        self.command(&HostCommand::Hello {
            version: PROTOCOL_VERSION,
        });
    }

    /// [`HostProc::spawn_with_plugins`] 起的宿主到目前為止寫的 stderr。
    pub fn stderr(&self) -> String {
        std::fs::read_to_string(stderr_path(&self.socket)).unwrap_or_default()
    }

    fn spawn_with(socket: &Path, mut command: Command) -> HostProc {
        let mut child = command
            .arg("--socket")
            .arg(socket)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().unwrap();
        // SAFETY: `F_GETFL`、`F_SETFL` 只收整數；`fd` 由 `stdout` 持有，還開著。
        unsafe {
            let fd = stdout.as_raw_fd();
            libc::fcntl(
                fd,
                libc::F_SETFL,
                libc::fcntl(fd, libc::F_GETFL) | libc::O_NONBLOCK,
            );
        }
        HostProc {
            child,
            socket: socket.to_path_buf(),
            stdin,
            stdout,
            inbox: Vec::new(),
        }
    }

    /// 起宿主、握手、等到 `ready`。
    pub fn start(socket: &Path) -> HostProc {
        let mut host = HostProc::spawn(socket);
        host.handshake();
        host
    }

    /// 握手、等到 `ready`，之後送一筆 `Synced`：這時表上什麼都沒有，宿主開始讀連線；要測表到齊之前的樣子用 [`HostProc::ready_without_table`]。
    fn handshake(&mut self) {
        self.ready_without_table();
        self.command(&HostCommand::Synced);
    }

    /// 握手、等到 `ready`，不送 `Synced`：宿主還不讀任何客戶端連線。
    pub fn ready_without_table(&mut self) {
        assert_eq!(
            self.report(),
            Some(HostReport::Hello {
                version: PROTOCOL_VERSION
            })
        );
        self.command(&HostCommand::Hello {
            version: PROTOCOL_VERSION,
        });
        assert_eq!(self.report(), Some(HostReport::Ready));
        assert!(self.socket.exists());
    }

    pub fn command(&mut self, command: &HostCommand) {
        self.stdin
            .as_mut()
            .unwrap()
            .write_all(&frame(&encode_host_command(command)))
            .unwrap();
    }

    /// 送一筆序號 [`GRANTED`] 的身分。
    pub fn grant(&mut self, pid: u32, token: &str, role: Role, thread: &str) {
        self.grant_as(pid, GRANTED, token, role, thread);
    }

    pub fn grant_as(&mut self, pid: u32, generation: u32, token: &str, role: Role, thread: &str) {
        let (token, thread) = (token.as_bytes().to_vec(), thread.as_bytes().to_vec());
        self.command(&HostCommand::Grant {
            pid,
            generation,
            token,
            role,
            thread,
        });
    }

    /// 關 stdin（監督行程走拆除梯度的第一步）。
    pub fn close_stdin(&mut self) {
        self.stdin = None;
    }

    /// 下一則回報；宿主關了 stdout 回 `None`。
    pub fn report(&mut self) -> Option<HostReport> {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(payload) = take_frame(&mut self.inbox).unwrap() {
                return Some(decode_host_report(&payload).unwrap());
            }
            let mut buf = [0u8; 4096];
            match self.stdout.read(&mut buf) {
                Ok(0) => return None,
                Ok(n) => self.inbox.extend_from_slice(&buf[..n]),
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "等不到宿主的回報");
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(err) => panic!("讀宿主的 stdout：{err}"),
            }
        }
    }

    /// 現在已經送到的回報，不等。
    pub fn reports_so_far(&mut self) -> Vec<HostReport> {
        let mut buf = [0u8; 4096];
        while let Ok(n) = self.stdout.read(&mut buf) {
            if n == 0 {
                break;
            }
            self.inbox.extend_from_slice(&buf[..n]);
        }
        let mut out = Vec::new();
        while let Some(payload) = take_frame(&mut self.inbox).unwrap() {
            out.push(decode_host_report(&payload).unwrap());
        }
        out
    }

    pub fn wait(&mut self) -> std::process::ExitStatus {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status;
            }
            assert!(Instant::now() < deadline, "宿主沒結束");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// `/proc/<pid>/status` 的內容裡，SIGCHLD 的處置是不是忽略。
pub fn ignores_sigchld(status: &str) -> bool {
    let ignored = status
        .lines()
        .find_map(|line| line.strip_prefix("SigIgn:"))
        .expect("有 SigIgn");
    let ignored = u64::from_str_radix(ignored.trim(), 16).expect("SigIgn 是十六進位");
    ignored & (1 << (libc::SIGCHLD - 1)) != 0
}

impl Drop for HostProc {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn violation(pid: u32, generation: u32, reason: &str) -> HostReport {
    HostReport::Violation {
        pid,
        generation,
        reason: reason.as_bytes().to_vec(),
    }
}

/// `unregistered` 回報的 pid 與理由；連線編號不比，另有 `unregistered_reports_number_each_connection`。收到別種回報就 panic。
pub fn unregistered(report: Option<HostReport>) -> Option<(u32, String)> {
    match report? {
        HostReport::Unregistered { pid, reason, .. } => {
            Some((pid, String::from_utf8(reason).unwrap()))
        }
        other => panic!("不是 unregistered：{other:?}"),
    }
}
