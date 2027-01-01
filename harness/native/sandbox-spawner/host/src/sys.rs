//! `kernel/`、`composition/`、`session_log/` 禁止 `unsafe`，它們換不掉的系統呼叫放這裡。對外的函式傳什麼進來都不會出記憶體錯誤。

use std::io;
use std::os::fd::{IntoRawFd, OwnedFd};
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
