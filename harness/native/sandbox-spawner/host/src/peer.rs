pub struct Cred {
    pub uid: u32,
    pub pid: libc::pid_t,
}

#[cfg(target_os = "linux")]
pub fn peer_cred(fd: libc::c_int) -> Option<Cred> {
    // SAFETY: `ucred` 只有整數欄位，全零是合法的值。
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = libc::socklen_t::try_from(std::mem::size_of::<libc::ucred>()).ok()?;
    // SAFETY: `cred` 可寫，`len` 是它的大小，核心最多寫這麼多。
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
    // SAFETY: 兩個輸出指標都指向這個 frame 上可寫的本地變數，型別就是 `getpeereid` 要的。
    if unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } != 0 {
        return None;
    }
    let mut pid: libc::pid_t = 0;
    let mut len = libc::socklen_t::try_from(std::mem::size_of::<libc::pid_t>()).ok()?;
    // SAFETY: `LOCAL_PEERPID` 寫一個 `pid_t`；`pid` 可寫，`len` 是它的大小。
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
