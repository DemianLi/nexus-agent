//! nexus 的沙箱 spawner：常駐行程，裝一次 seccomp，替每個工具子行程各上一份 Landlock 再 exec。
//! 執行檔在 `main.rs`；這裡把協定與過濾器開給整合測試與 `nexus-host` 用。
//!
//! 同一個 crate 還有第二支執行檔 `nexus-supervisor`（`bin/nexus-supervisor.rs`，監督行程），邏輯在 [`supervisor`]，
//! 控制面協定在 [`supervisor_protocol`]，跟 spawner 共用框格式。spawner 的執行檔不用這兩個模組；監督行程不裝 seccomp（理由見 README）。
//!
//! 宿主 `nexus-host` 在同一個 workspace 的另一個 package（`host/`），靠這裡的框格式、監督行程的控制面協定與 `Chan`。
//! 分開的理由：宿主的相依不連進 spawner 與監督行程的執行檔（`bundle.sh` 收的授權是兩個 package 的聯集）。依賴只有宿主往這裡一個方向。

/// Landlock 要的 ABI：比它舊就是 partial。放在 `landlock` 模組外，非 Linux 的起動那一行也用得到。
pub const LANDLOCK_WANTED_ABI: i32 = 6;

#[cfg(target_os = "linux")]
pub mod landlock;
pub mod protocol;
#[cfg(target_os = "linux")]
pub mod seccomp;
pub mod supervisor;
pub mod supervisor_protocol;
pub mod sys;
