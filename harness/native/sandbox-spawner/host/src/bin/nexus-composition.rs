//! 組合行程的執行檔，Linux 與 macOS 都起得來（非 Linux 沒有核心級檔案限制）。行為見 [`nexus_host::composition`]。

#![forbid(unsafe_code)]

fn main() {
    let args = std::env::args_os().skip(1).collect();
    std::process::exit(nexus_host::composition::run(args));
}
