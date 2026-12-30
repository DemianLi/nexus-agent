//! 宿主的 MCP（HTTP 與 stdio）：插件 `mcp` 與它 expose 的服務在 [`service`]，連線池與監督者在自己的執行緒（[`bridge`]）。
//! [`config`] 解一台 server 的設定，[`stdio`] 起 stdio server 的子行程並收線，[`stderr_tail`] 留它遮過的 stderr 尾段，[`connection`] 連一代，[`pool`] 讓一份設定共用一份連線，[`redact`] 遮蔽送回對話行程的文字裡的憑證值，
//! [`supervisor`] 管一台 server 的連上、掉線與重連，[`wait`] 記使用者的一句話在這台上還能等多久重連。

pub mod bridge;
pub mod config;
pub mod connection;
pub mod named;
#[cfg(target_os = "linux")]
pub mod oom_probe;
pub mod pool;
pub mod redact;
pub mod service;
pub mod stderr_tail;
pub mod stdio;
pub mod supervisor;
pub mod wait;
pub mod wrap;
