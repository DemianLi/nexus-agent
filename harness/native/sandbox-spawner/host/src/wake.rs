//! 自管道：別的執行緒有東西要交給宿主的單執行緒迴圈時，寫一個位元組叫醒它（[`crate::kernel::Remote::wake_fd`]）。
//!
//! - 兩端都是 `O_CLOEXEC`、非阻塞。
//! - [`Waker::wake`] 不會卡：管道滿了（`EAGAIN`）表示讀端本來就可讀，少寫一個位元組不影響；讀端已經關了（`EPIPE`，Rust 執行檔忽略 SIGPIPE）也照樣回。
//! - 讀端由 [`Wake`] 擁有；寫端由 [`Wake`] 與它發出的每個 [`Waker`] 共用，最後一個放掉才關，所以 `Wake` 活著時讀端讀不到 EOF。讀端先關，`wake` 照樣回。

use rustix::fs::{fcntl_getfl, fcntl_setfl, OFlags};
use std::io::{self, ErrorKind, PipeReader, PipeWriter, Read, Write};
use std::os::fd::{AsFd, AsRawFd, RawFd};
use std::sync::Arc;

fn set_nonblocking(fd: impl AsFd) -> io::Result<()> {
    let flags = fcntl_getfl(&fd)?;
    Ok(fcntl_setfl(&fd, flags | OFlags::NONBLOCK)?)
}

/// 讀端（連同發 [`Waker`] 用的一份寫端）：給宿主 poll、由服務讀乾淨。
pub struct Wake {
    read: PipeReader,
    write: Arc<PipeWriter>,
}

/// 寫端：可以交給別的執行緒。
#[derive(Clone)]
pub struct Waker(Arc<PipeWriter>);

impl Wake {
    pub fn new() -> io::Result<Wake> {
        let (read, write) = io::pipe()?;
        set_nonblocking(&read)?;
        set_nonblocking(&write)?;
        Ok(Wake {
            read,
            write: Arc::new(write),
        })
    }

    pub fn waker(&self) -> Waker {
        Waker(Arc::clone(&self.write))
    }

    /// 讀端的 fd，借出不交出：`Wake` 活著時有效，呼叫方不得 close。
    pub fn fd(&self) -> RawFd {
        self.read.as_raw_fd()
    }

    /// 讀到 `EAGAIN` 為止。
    pub fn drain(&self) {
        let mut buf = [0u8; 256];
        loop {
            match (&self.read).read(&mut buf) {
                Ok(n) if n > 0 => {}
                Err(err) if err.kind() == ErrorKind::Interrupted => {}
                _ => return,
            }
        }
    }
}

impl Waker {
    /// 叫醒讀端。不會卡、不會失敗。
    pub fn wake(&self) {
        loop {
            match (&*self.0).write(&[1]) {
                Err(err) if err.kind() == ErrorKind::Interrupted => {}
                _ => return,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nexus_sandbox_spawner::sys::pollfd;

    fn readable(fd: RawFd) -> bool {
        crate::sys::poll(&mut [pollfd(fd, libc::POLLIN)], 0).expect("poll 得了") == 1
    }

    fn assert_flags(fd: impl AsFd) {
        let fd_flags = rustix::io::fcntl_getfd(&fd).expect("讀得到 fd 旗標");
        let fl_flags = fcntl_getfl(&fd).expect("讀得到檔案旗標");
        assert!(fd_flags.contains(rustix::io::FdFlags::CLOEXEC));
        assert!(fl_flags.contains(OFlags::NONBLOCK));
    }

    #[test]
    fn 兩端都是_cloexec_與非阻塞() {
        let wake = Wake::new().expect("開管道");
        assert_flags(&wake.read);
        assert_flags(&*wake.write);
    }

    #[test]
    fn 叫醒之後可讀_讀乾淨就不可讀() {
        let wake = Wake::new().expect("開管道");
        assert!(!readable(wake.fd()));
        wake.waker().wake();
        assert!(readable(wake.fd()));
        wake.drain();
        assert!(!readable(wake.fd()));
    }

    #[test]
    fn 寫滿不卡() {
        let wake = Wake::new().expect("開管道");
        let waker = wake.waker();
        // 管道預設 64 KiB，寫二十萬次一定寫滿。
        for _ in 0..200_000 {
            waker.wake();
        }
        assert!(readable(wake.fd()));
        wake.drain();
        assert!(!readable(wake.fd()));
    }

    #[test]
    fn 讀端先關_寫端照樣回() {
        let wake = Wake::new().expect("開管道");
        let waker = wake.waker();
        drop(wake);
        waker.wake();
        waker.wake();
    }

    #[test]
    fn waker_先放掉_讀端照樣讀得乾淨() {
        let wake = Wake::new().expect("開管道");
        let waker = wake.waker();
        waker.wake();
        drop(waker);
        wake.drain();
    }
}
