//! 主機級插件樹的內核：fiber 樹、服務、事件、時限、設定。宿主與每條對話的 Rust 組合行程共用。
//!
//! # 怎麼推進
//!
//! 單執行緒、不用 async runtime。狀態轉換一律在 [`Kernel::run`] 裡發生：[`Kernel::mount`]、[`Kernel::dispose`]、
//! [`Kernel::commit`] 與插件經 [`Cx`] 做的登記，都只把 fiber 排進待做。例外是事件派發（[`event`]）：它當場同步呼叫 listener，
//! 但 listener 一樣不會觸發狀態轉換。所以插件的回呼裡不會重入狀態機。
//! 宿主的事件迴圈每次醒來呼叫一次 `run`，睡多久看 [`Kernel::next_deadline`]（宿主再併入過橋服務的 [`Remote::next_deadline`]），醒來後用 [`Kernel::drain_events`] 取走內核的事件寫 log 與稽核。
//!
//! # fiber 的狀態
//!
//! 六種：[`State`]。每次轉換都送一筆 [`KernelEvent::Status`]。
//!
//! - 依賴的服務都在、提供者都 ACTIVE、版本符合宣告的範圍，fiber 才 apply；缺一個就停在 PENDING。
//! - 依賴的實體換了（提供者換手，epoch 變了），已經 ACTIVE 的 fiber 先卸載再重新 apply。
//! - apply 失敗或逾時：已經登記的 effect 全部收掉（回滾），停在 FAILED，送一筆 [`KernelEvent::ApplyFailed`]。這個 fiber 不會自己重來；照設定列掛上的，
//!   要救只能由 [`Kernel::commit`] 提交一棵再要這一列的樹，換一個候選頂替它；不是照設定列掛上的不歸提交管，要換只能收掉再重掛。
//!   apply 回 [`Applied::Disabled`] 也一樣回滾、停在 FAILED，送的是 [`KernelEvent::SelfDisabled`]。
//! - 從沒啟用過的（PENDING）與 FAILED 的 fiber 被收掉時，照樣經過 UNLOADING，收掉它們在啟用之前就登記的 effect，再到 DISPOSED。
//! - 卸載順序：先等依賴自己服務的 fiber 都卸載完（這段期間自己的 listener 與計時器照常被呼叫），再收自己的 effect；
//!   依賴者是自己的祖先、而且已經開始收 effect 的不等，因為它在等這個 fiber 收完。
//!   effect 照登記的反序開始收：同步的當場收完，回 `Pending` 的交錯推進。子 fiber 是父 fiber 的 effect，輪到時只被要求收掉，
//!   實際卸載在之後的步驟；父 fiber 等全部子 fiber 收完才結束卸載。
//!
//! # 錯誤
//!
//! 插件的 apply、poll、listener、計時器、收尾一律回 `Result`，內核接住之後轉成 [`KernelEvent`]，不往外丟。
//! release 建置是 `panic = "abort"`：插件 panic 等於宿主死掉，交給監督行程重起。
//!
//! # 綁定與擁有者
//!
//! 服務表有多份提供者：同名同主體一份，不同主體互不可見。消費者以 uid 綁到提供者實體，epoch 由綁定組成；
//! 擁有者（主體路徑）與前綴檢查、明確接線都在 [`binding`]；政策表、委派與封住在 [`grant`]。
//!
//! # 期望樹與提交
//!
//! 執行期改樹只有一個入口：[`Kernel::commit`]，細節在 [`commit`] 模組。啟動時第一次填樹用 [`Booting::load`]。

pub mod binding;
pub mod commit;
pub mod config;
pub mod cuts;
pub mod deadline;
pub mod event;
mod fiber;
pub mod grant;
pub mod graph;
pub mod leaf;
pub mod remote;
pub mod retry;
pub mod service;

use std::any::Any;
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::json::Value;

pub use binding::{Binding, Subject};
pub use commit::{CommitError, CommitId, Tree};
pub use config::{ConfigError, Fields};
pub use cuts::CutEdge;
pub use deadline::{Applied, Effect, Limits, OnDispose, Step};
pub use event::{Event, EventKey, Flow, Mode, SubscribeOptions, WaterfallEvent};
pub use grant::{Consumer, Denial, Policy, Rule, Scope};
pub use graph::{
    Graph, GraphChange, GraphEntry, Snapshot, StuckEdge, StuckFiber, StuckReason, Subscription,
};
pub use remote::{CallKey, Fault, MethodKind, Progress, Push, Remote};
pub use retry::{RetryBudget, RetryLimits};
pub use service::{Inject, Interval, Provision, Range, SemverError, Service, ServiceKey, Version};

use deadline::Timer;
use event::{Callback, Listener};
use fiber::{Entry, Fiber, Phase, Placement, TreeStep};
use graph::GraphLog;
use service::{Impl, Store};

/// fiber 的編號。fiber 收掉之後編號不會被重用成別的 fiber：舊編號一律查不到。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FiberId {
    index: u32,
    generation: u32,
}

/// fiber 的狀態。PENDING：還沒 apply，或依賴不在。FAILED 也涵蓋自我停用（[`Applied::Disabled`]），要分辨看 [`Health`]。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum State {
    Pending,
    Loading,
    Active,
    Failed,
    Unloading,
    Disposed,
}

/// 插件回給內核的錯。只帶一段給人看的訊息，內核把它放進 [`KernelEvent`]。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginError(pub String);

impl From<&str> for PluginError {
    fn from(message: &str) -> PluginError {
        PluginError(message.to_string())
    }
}

impl From<String> for PluginError {
    fn from(message: String) -> PluginError {
        PluginError(message)
    }
}

impl From<KernelError> for PluginError {
    fn from(error: KernelError) -> PluginError {
        PluginError(error.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KernelError {
    /// 讀了 `inject` 沒宣告的服務。
    Undeclared {
        service: &'static str,
    },
    /// 經 [`Cx`] 讀：宣告了，但這個 fiber 現在沒有 committed 的實體（還沒 apply，或已經卸載）。
    /// 經 [`Kernel::service`] 讀：沒有提供者，或提供者不是 ACTIVE。
    Inactive {
        service: &'static str,
    },
    /// 名稱對、型別不對。
    TypeMismatch {
        service: &'static str,
    },
    /// 介面 id 相同，版本或 schema 雜湊不同。
    ContractMismatch {
        service: &'static str,
        provided: Box<ServiceKey>,
        wanted: Box<ServiceKey>,
    },
    /// 同名的服務已經有人提供（包括自己）。
    AlreadyProvided {
        service: &'static str,
        by: String,
    },
    /// fiber 已經被要求收掉（dispose 過）或正在卸載，不能再登記 effect、服務、listener、計時器或子 fiber；
    /// 完全收掉之後的編號回 [`KernelError::UnknownFiber`]。
    InactiveEffect,
    /// 登記或送出 `internal/` 開頭的事件（包括 [`Kernel::emit`]）。
    Reserved {
        event: &'static str,
    },
    /// 呼叫的入口跟事件型別固定的派發模式不合。`mode` 是型別的模式。
    WrongMode {
        event: &'static str,
        mode: Mode,
    },
    /// 插件 manifest 宣告的事件型別跟用的 Rust 型別不是同一把鍵。
    EventMismatch {
        declared: Box<EventKey>,
        actual: Box<EventKey>,
    },
    /// 編號查不到（已經收掉，或是舊編號）。
    UnknownFiber,
    Config(ConfigError),
    /// `interval` 的間隔是 0。
    ZeroInterval,
    /// 擁有者檢查或授權拒絕了這次綁定、呼叫或委派。
    Denied {
        service: String,
        reason: Denial,
    },
    /// 授權已經失效：主體被封住，或授權所依的綁定沒了。
    Expired,
    /// [`Kernel::set_policy`] 要在掛任何插件之前呼叫。
    PolicyAfterMount,
    /// 明確接線的消費者沒有宣告 `inject` 這個服務。
    NotInjected {
        service: String,
    },
}

impl fmt::Display for KernelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            KernelError::Undeclared { service } => {
                write!(f, "讀服務 {service} 之前沒有在 inject 宣告")
            }
            KernelError::Inactive { service } => write!(f, "服務 {service} 現在不可用"),
            KernelError::TypeMismatch { service } => write!(f, "服務 {service} 的型別不對"),
            KernelError::ContractMismatch {
                service,
                provided,
                wanted,
            } => write!(
                f,
                "服務 {service} 的契約不符：提供者是 {provided}，取用者要 {wanted}"
            ),
            KernelError::AlreadyProvided { service, by } => {
                write!(f, "服務 {service} 已經由 {by} 提供")
            }
            KernelError::InactiveEffect => f.write_str("fiber 已經收掉或正在卸載，不能再登記"),
            KernelError::Reserved { event } => write!(f, "事件 {event} 只給內核用"),
            KernelError::WrongMode { event, mode } => {
                write!(f, "事件 {event} 的派發模式是 {}", mode.name())
            }
            KernelError::EventMismatch { declared, actual } => {
                write!(f, "事件型別不符：manifest 宣告 {declared}，用的是 {actual}")
            }
            KernelError::UnknownFiber => f.write_str("沒有這個 fiber"),
            KernelError::Config(error) => write!(f, "設定不合法：{error}"),
            KernelError::ZeroInterval => f.write_str("interval 的間隔不能是 0"),
            KernelError::Denied { service, reason } => {
                write!(f, "服務 {service} 被拒：{reason}")
            }
            KernelError::Expired => f.write_str("授權已經失效"),
            KernelError::PolicyAfterMount => f.write_str("政策表要在掛插件之前裝"),
            KernelError::NotInjected { service } => {
                write!(f, "沒有宣告 inject 服務 {service}，不能接線")
            }
        }
    }
}

impl From<ConfigError> for KernelError {
    fn from(error: ConfigError) -> KernelError {
        KernelError::Config(error)
    }
}

/// 插件。`apply` 在 fiber 啟用時呼叫，每次重新啟用都會再呼叫一次，插件自己的狀態要在 `apply` 裡重設。
/// 要花時間的就回 [`Applied::Pending`]，之後每次 [`Kernel::run`] 呼叫 `poll`；到了時限先呼叫 `cancel`，再算成 apply 失敗。
/// fiber 被收掉時正在跑的 apply 也會被 `cancel`。
pub trait Plugin {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError>;

    fn poll(&mut self, _cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        Ok(Applied::Done)
    }

    fn cancel(&mut self) {}

    /// apply 超過 [`Limits::apply`] 沒回結果：內核先呼叫 [`Plugin::cancel`]，再呼叫這個，之後算失敗並回滾。預設什麼都不做；
    /// 要分辨「被取代」與「逾時」的插件（例如要殺葉子的，見 [`leaf`]）覆寫它。
    fn timed_out(&mut self) {}
}

type DynBuild = Arc<dyn Fn(&Value) -> Result<Box<dyn Plugin>, ConfigError> + Send + Sync>;

#[derive(Clone)]
pub enum Build {
    Fn(fn(&Value) -> Result<Box<dyn Plugin>, ConfigError>),
    Dyn(DynBuild),
}

impl Build {
    fn call(&self, config: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
        match self {
            Build::Fn(f) => f(config),
            Build::Dyn(f) => f(config),
        }
    }
}

impl PartialEq for Build {
    fn eq(&self, other: &Build) -> bool {
        match (self, other) {
            (Build::Fn(a), Build::Fn(b)) => *a as usize == *b as usize,
            (Build::Dyn(a), Build::Dyn(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }
}

/// 插件的宣告。內核掛上去時複製一份自己擁有，所以不要求 `'static`：編進執行檔的用 `static`，
/// manifest 在執行期載入的用 [`Spec::from_manifest`] 產生。`build` 把設定嚴格解析成插件，解析不過回錯，那一列不 apply。
#[derive(Clone, PartialEq)]
pub struct Spec {
    pub name: Cow<'static, str>,
    pub inject: Cow<'static, [Inject]>,
    /// 必掛：宿主起來時這個插件不是 ACTIVE，就不該起來（[`Kernel::check_required`]）。
    pub required: bool,
    /// mount 與每次提交都當場呼叫，連沒變的列與被拒的提交也可能呼叫，建好的插件可能直接丟掉，所以不能有副作用。
    pub build: Build,
    /// manifest 宣告的事件型別，見 [`event`]。
    pub events: Cow<'static, [EventKey]>,
    /// manifest 宣告提供的服務。葉子列在 apply 成功時照這張提供（[`leaf`]）。
    pub provides: Cow<'static, [Provision]>,
}

impl Spec {
    pub const fn fixed(
        name: &'static str,
        inject: &'static [Inject],
        required: bool,
        build: fn(&Value) -> Result<Box<dyn Plugin>, ConfigError>,
    ) -> Spec {
        Spec {
            name: Cow::Borrowed(name),
            inject: Cow::Borrowed(inject),
            required,
            build: Build::Fn(build),
            events: Cow::Borrowed(&[]),
            provides: Cow::Borrowed(&[]),
        }
    }

    /// 從 manifest 產生 `Spec`。`name` 必填（非空字串）；`inject` 選填（預設空），每一項是 `{"service": 非空字串, "range": 選填字串, "intervals": 區間清單, "optional": 選填的布林（預設 `false`）}`；
    /// `range` 是插件寫的範圍原文，只給訊息用，`intervals` 是葉子從它算出的區間，每段是 `[[主,次,修], [主,次,修] 或 null]`（大於等於前者、小於後者，`null` 是沒有上限）。
    /// 兩個要一起給，只給一個、區間格式不對或上限不大於下限就拒絕；`required` 選填，必須是布林（預設 `false`）。`events` 選填（預設空），每一項是 `{"name": 非空字串, "schemaHash": 選填字串（預設空）, "mode": "emit"｜"serial"｜"waterfall"}`，
    /// `internal/` 開頭或重複的名稱拒絕。
    /// `provides` 選填（預設空），每一項是 `{"name": 非空字串, "version": "主.次.修"}`，重複的名稱拒絕。其他欄位不認得就拒絕，不靜默略過。
    pub fn from_manifest(manifest: &Value, build: Build) -> Result<Spec, ConfigError> {
        config::reject_js_expr(manifest)?;
        let mut fields = Fields::new(manifest)?;
        let name = fields.str("name")?.to_string();
        if name.is_empty() {
            return Err(ConfigError("name 不能是空字串".to_string()));
        }
        let required = fields.opt_bool("required")?.unwrap_or(false);
        let mut inject = Vec::new();
        match fields.value("inject") {
            None => {}
            Some(Value::Array(items)) => {
                for (i, item) in items.iter().enumerate() {
                    let at = |e: ConfigError| ConfigError(format!("inject[{i}]：{e}"));
                    let mut f = Fields::new(item).map_err(at)?;
                    let service = f.str("service").map_err(at)?;
                    if service.is_empty() {
                        return Err(at(ConfigError("service 不能是空字串".to_string())));
                    }
                    let range = parse_range(&mut f).map_err(at)?;
                    let optional = f.opt_bool("optional").map_err(at)?.unwrap_or(false);
                    let host = match f.opt_str("provider").map_err(at)? {
                        None => false,
                        Some("host") => true,
                        Some(other) => {
                            return Err(at(ConfigError(format!(
                                "provider 只認 \"host\"，收到「{other}」"
                            ))))
                        }
                    };
                    f.finish().map_err(at)?;
                    let item = Inject::owned(service, range);
                    let item = if optional { item.optional() } else { item };
                    inject.push(if host { item.host() } else { item });
                }
            }
            Some(_) => return Err(ConfigError("inject 必須是陣列".to_string())),
        }
        let events = parse_events(fields.value("events"))?;
        let provides = parse_provides(fields.value("provides"))?;
        fields.finish()?;
        Ok(Spec {
            name: Cow::Owned(name),
            inject: Cow::Owned(inject),
            required,
            build,
            events: Cow::Owned(events),
            provides: Cow::Owned(provides),
        })
    }

    /// `name` 有一項宣告成選配，就整個當選配。
    pub(crate) fn optional(&self, name: &str) -> bool {
        self.inject.iter().any(|i| i.optional && i.name == name)
    }

    pub(crate) fn build_plugin(&self, config: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
        self.build.call(config)
    }
}

fn parse_range(f: &mut Fields<'_>) -> Result<Option<Range>, ConfigError> {
    let bad = |message: &str| ConfigError(message.to_string());
    let (text, intervals) = match (f.opt_str("range")?, f.value("intervals")) {
        (None, None) => return Ok(None),
        (Some(text), Some(Value::Array(intervals))) => (text, intervals),
        (Some(_), Some(_)) => return Err(bad("intervals 必須是陣列")),
        (Some(_), None) => return Err(bad("有 range 卻沒有 intervals")),
        (None, Some(_)) => return Err(bad("有 intervals 卻沒有 range")),
    };
    let intervals = intervals
        .iter()
        .map(parse_interval)
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| {
            bad("intervals 每一段要是 [[主,次,修], [主,次,修] 或 null]，上限要大於下限")
        })?;
    Ok(Some(Range {
        text: Cow::Owned(text.to_string()),
        intervals: Cow::Owned(intervals),
    }))
}

fn parse_interval(value: &Value) -> Option<Interval> {
    let version = |value: &Value| match value.as_array()?.as_slice() {
        [major, minor, patch] => Some(Version {
            major: major.as_u64()?,
            minor: minor.as_u64()?,
            patch: patch.as_u64()?,
        }),
        _ => None,
    };
    let [lo, hi] = value.as_array()?.as_slice() else {
        return None;
    };
    let lo = version(lo)?;
    let hi = match hi {
        Value::Null => None,
        hi => Some(version(hi).filter(|hi| *hi > lo)?),
    };
    Some(Interval { lo, hi })
}

fn parse_provides(declared: Option<&Value>) -> Result<Vec<Provision>, ConfigError> {
    let items = match declared {
        None => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(ConfigError("provides 必須是陣列".to_string())),
    };
    let mut provides: Vec<Provision> = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        let at = |e: ConfigError| ConfigError(format!("provides[{i}]：{e}"));
        let bad = |message: String| at(ConfigError(message));
        let mut f = Fields::new(item).map_err(at)?;
        let name = f.str("name").map_err(at)?;
        if name.is_empty() {
            return Err(bad("name 不能是空字串".to_string()));
        }
        if provides.iter().any(|p| p.name == name) {
            return Err(bad(format!("服務 {name} 宣告了兩次")));
        }
        let version = f.str("version").map_err(at)?;
        let version = Version::parse(version).map_err(|e| bad(e.0))?;
        f.finish().map_err(at)?;
        let name = service::intern(name).ok_or_else(|| bad("宣告過的服務名太多".to_string()))?;
        provides.push(Provision { name, version });
    }
    Ok(provides)
}

fn parse_events(declared: Option<&Value>) -> Result<Vec<EventKey>, ConfigError> {
    let items = match declared {
        None => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(ConfigError("events 必須是陣列".to_string())),
    };
    let mut events: Vec<EventKey> = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        let at = |e: ConfigError| ConfigError(format!("events[{i}]：{e}"));
        let bad = |message: String| at(ConfigError(message));
        let mut f = Fields::new(item).map_err(at)?;
        let name = f.str("name").map_err(at)?.to_string();
        if name.is_empty() || name.starts_with(event::RESERVED_PREFIX) {
            return Err(bad(format!("事件名「{name}」不能用")));
        }
        if events.iter().any(|k| k.name == name) {
            return Err(bad(format!("事件 {name} 宣告了兩次")));
        }
        let schema_hash = f
            .opt_str("schemaHash")
            .map_err(at)?
            .unwrap_or("")
            .to_string();
        let mode = f.str("mode").map_err(at)?;
        let mode = Mode::parse(mode).ok_or_else(|| bad(format!("不認得的派發模式「{mode}」")))?;
        f.finish().map_err(at)?;
        events.push(EventKey {
            name: Cow::Owned(name),
            schema_hash: Cow::Owned(schema_hash),
            mode,
        });
    }
    Ok(events)
}

/// 啟動時照設定掛樹用的一列。`disabled` 的列不掛；停用的 group 整棵子樹都不掛。
#[derive(Clone)]
pub enum Row {
    Plugin {
        spec: Arc<Spec>,
        config: Value,
        disabled: bool,
    },
    /// `owner` 有值，這個 group 底下整棵子樹的主體換成它（一人一份：同一份列對每個擁有者各掛一個 group，見 [`Row::per_owner`]）；
    /// 沒有就承自父層。
    Group {
        name: &'static str,
        disabled: bool,
        owner: Option<Subject>,
        rows: Vec<Row>,
    },
}

impl Row {
    /// 由範本（同一批列）對每個擁有者生出一個 group，每個 group 的主體是那個擁有者。
    pub fn per_owner(name: &'static str, owners: &[Subject], rows: &[Row]) -> Vec<Row> {
        owners
            .iter()
            .map(|owner| Row::Group {
                name,
                disabled: false,
                owner: Some(owner.clone()),
                rows: rows.to_vec(),
            })
            .collect()
    }
}

/// 內核送給宿主的事件。宿主決定哪些寫 log、哪些寫稽核。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KernelEvent {
    Status {
        fiber: FiberId,
        name: String,
        from: State,
        to: State,
    },
    /// 設定解析不過，那一列沒有掛上去。
    ConfigRejected {
        parent: FiberId,
        name: String,
        error: String,
    },
    /// apply 或 poll 回錯、或逾時。回滾在這筆事件之後開始，
    /// 收完時 fiber 轉到 FAILED（看 `Status`）。
    ApplyFailed {
        fiber: FiberId,
        name: String,
        error: String,
    },
    SelfDisabled {
        fiber: FiberId,
        name: String,
        reason: String,
    },
    /// 一個 effect 的收尾回錯或逾時；其他收尾照跑。
    DisposeFailed {
        fiber: FiberId,
        name: String,
        label: String,
        error: String,
    },
    /// 一列用某份輸入 apply 失敗了一次。`fingerprint` 是這份輸入的編號，`count` 是這一列用它累計失敗幾次（含這次）。
    FailureRecorded {
        fiber: FiberId,
        name: String,
        fingerprint: u64,
        count: u32,
    },
    /// 重試預算用完（見 [`retry`]）：這一列這次不 apply，停在 FAILED。
    RetryExhausted { fiber: FiberId, name: String },
    /// listener 回錯，或派發途中被重入、這一次沒有呼叫（`error` 寫明是哪一種）。
    ListenerFailed {
        fiber: FiberId,
        name: String,
        event: &'static str,
        error: String,
    },
    /// waterfall 停在 `fiber` 的 listener（同一次先送過它的 `ListenerFailed`）。`completed` 是之前做完幾個，
    /// `output` 是停下前的值（[`Flow::Stopped`]）的 [`WaterfallEvent::record`]。
    WaterfallStopped {
        fiber: FiberId,
        name: String,
        event: &'static str,
        completed: usize,
        output: String,
    },
    TimerFailed {
        fiber: FiberId,
        name: String,
        label: String,
        error: String,
    },
    /// 一次同步呼叫超過 [`Limits::slow_callback`]。`what` 是 apply、poll、收尾或計時器的 label，或事件名稱。
    SlowCallback {
        fiber: FiberId,
        name: String,
        what: String,
        elapsed: Duration,
    },
    /// 提供者的版本不符合依賴者宣告的範圍，那個依賴算不在。同一個 fiber 對同一個實體只送一次。
    ContractMismatch {
        fiber: FiberId,
        name: String,
        service: String,
        range: String,
        version: Option<String>,
    },
    /// [`Kernel::authorize`] 或 `Cx::delegate` 回了 [`KernelError::Denied`]（稽核用）。
    AccessDenied {
        fiber: FiberId,
        name: String,
        service: String,
        reason: Denial,
    },
    /// `from` 把 `service` 的授權委派給子 fiber `to`（稽核用）；`name` 是子 fiber 的名字。
    Delegated {
        from: FiberId,
        to: FiberId,
        name: String,
        service: String,
    },
    /// [`Kernel::seal`] 封住了這個主體前綴。
    Sealed { prefix: String },
    /// 綁定被擁有者檢查或政策表拒絕（稽核用）：`name` 這個 fiber 的 `service` 不能綁到 `provider`。
    /// 同一個 fiber 對同一個提供者只送一次。
    BindingDenied {
        fiber: FiberId,
        name: String,
        service: String,
        provider: String,
    },
    /// 這個 fiber 看得到的同名提供者不只一個，又沒有明確接線；它停在 PENDING。`providers` 是那些提供者 fiber 的名字。
    /// 同一個 fiber 對同一個服務只送一次，等到解析成功才重新計。
    Ambiguous {
        fiber: FiberId,
        name: String,
        service: String,
        providers: Vec<String>,
    },
    /// [`Kernel::commit`] 同步拒絕了這棵樹，什麼都沒動。
    CommitRejected { error: String },
    /// 這次提交的候選都健康，已經切換：舊版開始卸載。
    Committed { commit: CommitId },
    /// 這次提交的候選有失敗、或沒能穩定成 ACTIVE：候選收掉，舊版沒動。
    CommitFailed { commit: CommitId, error: String },
    /// 一次推進做到 [`Limits::max_steps`] 步還有剩，剩下的留到下一次推進。`run` 裡推進不只一次，所以一次 `run` 可能送不只一筆。
    Overrun,
    /// 換樹之後連續 [`Limits::tree`] 沒有一列往前走、整棵樹還沒收斂（[`Kernel::tree_stuck`]，組合行程判、組合行程送）。`fibers` 是那時還沒收斂的列；
    /// 送完這一筆組合行程就殺葉子。
    TreeStuck {
        elapsed: Duration,
        fibers: Vec<StuckFiber>,
    },
}

/// 給人看的健康狀態：比 [`State`] 多說為什麼不是 ACTIVE。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Health {
    Active,
    Loading,
    Unloading,
    /// 等這些服務（沒有提供者、提供者不是 ACTIVE，或版本不符）。`missing` 是空的，表示依賴都在、還沒輪到 apply。
    Waiting {
        missing: Vec<String>,
    },
    Failed(String),
    /// 插件自己決定不啟用，跟失敗、跟設定裡的停用分開。
    SelfDisabled(String),
    /// 主體被 [`Kernel::seal`] 封住：不會再 apply。
    Sealed,
    Disposed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FiberReport {
    pub id: FiberId,
    pub name: String,
    pub parent: Option<FiberId>,
    pub required: bool,
    pub state: State,
    pub health: Health,
}

/// [`Kernel::check_required`] 找到的一筆問題。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequiredProblem {
    /// 掛上了，但不是 ACTIVE（等依賴、失敗、自我停用…）。
    NotActive { name: String, health: Health },
    /// 設定解析不過，那一列沒掛。
    Rejected { name: String, error: String },
    /// 設定把這一列或它所在的 group 停用。
    Off { name: String },
}

#[derive(Debug, Clone)]
enum Reject {
    Off,
    Config(String),
}

#[derive(Debug, Clone)]
struct Rejected {
    parent: FiberId,
    name: String,
    required: bool,
    reason: Reject,
}

struct Slot {
    generation: u32,
    fiber: Option<Fiber>,
}

/// 還沒開始跑的樹：只有它能 [`Booting::load`] 第一次填樹，之後 [`Booting::start`] 換成 [`Kernel`]。
/// `Kernel` 本身沒有 `load`，樹開始跑之後換列走 [`Kernel::commit`]。
///
/// 能用 `load` 的只有 `Booting`：
///
/// ```
/// use std::time::Instant;
/// use nexus_host::kernel::{Booting, Limits};
///
/// let mut booting = Booting::new(Limits::default(), Instant::now());
/// let root = booting.root();
/// booting.load(root, &[]).unwrap();
/// let _running = booting.start();
/// ```
///
/// 開始跑之後的 `Kernel` 呼叫不到它：
///
/// ```compile_fail
/// use std::time::Instant;
/// use nexus_host::kernel::{Booting, Limits};
///
/// let booting = Booting::new(Limits::default(), Instant::now());
/// let mut running = booting.start();
/// let root = running.root();
/// running.load(root, &[]).unwrap();
/// ```
pub struct Booting(Kernel);

impl Booting {
    pub fn new(limits: Limits, now: Instant) -> Booting {
        Booting(Kernel::new(limits, now))
    }

    /// 啟動時第一次照設定在 `parent` 底下掛一整批列。解析不過的列寫一筆 [`KernelEvent::ConfigRejected`]，其他列照掛，
    /// 被拒與被停用的列記給 [`Kernel::check_required`] 用。會繞成一圈的選配依賴在這裡切掉（[`cuts`]）；分幾次 `load` 的，每次只看自己那一批。
    pub fn load(&mut self, parent: FiberId, rows: &[Row]) -> Result<(), KernelError> {
        let subject = self.0.subject(parent).ok_or(KernelError::UnknownFiber)?;
        let (rows, cuts) = cuts::cut_cycles(rows, &subject);
        self.0.load_rows(parent, &rows)?;
        self.0.log_cuts(&cuts);
        self.0.cuts.extend(cuts);
        Ok(())
    }

    /// 同 [`Kernel::mount`]。
    pub fn mount(
        &mut self,
        parent: FiberId,
        spec: &Spec,
        config: Value,
    ) -> Result<FiberId, KernelError> {
        self.0.mount(parent, spec, config)
    }

    /// 同 [`Kernel::dispose`]。
    pub fn dispose(&mut self, id: FiberId) -> Result<(), KernelError> {
        self.0.dispose(id)
    }

    /// 同 [`Kernel::commit`]。
    pub fn commit(&mut self, tree: &Tree) -> Result<CommitId, CommitError> {
        self.0.commit(tree)
    }

    /// 結束啟動：回傳的 [`Kernel`] 沒有 `load`。
    pub fn start(self) -> Kernel {
        self.0
    }
}

impl std::ops::Deref for Booting {
    type Target = Kernel;
    fn deref(&self) -> &Kernel {
        &self.0
    }
}

impl std::ops::DerefMut for Booting {
    fn deref_mut(&mut self) -> &mut Kernel {
        &mut self.0
    }
}

pub struct Kernel {
    slots: Vec<Slot>,
    free: Vec<u32>,
    root: FiberId,
    store: Store,
    listeners: Vec<Listener>,
    next_listener: u64,
    timers: HashMap<u64, Timer>,
    next_timer: u64,
    dirty: VecDeque<FiberId>,
    events: Vec<KernelEvent>,
    rejected: Vec<Rejected>,
    commit: Option<commit::Commit>,
    next_commit: u64,
    cuts: Vec<CutEdge>,
    wires: Vec<binding::Wire>,
    graph_log: GraphLog,
    grants: grant::Grants,
    retries: retry::Retries,
    limits: Limits,
    now: Instant,
    log: Box<dyn FnMut(&str)>,
}

impl Kernel {
    /// 只有根 fiber 的一棵樹。根 fiber 沒有插件，一開始就是 ACTIVE。
    pub fn new(limits: Limits, now: Instant) -> Kernel {
        let mut kernel = Kernel {
            slots: Vec::new(),
            free: Vec::new(),
            root: FiberId {
                index: 0,
                generation: 0,
            },
            store: Store::default(),
            listeners: Vec::new(),
            next_listener: 0,
            timers: HashMap::new(),
            next_timer: 0,
            dirty: VecDeque::new(),
            events: Vec::new(),
            rejected: Vec::new(),
            commit: None,
            next_commit: 0,
            cuts: Vec::new(),
            wires: Vec::new(),
            graph_log: GraphLog::default(),
            grants: grant::Grants::default(),
            retries: retry::Retries::default(),
            limits,
            now,
            log: Box::new(|line| errln!("kernel: {line}")),
        };
        let mut root = Fiber::new(
            "root".to_string(),
            None,
            Vec::new(),
            false,
            None,
            Value::Null,
            None,
        );
        root.state = State::Active;
        root.target = Some(Vec::new());
        root.loaded = Some(Vec::new());
        kernel.root = kernel.alloc(root);
        kernel
    }

    /// 換掉寫 log 的地方（預設寫 stderr）。
    pub fn set_log(&mut self, log: impl FnMut(&str) + 'static) {
        self.log = Box::new(log);
    }

    pub fn root(&self) -> FiberId {
        self.root
    }

    /// 在 `parent` 底下掛一個插件，回新 fiber 的編號；設定解析不過回錯，什麼都不掛。apply 在下一次 `run` 才發生。
    pub fn mount(
        &mut self,
        parent: FiberId,
        spec: &Spec,
        config: Value,
    ) -> Result<FiberId, KernelError> {
        self.mount_spec(parent, &Arc::new(spec.clone()), config)
    }

    /// 收掉一個 fiber 與它底下的整棵子樹，下一次 `run` 才真的卸載；重複呼叫沒有作用。
    /// 收根 fiber 就是收整棵樹，之後這個 `Kernel` 不能再掛任何東西。
    pub fn dispose(&mut self, id: FiberId) -> Result<(), KernelError> {
        self.fiber(id).ok_or(KernelError::UnknownFiber)?;
        self.request_dispose(id);
        Ok(())
    }

    /// 葉子換世代時，把葉子擁有的這些 fiber 一次卸掉重來。每個都在這次呼叫裡進卸載、
    /// 它們提供的實體隨之移除，綁著它們的消費者重新解析；各記一筆綁定圖紀錄，跟平常的卸載一樣。卸完之後同一個 fiber
    /// 照原來的設定與明確接線再 apply 一次（編號與接線都留著）。呼叫回來時，不必等葉子的步驟都做完了：這些 fiber 的 effect
    /// 看到的是葉子已經換世代（見 [`leaf::LeafLink::revoke`]）。不認得的編號略過；失敗或停用的 fiber 不會被救回來。
    /// 重新 apply 要花重試預算（見 [`retry`]）；要不到時這些 fiber 卸掉之後停在 FAILED。
    pub fn revoke(&mut self, ids: &[FiberId]) {
        self.admit_restart(ids);
        for &id in ids {
            if let Some(f) = self.fiber_mut(id) {
                f.stale = true;
                self.dirty.push_back(id);
            }
        }
        self.settle();
        self.poll_pending();
        self.settle();
    }

    /// 以框架的身分送一個 emit 事件；跟插件經 [`Cx::emit`] 送的一樣派發，只是送出方是空主體。同步：回來之前每個
    /// listener 都已經呼叫過，在 `run` 之外也一樣。名稱以 `internal/` 開頭回 [`KernelError::Reserved`]，
    /// `E` 的模式不是 emit 回 [`KernelError::WrongMode`]。
    pub fn emit<E: Event>(&mut self, event: &E) -> Result<(), KernelError> {
        self.check_event::<E>(None, |m| m == Mode::Emit)?;
        self.dispatch_notify(&Subject::root(), event);
        Ok(())
    }

    /// 同 [`Kernel::emit`]，送 serial 事件。
    pub fn serial<E: Event>(&mut self, event: &E) -> Result<(), KernelError> {
        self.check_event::<E>(None, |m| m == Mode::Serial)?;
        self.dispatch_notify(&Subject::root(), event);
        Ok(())
    }

    /// 同 [`Kernel::emit`]，送 waterfall 事件，回走完或停下時的值。
    pub fn waterfall<E: WaterfallEvent>(&mut self, value: E) -> Result<Flow<E>, KernelError> {
        self.check_event::<E>(None, |m| m == Mode::Waterfall)?;
        Ok(self.dispatch_waterfall(&Subject::root(), value))
    }

    /// 以框架的身分讀一個服務：不經 `inject`，只要主機層（空主體）的提供者是 ACTIVE。別的主體的提供者用 [`Kernel::service_for`]。
    pub fn service<S: Service>(&self) -> Result<&S, KernelError> {
        self.service_for(&Subject::root())
    }

    /// 同 [`Kernel::service`]，讀的是 `subject` 這個主體自己的提供者。主體被封住回 [`KernelError::Expired`]，
    /// 政策表沒讓宿主讀回 [`KernelError::Denied`]。
    pub fn service_for<S: Service>(&self, subject: &Subject) -> Result<&S, KernelError> {
        let uid = self.host_uid(S::NAME, subject)?;
        service::downcast(
            self.store
                .get(uid)
                .ok_or(KernelError::Inactive { service: S::NAME })?,
        )
    }

    /// 規則同 [`Kernel::service`]。改動不會通知依賴者。
    pub fn service_mut<S: Service>(&mut self) -> Result<&mut S, KernelError> {
        let uid = self.host_uid(S::NAME, &Subject::root())?;
        service::downcast_mut(
            self.store
                .get_mut(uid)
                .ok_or(KernelError::Inactive { service: S::NAME })?,
        )
    }

    /// 照名字取一個用 [`Cx::expose`] 提供、提供者是 ACTIVE 的服務，連同它這次 provide 的 uid：uid 變了就是換了一個實體。
    pub fn remote(&mut self, name: &str) -> Option<(u64, &mut dyn Remote)> {
        let uid = self
            .visible_uid(name, &Subject::root())
            .filter(|uid| self.host_allows(*uid))?;
        let imp = self.store.get_mut(uid)?;
        let as_remote = imp.remote?;
        Some((uid, as_remote(imp.value.as_mut())?))
    }

    /// 每一個提供者是 ACTIVE 的過橋服務各叫一次 `f(名字, 服務)`。
    pub fn for_each_remote(&mut self, mut f: impl FnMut(&'static str, &mut dyn Remote)) {
        let slots = &self.slots;
        let grants = &self.grants;
        for (_, imp) in self.store.iter_mut() {
            let Some(as_remote) = imp.remote else {
                continue;
            };
            let active = slots
                .get(imp.owner.index as usize)
                .filter(|slot| slot.generation == imp.owner.generation)
                .and_then(|slot| slot.fiber.as_ref())
                .is_some_and(|fiber| {
                    fiber.state == State::Active && !grants.subject_sealed(&fiber.subject)
                });
            if !active {
                continue;
            }
            if let Some(remote) = as_remote(imp.value.as_mut()) {
                f(imp.name, remote);
            }
        }
    }

    /// 推進到 `now`：先做記下來的轉換，再 poll 回 `Pending` 的工作（逾時的取消），再跑到期的計時器，最後把這些引起的轉換做完。
    pub fn run(&mut self, now: Instant) {
        self.now = now;
        self.settle();
        self.poll_pending();
        self.fire_timers();
        self.settle();
        if self.resolve_commit() {
            self.settle();
        }
    }

    /// 下一次至少要在什麼時候呼叫 `run`。還有待做的轉換就回上一次 `run` 的時間（已經過去了，等於立刻）。
    /// 回 `Pending` 的工作只貢獻自己的時限，不是下一次該 poll 的時間：到了時限直接取消、不再 poll。
    /// 所以宿主要在這些工作可以推進時（例如 fd 可讀寫）另外呼叫 `run`。
    pub fn next_deadline(&self) -> Option<Instant> {
        if !self.dirty.is_empty() || (self.commit.is_some() && !self.commit_busy()) {
            return Some(self.now);
        }
        let mut next: Option<Instant> = None;
        let mut take = |t: Instant| next = Some(next.map_or(t, |n| n.min(t)));
        for timer in self.timers.values() {
            take(timer.due);
        }
        for fiber in self.fibers() {
            match &fiber.phase {
                Phase::Loading { deadline } => take(*deadline),
                Phase::Disposing { pending } => {
                    for p in pending {
                        if let fiber::PendingDispose::Effect { deadline, .. } = p {
                            take(*deadline);
                        }
                    }
                }
                Phase::Idle | Phase::WaitDependents => {}
            }
        }
        next
    }

    /// 沒有記下來沒做的轉換，沒有 fiber 在載入或卸載途中，也沒有提交還沒切換或失敗。
    pub fn is_settled(&self) -> bool {
        self.idle() && self.commit.is_none()
    }

    fn idle(&self) -> bool {
        self.dirty.is_empty() && self.fibers().all(|f| matches!(f.phase, Phase::Idle))
    }

    pub fn drain_events(&mut self) -> Vec<KernelEvent> {
        std::mem::take(&mut self.events)
    }

    /// 收掉了或是舊編號回 `None`。
    pub fn state(&self, id: FiberId) -> Option<State> {
        self.fiber(id).map(|f| f.state)
    }

    /// 樹上每個 fiber 的狀態，照槽位順序；收掉過 fiber 之後，順序跟建立的先後不一定一致。
    pub fn report(&self) -> Vec<FiberReport> {
        let mut out = Vec::new();
        for (index, slot) in self.slots.iter().enumerate() {
            if let Some(f) = &slot.fiber {
                let id = FiberId {
                    index: index as u32,
                    generation: slot.generation,
                };
                out.push(FiberReport {
                    id,
                    name: f.name.clone(),
                    parent: f.parent,
                    required: f.required,
                    state: f.state,
                    health: self.health(id),
                });
            }
        }
        out
    }

    /// 必掛的插件都 ACTIVE 才回 `Ok`。回錯時列出每一個不是 ACTIVE 的、設定解析不過的，以及被設定停用的必掛列。
    /// 要在樹穩定之後（[`Kernel::is_settled`]）才有意義。
    pub fn check_required(&self) -> Result<(), Vec<RequiredProblem>> {
        let mut problems = Vec::new();
        for report in self.report() {
            if report.required && report.health != Health::Active {
                problems.push(RequiredProblem::NotActive {
                    name: report.name.clone(),
                    health: report.health,
                });
            }
        }
        for r in self.rejected.iter().filter(|r| r.required) {
            problems.push(match &r.reason {
                Reject::Off => RequiredProblem::Off {
                    name: r.name.clone(),
                },
                Reject::Config(error) => RequiredProblem::Rejected {
                    name: r.name.clone(),
                    error: error.clone(),
                },
            });
        }
        if problems.is_empty() {
            Ok(())
        } else {
            Err(problems)
        }
    }

    /// 明確接線：`consumer` 的 `service` 只綁 `provider` 這一列（fiber）提供的實體，取代自動解析。
    /// 任一邊被封住回 [`KernelError::Expired`]。擁有者檢查或政策表不讓消費者綁，回 [`KernelError::Denied`]、送一筆 [`KernelEvent::BindingDenied`]，接線不記；
    /// 提供者還沒提供這個服務時先記下，等提供了才查，查不過一樣送 `BindingDenied`、消費者停在 PENDING。
    /// 同一個消費者同一個服務再接一次是換接線。已經綁了的消費者，綁的實體正好是接線指的那一列提供的就不動；指向別列，綁定失效、重新解析。
    pub fn wire(
        &mut self,
        consumer: FiberId,
        service: &str,
        provider: FiberId,
    ) -> Result<(), KernelError> {
        let c = self.fiber(consumer).ok_or(KernelError::UnknownFiber)?;
        self.fiber(provider).ok_or(KernelError::UnknownFiber)?;
        if self.is_sealed(consumer) || self.is_sealed(provider) {
            return Err(KernelError::Expired);
        }
        if !c.inject.iter().any(|(n, _)| n == service) {
            return Err(KernelError::NotInjected {
                service: service.to_string(),
            });
        }
        if let Some(uid) = self.store.of_owner(service, provider) {
            if !self.may_bind_uid(consumer, uid) {
                let provider_name = self.fiber_name(provider);
                let name = self.fiber_name(consumer);
                self.push_event(KernelEvent::BindingDenied {
                    fiber: consumer,
                    name,
                    service: service.to_string(),
                    provider: provider_name,
                });
                return Err(self.denied(consumer, service, provider));
            }
        }
        self.wires
            .retain(|w| !(w.consumer == consumer && w.service == service));
        self.wires.push(binding::Wire {
            consumer,
            service: service.to_string(),
            provider,
        });
        self.graph_log.append(GraphChange::Wired {
            consumer,
            service: service.to_string(),
            provider,
        });
        self.dirty.push_back(consumer);
        Ok(())
    }

    /// 現在這棵期望樹為了不繞成一圈切掉的選配依賴（[`cuts`]）；提交切換了才換成新的那一份。
    pub fn cut_edges(&self) -> &[CutEdge] {
        &self.cuts
    }

    fn log_cuts(&mut self, cuts: &[CutEdge]) {
        for cut in cuts {
            (self.log)(&cut.to_string());
        }
    }

    /// 現在記著的明確接線 `(消費者, 服務名, 提供者那一列)`，照記下的先後；fiber 收掉時跟它有關的接線一起清掉。
    pub fn wires(&self) -> Vec<(FiberId, String, FiberId)> {
        self.wires
            .iter()
            .map(|w| (w.consumer, w.service.clone(), w.provider))
            .collect()
    }

    /// 拿掉 [`Kernel::wire`] 記的接線，之後解析回到自動；本來沒有回 `false`。已經綁了的消費者留在原綁定上，
    /// 要等綁定失效、重新解析時才照自動解析。
    pub fn unwire(&mut self, consumer: FiberId, service: &str) -> bool {
        let before = self.wires.len();
        self.wires
            .retain(|w| !(w.consumer == consumer && w.service == service));
        let removed = self.wires.len() != before;
        if removed {
            self.graph_log.append(GraphChange::Unwired {
                consumer,
                service: service.to_string(),
            });
            self.dirty.push_back(consumer);
        }
        removed
    }

    /// 綁定圖：每個已經 apply 的消費者的每一條綁定，照消費者槽位順序。
    pub fn bindings(&self) -> Vec<Binding> {
        let mut out = Vec::new();
        for id in self.ids() {
            let Some(f) = self.fiber(id).filter(|f| f.loaded.is_some()) else {
                continue;
            };
            for (service, uid) in &f.committed {
                if let Some(imp) = self.store.get(*uid) {
                    out.push(Binding {
                        consumer: id,
                        service: service.clone(),
                        provider: imp.owner,
                        uid: *uid,
                    });
                }
            }
        }
        out
    }

    /// 綁定圖變動的只增紀錄，照發生的先後；唯讀。
    pub fn graph_log(&self) -> &[GraphEntry] {
        self.graph_log.entries()
    }

    /// 當下的圖：綁定、明確接線、訂閱。由 [`Kernel::graph_log`] 重放得到的圖與它相等。
    pub fn graph(&self) -> Graph {
        Graph {
            bindings: self.bindings(),
            wires: self.wires(),
            subscriptions: self
                .listeners
                .iter()
                .map(|l| Subscription {
                    owner: l.owner,
                    id: l.id,
                    event: l.name,
                })
                .collect(),
        }
        .sorted()
    }

    /// 診斷快照：當下的圖，加上卡住的邊（還停在 PENDING 的消費者解析不到的依賴）。
    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            graph: self.graph(),
            stuck: self.stuck_edges(),
        }
    }

    /// 綁著 `provider` 這一列提供的實體的消費者（反向邊）。
    pub fn dependents_of(&self, provider: FiberId) -> Vec<FiberId> {
        let mut out = Vec::new();
        for imp in self.store.values().filter(|i| i.owner == provider) {
            out.extend(imp.dependents.iter().copied());
        }
        out.sort_by_key(|f| (f.index, f.generation));
        out.dedup();
        out
    }

    pub fn subject(&self, id: FiberId) -> Option<Subject> {
        self.fiber(id).map(|f| f.subject.clone())
    }

    fn denied(&self, consumer: FiberId, service: &str, provider: FiberId) -> KernelError {
        let subject = |id| {
            self.fiber(id)
                .map_or_else(Subject::root, |f| f.subject.clone())
        };
        let share = self
            .store
            .of_owner(service, provider)
            .and_then(|uid| self.store.get(uid))
            .and_then(|imp| imp.share.as_ref());
        let owned = binding::may_bind(&subject(consumer), &subject(provider), share);
        let (consumer, provider) = (subject(consumer).to_string(), subject(provider).to_string());
        KernelError::Denied {
            service: service.to_string(),
            reason: if owned {
                Denial::Policy { consumer, provider }
            } else {
                Denial::Owner { consumer, provider }
            },
        }
    }

    pub(crate) fn may_bind_uid(&self, consumer: FiberId, uid: u64) -> bool {
        let (Some(c), Some(imp)) = (self.fiber(consumer), self.store.get(uid)) else {
            return false;
        };
        binding::may_bind(&c.subject, &imp.subject, imp.share.as_ref())
            && self.policy_allows(consumer, uid)
    }

    pub(crate) fn push_event(&mut self, event: KernelEvent) {
        self.events.push(event);
    }

    pub(crate) fn tree_position(&self, id: FiberId) -> Vec<TreeStep> {
        let mut path = Vec::new();
        let mut at = self.fiber(id);
        while let Some(f) = at {
            path.push(TreeStep {
                candidate: f.candidate.is_some(),
                placement: f.placement,
            });
            at = f.parent.and_then(|p| self.fiber(p));
        }
        path.reverse();
        path
    }

    pub(crate) fn fiber_name(&self, id: FiberId) -> String {
        self.fiber(id)
            .map_or_else(|| "?".to_string(), |f| f.name.clone())
    }

    fn load_rows(&mut self, parent: FiberId, rows: &[Row]) -> Result<(), KernelError> {
        self.can_register(parent)?;
        let first = self.next_row_under(parent);
        for (index, row) in (first..).zip(rows) {
            match row {
                Row::Plugin {
                    spec,
                    disabled: true,
                    ..
                } => {
                    self.rejected.push(Rejected {
                        parent,
                        name: spec.name.to_string(),
                        required: spec.required,
                        reason: Reject::Off,
                    });
                }
                Row::Plugin {
                    spec,
                    config,
                    disabled: false,
                } => match self.mount_spec(parent, spec, config.clone()) {
                    Ok(id) => {
                        if let Some(f) = self.fiber_mut(id) {
                            f.key = Some(spec.name.to_string());
                            f.placement = Placement::Row(index);
                        }
                    }
                    Err(error) => {
                        let error = error.to_string();
                        self.push_event(KernelEvent::ConfigRejected {
                            parent,
                            name: spec.name.to_string(),
                            error: error.clone(),
                        });
                        self.rejected.push(Rejected {
                            parent,
                            name: spec.name.to_string(),
                            required: spec.required,
                            reason: Reject::Config(error),
                        });
                    }
                },
                Row::Group {
                    disabled: true,
                    rows,
                    ..
                } => self.reject_off(parent, rows),
                Row::Group {
                    name,
                    disabled: false,
                    owner,
                    rows,
                } => {
                    let id = self.mount_group(parent, name, rows.clone(), owner.clone());
                    if let Some(f) = self.fiber_mut(id) {
                        f.placement = Placement::Row(index);
                    }
                }
            }
        }
        Ok(())
    }

    fn next_row_under(&self, parent: FiberId) -> u32 {
        let Some(p) = self.fiber(parent) else {
            return 0;
        };
        p.entries
            .iter()
            .filter_map(|e| match e {
                fiber::Entry::Child(c) => self.fiber(*c),
                _ => None,
            })
            .filter(|c| c.alive && c.candidate == p.candidate)
            .filter_map(|c| match c.placement {
                Placement::Row(row) => Some(row + 1),
                Placement::Mounted(_) => None,
            })
            .max()
            .unwrap_or(0)
    }

    /// 停用的 group 底下的必掛列一樣要記下來，否則 `check_required` 看不到它們沒掛。
    fn reject_off(&mut self, parent: FiberId, rows: &[Row]) {
        for row in rows {
            match row {
                Row::Plugin { spec, .. } => self.rejected.push(Rejected {
                    parent,
                    name: spec.name.to_string(),
                    required: spec.required,
                    reason: Reject::Off,
                }),
                Row::Group { rows, .. } => self.reject_off(parent, rows),
            }
        }
    }

    fn mount_group(
        &mut self,
        parent: FiberId,
        name: &str,
        rows: Vec<Row>,
        owner: Option<Subject>,
    ) -> FiberId {
        let group = Fiber::new(
            name.to_string(),
            Some(parent),
            Vec::new(),
            false,
            None,
            Value::Null,
            Some(Box::new(Group)),
        );
        let id = self.alloc(group);
        if let Some(f) = self.fiber_mut(id) {
            f.key = Some(name.to_string());
            f.group_rows = Some(rows);
        }
        self.adopt(parent, id);
        if let Some(owner) = owner {
            if let Some(f) = self.fiber_mut(id) {
                f.subject = owner.clone();
                f.owner = Some(owner);
            }
        }
        id
    }

    fn prepare(
        &self,
        spec: &Spec,
        config: &Value,
    ) -> Result<(Vec<fiber::InjectDecl>, Box<dyn Plugin>), KernelError> {
        config::reject_js_expr(config)?;
        let inject = spec
            .inject
            .iter()
            .map(|i| (i.name.to_string(), i.range.clone()))
            .collect();
        let plugin = spec.build_plugin(config)?;
        Ok((inject, plugin))
    }

    fn mount_spec(
        &mut self,
        parent: FiberId,
        spec: &Arc<Spec>,
        config: Value,
    ) -> Result<FiberId, KernelError> {
        self.can_register(parent)?;
        let (inject, plugin) = self.prepare(spec, &config)?;
        Ok(self.mount_prepared(parent, Arc::clone(spec), config, inject, plugin))
    }

    fn mount_prepared(
        &mut self,
        parent: FiberId,
        spec: Arc<Spec>,
        config: Value,
        inject: Vec<fiber::InjectDecl>,
        plugin: Box<dyn Plugin>,
    ) -> FiberId {
        let id = self.alloc(Fiber::new(
            spec.name.to_string(),
            Some(parent),
            inject,
            spec.required,
            Some(spec),
            config,
            Some(plugin),
        ));
        self.adopt(parent, id);
        id
    }

    fn adopt(&mut self, parent: FiberId, child: FiberId) {
        let candidate = self.fiber(parent).and_then(|p| p.candidate);
        let mut mounted = 0;
        if let Some(p) = self.fiber_mut(parent) {
            p.entries.push(Entry::Child(child));
            mounted = p.children_mounted;
            p.children_mounted += 1;
        }
        if let Some(c) = self.fiber_mut(child) {
            c.placement = Placement::Mounted(mounted);
        }
        let subject = self.fiber(parent).map(|p| p.subject.clone());
        if let Some(c) = self.fiber_mut(child).filter(|c| c.candidate.is_none()) {
            c.candidate = candidate;
        }
        if let (Some(c), Some(subject)) = (self.fiber_mut(child), subject) {
            c.subject = subject;
        }
        self.dirty.push_back(child);
    }

    fn can_register(&self, id: FiberId) -> Result<(), KernelError> {
        let f = self.fiber(id).ok_or(KernelError::UnknownFiber)?;
        if self.is_sealed(id) {
            return Err(KernelError::Expired);
        }
        if !f.alive
            || f.state == State::Unloading
            || !matches!(f.phase, Phase::Idle | Phase::Loading { .. })
        {
            return Err(KernelError::InactiveEffect);
        }
        Ok(())
    }

    fn host_uid(&self, name: &'static str, subject: &Subject) -> Result<u64, KernelError> {
        if self.grants.subject_sealed(subject) {
            return Err(KernelError::Expired);
        }
        let uid = self
            .visible_uid(name, subject)
            .ok_or(KernelError::Inactive { service: name })?;
        if !self.host_allows(uid) {
            return Err(KernelError::Denied {
                service: name.to_string(),
                reason: Denial::NotGranted,
            });
        }
        Ok(uid)
    }

    fn visible_uid(&self, name: &str, subject: &Subject) -> Option<u64> {
        let uid = self.store.uid_of(name, subject)?;
        let imp = self.store.get(uid)?;
        self.serving(imp.owner).then_some(uid)
    }

    fn alloc(&mut self, fiber: Fiber) -> FiberId {
        match self.free.pop() {
            Some(index) => {
                let slot = &mut self.slots[index as usize];
                slot.fiber = Some(fiber);
                FiberId {
                    index,
                    generation: slot.generation,
                }
            }
            None => {
                self.slots.push(Slot {
                    generation: 0,
                    fiber: Some(fiber),
                });
                FiberId {
                    index: (self.slots.len() - 1) as u32,
                    generation: 0,
                }
            }
        }
    }

    fn release_slot(&mut self, id: FiberId) {
        let (gone, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.wires)
            .into_iter()
            .partition(|w| w.consumer == id || w.provider == id);
        self.wires = kept;
        for w in gone {
            self.graph_log.append(GraphChange::Unwired {
                consumer: w.consumer,
                service: w.service,
            });
        }
        if let Some(slot) = self.slots.get_mut(id.index as usize) {
            if slot.generation == id.generation && slot.fiber.is_some() {
                slot.fiber = None;
                // generation 用完的槽位不再重用：繞回 0 會讓舊編號指到新 fiber。
                if let Some(next) = slot.generation.checked_add(1) {
                    slot.generation = next;
                    self.free.push(id.index);
                }
            }
        }
    }

    fn fiber(&self, id: FiberId) -> Option<&Fiber> {
        let slot = self.slots.get(id.index as usize)?;
        if slot.generation != id.generation {
            return None;
        }
        slot.fiber.as_ref()
    }

    fn fiber_mut(&mut self, id: FiberId) -> Option<&mut Fiber> {
        let slot = self.slots.get_mut(id.index as usize)?;
        if slot.generation != id.generation {
            return None;
        }
        slot.fiber.as_mut()
    }

    fn fibers(&self) -> impl Iterator<Item = &Fiber> {
        self.slots.iter().filter_map(|s| s.fiber.as_ref())
    }

    fn ids(&self) -> Vec<FiberId> {
        self.slots
            .iter()
            .enumerate()
            .filter(|(_, s)| s.fiber.is_some())
            .map(|(index, s)| FiberId {
                index: index as u32,
                generation: s.generation,
            })
            .collect()
    }
}

struct Group;

impl Plugin for Group {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        let rows = cx
            .kernel
            .fiber(cx.fiber)
            .and_then(|f| f.group_rows.clone())
            .unwrap_or_default();
        cx.load(&rows)?;
        Ok(Applied::Done)
    }
}

/// 插件在回呼裡拿到的操作面，綁在一個 fiber 上：登記的東西都算這個 fiber 的 effect，fiber 卸載時一起收。
pub struct Cx<'k> {
    pub(crate) kernel: &'k mut Kernel,
    pub(crate) fiber: FiberId,
}

impl Cx<'_> {
    pub fn fiber(&self) -> FiberId {
        self.fiber
    }

    /// 上一次 `run` 傳進來的時間；在 `run` 之外的 [`Kernel::emit`] 裡也是它。`timeout` 與 `interval` 都從它起算。
    pub fn now(&self) -> Instant {
        self.kernel.now
    }

    /// `inject` 宣告了、這次 apply 沒綁到的服務名。必填的綁不齊不會 apply，所以列出來的都是缺著的選配依賴。
    pub fn unbound(&self) -> Vec<String> {
        let Some(f) = self.kernel.fiber(self.fiber) else {
            return Vec::new();
        };
        f.inject
            .iter()
            .map(|(name, _)| name)
            .filter(|name| !f.committed.iter().any(|(bound, _)| bound == *name))
            .cloned()
            .collect()
    }

    /// 讀一個服務。只讀得到自己提供的，與 `inject` 宣告了、而且這次 apply 時 committed 的。
    pub fn service<S: Service>(&self) -> Result<&S, KernelError> {
        let uid = self.kernel.service_uid(self.fiber, S::NAME)?;
        service::downcast(
            self.kernel
                .store
                .get(uid)
                .ok_or(KernelError::Inactive { service: S::NAME })?,
        )
    }

    /// 規則同 [`Cx::service`]。改動不會通知依賴者。
    pub fn service_mut<S: Service>(&mut self) -> Result<&mut S, KernelError> {
        let uid = self.kernel.service_uid(self.fiber, S::NAME)?;
        service::downcast_mut(
            self.kernel
                .store
                .get_mut(uid)
                .ok_or(KernelError::Inactive { service: S::NAME })?,
        )
    }

    /// 提供一個服務，算這個 fiber 的 effect，卸載時收回；fiber 是 ACTIVE 時別的 fiber 才看得到。
    /// 同名、同主體已經有人提供（包括自己）回 [`KernelError::AlreadyProvided`]；別的主體各有自己那一份，互不影響。
    /// fiber 正在卸載回 [`KernelError::InactiveEffect`]。
    /// 每次 provide 都是新實體；綁著舊實體的消費者在舊實體收掉時才重載，同名的新實體出現不會讓它們重載。
    pub fn provide<S: Service>(&mut self, value: S) -> Result<(), KernelError> {
        self.provide_inner(value, None, None, None)
    }

    /// 同 [`Cx::provide`]，另外共享給主體以 `prefix` 開頭的消費者；同主體的消費者不用共享也綁得到。
    pub fn provide_shared<S: Service>(
        &mut self,
        value: S,
        prefix: &Subject,
    ) -> Result<(), KernelError> {
        self.provide_inner(value, None, Some(prefix.clone()), None)
    }

    /// 同 [`Cx::provide`]，另外讓宿主連線上的 `call` 照 `S::NAME` 叫得到它（[`Remote`]）。
    pub fn expose<S: Service + Remote>(&mut self, value: S) -> Result<(), KernelError> {
        self.provide_inner(value, None, None, Some(remote::as_remote::<S>))
    }

    /// 帶版本提供；依賴者宣告的 semver 範圍拿這個版本比。
    pub fn provide_versioned<S: Service>(
        &mut self,
        value: S,
        version: &str,
    ) -> Result<(), KernelError> {
        let version = Version::parse(version).map_err(|e| KernelError::Config(ConfigError(e.0)))?;
        self.provide_inner(value, Some(version), None, None)
    }

    fn provide_inner<S: Service>(
        &mut self,
        value: S,
        version: Option<Version>,
        share: Option<Subject>,
        remote: Option<remote::AsRemote>,
    ) -> Result<(), KernelError> {
        let subject = self.own_subject();
        self.provide_impl(Impl {
            name: S::NAME,
            type_id: std::any::TypeId::of::<S>(),
            key: ServiceKey::of::<S>(),
            value: Box::new(value),
            owner: self.fiber,
            subject,
            share,
            version,
            dependents: Vec::new(),
            remote,
        })
    }

    fn own_subject(&self) -> Subject {
        self.kernel
            .subject(self.fiber)
            .unwrap_or_else(Subject::root)
    }

    fn provide_impl(&mut self, imp: Impl) -> Result<(), KernelError> {
        let k = &mut *self.kernel;
        k.can_register(self.fiber)?;
        let name = imp.name;
        let staged = k.fiber(self.fiber).is_some_and(|f| f.candidate.is_some());
        let inserted = if staged {
            k.stage(self.fiber, imp)
        } else {
            k.store.insert(imp)
        };
        let uid = match inserted {
            Ok(uid) => uid,
            Err(existing) => {
                let by = k
                    .store
                    .get(existing)
                    .map_or_else(|| "?".to_string(), |i| k.fiber_name(i.owner));
                return Err(KernelError::AlreadyProvided { service: name, by });
            }
        };
        let active = !staged
            && k.fiber(self.fiber)
                .is_some_and(|f| f.state == State::Active);
        if let Some(f) = k.fiber_mut(self.fiber) {
            f.entries.push(Entry::Provision(uid));
        }
        if active {
            k.notify_name(name);
        }
        Ok(())
    }

    /// 登記一個 emit 或 serial 事件的 listener，算這個 fiber 的 effect。呼叫順序照期望樹（見 [`event`]）。
    /// 名稱以 `internal/` 開頭回 [`KernelError::Reserved`]，`E` 是 waterfall 事件回 [`KernelError::WrongMode`]，
    /// 跟 manifest 宣告的鍵不同回 [`KernelError::EventMismatch`]。
    pub fn on<E: Event>(
        &mut self,
        callback: impl for<'a> FnMut(&mut Cx<'a>, &E) -> Result<(), PluginError> + 'static,
    ) -> Result<(), KernelError> {
        self.on_with(SubscribeOptions::default(), callback)
    }

    /// 同 [`Cx::on`]，帶訂閱選項。
    pub fn on_with<E: Event>(
        &mut self,
        options: SubscribeOptions,
        mut callback: impl for<'a> FnMut(&mut Cx<'a>, &E) -> Result<(), PluginError> + 'static,
    ) -> Result<(), KernelError> {
        let erased = move |cx: &mut Cx<'_>, event: &dyn Any| -> Result<(), PluginError> {
            match event.downcast_ref::<E>() {
                Some(event) => callback(cx, event),
                None => Ok(()),
            }
        };
        self.subscribe::<E>(
            |m| m != Mode::Waterfall,
            options,
            Callback::Notify(Rc::new(RefCell::new(erased))),
        )
    }

    /// 登記一個 waterfall 事件的 listener：收前一個的結果，回下一個。其他同 [`Cx::on_with`]。
    pub fn on_waterfall<E: WaterfallEvent>(
        &mut self,
        options: SubscribeOptions,
        mut callback: impl for<'a> FnMut(&mut Cx<'a>, &E) -> Result<E, PluginError> + 'static,
    ) -> Result<(), KernelError> {
        let erased = move |cx: &mut Cx<'_>, value: &dyn Any| -> Result<Box<dyn Any>, PluginError> {
            let value = value.downcast_ref::<E>().ok_or("事件型別不符")?;
            Ok(Box::new(callback(cx, value)?))
        };
        self.subscribe::<E>(
            |m| m == Mode::Waterfall,
            options,
            Callback::Transform(Rc::new(RefCell::new(erased))),
        )
    }

    fn subscribe<E: Event>(
        &mut self,
        accepts: impl FnOnce(Mode) -> bool,
        options: SubscribeOptions,
        callback: Callback,
    ) -> Result<(), KernelError> {
        self.kernel.check_event::<E>(Some(self.fiber), accepts)?;
        self.kernel.can_register(self.fiber)?;
        let id = self.kernel.add_listener::<E>(self.fiber, options, callback);
        if let Some(f) = self.kernel.fiber_mut(self.fiber) {
            f.entries.push(Entry::Listener(id));
        }
        Ok(())
    }

    /// 同步派發，同 [`Kernel::emit`]，送出方是這個 fiber 的主體；listener 的錯不回給呼叫方。
    pub fn emit<E: Event>(&mut self, event: &E) -> Result<(), KernelError> {
        self.kernel
            .check_event::<E>(Some(self.fiber), |m| m == Mode::Emit)?;
        let source = self.source();
        self.kernel.dispatch_notify(&source, event);
        Ok(())
    }

    /// 同 [`Cx::emit`]，送 serial 事件。
    pub fn serial<E: Event>(&mut self, event: &E) -> Result<(), KernelError> {
        self.kernel
            .check_event::<E>(Some(self.fiber), |m| m == Mode::Serial)?;
        let source = self.source();
        self.kernel.dispatch_notify(&source, event);
        Ok(())
    }

    /// 同 [`Kernel::waterfall`]，送出方是這個 fiber 的主體。
    pub fn waterfall<E: WaterfallEvent>(&mut self, value: E) -> Result<Flow<E>, KernelError> {
        self.kernel
            .check_event::<E>(Some(self.fiber), |m| m == Mode::Waterfall)?;
        let source = self.source();
        Ok(self.kernel.dispatch_waterfall(&source, value))
    }

    fn source(&self) -> Subject {
        self.kernel
            .subject(self.fiber)
            .unwrap_or_else(Subject::root)
    }

    /// 掛一個子插件，回它的編號。apply 不在這次呼叫裡發生：在 `run` 裡就是同一次 `run` 稍後；
    /// 從 `run` 之外的 [`Kernel::emit`] 呼叫時，要等下一次 `run`。
    pub fn plugin(&mut self, spec: &Spec, config: Value) -> Result<FiberId, KernelError> {
        self.kernel
            .mount_spec(self.fiber, &Arc::new(spec.clone()), config)
    }

    /// 同 [`Booting::load`]，列掛在這個 fiber 底下。
    pub fn load(&mut self, rows: &[Row]) -> Result<(), KernelError> {
        self.kernel.load_rows(self.fiber, rows)
    }

    /// 登記一個收尾工作：卸載時照登記的反序呼叫 [`Effect::dispose`]。fiber 已經被要求收掉或正在卸載回
    /// [`KernelError::InactiveEffect`]。
    pub fn effect(
        &mut self,
        label: &str,
        effect: impl Effect + 'static,
    ) -> Result<(), KernelError> {
        self.kernel.can_register(self.fiber)?;
        if let Some(f) = self.kernel.fiber_mut(self.fiber) {
            f.entries.push(Entry::Effect {
                label: label.to_string(),
                effect: Box::new(effect),
            });
        }
        Ok(())
    }

    pub fn on_dispose(
        &mut self,
        label: &str,
        f: impl FnOnce(&mut Cx<'_>) -> Result<(), PluginError> + 'static,
    ) -> Result<(), KernelError> {
        self.effect(label, OnDispose(Some(f)))
    }

    /// `after` 之後跑一次。
    pub fn timeout(
        &mut self,
        label: &str,
        after: Duration,
        f: impl FnOnce(&mut Cx<'_>) -> Result<(), PluginError> + 'static,
    ) -> Result<(), KernelError> {
        let mut f = Some(f);
        self.add_timer(
            label,
            after,
            None,
            Box::new(move |cx| f.take().map_or(Ok(()), |f| f(cx))),
        )
    }

    /// 每 `every` 跑一次，從 [`Cx::now`] 起算。晚了不補跑；下一次從觸發它的那次 `run` 的時間再起算。
    /// `every` 是 0 回 [`KernelError::ZeroInterval`]：否則 [`Kernel::next_deadline`] 永遠是現在，宿主會空轉。
    pub fn interval(
        &mut self,
        label: &str,
        every: Duration,
        f: impl for<'a> FnMut(&mut Cx<'a>) -> Result<(), PluginError> + 'static,
    ) -> Result<(), KernelError> {
        if every.is_zero() {
            return Err(KernelError::ZeroInterval);
        }
        self.add_timer(label, every, Some(every), Box::new(f))
    }

    fn add_timer(
        &mut self,
        label: &str,
        after: Duration,
        every: Option<Duration>,
        callback: deadline::TimerCallback,
    ) -> Result<(), KernelError> {
        let k = &mut *self.kernel;
        k.can_register(self.fiber)?;
        k.next_timer += 1;
        let id = k.next_timer;
        k.timers.insert(
            id,
            Timer {
                owner: self.fiber,
                label: label.to_string(),
                due: deadline::later(k.now, after),
                every,
                callback: Some(callback),
            },
        );
        if let Some(f) = k.fiber_mut(self.fiber) {
            f.entries.push(Entry::Timer(id));
        }
        Ok(())
    }
}
