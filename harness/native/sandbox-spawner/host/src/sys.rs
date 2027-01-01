//! `kernel/`、`composition/`、`session_log/` 禁止 `unsafe`，它們換不掉的系統呼叫放這裡。對外的函式傳什麼進來都不會出記憶體錯誤。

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
