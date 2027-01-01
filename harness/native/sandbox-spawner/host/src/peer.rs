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

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::net::UnixStream;

    #[test]
    fn a_connected_socket_reports_the_process_and_user_on_the_other_end() {
        let (one, _other) = UnixStream::pair().unwrap();
        let dir = std::env::temp_dir().join(format!("nexus-host-peer-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let me = std::fs::metadata(&dir).unwrap().uid();
        let _ = std::fs::remove_dir(&dir);
        let cred = peer_cred(one.as_raw_fd()).unwrap();
        assert_eq!(cred.uid, me);
        assert_eq!(u32::try_from(cred.pid), Ok(std::process::id()));
    }

    #[test]
    fn a_file_that_is_not_a_socket_has_no_peer() {
        let file = std::fs::File::open("/dev/null").unwrap();
        assert!(peer_cred(file.as_raw_fd()).is_none());
    }
}
