//! 連不上的原因：[`Reason`] 是固定的幾種，管理頁只拿得到它的代碼、HTTP 狀態碼與時間；原文（[`ConnectError::message`]）只進伺服器日誌與既有的錯誤文字。
//! 一次失敗歸哪一種由 [`super::connection`] 看錯誤的型別決定。

use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

/// 一份連線最後一次失敗的原因。`Auth`、`Http` 帶 HTTP 狀態碼；rmcp 沒交出狀態碼的時候是 `None`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Refused,
    /// 被拒與逾時以外，建立連線的失敗：主機名稱、路由、TLS、代理。
    Unreachable,
    Timeout,
    Auth(Option<u16>),
    Http(Option<u16>),
    CommandNotFound,
    SpawnFailed,
    /// 握手完成之前對方就斷了。
    Closed,
    /// 對方有回，但內容不能用。
    Protocol,
    /// 連上之後斷線，或被判了斷線。
    Lost,
    /// 收線確認不了。
    Unclosed,
    Other,
}

impl Reason {
    pub fn code(self) -> &'static str {
        match self {
            Reason::Refused => "refused",
            Reason::Unreachable => "unreachable",
            Reason::Timeout => "timeout",
            Reason::Auth(_) => "auth",
            Reason::Http(_) => "http",
            Reason::CommandNotFound => "command-not-found",
            Reason::SpawnFailed => "spawn-failed",
            Reason::Closed => "closed",
            Reason::Protocol => "protocol",
            Reason::Lost => "lost",
            Reason::Unclosed => "unclosed",
            Reason::Other => "other",
        }
    }

    pub fn http_status(self) -> Option<u16> {
        match self {
            Reason::Auth(status) | Reason::Http(status) => status,
            _ => None,
        }
    }

    /// 照 HTTP 狀態碼歸類：401、403 是認證失敗，其餘是對方回的錯誤。
    pub fn of_status(status: u16) -> Reason {
        match status {
            401 | 403 => Reason::Auth(Some(status)),
            _ => Reason::Http(Some(status)),
        }
    }
}

/// 一次失敗：原因與當下的系統時間（epoch 毫秒）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Failure {
    pub reason: Reason,
    pub at: u64,
}

impl Failure {
    pub fn now(reason: Reason) -> Failure {
        let since = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Failure {
            reason,
            at: u64::try_from(since.as_millis()).unwrap_or(u64::MAX),
        }
    }
}

/// 連一代失敗。`message` 已經遮過憑證，但可能接著 server 回的內容。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectError {
    pub reason: Reason,
    pub message: String,
}

impl ConnectError {
    pub fn new(reason: Reason, message: impl Into<String>) -> ConnectError {
        ConnectError {
            reason,
            message: message.into(),
        }
    }
}

impl fmt::Display for ConnectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ConnectError {}
