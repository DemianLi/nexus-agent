//! fork 之後、exec 之前的子行程。
//!
//! spawner 是單執行緒，所以這裡配置記憶體（landlock crate 會）是安全的。每一條失敗路徑都把原因寫進狀態 pipe（CLOEXEC；
//! 搬到 fd 3 之前寫原本的 fd，之後寫 fd 3），格式是 `種類 u8、errno i32 LE、說明`，然後 `_exit(125)`；
//! exec 成功時 pipe 隨 exec 關掉，spawner 讀到 EOF 就知道起來了。
//! panic 也走同一條路：`run` 一開始裝的 panic hook 把紀錄寫進當下的狀態 fd。蓋不到的是配置失敗的 abort 與被外部訊號殺掉，那兩種仍是 EOF。

use nexus_sandbox_spawner::landlock;
use nexus_sandbox_spawner::protocol::FailKind;
use nexus_sandbox_spawner::sys::errno;
use std::ffi::CString;
use std::sync::atomic::{AtomicI32, Ordering};

pub const STATUS_FD: libc::c_int = 3;

/// 已經在 fork 之前備好的東西：指標陣列都以 NULL 結尾。
pub struct Prepared {
    pub stdio: [libc::c_int; 3],
    pub status: libc::c_int,
    pub spawner: libc::pid_t,
    pub cwd: CString,
    /// 要上的 Landlock ABI；全權模式是 `None`，不上 Landlock。
    pub landlock: Option<i32>,
    pub readable: Vec<Vec<u8>>,
    pub writable: Vec<Vec<u8>>,
    /// 依序試的執行檔路徑（argv[0] 有 `/` 時只有它自己；沒有時是 PATH 裡的每一個候選）。
    pub candidates: Vec<CString>,
    pub argv: Vec<*const libc::c_char>,
    pub envp: Vec<*const libc::c_char>,
    /// 只有測試建置會大於 0：`setsid` 之前先睡這麼久，讓測試穩穩造出「子行程還沒自成一組」的時間窗。
    pub test_delay_us: u32,
    /// 只有測試建置會不是 0：`PANIC_EARLY`／`PANIC_LATE`，子行程在對應的點故意 panic。
    pub test_panic: u8,
}

/// `Prepared::test_panic`：`setsid` 之前 panic（狀態 fd 還是 `p.status`）。
pub const PANIC_EARLY: u8 = 1;
/// `Prepared::test_panic`：`close_range` 之後、`chdir` 之前 panic（狀態 fd 已經是 fd 3）。
pub const PANIC_LATE: u8 = 2;

/// panic hook 要把失敗紀錄寫進的狀態 fd：`run` 開頭設成 `p.status`，狀態 fd 搬到 fd 3 之後換成 `STATUS_FD`。
/// 寫錯 fd 的後果：搬之前寫 fd 3 是 spawner 的 signalfd（寫不進去），搬之後寫 `p.status` 已被 `close_range` 關掉；
/// 兩種都是紀錄沒到，父行程讀到 EOF 就把一個沒跑的工具報成 `Started`。
static STATUS_NOW: AtomicI32 = AtomicI32::new(-1);

/// 子行程裡任何 panic 都走這裡：把 `panic：<檔:行>` 寫成 `Resource` 失敗紀錄，然後 `_exit(125)`。
/// 不論 unwind 或 abort 的建置，hook 都在兩者之前跑，所以出貨的 release 也有效；預設的 panic 訊息不印出去，也就不會進工具的 stderr。
/// 說明只放位置，不放 panic 的訊息文字。
fn on_panic(info: &std::panic::PanicHookInfo<'_>) {
    let detail = match info.location() {
        Some(at) => format!("panic：{}:{}", at.file(), at.line()),
        None => "panic".to_string(),
    };
    // SAFETY: hook 只在 fork 出來的子行程裡裝（`run` 的開頭），所以 `fail` 的 `_exit` 結束的是子行程；`STATUS_NOW` 在裝 hook 之前已經設成開著的狀態 pipe。
    unsafe {
        fail(
            STATUS_NOW.load(Ordering::Relaxed),
            FailKind::Resource,
            0,
            &detail,
        )
    }
}

unsafe fn fail(fd: libc::c_int, kind: FailKind, err: i32, detail: &str) -> ! {
    let mut record = vec![kind as u8];
    record.extend_from_slice(&err.to_le_bytes());
    record.extend_from_slice(detail.as_bytes());
    let mut rest = record.as_slice();
    while !rest.is_empty() {
        let n = libc::write(fd, rest.as_ptr().cast(), rest.len());
        if n <= 0 {
            break;
        }
        rest = &rest[n as usize..];
    }
    libc::_exit(125);
}

/// 子行程的全部步驟，順序本身就是安全性的一部分。
///
/// # Safety
/// 只能在 fork 出來的子行程裡呼叫。
pub unsafe fn run(p: &Prepared) -> ! {
    // 要在第一個可能 panic 的步驟之前裝好，之後新增的步驟也都放在這之後。只裝在子行程：spawner 本尊的 panic 維持預設。
    STATUS_NOW.store(p.status, Ordering::Relaxed);
    std::panic::set_hook(Box::new(on_panic));
    if p.test_delay_us > 0 {
        libc::usleep(p.test_delay_us);
    }
    if p.test_panic == PANIC_EARLY {
        panic!("測試用的 panic（early）");
    }
    // 自己一個 session：spawner 對整個行程群組送訊號（`kill(-pid)`），也脫離 serve 的控制終端，終端的 Ctrl-C 不會打到工具。
    libc::setsid();
    // spawner 被硬殺時，工具不留下來。設好之後再核一次父行程，避開「設之前父行程就已經死了」的空窗。
    libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
    if libc::getppid() != p.spawner {
        fail(p.status, FailKind::Resource, 0, "spawner 已經不在");
    }
    for (i, &fd) in p.stdio.iter().enumerate() {
        if libc::dup2(fd, i as libc::c_int) < 0 {
            fail(p.status, FailKind::Resource, errno(), "dup2 stdio");
        }
    }
    // stdio 已經複製到 0..2，這裡蓋掉 fd 3 不會弄丟它們。
    if p.status != STATUS_FD && libc::dup2(p.status, STATUS_FD) < 0 {
        fail(p.status, FailKind::Resource, errno(), "dup2 status");
    }
    STATUS_NOW.store(STATUS_FD, Ordering::Relaxed);
    libc::fcntl(STATUS_FD, libc::F_SETFD, libc::FD_CLOEXEC);
    // fd 3 是狀態 pipe（CLOEXEC）；fd 4 以上全部關掉：監聽 socket、signalfd、別的 id 的連線、pidfd 與狀態 pipe 原本的 fd，都不留給工具。
    if libc::syscall(libc::SYS_close_range, 4u32, u32::MAX, 0u32) != 0 {
        fail(STATUS_FD, FailKind::Resource, errno(), "close_range");
    }
    // spawner 擋了幾個訊號改由 signalfd 收：遮罩與處置都還原成預設，工具才收得到 SIGTERM、SIGPIPE。
    let mut empty: libc::sigset_t = std::mem::zeroed();
    libc::sigemptyset(&mut empty);
    libc::sigprocmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut());
    for sig in 1..=libc::SIGRTMAX() {
        if sig != libc::SIGKILL && sig != libc::SIGSTOP {
            libc::signal(sig, libc::SIG_DFL);
        }
    }
    if p.test_panic == PANIC_LATE {
        panic!("測試用的 panic（late）");
    }
    // 先 chdir 再上 Landlock：起點不存在或進不去，要報成起點的問題，不是沙箱不可用。
    if libc::chdir(p.cwd.as_ptr()) != 0 {
        fail(STATUS_FD, FailKind::StartDir, errno(), "chdir");
    }
    if let Some(abi) = p.landlock {
        if let Err(e) = landlock::restrict_self(abi, &p.readable, &p.writable) {
            fail(
                STATUS_FD,
                FailKind::SandboxUnavailable,
                0,
                &format!("landlock: {e}"),
            );
        }
    }
    // 逐一試候選：EACCES 記下來繼續找，找完都沒有就回它；ENOENT、ENOTDIR、ESTALE、ENODEV、ETIMEDOUT 繼續找；
    // 其他錯誤當場停，回那一個。
    // 跟 glibc execvp 的差別：ENOEXEC 不改用 `/bin/sh` 跑（沒有 shebang 的檔案就是 exec 失敗）。
    let mut saw_eacces = false;
    let mut last = libc::ENOENT;
    for candidate in &p.candidates {
        libc::execve(candidate.as_ptr(), p.argv.as_ptr(), p.envp.as_ptr());
        last = errno();
        match last {
            libc::EACCES => saw_eacces = true,
            libc::ENOENT | libc::ENOTDIR | libc::ESTALE | libc::ENODEV | libc::ETIMEDOUT => {}
            _ => fail(STATUS_FD, FailKind::Exec, last, "exec"),
        }
    }
    fail(
        STATUS_FD,
        FailKind::Exec,
        if saw_eacces { libc::EACCES } else { last },
        "exec",
    );
}
