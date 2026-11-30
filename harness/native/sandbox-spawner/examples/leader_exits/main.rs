//! `leader_exits` 只在 Linux 上有東西可跑，其他平台只留一個空的進入點讓 `cargo test` 編得過（#3408）。

#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "linux")]
fn main() {
    linux::main();
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("leader_exits 只在 Linux 上跑");
    std::process::exit(1);
}
