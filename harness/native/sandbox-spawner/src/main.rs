//! spawner 的執行檔：只在 Linux 上有東西可跑（seccomp、Landlock、pidfd）。其他平台編得過，起來就明說不支援（#3408）。

#[cfg(target_os = "linux")]
mod spawner;

#[cfg(target_os = "linux")]
fn main() {
    spawner::main();
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!(
        "nexus-sandbox-spawner 只在 Linux 上跑（seccomp、Landlock、pidfd）；這個平台沒有核心級沙箱"
    );
    std::process::exit(1);
}
