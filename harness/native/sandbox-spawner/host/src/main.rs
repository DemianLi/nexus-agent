//! 宿主的執行檔，由監督行程起；監督行程只在 Linux 上跑，所以出貨的宿主也只在 Linux 上跑，其他平台只編得過、測得了。行為見 [`nexus_host::host`]。

// 只把 SIGCHLD 還原成預設，不裝處理函式也不收屍，不會收到別人的子行程：起宿主的行程設的忽略會跟著 exec 傳進來，核心就會自動收屍（見 `mcp/stdio.rs` 的「領頭不先收屍」）。
#[allow(clippy::disallowed_methods)]
fn main() {
    // SAFETY：還沒有別的執行緒與子行程；預設處置不跑任何程式碼。
    unsafe { libc::signal(libc::SIGCHLD, libc::SIG_DFL) };
    let args = std::env::args_os().skip(1).collect();
    std::process::exit(nexus_host::host::run(args));
}
