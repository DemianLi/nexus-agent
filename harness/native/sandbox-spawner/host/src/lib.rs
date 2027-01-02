//! 宿主：監督行程起的第三種子行程，全機共用一個。邏輯在 [`host`]；前台與對話行程連它的協定在 [`host_protocol`]，
//! 框內容是 [`json`]；主機級的插件樹在 [`kernel`]；一對裡組合行程與葉子之間那條橋的協定在 [`pair_protocol`]，組合行程那一端在 [`pair`]；組合行程自己（執行檔 `nexus-composition`）在 [`composition`]；受管憑證檔在 [`credentials`]；核准的判斷在 [`approval`]；對外 HTTPS 的 TLS 設定在 [`tls`]，代理政策在 [`proxy`]；MCP 的設定、連線池與監督者在 [`mcp`]；別的執行緒叫醒宿主迴圈的自管道在 [`wake`]。兩個執行檔、examples 與整合測試都經這裡。
//!
//! 跟 spawner 分成兩個 package：框格式（`nexus_sandbox_spawner::protocol`）、控制面協定與 `Chan` 從那邊拿，那邊不依賴這裡。

#![deny(unsafe_code)]

#[macro_use]
#[forbid(unsafe_code)]
mod stderr;

#[forbid(unsafe_code)]
pub mod approval;
pub mod composition;
#[forbid(unsafe_code)]
pub mod credentials;
#[forbid(unsafe_code)]
pub mod host;
#[forbid(unsafe_code)]
pub mod host_protocol;
#[forbid(unsafe_code)]
pub mod json;
pub mod kernel;
#[forbid(unsafe_code)]
pub mod mcp;
#[forbid(unsafe_code)]
pub mod pair;
#[forbid(unsafe_code)]
pub mod pair_protocol;
#[forbid(unsafe_code)]
mod peer;
#[forbid(unsafe_code)]
pub mod proxy;
pub mod session_log;
#[allow(unsafe_code)]
mod sys;
#[cfg(test)]
#[forbid(unsafe_code)]
mod test_vectors;
#[forbid(unsafe_code)]
pub mod tls;
#[forbid(unsafe_code)]
pub mod wake;
