//! 這個 crate 只有這裡准寫 `unsafe`：標準函式庫與 `rustix` 都換不掉的系統呼叫。對外的函式傳什麼進來都不會出記憶體錯誤。

#[cfg(target_os = "linux")]
use std::ffi::CString;
use std::io;
use std::os::fd::{AsFd, AsRawFd, IntoRawFd, OwnedFd};
use std::os::unix::process::{parent_id, CommandExt};
use std::process::Command;
use std::sync::atomic::{AtomicI32, Ordering};

/// SIGTERM 的 handler 往這個 fd 寫一個 byte。
static TERM_FD: AtomicI32 = AtomicI32::new(-1);

#[cfg(target_os = "linux")]
unsafe fn errno_slot() -> *mut libc::c_int {
    libc::__errno_location()
}

#[cfg(target_os = "macos")]
unsafe fn errno_slot() -> *mut libc::c_int {
    libc::__error()
}

extern "C" fn on_sigterm(_: libc::c_int) {
    // SAFETY: handler 裡只呼叫 `write`（async-signal-safe）與讀寫這條執行緒的 `errno`（`errno_slot` 回的指標在執行緒活著時都有效）；管線滿了或沒開，寫不進去都不理。
    // write 會改 `errno`，被打斷的那段程式可能正要讀它（判斷 `EAGAIN`），所以存起來、寫完還原。
    unsafe {
        let slot = errno_slot();
        let saved = *slot;
        libc::write(TERM_FD.load(Ordering::SeqCst), b"t".as_ptr().cast(), 1);
        *slot = saved;
    }
}

/// 從這裡起收到 SIGTERM 不結束行程，改往 `write` 寫一個 byte。`write` 留到行程結束，不關；它要是非阻塞的，handler 才不會卡住。
// 只動 SIGTERM；`clippy.toml` 禁 `signal` 是為了擋 SIGCHLD（見 `mcp/stdio.rs` 的「領頭不先收屍」）。
#[allow(clippy::disallowed_methods)]
pub fn write_on_sigterm(write: OwnedFd) -> io::Result<()> {
    TERM_FD.store(write.into_raw_fd(), Ordering::SeqCst);
    // SAFETY: `on_sigterm` 的簽名是 `signal` 要的 `extern "C" fn(c_int)`，裡面只做 `write` 與存取 `errno`；它要用的 `TERM_FD` 上一行已經設好。
    let installed = unsafe {
        libc::signal(
            libc::SIGTERM,
            on_sigterm as extern "C" fn(libc::c_int) as libc::sighandler_t,
        )
    };
    if installed == libc::SIG_ERR {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// `poll(2)`：`ms` 是 -1 就一直等，回有幾個 fd 動了。沒開著的 fd 由核心回報 `POLLNVAL`。
/// 不用 `rustix::event::poll`：它收借來的 fd，迴圈各方交出來的是數字（-1 表示這一格不看）。
pub fn poll(fds: &mut [libc::pollfd], ms: libc::c_int) -> io::Result<usize> {
    let n = libc::nfds_t::try_from(fds.len()).unwrap_or(libc::nfds_t::MAX);
    // SAFETY: 指標出自獨佔借著的 `fds`，`n` 不超過它的長度；核心只寫每一格的 `revents`。
    let ready = unsafe { libc::poll(fds.as_mut_ptr(), n, ms) };
    usize::try_from(ready).map_err(|_| io::Error::last_os_error())
}

/// 把 SIGCHLD 還原成預設。起宿主的行程設的忽略會跟著 exec 傳進來，核心就會自動收屍（見 `mcp/stdio.rs` 的「領頭不先收屍」）。
// 只還原成預設，不裝處理函式也不收屍，不會收到別人的子行程。
#[allow(clippy::disallowed_methods)]
pub fn restore_sigchld() {
    // SAFETY: 兩個參數都是常數；`SIG_DFL` 不跑任何處理函式，什麼時候換過去都不碰這個行程的記憶體。
    unsafe { libc::signal(libc::SIGCHLD, libc::SIG_DFL) };
}

/// exec 之前：Linux 設 `PR_SET_PDEATHSIG`＝SIGKILL（起它的執行緒結束就收到；非 Linux 不設，`parent` 死了它不會跟著死），
/// 之後再核父行程還是 `parent`，不是就讓 `spawn` 回 `ESRCH`。fork 之後、設定之前 `parent` 若已經死了，訊號不會補發，只能自己看。
pub fn die_with_parent_on_exec(command: &mut Command, parent: u32) {
    // SAFETY: 閉包在 fork 之後的子行程裡跑，別的執行緒可能正拿著鎖。它只做 `prctl`、`getppid` 兩個系統呼叫，錯誤只帶 errno，不配置記憶體、不拿鎖。
    unsafe {
        command.pre_exec(move || {
            #[cfg(target_os = "linux")]
            rustix::process::set_parent_process_death_signal(Some(rustix::process::Signal::KILL))?;
            if parent_id() != parent {
                return Err(io::Error::from_raw_os_error(libc::ESRCH));
            }
            Ok(())
        });
    }
}

/// exec 之前把子行程的 `oom_score_adj` 調高，`path` 是要寫的檔；規則見 `supervisor::process` 的同名函式。
#[cfg(target_os = "linux")]
pub fn raise_oom_score_adj_on_exec(command: &mut Command, path: CString) {
    // SAFETY: 這個閉包就在 `raise_oom_score_adj` 要求的位置（fork 之後、exec 之前）呼叫它，它不配置記憶體、不拿鎖；`path` 在 fork 之前就配置好。
    unsafe {
        command.pre_exec(move || {
            nexus_sandbox_spawner::supervisor::process::raise_oom_score_adj(&path);
            Ok(())
        });
    }
}

/// 不用 `rustix::net::sockopt::socket_peercred`：它的 pid 型別不能是 0，又直接把核心寫的位元組當成那個型別；這一邊的 pid namespace 看不到對端時核心給的就是 0，那是未定義行為。
#[cfg(target_os = "linux")]
pub fn so_peercred(fd: impl AsFd) -> io::Result<libc::ucred> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of_val(&cred) as libc::socklen_t;
    // SAFETY: `cred` 可寫，`len` 是它的大小，核心最多寫這麼多；三個欄位都是整數，寫進什麼都合法。
    let rc = unsafe {
        libc::getsockopt(
            fd.as_fd().as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(cred)
}

/// 對端的 uid。
#[cfg(not(target_os = "linux"))]
pub fn getpeereid(fd: impl AsFd) -> io::Result<libc::uid_t> {
    let (mut uid, mut gid): (libc::uid_t, libc::gid_t) = (0, 0);
    // SAFETY: 兩個輸出指標都指向這個 frame 上可寫的本地變數，型別就是 `getpeereid` 要的。
    if unsafe { libc::getpeereid(fd.as_fd().as_raw_fd(), &mut uid, &mut gid) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(uid)
}

/// 對端的 pid。
#[cfg(not(target_os = "linux"))]
pub fn local_peerpid(fd: impl AsFd) -> io::Result<libc::pid_t> {
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of_val(&pid) as libc::socklen_t;
    // SAFETY: `LOCAL_PEERPID` 寫一個 `pid_t`；`pid` 可寫，`len` 是它的大小。
    let rc = unsafe {
        libc::getsockopt(
            fd.as_fd().as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 父行程已經不是起它的那一個：程式不能跑起來。
    #[test]
    fn a_child_whose_parent_is_not_the_given_one_is_never_execed() {
        let mut command = Command::new("true");
        die_with_parent_on_exec(&mut command, std::process::id() + 1);
        let err = command.spawn().expect_err("不該起得來");
        assert_eq!(err.raw_os_error(), Some(libc::ESRCH));

        let mut command = Command::new("true");
        die_with_parent_on_exec(&mut command, std::process::id());
        assert!(command.status().expect("起得來").success());
    }
}

/// 把訊號送給擋在系統呼叫裡的執行緒，讓那個呼叫回 `EINTR`。
#[cfg(test)]
pub mod testing {
    use std::os::unix::thread::JoinHandleExt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    static HANDLED: AtomicUsize = AtomicUsize::new(0);

    extern "C" fn count(_: libc::c_int) {
        HANDLED.fetch_add(1, Ordering::SeqCst);
    }

    /// 送一百次 `SIGUSR1`，每次等 handler 跑完，中間讓它有時間回去擋著。
    // 只動 SIGUSR1；`clippy.toml` 禁 `sigaction` 是為了擋 SIGCHLD。
    #[allow(clippy::disallowed_methods)]
    pub fn interrupt<T>(thread: &JoinHandle<T>) {
        // SAFETY: `sigaction` 只有整數與遮罩欄位，全零是合法的值（不帶 `SA_RESTART`）。`count` 的簽名是 `extern "C" fn(c_int)`，
        // 只動 atomic；舊的設定不要，傳空指標。
        let installed = unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = count as extern "C" fn(libc::c_int) as libc::sighandler_t;
            libc::sigaction(libc::SIGUSR1, &action, std::ptr::null_mut())
        };
        assert_eq!(installed, 0);
        for _ in 0..100 {
            let before = HANDLED.load(Ordering::SeqCst);
            // SAFETY: 借著 `JoinHandle`，那條執行緒還沒被 join 或 detach，識別碼有效；`SIGUSR1` 的 handler 上面裝好了。
            let sent = unsafe { libc::pthread_kill(thread.as_pthread_t() as _, libc::SIGUSR1) };
            assert_eq!(sent, 0);
            let end = Instant::now() + Duration::from_secs(10);
            while HANDLED.load(Ordering::SeqCst) == before {
                assert!(Instant::now() < end, "handler 沒跑到");
                std::thread::yield_now();
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}
