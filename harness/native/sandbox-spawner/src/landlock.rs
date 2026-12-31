//! Landlock：每個子行程（單次模式是自己）在 exec 之前各自上一份，讀根與寫根由 Node 在每次要求裡帶來。
//!
//! 要的 ABI 上限是 6；核心支援的版本比 6 舊就是 partial（照跑，`Started` 帶 `partial`），核心根本不支援就是 none
//! （只有全權模式起得來，其餘回 `SandboxUnavailable`）。ABI 4 起也管 TCP：沒有任何 TCP 規則，等於 bind、connect 都不准。
//! ABI 6 起也管訊號：上了 Landlock 的子行程只能對同一個 Landlock domain 裡的行程（自己與自己的後代）送訊號，送不到 spawner、serve
//! 與同一個使用者的其他行程。

use landlock::{
    Access, AccessFs, AccessNet, BitFlags, CompatLevel, Compatible, PathBeneath, PathFd, Ruleset,
    RulesetAttr, RulesetCreatedAttr, Scope, ABI,
};
use std::ffi::OsStr;
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::ffi::OsStrExt;

/// 一個授權路徑的規則。不是目錄的路徑只留檔案用得到的權限，`/dev/null` 靠這個成立。是不是目錄，用 fstat 看同一個已開的 fd：
/// 路徑在開檔與判斷之間被換掉，也不會放寬權限。
/// 打不開就回錯：crate 的 `path_beneath_rules` 會默默跳過打不開的路徑，那等於縮小授權，所以不用它。
fn rule(path: &[u8], access: BitFlags<AccessFs>, abi: ABI) -> Result<PathBeneath<PathFd>, String> {
    let path = OsStr::from_bytes(path);
    let fd =
        PathFd::new(path).map_err(|e| format!("打不開授權路徑 {}: {e}", path.to_string_lossy()))?;
    // SAFETY: `libc::stat` 只有整數欄位，全零是合法的值。
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: fd 由 `PathFd` 持有，呼叫期間開著；`st` 是這個 frame 上一個可寫的 `stat`。
    if unsafe { libc::fstat(fd.as_fd().as_raw_fd(), &mut st) } != 0 {
        return Err(format!(
            "fstat {}: {}",
            path.to_string_lossy(),
            std::io::Error::last_os_error()
        ));
    }
    let is_dir = st.st_mode & libc::S_IFMT == libc::S_IFDIR;
    let access = if is_dir {
        access
    } else {
        access & AccessFs::from_file(abi)
    };
    Ok(PathBeneath::new(fd, access))
}

pub use crate::LANDLOCK_WANTED_ABI as WANTED_ABI;

/// 核心支援的 Landlock ABI 版本；不支援（`ENOSYS`、`EOPNOTSUPP`）就是 0。
pub fn kernel_abi() -> i32 {
    const LANDLOCK_CREATE_RULESET_VERSION: libc::c_uint = 1;
    // SAFETY: 查版本時核心要求指標是空的、大小是 0，不讀任何記憶體。
    let v = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<libc::c_void>(),
            0usize,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    if v < 0 {
        0
    } else {
        v as i32
    }
}

/// 實際要用的版本：核心支援的、上限、測試建置的上限三者取小。
pub fn effective_abi(kernel: i32, test_cap: Option<i32>) -> i32 {
    kernel.min(WANTED_ABI).min(test_cap.unwrap_or(WANTED_ABI))
}

fn abi_of(v: i32) -> ABI {
    match v {
        ..=0 => unreachable!("Landlock ABI {v}：none 不上 Landlock"),
        1 => ABI::V1,
        2 => ABI::V2,
        3 => ABI::V3,
        4 => ABI::V4,
        5 => ABI::V5,
        _ => ABI::V6,
    }
}

/// 對目前的行程上 Landlock。`abi` 必須 ≥ 1。
///
/// 有任何一個授權路徑打不開就整個失敗：不默默縮小授權。
pub fn restrict_self(abi: i32, readable: &[Vec<u8>], writable: &[Vec<u8>]) -> Result<(), String> {
    let abi = abi_of(abi);
    let mut ruleset = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(AccessFs::from_all(abi))
        .map_err(|e| e.to_string())?;
    if abi >= ABI::V4 {
        ruleset = ruleset
            .handle_access(AccessNet::from_all(abi))
            .map_err(|e| e.to_string())?;
    }
    if abi >= ABI::V6 {
        ruleset = ruleset.scope(Scope::Signal).map_err(|e| e.to_string())?;
    }
    let mut rules = Vec::new();
    for path in readable {
        rules.push(rule(path, AccessFs::from_read(abi), abi)?);
    }
    for path in writable
        .iter()
        .map(Vec::as_slice)
        .chain(std::iter::once(b"/dev/null".as_slice()))
    {
        rules.push(rule(path, AccessFs::from_all(abi), abi)?);
    }
    ruleset
        .create()
        .and_then(|r| r.add_rules(rules.into_iter().map(Ok::<_, landlock::RulesetError>)))
        .and_then(|r| r.restrict_self())
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// 只管寫的權限：讀、執行不管；`IoctlDev` 也不管（不是寫檔）。
fn write_access(abi: ABI) -> BitFlags<AccessFs> {
    AccessFs::from_write(abi) & !AccessFs::IoctlDev
}

/// 對話行程那一份：只管寫、不管網路與訊號（對話行程要連模型端點）。`writable` 給全部寫的權限，`socket_only` 只給建 socket。
/// 回的是建好、加好規則的 ruleset fd，由 [`enforce`] 在 fork 之後的子行程裡套用：建規則要配置記憶體，只能在 fork 之前做。
///
/// 有任何一個授權路徑打不開就整個失敗：不默默縮小授權。`abi` 必須 ≥ 1。
pub fn write_ruleset(
    abi: i32,
    writable: &[Vec<u8>],
    socket_only: &[Vec<u8>],
) -> Result<std::os::fd::OwnedFd, String> {
    let abi = abi_of(abi);
    let handled = write_access(abi);
    let mut rules = Vec::new();
    for path in writable
        .iter()
        .map(Vec::as_slice)
        .chain(std::iter::once(b"/dev/null".as_slice()))
    {
        rules.push(rule(path, handled, abi)?);
    }
    for path in socket_only {
        rules.push(rule(path, AccessFs::MakeSock.into(), abi)?);
    }
    let created = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(handled)
        .and_then(|r| r.create())
        .and_then(|r| r.add_rules(rules.into_iter().map(Ok::<_, landlock::RulesetError>)))
        .map_err(|e| e.to_string())?;
    Option::<std::os::fd::OwnedFd>::from(created).ok_or_else(|| "核心沒有建出 ruleset".to_string())
}

/// 在 fork 之後、exec 之前的子行程裡套用 [`write_ruleset`] 建好的規則：只做系統呼叫，不配置記憶體。失敗回 errno。
pub fn enforce(ruleset: std::os::fd::RawFd) -> Result<(), i32> {
    // SAFETY: 兩個系統呼叫只收整數，不碰記憶體；`ruleset` 不是有效的 fd 時核心回錯。`__errno_location` 回這條執行緒自己的 `errno`，永遠可讀。
    unsafe {
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
            || libc::syscall(libc::SYS_landlock_restrict_self, ruleset, 0u32) != 0
        {
            return Err(*libc::__errno_location());
        }
    }
    Ok(())
}

#[cfg(feature = "test-hooks")]
pub fn test_abi_cap() -> Option<i32> {
    std::env::var("NEXUS_SPAWNER_TEST_ABI_CAP")
        .ok()
        .and_then(|v| v.parse().ok())
}

#[cfg(not(feature = "test-hooks"))]
pub fn test_abi_cap() -> Option<i32> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effective_abi_takes_the_smallest() {
        assert_eq!(effective_abi(7, None), 6);
        assert_eq!(effective_abi(5, None), 5);
        assert_eq!(effective_abi(0, None), 0);
        assert_eq!(effective_abi(6, Some(3)), 3);
        assert_eq!(effective_abi(2, Some(3)), 2);
    }
}
