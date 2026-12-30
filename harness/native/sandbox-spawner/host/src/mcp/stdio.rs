//! stdio MCP server 的行程與 transport：`std::process` 起行程，stdin、stdout 交給 tokio 的非阻塞管線（底下是 `AsyncFd`），
//! 讀寫兩端交給 rmcp 的 `AsyncRwTransport`。不加相依、不加 feature：`tokio` 的 `net` 與 rmcp 的 `transport-async-rw` 現成就有。
//!
//! - 環境：`env_clear` 之後只放 [`Stdio::env`]（TS 算好的整份），宿主自己的環境一個都不繼承。
//! - stderr 接成管線交給 [`StderrTail`]：持續讀走，只留遮過的尾段（環境變數值與參數換成 `***`），連不上或掛掉時寫進伺服器日誌，不進 wire。規則見 [`super::stderr_tail`]。
//! - 行程群組：子行程自成一組（pgid 是它的 pid），**留在宿主的 session 裡**，不自己開 session。收線的訊號送整組，所以 server 啟動的子孫（`npx` 底下的 `node`）跟著收；查不到領頭狀態時只殺領頭，不對 pgid 送訊號。子孫自己再 `setsid` 或換組的收不到。
//!   不自成 session 的原因：宿主死了（崩潰、被殺）時沒有人替它跑這裡的收線，監督行程把宿主放成自己 session 的 session 長，宿主結束時掃同一個 session 把底下的行程都收掉；子行程自己開了 session 就不在那裡面了。
//!   子行程不是 session 長，也就不會因為開終端裝置而取得控制終端。
//! - 收線：transport 關了（stdin 跟著關）之後，領頭 [`STDIN_GRACE`] 內自己結束就收；沒有就對整組 SIGTERM，再等領頭最多 [`TERM_GRACE`]，之後對整組 SIGKILL（領頭已結束也送，收掉剩下的子孫），最後一定把領頭 `wait` 掉（SIGKILL 後最多等 [`KILL_WAIT`]，等不到就放手、由阻塞執行緒自己 `wait` 完）。
//!   兩段等待都只看領頭：領頭一結束，組裡剩下的子孫沒有收尾的機會，立刻 SIGKILL。子孫只收到訊號，不等它們結束，也不是宿主的子行程。三段加起來是 [`REAP_BUDGET`]，編譯期斷言小於監督者的 `GENERATION_CLOSE_TIMEOUT`。領頭不留殭屍。連線的 future 被丟下（握手或列工具中途停掉）時，[`ChildGuard`] 的 drop 對整組 SIGKILL 並在另一條執行緒 `wait`。
//! - 記憶體：Linux 上監督行程起的宿主，exec 之前把子行程的 `oom_score_adj` 調到跟對話行程同一個值（`supervisor::process` 的常數與函式），子孫繼承；
//!   繼承的值已經更高就不往下調，寫不進去照起、宿主記一行。帶 `--mcp-groups-file` 起的宿主（下一條）不調：那條路上對話行程沒有調高。沒有硬上限。
//! - 宿主死了的後備：子行程設 `PR_SET_PDEATHSIG` 為 SIGKILL，起它的那條執行緒（橋的執行緒）結束時領頭跟著死。只殺領頭：子孫靠監督行程掃 session；setuid／setgid 或帶 capability 的執行檔在 exec 時會清掉這個設定；自己 daemonize 的不是宿主的直接子行程，也不受保護。
//! - 不經監督行程起宿主的（CLI 的 `--composition`、macOS 原生 serve，#3958）帶選用參數，交給 [`configure`]；監督行程兩個都不帶。
//!   `--mcp-groups-file`（CLI `--composition` 在任何平台都帶，macOS 原生 serve 也帶）把每台還沒收屍的領頭 pid（也是組號）一行一個寫進那個檔，
//!   `wait` 過才拿掉，宿主卡住時起它的那一邊照它收整組；
//!   `--mcp-stop-grace-ms`（只有 macOS 原生 serve 帶）把 [`STDIN_GRACE`]、[`TERM_GRACE`] 縮成這個值（只縮不拉長，[`KILL_WAIT`] 不動），讓梯度跑得進 serve 的收尾上限。
//! - 領頭不先收屍：[`leader_state`] 用 `waitid(WNOWAIT)` 只看不收，領頭結束後留成殭屍，pid 與 pgid 在 `wait` 之前不會被別的行程拿去用，對整組送訊號才不會打到不相干的行程。前提是宿主行程裡沒有收別人子行程的呼叫：`waitpid(-1)`、`waitid(P_ALL)`，或把 SIGCHLD 設成 `SIG_IGN`／`SA_NOCLDWAIT`。

use std::collections::BTreeSet;
use std::io;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio as Pipe};
#[cfg(target_os = "linux")]
use std::sync::Once;
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::Duration;

#[cfg(target_os = "linux")]
use std::ffi::CString;

#[cfg(target_os = "linux")]
use nexus_sandbox_spawner::supervisor::process;
use rmcp::transport::async_rw::AsyncRwTransport;
use rmcp::RoleClient;
use tokio::net::unix::pipe::{Receiver, Sender};
use tokio::time::{sleep, Instant};

use super::config::Stdio;
use super::stderr_tail::StderrTail;
use super::supervisor::GENERATION_CLOSE_TIMEOUT;

/// stdin 關了之後等子行程自己結束多久。
pub const STDIN_GRACE: Duration = Duration::from_secs(2);
/// SIGTERM 之後等多久，之後 SIGKILL。
pub const TERM_GRACE: Duration = Duration::from_secs(2);
/// SIGKILL 之後等 `wait` 回來最多多久。SIGKILL 擋不住，正常是立刻回來；卡在不可中斷的睡眠（D 狀態）時才會用到上限。
pub const KILL_WAIT: Duration = Duration::from_millis(500);
/// 整段收線梯度的預算：三段之和。最壞約這個值再加兩個 [`POLL`]（前兩段各可能多出一個輪詢間隔）。
pub const REAP_BUDGET: Duration = Duration::from_millis(
    (STDIN_GRACE.as_millis() + TERM_GRACE.as_millis() + KILL_WAIT.as_millis()) as u64,
);
const POLL: Duration = Duration::from_millis(20);

struct Settings {
    stdin_grace: Duration,
    term_grace: Duration,
    groups: Groups,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    raise_oom_score_adj: bool,
}

static SETTINGS: OnceLock<Settings> = OnceLock::new();

/// 宿主起來時呼叫一次（`--mcp-groups-file`、`--mcp-stop-grace-ms`，見檔頭）；之後再呼叫不生效。
pub fn configure(groups_file: Option<PathBuf>, stop_grace: Option<Duration>) {
    let _ = SETTINGS.set(Settings::new(groups_file, stop_grace));
}

fn settings() -> &'static Settings {
    SETTINGS.get_or_init(|| Settings::new(None, None))
}

impl Settings {
    fn new(groups_file: Option<PathBuf>, stop_grace: Option<Duration>) -> Settings {
        let (stdin_grace, term_grace) = grace(stop_grace);
        Settings {
            raise_oom_score_adj: groups_file.is_none(),
            stdin_grace,
            term_grace,
            groups: Groups::new(groups_file),
        }
    }
}

fn grace(requested: Option<Duration>) -> (Duration, Duration) {
    match requested {
        None => (STDIN_GRACE, TERM_GRACE),
        Some(limit) => (limit.min(STDIN_GRACE), limit.min(TERM_GRACE)),
    }
}

/// 回報檔：還沒收屍的領頭 pid，一行一個。沒給路徑就什麼都不寫。先寫暫存檔再改名，讀的人不會讀到寫一半的檔。
struct Groups {
    path: Option<PathBuf>,
    leaders: Mutex<BTreeSet<u32>>,
}

impl Groups {
    fn new(path: Option<PathBuf>) -> Groups {
        Groups {
            path,
            leaders: Mutex::new(BTreeSet::new()),
        }
    }

    fn add(&self, pid: u32) -> Option<String> {
        self.update(|leaders| leaders.insert(pid))
    }

    fn remove(&self, pid: u32) -> Option<String> {
        self.update(|leaders| leaders.remove(&pid))
    }

    fn update(&self, change: impl FnOnce(&mut BTreeSet<u32>) -> bool) -> Option<String> {
        let path = self.path.as_ref()?;
        let mut leaders = self.leaders.lock().unwrap_or_else(PoisonError::into_inner);
        change(&mut leaders);
        let text: String = leaders.iter().map(|pid| format!("{pid}\n")).collect();
        let staging = path.with_extension("tmp");
        if let Err(err) =
            std::fs::write(&staging, &text).and_then(|()| std::fs::rename(&staging, path))
        {
            errln!("nexus-host: mcp 錯誤：寫不了 {}：{err}", path.display());
        }
        Some(text)
    }
}

// 梯度要跑得完才輪得到監督者的 [`GENERATION_CLOSE_TIMEOUT`]；超過它，監督者會把這一代判成「沒收乾淨」而停止重連。
const _: () = assert!(REAP_BUDGET.as_millis() < GENERATION_CLOSE_TIMEOUT.as_millis());

/// 子行程的擁有者：不論怎麼離開（正常收線、連線的 future 被丟下、執行環境收掉）都不留行程。
/// 沒被 [`reap`] 收走就 drop：對整組 SIGKILL（領頭已經結束也送，子孫可能還在；查不到領頭狀態時只殺領頭），並交給另一條執行緒 `wait`，不阻塞也不留殭屍。
pub struct ChildGuard(Option<Child>);

impl ChildGuard {
    /// 子行程的 pid；已經收走了是 `None`。
    pub fn id(&self) -> Option<u32> {
        self.0.as_ref().map(Child::id)
    }

    fn child(&mut self) -> Option<&mut Child> {
        self.0.as_mut()
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let Some(mut child) = self.0.take() else {
            return;
        };
        match leader_state(child.id()) {
            Leader::Unknown => {
                let _ = child.kill();
            }
            Leader::Running | Leader::Exited => kill_group(child.id(), libc::SIGKILL),
        }
        // drop 可能發生在非同步執行環境裡，不能在這裡 `wait`。起不了執行緒時 `child` 隨 drop 結束，行程已被殺、殭屍留到宿主結束。
        let _ = std::thread::Builder::new()
            .name("mcp-stdio-wait".into())
            .spawn(move || {
                let pid = child.id();
                #[cfg(target_os = "linux")]
                super::oom_probe::server_reaping(pid);
                let _ = child.wait();
                settings().groups.remove(pid);
            });
    }
}

/// 起好的行程與它的 stdio 兩端。
pub struct Spawned {
    pub child: ChildGuard,
    pub transport: AsyncRwTransport<RoleClient, Receiver, Sender>,
}

/// 照 `spec` 起行程，stdin、stdout 接成 rmcp 的 client transport，stderr 交給 `stderr`。必須在 tokio 執行環境裡呼叫。
///
/// 子行程綁在呼叫的這條執行緒（`PR_SET_PDEATHSIG`）：這條執行緒結束時領頭收到 SIGKILL，所以要在活得比子行程久的執行緒上呼叫。
pub fn spawn(spec: &Stdio, stderr: &StderrTail) -> io::Result<Spawned> {
    let mut command = Command::new(&spec.command);
    command
        .args(&spec.args)
        .env_clear()
        .envs(spec.env.iter().map(|(name, value)| (name, value)))
        .stdin(Pipe::piped())
        .stdout(Pipe::piped())
        .stderr(Pipe::piped());
    // 自成一組（pgid＝pid），session 不動：收線的訊號送整組，server 的子孫一起收。
    // 不開 session：宿主死掉時監督行程靠「同一個 session」掃出這些行程（見檔頭）。
    // 被 spawner 的 `--exec` 包起來的 server：spawner 是組長但不是 session 長，`setsid` 回 `EPERM`，它在沒有控制終端時留在這個 session 裡跑。
    command.process_group(0);
    let parent = std::process::id() as libc::pid_t;
    #[cfg(target_os = "linux")]
    let oom_score_adj = settings()
        .raise_oom_score_adj
        .then(announced_oom_score_adj_path);
    // SAFETY：`die_with_parent` 與 `raise_oom_score_adj` 在 fork 之後的子行程裡跑，只做系統呼叫，不配置記憶體。
    unsafe {
        command.pre_exec(move || {
            die_with_parent(parent)?;
            #[cfg(target_os = "linux")]
            if let Some(path) = &oom_score_adj {
                process::raise_oom_score_adj(path);
            }
            Ok(())
        });
    }
    if let Some(cwd) = &spec.cwd {
        command.current_dir(cwd);
    }
    // 起好就交給 guard：之後管線接不起來也不會留下行程。
    let mut child = ChildGuard(Some(command.spawn()?));
    if let Some(pid) = child.id() {
        settings().groups.add(pid);
        #[cfg(target_os = "linux")]
        super::oom_probe::server_started(pid);
    }
    let process = child.child().ok_or_else(missing)?;
    let transport = pipes(process)?;
    stderr.attach(process.stderr.take().ok_or_else(missing)?)?;
    Ok(Spawned { child, transport })
}

#[cfg(target_os = "linux")]
fn announced_oom_score_adj_path() -> CString {
    static ANNOUNCED: Once = Once::new();
    let path = process::oom_score_adj_path();
    if let Err(errno) = process::probe_oom_score_adj(&path) {
        ANNOUNCED.call_once(|| {
            errln!(
                "nexus-host: mcp 錯誤：stdio server 的 oom_score_adj 寫不進去（errno {errno}），記憶體不夠時核心不會先挑它，照起"
            );
        });
    }
    path
}

/// exec 之前：Linux 設 `PR_SET_PDEATHSIG`＝SIGKILL（起它的執行緒結束就收到；非 Linux 不設，宿主死了 server 不會跟著死），之後再核父行程還是 `parent`。fork 之後、`prctl` 之前宿主若已經死了，訊號不會補發，只能自己看。
fn die_with_parent(parent: libc::pid_t) -> io::Result<()> {
    // SAFETY：`prctl` 與 `getppid` 都是單純的系統呼叫。
    unsafe {
        #[cfg(target_os = "linux")]
        if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
            return Err(io::Error::last_os_error());
        }
        if libc::getppid() != parent {
            return Err(io::Error::from_raw_os_error(libc::ESRCH));
        }
    }
    Ok(())
}

fn pipes(child: &mut Child) -> io::Result<AsyncRwTransport<RoleClient, Receiver, Sender>> {
    let stdin = child.stdin.take().ok_or_else(missing)?;
    let stdout = child.stdout.take().ok_or_else(missing)?;
    Ok(AsyncRwTransport::new_client(
        Receiver::from_owned_fd(stdout.into())?,
        Sender::from_owned_fd(stdin.into())?,
    ))
}

fn missing() -> io::Error {
    io::Error::new(io::ErrorKind::BrokenPipe, "子行程的 stdio 管線不在")
}

/// 收掉子行程與它同組的子孫，回來時領頭已經 `wait` 過、子孫已送出 SIGKILL（不等它們結束）；唯一例外是 SIGKILL 之後 [`KILL_WAIT`] 內沒結束（D 狀態），那時記一行錯誤、放手，`wait` 留給阻塞執行緒。transport 已經關了（stdin 已關）才呼叫。這個 future 中途被丟下，guard 照樣收。
pub async fn reap(mut guard: ChildGuard) {
    let Some(pid) = guard.id() else {
        return;
    };
    let settings = settings();
    let state = match exited_within(pid, settings.stdin_grace).await {
        Leader::Running => {
            kill_group(pid, libc::SIGTERM);
            exited_within(pid, settings.term_grace).await
        }
        // 領頭自己結束了，或查不了狀態（下面處理）。
        other => other,
    };
    // 任何一段查不了狀態，就不能保證領頭還沒被收屍，pgid 可能已被重用：不對 pgid 送訊號，只殺領頭再 `wait`。
    if let Leader::Unknown = state {
        let Some(mut child) = guard.0.take() else {
            return;
        };
        let _ = child.kill();
        wait_killed(child, pid).await;
        return;
    }
    let Some(child) = guard.0.take() else {
        return;
    };
    kill_group(pid, libc::SIGKILL);
    wait_killed(child, pid).await;
}

/// SIGKILL 已經送出：把領頭 `wait` 掉。SIGKILL 擋不住，`wait` 很快回來；放進阻塞執行緒，免得卡住執行環境。
/// 等不到 [`KILL_WAIT`] 就放手：`child` 已經在那條執行緒裡，它自己 `wait` 完，不會留殭屍，只是這裡不再等。
async fn wait_killed(mut child: Child, pid: u32) {
    #[cfg(target_os = "linux")]
    super::oom_probe::server_reaping(pid);
    let waiting = tokio::task::spawn_blocking(move || {
        let waited = child.wait();
        settings().groups.remove(pid);
        waited
    });
    if tokio::time::timeout(KILL_WAIT, waiting).await.is_err() {
        errln!(
            "nexus-host: mcp 錯誤：子行程 {pid} 收到 SIGKILL 後 {KILL_WAIT:?} 內沒有結束，不再等它"
        );
    }
}

/// 對 `pgid` 這一組送 `sig`。呼叫端要保證領頭還沒被 `wait`（見 [`leader_state`]）；組已經空了就是 `ESRCH`，不處理。
fn kill_group(pgid: u32, sig: libc::c_int) {
    let Ok(pgid) = i32::try_from(pgid) else {
        return;
    };
    // 0 與 1 會變成 `kill(0)`（宿主自己那一組）與 `kill(-1)`（所有送得到的行程）。
    if pgid <= 1 {
        return;
    }
    // SAFETY：呼叫端保證 `pgid` 是還沒 `wait` 的領頭的 pid。它自成一組（`spawn` 的 `process_group(0)`），組號就是這個 pid；pid 沒被收屍前不會被重用，`-pgid` 不會指到別組。
    unsafe { libc::kill(-pgid, sig) };
}

enum Leader {
    /// 領頭已經結束，還沒被 `wait`（殭屍）。
    Exited,
    Running,
    Unknown,
}

/// 領頭結束了沒，但不收屍：`WNOWAIT` 讓領頭留成殭屍，pid 與 pgid 在自己 `wait` 之前不會被別的行程拿去用。
/// 不用 `Child::try_wait`：它一看到結束就收屍，之後對 `-pgid` 送訊號可能打到拿到同一個號碼的別組行程。
// 這是 host 裡唯一該呼叫 `waitid` 的地方，而且只對自己的 `pid`、帶 `WNOWAIT`；`clippy.toml` 禁掉其餘的。
#[allow(clippy::disallowed_methods)]
fn leader_state(pid: u32) -> Leader {
    // SAFETY：`info` 歸零後交給 `waitid` 填；`WNOHANG` 下沒有結束的子行程時 `si_pid` 留在零，所以讀 `si_pid()` 有定義。
    let (rc, reported) = unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        let rc = libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        );
        (rc, info.si_pid())
    };
    if rc != 0 {
        return Leader::Unknown;
    }
    // `WNOHANG` 而且沒有子行程結束：`si_pid` 維持零。
    if reported == 0 {
        Leader::Running
    } else {
        Leader::Exited
    }
}

/// 在 `limit` 內等領頭結束（不收屍）。
async fn exited_within(pid: u32, limit: Duration) -> Leader {
    let deadline = Instant::now() + limit;
    loop {
        match leader_state(pid) {
            Leader::Running => {}
            other => return other,
        }
        if Instant::now() >= deadline {
            return Leader::Running;
        }
        sleep(POLL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_a_stop_grace_the_ladder_is_unchanged() {
        assert_eq!(
            grace(None),
            (Duration::from_secs(2), Duration::from_secs(2))
        );
        assert_eq!(grace(None), (STDIN_GRACE, TERM_GRACE));
    }

    #[test]
    fn a_stop_grace_only_shrinks_the_ladder() {
        let half = Duration::from_millis(500);
        assert_eq!(grace(Some(half)), (half, half));
        assert_eq!(
            grace(Some(Duration::from_secs(10))),
            (STDIN_GRACE, TERM_GRACE)
        );
    }

    #[test]
    fn without_a_groups_file_nothing_is_written() {
        let groups = Groups::new(None);
        assert_eq!(groups.add(4242), None);
        assert_eq!(groups.remove(4242), None);
    }

    #[test]
    fn the_groups_file_lists_the_leaders_not_yet_reaped() {
        let dir = std::env::temp_dir().join(format!("nexus-host-groups-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建得了目錄");
        let path = dir.join("mcp-groups");
        let groups = Groups::new(Some(path.clone()));
        assert_eq!(groups.add(41).as_deref(), Some("41\n"));
        assert_eq!(groups.add(7).as_deref(), Some("7\n41\n"));
        assert_eq!(std::fs::read_to_string(&path).expect("讀得到"), "7\n41\n");
        assert_eq!(groups.remove(41).as_deref(), Some("7\n"));
        assert_eq!(std::fs::read_to_string(&path).expect("讀得到"), "7\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 領頭結束之後 `leader_state` 看得到、但沒有收屍：之後 `Child::wait` 還拿得到結束狀態。
    /// 拿掉 `WNOWAIT`，第一次看就把它收了：再看回 `Unknown`，`wait` 回 `ECHILD`。
    #[test]
    fn leader_state_看到結束也不收屍() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 7"])
            .spawn()
            .expect("起得來");
        let pid = child.id();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            match leader_state(pid) {
                Leader::Exited => break,
                Leader::Running => {}
                Leader::Unknown => panic!("查不到領頭狀態"),
            }
            assert!(std::time::Instant::now() < deadline, "領頭 5 秒內沒結束");
            std::thread::sleep(Duration::from_millis(10));
        }
        // 再看一次還是已結束：沒有被收走。
        assert!(matches!(leader_state(pid), Leader::Exited));
        let status = child.wait().expect("還沒被收屍，wait 拿得到狀態");
        assert_eq!(status.code(), Some(7));
    }
}
