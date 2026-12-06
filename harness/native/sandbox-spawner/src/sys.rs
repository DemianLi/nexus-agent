//! spawner、監督行程與宿主共用的系統呼叫小工具。

/// 還沒有結果的一格 `pollfd`。
pub fn pollfd(fd: libc::c_int, events: libc::c_short) -> libc::pollfd {
    libc::pollfd {
        fd,
        events,
        revents: 0,
    }
}

/// 最後一次系統呼叫的 `errno`。
pub fn errno() -> i32 {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
}
