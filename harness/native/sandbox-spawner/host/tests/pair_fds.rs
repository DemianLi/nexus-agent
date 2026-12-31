//! 開檔數用完時的 [`nexus_host::pair`]。自己一個測試執行檔：它改的是整個行程的上限。

#[path = "../../tests/common/mod.rs"]
mod common;

use common::{me, temp_dir};
use nexus_host::pair::{Pair, PairEvent, ACCEPT_BACKOFF};
use std::fs::File;
use std::io::Read;
use std::os::unix::net::{UnixListener, UnixStream};
use std::time::Instant;

/// 一直開到開不了為止。
fn exhaust() -> Vec<File> {
    std::iter::from_fn(|| File::open("/dev/null").ok()).collect()
}

fn set_soft_limit(limit: libc::rlim_t) -> libc::rlim_t {
    // SAFETY: `rlimit` 只有整數欄位，全零是合法的值；`now` 活過兩個呼叫，改的是這個行程自己的上限。
    unsafe {
        let mut now: libc::rlimit = std::mem::zeroed();
        assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &mut now), 0);
        let old = now.rlim_cur;
        now.rlim_cur = limit.min(now.rlim_max);
        assert_eq!(libc::setrlimit(libc::RLIMIT_NOFILE, &now), 0);
        old
    }
}

/// 收下一條要一個 fd，複製出寫端與 [`Pair`] 另留的讀端各要一個。
#[test]
fn a_connection_that_cannot_be_duplicated_is_closed_and_reported() {
    let socket = temp_dir("npair", "fds").join("pair.sock");
    let mut pair = Pair::new(UnixListener::bind(&socket).unwrap(), &[]).unwrap();
    let mut now = Instant::now();
    // 剩 1 個：第一次複製失敗；剩 2 個：第二次。
    for left in [1, 2] {
        let mut leaf = UnixStream::connect(&socket).unwrap();
        let old = set_soft_limit(64);
        let mut fillers = exhaust();
        fillers.truncate(fillers.len() - left);
        let events = pair.step(now);
        let free = exhaust().len();
        drop(fillers);
        set_soft_limit(old);

        assert_eq!(
            events,
            [PairEvent::Refused {
                pid: Some(me()),
                reason: "開不了 fd".into(),
            }],
            "剩 {left} 個"
        );
        assert_eq!(free, left, "收下的與複製出來的都要還掉");
        assert_eq!(leaf.read(&mut [0; 1]).unwrap_or(0), 0, "連線要關");
        assert_eq!(pair.deadline(now), Some(now + ACCEPT_BACKOFF));
        now += ACCEPT_BACKOFF;
    }
}
