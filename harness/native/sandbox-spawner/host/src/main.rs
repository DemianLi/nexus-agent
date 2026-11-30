//! 宿主（#2569）的執行檔，由監督行程起；監督行程只在 Linux 上跑，所以出貨的宿主也只在 Linux 上跑，其他平台只編得過、測得了。行為見 [`nexus_host::host`]。

fn main() {
    let args = std::env::args_os().skip(1).collect();
    std::process::exit(nexus_host::host::run(args));
}
