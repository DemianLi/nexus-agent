//! 綁定圖：消費者與提供者之間以 uid 綁定，綁定帶主體（擁有者）檢查。
//!
//! - **綁定**：消費者 fiber 的一項 `inject` 在 apply 時綁到一個提供者實體的 uid，記在消費者的 `committed`，
//!   提供者實體的 `dependents` 是反向邊。epoch 由消費者實際綁定的 uid 組成：只有綁定的實體失效（提供者離開 ACTIVE、
//!   被收掉、接線改指別處）才變、才重載；同名的新實體出現時，已綁定的消費者不動，等自己重新裝載才接新的。
//!   授權與版本範圍看的是實體與消費者的固定屬性，綁定當時過了就不會變，所以沿用綁定時不重查。
//!   自動解析的候選只算現在綁得上的：不是自己提供的、提供者 ACTIVE、過得了 [`may_bind`]。提交的候選 fiber 另有一條：
//!   綁得到的提供者裡有正在換掉、而替代還沒 ACTIVE 的，就當成還沒有；這次要收掉的一律不綁（見 [`super::commit`]）。
//!   已經在收的提供者（或它上面的 fiber 在收），誰都不會新綁上去。
//! - **主體**：[`Subject`] 是有層級的路徑（機關／單位／使用者）。每個 fiber 有一個主體，預設承自父 fiber，根是空路徑；
//!   [`super::Row::Group`] 的 `owner` 換一個主體，底下整棵子樹都是這個主體。提供者實體的主體是提供它的 fiber 的主體。
//! - **擁有者檢查**：消費者只綁得到主體與自己相同的提供者；提供者用 [`super::Cx::provide_shared`] 宣告共享給某個前綴，
//!   主體以那個前綴開頭的消費者也綁得到。看不到的提供者對自動解析不存在；明確接線到看不到的提供者回
//!   [`super::KernelError::Denied`] 並送一筆 [`super::KernelEvent::BindingDenied`]。擁有者檢查只在 [`may_bind`] 一處；政策表、委派與封住見 `grant`。
//! - **明確接線**：自動解析在消費者看得到的提供者裡，剛好一個就接，沒有就等，多個回 [`super::KernelEvent::Ambiguous`]
//!   並等；要在多個之間選，用 [`super::Kernel::wire`] 指定提供者那一列（fiber）。
//! - **同名**：同一個主體同名只能有一個提供者（[`super::KernelError::AlreadyProvided`]）；不同主體各有一份，互不可見。

use std::fmt;

use super::config::ConfigError;
use super::FiberId;

/// 有層級的主體路徑。空路徑是主機層（根 fiber 的主體）。
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Default)]
pub struct Subject(Vec<String>);

impl Subject {
    /// 空路徑。
    pub fn root() -> Subject {
        Subject(Vec::new())
    }

    /// 用 `/` 隔開的路徑；空字串是空路徑。每一段都不能是空字串。
    pub fn parse(path: &str) -> Result<Subject, ConfigError> {
        if path.is_empty() {
            return Ok(Subject::root());
        }
        let parts: Vec<String> = path.split('/').map(str::to_string).collect();
        if parts.iter().any(String::is_empty) {
            return Err(ConfigError(format!("主體路徑「{path}」有空的一段")));
        }
        Ok(Subject(parts))
    }

    /// 這個路徑是不是以 `prefix` 開頭（逐段比，`a/b` 不以 `a/bc` 開頭）。
    pub fn starts_with(&self, prefix: &Subject) -> bool {
        self.0.starts_with(&prefix.0)
    }
}

impl fmt::Display for Subject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.0.is_empty() {
            f.write_str("(主機)")
        } else {
            f.write_str(&self.0.join("/"))
        }
    }
}

/// 綁定圖上的一條邊：`consumer` 的 `service` 綁到 `provider` 提供的實體 `uid`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub consumer: FiberId,
    pub service: String,
    pub provider: FiberId,
    pub uid: u64,
}

/// 主體為 `consumer` 的 fiber 能不能綁到主體為 `provider`、共享前綴為 `share` 的提供者。
pub(crate) fn may_bind(consumer: &Subject, provider: &Subject, share: Option<&Subject>) -> bool {
    provider == consumer || share.is_some_and(|prefix| consumer.starts_with(prefix))
}

/// [`super::Kernel::wire`] 記下的明確接線：`consumer` 的 `service` 只綁 `provider` 這一列提供的。
pub(crate) struct Wire {
    pub consumer: FiberId,
    pub service: String,
    pub provider: FiberId,
}
