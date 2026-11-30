//! Unix socket 對端的身分：uid 與 pid。Linux 用 `SO_PEERCRED`，其他 Unix 用 `getpeereid` 與 `LOCAL_PEERPID`。

pub struct Cred {
    pub uid: u32,
    pub pid: libc::pid_t,
}

/// 讀 `fd` 對端的身分；讀不到回 `None`。
#[cfg(target_os = "linux")]
pub fn peer_cred(fd: libc::c_int) -> Option<Cred> {
    // SAFETY：ucred 是純資料，全零合法。
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = libc::socklen_t::try_from(std::mem::size_of::<libc::ucred>()).ok()?;
    // SAFETY：照 SO_PEERCRED 的大小傳 cred。
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    (rc == 0).then_some(Cred {
        uid: cred.uid,
        pid: cred.pid,
    })
}

#[cfg(not(target_os = "linux"))]
pub fn peer_cred(fd: libc::c_int) -> Option<Cred> {
    let (mut uid, mut gid): (libc::uid_t, libc::gid_t) = (0, 0);
    // SAFETY：兩個輸出都是本地變數。
    if unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } != 0 {
        return None;
    }
    let mut pid: libc::pid_t = 0;
    let mut len = libc::socklen_t::try_from(std::mem::size_of::<libc::pid_t>()).ok()?;
    // SAFETY：LOCAL_PEERPID 寫一個 pid_t。
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };
    (rc == 0).then_some(Cred { uid, pid })
}
