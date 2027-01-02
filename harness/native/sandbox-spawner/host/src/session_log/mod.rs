//! 會話事件日誌的寫入端（單檔世代佈局），落盤步驟照 `jsonl-session-store.ts`。
//!
//! 事件由呼叫方序列化好交進來，這裡驗信封、`seq` 與深度，位元組原樣寫；路徑與 header 行也由呼叫方給，
//! 命名與序列化規則不在 Rust 重寫一份。舊版遷移、資料規則、事件之間的關係留在 TS。
//!
//! 和 TS 的差別：續接的撕裂尾巴在 [`Writer::open`] 就截（TS 等到第一次寫），所以只在確定要寫時才開。

#![forbid(unsafe_code)]

mod closers;
mod scan;
mod spec;
mod trace;
mod verdict;
mod writer;

pub use closers::{interrupted_turn_closers, Unrepairable};
pub use spec::{format_version, is_approval_policy, is_sandbox_mode};
pub use trace::{trace_event, CallResult, Decision, Text, TraceEvent};
pub use verdict::{
    closes_turn_line, gated_event, is_approval_audit_line, is_outcome_choice_line, scan_body,
    tool_event, GatedEvent, Prefix, ReadError, ToolEvent,
};
pub use writer::{latest_older_log, read_log, read_log_of, Layout, Writer, WriterError, LOCK_FILE};
