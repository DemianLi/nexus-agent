use std::os::fd::AsFd;

pub struct Cred {
    pub uid: u32,
    pub pid: libc::pid_t,
}

/// 讀不到是 `None`。
#[cfg(target_os = "linux")]
pub fn peer_cred(fd: impl AsFd) -> Option<Cred> {
    let cred = crate::sys::so_peercred(fd).ok()?;
    Some(Cred {
        uid: cred.uid,
        pid: cred.pid,
    })
}

/// 讀不到是 `None`。
#[cfg(not(target_os = "linux"))]
pub fn peer_cred(fd: impl AsFd) -> Option<Cred> {
    let uid = crate::sys::getpeereid(&fd).ok()?;
    let pid = crate::sys::local_peerpid(&fd).ok()?;
    Some(Cred { uid, pid })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::net::UnixStream;

    #[test]
    fn a_connected_socket_reports_the_process_and_user_on_the_other_end() {
        let (one, _other) = UnixStream::pair().unwrap();
        let dir = std::env::temp_dir().join(format!("nexus-host-peer-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let me = std::fs::metadata(&dir).unwrap().uid();
        let _ = std::fs::remove_dir(&dir);
        let cred = peer_cred(&one).unwrap();
        assert_eq!(cred.uid, me);
        assert_eq!(u32::try_from(cred.pid), Ok(std::process::id()));
    }

    #[test]
    fn a_file_that_is_not_a_socket_has_no_peer() {
        let file = std::fs::File::open("/dev/null").unwrap();
        assert!(peer_cred(&file).is_none());
    }
}
