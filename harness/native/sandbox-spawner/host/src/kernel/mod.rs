//! 主機級插件樹的內核（#2569）：fiber 樹、服務、事件、時限、設定。宿主與每條對話的 Rust 組合行程共用。
//!
//! # 怎麼推進
//!
//! 單執行緒、不用 async runtime。狀態轉換一律在 [`Kernel::run`] 裡發生：[`Kernel::mount`]、[`Kernel::dispose`]、
//! [`Kernel::commit`] 與插件經 [`Cx`] 做的登記，都只把 fiber 排進待做。例外是 emit：它當場同步呼叫 listener，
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
//! 還沒做的一項（isolate，#2598），呼叫入口回 [`KernelError::NotImplemented`]、寫一行 log、
//! 送一筆 [`KernelEvent::NotImplemented`]，不靜默略過。
//!
//! # 期望樹與提交
//!
//! 執行期改樹只有一個入口：[`Kernel::commit`]，細節在 [`commit`] 模組。啟動時第一次填樹用 [`Kernel::load`]。

pub mod commit;
pub mod config;
pub mod deadline;
pub mod event;
mod fiber;
pub mod remote;
pub mod service;

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::json::Value;

pub use commit::{CommitError, CommitId, Tree};
pub use config::{ConfigError, Fields};
pub use deadline::{Applied, Effect, Limits, OnDispose, Step};
pub use event::Event;
pub use remote::{CallKey, Fault, MethodKind, Progress, Push, Remote};
pub use service::{Inject, Range, SemverError, Service, ServiceKey, Version};

use deadline::Timer;
use event::Listener;
use fiber::{Entry, Fiber, Phase};
use service::{Impl, Store};

/// 宿主清單裡 `intercept` 欄位還沒做（#2596）。
pub const CARD_LOADER_DIFF: u32 = 2596;
/// isolate（#2598）。
pub const CARD_ISOLATE: u32 = 2598;

/// fiber 的編號。fiber 收掉之後編號不會被重用成別的 fiber：舊編號一律查不到。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FiberId {
    index: u32,
    generation: u32,
}

/// fiber 的狀態。PENDING：還沒 apply，或依賴不在。FAILED 也涵蓋自我停用（[`Applied::Disabled`]），要分辨看 [`Health`]。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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

/// 內核的 API 回的錯。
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
    /// 編號查不到（已經收掉，或是舊編號）。
    UnknownFiber,
    Config(ConfigError),
    /// `interval` 的間隔是 0。
    ZeroInterval,
    NotImplemented {
        what: &'static str,
        card: u32,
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
            KernelError::UnknownFiber => f.write_str("沒有這個 fiber"),
            KernelError::Config(error) => write!(f, "設定不合法：{error}"),
            KernelError::ZeroInterval => f.write_str("interval 的間隔不能是 0"),
            KernelError::NotImplemented { what, card } => write!(f, "{what} 還沒實作（#{card}）"),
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
        }
    }

    /// 從 manifest 產生 `Spec`。`name` 必填（非空字串）；`inject` 選填（預設空），每一項是 `{"service": 非空字串, "range": 選填的 semver 範圍}`，
    /// 範圍寫法不合法就拒絕；`required` 選填，必須是布林（預設 `false`）。其他欄位不認得就拒絕，不靜默略過。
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
                    let range = f.opt_str("range").map_err(at)?;
                    if let Some(range) = range {
                        Range::parse(range).map_err(|e| at(ConfigError(e.0)))?;
                    }
                    f.finish().map_err(at)?;
                    inject.push(Inject::owned(service, range));
                }
            }
            Some(_) => return Err(ConfigError("inject 必須是陣列".to_string())),
        }
        fields.finish()?;
        Ok(Spec {
            name: Cow::Owned(name),
            inject: Cow::Owned(inject),
            required,
            build,
        })
    }

    pub(crate) fn build_plugin(&self, config: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
        self.build.call(config)
    }
}

/// 啟動時照設定掛樹用的一列。`disabled` 的列不掛；停用的 group 整棵子樹都不掛。
#[derive(Clone)]
pub enum Row {
    Plugin {
        spec: Arc<Spec>,
        config: Value,
        disabled: bool,
    },
    Group {
        name: &'static str,
        disabled: bool,
        rows: Vec<Row>,
    },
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
    /// listener 回錯，或派發途中被重入、這一次沒有呼叫（`error` 寫明是哪一種）。
    ListenerFailed {
        fiber: FiberId,
        name: String,
        event: &'static str,
        error: String,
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
    NotImplemented {
        what: &'static str,
        card: u32,
    },
    /// [`Kernel::commit`] 同步拒絕了這棵樹，什麼都沒動。
    CommitRejected {
        error: String,
    },
    /// 這次提交的候選都健康，已經切換：舊版開始卸載。
    Committed {
        commit: CommitId,
    },
    /// 這次提交的候選有失敗、或沒能穩定成 ACTIVE：候選收掉，舊版沒動。
    CommitFailed {
        commit: CommitId,
        error: String,
    },
    /// 一次推進做到 [`Limits::max_steps`] 步還有剩，剩下的留到下一次推進。`run` 裡推進兩次，所以一次 `run` 最多送兩筆。
    Overrun,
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
            limits,
            now,
            log: Box::new(|line| eprintln!("kernel: {line}")),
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

    /// 啟動時第一次照設定在 `parent` 底下掛一整批列。解析不過的列寫一筆 [`KernelEvent::ConfigRejected`]，其他列照掛，
    /// 被拒與被停用的列記給 [`Kernel::check_required`] 用。這不是改樹的入口：樹掛好之後要改，一律走 [`Kernel::commit`]。
    pub fn load(&mut self, parent: FiberId, rows: &[Row]) -> Result<(), KernelError> {
        self.load_rows(parent, rows)
    }

    /// 收掉一個 fiber 與它底下的整棵子樹，下一次 `run` 才真的卸載；重複呼叫沒有作用。
    /// 收根 fiber 就是收整棵樹，之後這個 `Kernel` 不能再掛任何東西。
    pub fn dispose(&mut self, id: FiberId) -> Result<(), KernelError> {
        self.fiber(id).ok_or(KernelError::UnknownFiber)?;
        self.request_dispose(id);
        Ok(())
    }

    /// 以框架的身分送一個插件事件；跟插件經 [`Cx::emit`] 送的一樣派發。同步：回來之前每個 listener 都已經呼叫過，
    /// 在 `run` 之外也一樣。名稱以 `internal/` 開頭回 [`KernelError::Reserved`]。
    pub fn emit<E: Event>(&mut self, event: &E) -> Result<(), KernelError> {
        event::check_name(E::NAME)?;
        self.dispatch(event);
        Ok(())
    }

    /// 以框架的身分讀一個服務：不經 `inject`，只要提供者是 ACTIVE。
    pub fn service<S: Service>(&self) -> Result<&S, KernelError> {
        let uid = self
            .visible_uid(S::NAME)
            .ok_or(KernelError::Inactive { service: S::NAME })?;
        service::downcast(
            self.store
                .get(uid)
                .ok_or(KernelError::Inactive { service: S::NAME })?,
        )
    }

    /// 規則同 [`Kernel::service`]。改動不會通知依賴者。
    pub fn service_mut<S: Service>(&mut self) -> Result<&mut S, KernelError> {
        let uid = self
            .visible_uid(S::NAME)
            .ok_or(KernelError::Inactive { service: S::NAME })?;
        service::downcast_mut(
            self.store
                .get_mut(uid)
                .ok_or(KernelError::Inactive { service: S::NAME })?,
        )
    }

    /// 照名字取一個用 [`Cx::expose`] 提供、提供者是 ACTIVE 的服務，連同它這次 provide 的 uid：uid 變了就是換了一個實體。
    pub fn remote(&mut self, name: &str) -> Option<(u64, &mut dyn Remote)> {
        let uid = self.visible_uid(name)?;
        let imp = self.store.get_mut(uid)?;
        let as_remote = imp.remote?;
        Some((uid, as_remote(imp.value.as_mut())?))
    }

    /// 每一個提供者是 ACTIVE 的過橋服務各叫一次 `f(名字, 服務)`。
    pub fn for_each_remote(&mut self, mut f: impl FnMut(&'static str, &mut dyn Remote)) {
        let slots = &self.slots;
        for (_, imp) in self.store.iter_mut() {
            let Some(as_remote) = imp.remote else {
                continue;
            };
            let active = slots
                .get(imp.owner.index as usize)
                .filter(|slot| slot.generation == imp.owner.generation)
                .and_then(|slot| slot.fiber.as_ref())
                .is_some_and(|fiber| fiber.state == State::Active);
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

    fn not_implemented<T>(&mut self, what: &'static str, card: u32) -> Result<T, KernelError> {
        (self.log)(&format!("{what} 還沒實作（#{card}）"));
        self.push_event(KernelEvent::NotImplemented { what, card });
        Err(KernelError::NotImplemented { what, card })
    }

    pub(crate) fn push_event(&mut self, event: KernelEvent) {
        self.events.push(event);
    }

    pub(crate) fn fiber_name(&self, id: FiberId) -> String {
        self.fiber(id)
            .map_or_else(|| "?".to_string(), |f| f.name.clone())
    }

    fn load_rows(&mut self, parent: FiberId, rows: &[Row]) -> Result<(), KernelError> {
        self.can_register(parent)?;
        for row in rows {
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
                    rows,
                } => {
                    self.mount_group(parent, name, rows.clone());
                }
            }
        }
        Ok(())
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

    fn mount_group(&mut self, parent: FiberId, name: &str, rows: Vec<Row>) -> FiberId {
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
        id
    }

    fn prepare(
        &self,
        spec: &Spec,
        config: &Value,
    ) -> Result<(Vec<fiber::InjectDecl>, Box<dyn Plugin>), KernelError> {
        config::reject_js_expr(config)?;
        let mut inject = Vec::with_capacity(spec.inject.len());
        for i in spec.inject.iter() {
            let range = match &i.range {
                Some(text) => Some((
                    Range::parse(text).map_err(|e| {
                        ConfigError(format!("{} 的 inject {}：{e}", spec.name, i.name))
                    })?,
                    text.to_string(),
                )),
                None => None,
            };
            inject.push((i.name.to_string(), range));
        }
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
        if let Some(p) = self.fiber_mut(parent) {
            p.entries.push(Entry::Child(child));
        }
        if let Some(c) = self.fiber_mut(child).filter(|c| c.candidate.is_none()) {
            c.candidate = candidate;
        }
        self.dirty.push_back(child);
    }

    /// 這個 fiber 現在能不能再登記東西：還沒被收掉，也不在卸載途中。
    fn can_register(&self, id: FiberId) -> Result<(), KernelError> {
        let f = self.fiber(id).ok_or(KernelError::UnknownFiber)?;
        if !f.alive
            || f.state == State::Unloading
            || !matches!(f.phase, Phase::Idle | Phase::Loading { .. })
        {
            return Err(KernelError::InactiveEffect);
        }
        Ok(())
    }

    /// 全樹看得到的那個實體：有人提供、提供者是 ACTIVE。
    fn visible_uid(&self, name: &str) -> Option<u64> {
        let uid = self.store.uid_of(name)?;
        let imp = self.store.get(uid)?;
        (self.fiber(imp.owner)?.state == State::Active).then_some(uid)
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
    /// 同名已經有人提供（包括自己）回 [`KernelError::AlreadyProvided`]；fiber 正在卸載回 [`KernelError::InactiveEffect`]。
    /// 每次 provide 都是新實體，依賴者會跟著重載。
    pub fn provide<S: Service>(&mut self, value: S) -> Result<(), KernelError> {
        self.provide_inner(value, None, None)
    }

    /// 同 [`Cx::provide`]，另外讓宿主連線上的 `call` 照 `S::NAME` 叫得到它（[`Remote`]）。
    pub fn expose<S: Service + Remote>(&mut self, value: S) -> Result<(), KernelError> {
        self.provide_inner(value, None, Some(remote::as_remote::<S>))
    }

    /// 帶版本提供；依賴者宣告的 semver 範圍拿這個版本比。
    pub fn provide_versioned<S: Service>(
        &mut self,
        value: S,
        version: &str,
    ) -> Result<(), KernelError> {
        let version = Version::parse(version).map_err(|e| KernelError::Config(ConfigError(e.0)))?;
        self.provide_inner(value, Some(version), None)
    }

    fn provide_inner<S: Service>(
        &mut self,
        value: S,
        version: Option<Version>,
        remote: Option<remote::AsRemote>,
    ) -> Result<(), KernelError> {
        let k = &mut *self.kernel;
        k.can_register(self.fiber)?;
        let imp = Impl {
            name: S::NAME,
            type_id: std::any::TypeId::of::<S>(),
            key: ServiceKey::of::<S>(),
            value: Box::new(value),
            owner: self.fiber,
            version,
            dependents: Vec::new(),
            remote,
        };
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
                return Err(KernelError::AlreadyProvided {
                    service: S::NAME,
                    by,
                });
            }
        };
        let active = !staged
            && k.fiber(self.fiber)
                .is_some_and(|f| f.state == State::Active);
        if let Some(f) = k.fiber_mut(self.fiber) {
            f.entries.push(Entry::Provision(uid));
        }
        if active {
            k.notify_name(S::NAME);
        }
        Ok(())
    }

    /// 登記一個 listener，算這個 fiber 的 effect。派發照全樹登記的先後；重新 apply 時重新登記，排到最後。
    /// 名稱以 `internal/` 開頭回 [`KernelError::Reserved`]。
    pub fn on<E: Event>(
        &mut self,
        callback: impl for<'a> FnMut(&mut Cx<'a>, &E) -> Result<(), PluginError> + 'static,
    ) -> Result<(), KernelError> {
        event::check_name(E::NAME)?;
        self.kernel.can_register(self.fiber)?;
        let id = self.kernel.add_listener(self.fiber, callback);
        if let Some(f) = self.kernel.fiber_mut(self.fiber) {
            f.entries.push(Entry::Listener(id));
        }
        Ok(())
    }

    /// 同步派發，同 [`Kernel::emit`]；listener 的錯不回給呼叫方。
    pub fn emit<E: Event>(&mut self, event: &E) -> Result<(), KernelError> {
        event::check_name(E::NAME)?;
        self.kernel.dispatch(event);
        Ok(())
    }

    /// 掛一個子插件，回它的編號。apply 不在這次呼叫裡發生：在 `run` 裡就是同一次 `run` 稍後；
    /// 從 `run` 之外的 [`Kernel::emit`] 呼叫時，要等下一次 `run`。
    pub fn plugin(&mut self, spec: &Spec, config: Value) -> Result<FiberId, KernelError> {
        self.kernel
            .mount_spec(self.fiber, &Arc::new(spec.clone()), config)
    }

    /// 同 [`Kernel::load`]，列掛在這個 fiber 底下。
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

    /// 在這個 fiber 底下設一道服務的隔離邊界（#2598），還沒做。
    pub fn isolate(&mut self, _service: &str) -> Result<(), KernelError> {
        self.kernel.not_implemented("isolate", CARD_ISOLATE)
    }
}
