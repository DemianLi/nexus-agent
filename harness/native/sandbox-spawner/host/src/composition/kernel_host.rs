//! 組合行程裡的內核：`--tree` 給了才有。這一層只把已有的零件接起來：期望樹的列變成 [`LeafRow`]，內核的指令經 [`LeafPort`]
//! 送上橋，葉子的 `report` 經 [`crate::kernel::leaf::LeafLink::accept`] 收。收斂、順序、依賴、過時回報的判斷都在內核，這裡不判。
//!
//! # `--tree` 的檔
//!
//! ```text
//! { "host": [{ "name": "tools", "version": "2.0.0" }], "rows": [ { "manifest": { "name": "echo", "inject": [{ "service": "tools", "range": "^2.0.0", "intervals": [[[2,0,0],[3,0,0]]] }] }, "config": { … } } ] }
//! ```
//!
//! - `manifest` 照 [`crate::kernel::Spec::from_manifest`]，多出來的欄位拒收；`config` 選填（預設 `null`）；`site` 選填，是葉子給的
//!   插件登記位置（字串，不解讀），只用在整棵樹逾時的診斷。
//! - `host` 是這一側自己提供的服務，每項 `{name, version}`；`name` 只認 [`HOST_SERVICES`] 那張表，不認得的拒收。
//!   列依賴的服務不在，那一列停在等待（[`crate::kernel::Health::Waiting`]），不拋。
//! - 整份檔在起來時一次讀完；讀不過就不起來（結束碼 2）。檔裡的 `rows` 是第一次填樹的列，可以是空的。
//!
//! # 起來之後的清單：葉子送的 `tree`
//!
//! 起來之後換列（啟停、改設定、熱換）一律經葉子對組合行程呼叫橋上的 `tree`（[`METHOD_TREE`]），payload 是 `{ "rows": [...], "host": [...] }`，
//! `rows` 的形狀同檔裡的 `rows`。`host` 選填，形狀同檔裡的 `host`，但只放**隨清單有無**的宿主服務（今天是 `sessionDurability`）：
//! 它是整份期望的一部分，這次沒帶就是撤掉。檔裡的 `host` 在起來時定，不受 `tree` 影響。組合行程把兩者轉成 [`crate::kernel::Tree`]
//! 交給 [`crate::kernel::Kernel::commit`]。被拒或候選沒能穩定成 ACTIVE 當場回錯（`service_error`，訊息是內核的原因），
//! 沒有任何一列被動到。切換成功之後**收斂了才回**：換掉的 fiber 都收完、正式列（含依賴換了而重掛的）都停下來。
//! 結果是 `{ "rows": { "<列 id>": { "key"?: …, "state": …, "reason"?: … } } }`，列出現在的正式列：`state` 是
//! `active`、`waiting`、`failed`、`disabled` 或 `sealed`，後四種帶 `reason`；`key` 是葉子在 `apply` 收到的列編號。
//! 這份清單有選配依賴因為會繞成一圈而沒接（[`crate::kernel::cuts`]）時，結果多一欄 `"cuts": [{ "row", "service", "cycle": ["<列 id>", …] }]`，
//! 每一次都帶現在的整份，不是只帶這次變的。
//! 收不完的由 apply、收尾與整棵樹的時限斷橋。一次只處理一則，上一則沒回之前再來的回 `busy`。
//! 提交是整棵原子的：同一次裡有一列沒起來，整次退回；只因為提供者這次被拿掉而起不來的列不算，它回 `waiting`（見 [`crate::kernel::commit`]）。
//!
//! # 順序
//!
//! 1. 葉子在橋上 `register` 之後才對它 `begin`（連線一驗過就 `Connected`，那時葉子還沒登記，不送）。
//! 2. `begin` 握手成功（[`PortEvent::Handshaken`]）才第一次把列掛進內核（[`crate::kernel::Booting::load`]）：apply 的時限從握手之後才開始算。
//!    第一次填樹用 `load` 不用 `commit`：`commit` 對依賴本來就不在的新列判整次提交失敗、把那一列收掉，列就不會「停在等待」。
//!    填完立刻 [`crate::kernel::Booting::start`]：之後內核的型別沒有 `load`，清單的變更只經 `commit`。
//!    葉子的 `tree` 可能比 `begin` 的回覆先到（`register` 之後橋上就能送，不等握手）：先留著（一次一則，再來的回 `busy`），第一次填樹之後馬上處理；
//!    握手被拒或橋斷了就丟掉，連線都沒了，沒有東西可回。
//! 3. 每一輪 [`KernelHost::run`]：內核推進、把排著的指令送上橋、處理「殺葉子」的請求。組合行程沒有殺行程的手：請求當作斷橋
//!    （[`crate::pair::Pair::set_leaf`] 把現在的連線斷掉），葉子偵測到橋斷了自己結束，監督行程再補一個新的。

use std::collections::{HashMap, HashSet};
use std::marker::PhantomData;
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;

use super::leaf_exec::{LeafPort, PortEvent, RowInfo, METHOD_TAKE, METHOD_TREE};
use crate::host_protocol::{CallError, ErrorCode};
use crate::json::{self, Value};
#[cfg(feature = "test-hooks")]
use crate::kernel::leaf::Mutation;
use crate::kernel::leaf::{LeafLink, LeafRow};
use crate::kernel::{
    Applied, Booting, Build, Cx, FiberId, Health, Kernel, KernelEvent, Limits, Plugin, PluginError,
    Row, Service, Spec, State, StuckFiber, Tree, Version,
};
use crate::pair::{Pair, PairEvent};

macro_rules! say {
    ($($arg:tt)*) => { errln!("nexus-composition: {}", format_args!($($arg)*)) };
}

struct Provide<S> {
    version: String,
    service: PhantomData<fn() -> S>,
}

impl<S: Service + Default> Plugin for Provide<S> {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        cx.provide_versioned(S::default(), &self.version)?;
        Ok(Applied::Done)
    }
}

fn provider<S: Service + Default>(version: String) -> Box<dyn Plugin> {
    Box::new(Provide::<S> {
        version,
        service: PhantomData,
    })
}

macro_rules! host_service {
    ($ty:ident, $name:literal) => {
        #[derive(Default)]
        struct $ty;
        impl Service for $ty {
            const NAME: &'static str = $name;
        }
    };
}

host_service!(ToolsHost, "tools");
host_service!(AgentLoopHost, "agentLoop");
host_service!(FsHost, "fs");
host_service!(ApprovalChannelHost, "approvalChannel");
host_service!(SessionLookupHost, "sessionLookup");
host_service!(MemoryHost, "memory");
host_service!(ProjectionsHost, "projections");
host_service!(SkillSourcesHost, "skillSources");
host_service!(CommandsHost, "commands");
host_service!(SessionDurabilityHost, "sessionDurability");
host_service!(McpPoolHost, "mcp.pool@1");
host_service!(McpHostRowHost, "mcp.host-row@1");
host_service!(McpCredentialsHost, "mcp.credentials@1");
host_service!(McpSandboxHost, "mcp.sandbox-wrapper@1");
host_service!(McpGuardHost, "mcp.guard-wrapper@1");

type MakeProvider = fn(String) -> Box<dyn Plugin>;

/// 這一側認得的宿主服務（`Service` 的名字是編譯期常數，所以是一張封閉的表）：期望樹檔的 `host` 只能從這裡選。
pub const HOST_SERVICES: &[(&str, MakeProvider)] = &[
    ("tools", provider::<ToolsHost>),
    ("agentLoop", provider::<AgentLoopHost>),
    ("fs", provider::<FsHost>),
    ("approvalChannel", provider::<ApprovalChannelHost>),
    ("sessionLookup", provider::<SessionLookupHost>),
    ("memory", provider::<MemoryHost>),
    ("projections", provider::<ProjectionsHost>),
    ("skillSources", provider::<SkillSourcesHost>),
    ("commands", provider::<CommandsHost>),
    ("sessionDurability", provider::<SessionDurabilityHost>),
    ("mcp.pool@1", provider::<McpPoolHost>),
    ("mcp.host-row@1", provider::<McpHostRowHost>),
    ("mcp.credentials@1", provider::<McpCredentialsHost>),
    ("mcp.sandbox-wrapper@1", provider::<McpSandboxHost>),
    ("mcp.guard-wrapper@1", provider::<McpGuardHost>),
];

struct HostDef {
    name: String,
    version: String,
    make: MakeProvider,
}

fn parse_host(value: Option<&Value>) -> Result<Vec<HostDef>, String> {
    let items = match value {
        None => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err("host 要是陣列".to_string()),
    };
    items
        .iter()
        .map(|item| {
            let name = field(item, "name").and_then(Value::as_str);
            let version = field(item, "version").and_then(Value::as_str);
            let (Some(name), Some(version)) = (name, version) else {
                return Err("host 每一項要有字串的 name 與 version".to_string());
            };
            if item.as_object().is_some_and(|all| all.len() != 2) {
                return Err(format!("host 的 {name} 多了不認得的欄位"));
            }
            Version::parse(version).map_err(|err| format!("host 的 {name} 版本不合：{}", err.0))?;
            let Some((_, make)) = HOST_SERVICES.iter().find(|(known, _)| *known == name) else {
                return Err(format!("host 不認得 {name}"));
            };
            Ok(HostDef {
                name: name.to_string(),
                version: version.to_string(),
                make: *make,
            })
        })
        .collect()
}

fn host_spec(host: &HostDef) -> Spec {
    let version = host.version.clone();
    let make = host.make;
    Spec {
        name: format!("host:{}", host.name).into(),
        inject: Vec::new().into(),
        required: false,
        events: Vec::new().into(),
        provides: Vec::new().into(),
        build: Build::Dyn(Arc::new(move |_| Ok(make(version.clone())))),
    }
}

/// 收尾時等葉子回 `disposed` 的上限。要短於監督行程給組合行程的 EOF 寬限（預設 6 秒，`--eof-grace-ms`），不然沒等完就被收掉。
pub const WIND_DOWN: std::time::Duration = std::time::Duration::from_secs(5);

struct RowDef {
    manifest: Value,
    config: Value,
    site: Option<String>,
}

enum Core {
    Booting(Booting),
    Running(Kernel),
    Gone,
}

impl Core {
    fn kernel(&mut self) -> &mut Kernel {
        match self {
            Core::Booting(booting) => booting,
            Core::Running(kernel) => kernel,
            Core::Gone => unreachable!("Core::Gone 只在換狀態的那一刻存在"),
        }
    }

    fn view(&self) -> &Kernel {
        match self {
            Core::Booting(booting) => booting,
            Core::Running(kernel) => kernel,
            Core::Gone => unreachable!("Core::Gone 只在換狀態的那一刻存在"),
        }
    }
}

type Pending = Arc<Mutex<Vec<(u32, RowInfo)>>>;

struct Rows {
    link: LeafLink,
    next_key: Arc<AtomicU32>,
    pending: Pending,
    specs: HashMap<String, (Value, Arc<Spec>)>,
    /// 隨 `tree` 送來的宿主服務列。同一個名字、版本沿用同一份 `Spec`，提交才認得它沒變。
    hosts: HashMap<(String, String), Arc<Spec>>,
}

impl Rows {
    fn new(link: &LeafLink) -> Rows {
        Rows {
            link: link.clone(),
            next_key: Arc::new(AtomicU32::new(0)),
            pending: Arc::new(Mutex::new(Vec::new())),
            specs: HashMap::new(),
            hosts: HashMap::new(),
        }
    }

    fn row(&mut self, def: &RowDef) -> Result<Row, String> {
        let name = field(&def.manifest, "name")
            .and_then(Value::as_str)
            .ok_or_else(|| "manifest 少了 name".to_string())?
            .to_string();
        let spec = match self.specs.get(&name) {
            Some((manifest, spec)) if *manifest == def.manifest => Arc::clone(spec),
            _ => {
                let link = self.link.clone();
                let next_key = Arc::clone(&self.next_key);
                let pending = Arc::clone(&self.pending);
                let plugin = name.clone();
                let probe = Spec::from_manifest(
                    &def.manifest,
                    Build::Dyn(Arc::new(|_| Err(crate::kernel::ConfigError(String::new())))),
                )
                .map_err(|err| err.to_string())?;
                for inject in probe.inject.iter().filter(|inject| inject.host) {
                    if !HOST_SERVICES.iter().any(|(known, _)| *known == inject.name) {
                        return Err(format!(
                            "manifest 的 {} 宣告 provider: host，宿主沒有提供這個服務",
                            inject.name
                        ));
                    }
                }
                let handles: Vec<String> = probe
                    .inject
                    .iter()
                    .map(|inject| inject.name.to_string())
                    .collect();
                let provides = probe.provides.clone();
                #[cfg_attr(not(feature = "test-hooks"), allow(unused_mut))]
                let mut spec = Spec::from_manifest(
                    &def.manifest,
                    Build::Dyn(Arc::new(move |config| {
                        let key = next_key.fetch_add(1, Ordering::SeqCst);
                        pending
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .push((
                                key,
                                RowInfo {
                                    plugin: plugin.clone(),
                                    config: config.clone(),
                                    handles: handles.clone(),
                                },
                            ));
                        let provides = provides.clone();
                        Ok(Box::new(LeafRow::new(&link, key).providing(move |cx| {
                            for provision in provides.iter() {
                                cx.provide_leaf(provision, key)?;
                            }
                            Ok(())
                        })))
                    })),
                )
                .map_err(|err| err.to_string())?;
                // 葉子提供的都來自宣告；要在組合行程裡看「執行時才提供」的樣子，只能把宣告藏起來。
                #[cfg(feature = "test-hooks")]
                if std::env::var_os("NEXUS_COMPOSITION_TEST_UNDECLARED_PROVIDES").is_some() {
                    spec.provides = Vec::new().into();
                }
                let spec = Arc::new(spec);
                self.specs
                    .insert(name, (def.manifest.clone(), Arc::clone(&spec)));
                spec
            }
        };
        Ok(Row::Plugin {
            spec,
            config: def.config.clone(),
            disabled: false,
        })
    }

    fn host_row(&mut self, host: &HostDef) -> Row {
        let spec = self
            .hosts
            .entry((host.name.clone(), host.version.clone()))
            .or_insert_with(|| Arc::new(host_spec(host)));
        Row::Plugin {
            spec: Arc::clone(spec),
            config: Value::Null,
            disabled: false,
        }
    }

    fn rows(&mut self, defs: &[RowDef]) -> Result<Vec<Row>, String> {
        defs.iter()
            .enumerate()
            .map(|(index, def)| self.row(def).map_err(|why| format!("rows[{index}]：{why}")))
            .collect()
    }

    fn take_pending(&self) -> Vec<(u32, RowInfo)> {
        std::mem::take(
            &mut *self
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        )
    }
}

pub struct KernelHost {
    core: Core,
    link: LeafLink,
    port: LeafPort,
    rows: Rows,
    initial: Vec<RowDef>,
    names: HashSet<String>,
    loaded: bool,
    leaf_pid: Option<u32>,
    begun: bool,
    tree_call: Option<u64>,
    /// `tree_call` 那次提交切換後要收掉的 fiber；它們收完、正式列都停下來才回。
    replaced: Vec<FiberId>,
    /// `tree_call` 那次提交已經切換，在等收斂。
    switched: bool,
    reply: Option<(u64, Result<Value, CallError>)>,
    /// 握手還沒完成就到的 `tree`：橋上的呼叫與 `begin` 的回覆各走各的，葉子一登記好就能送，不等 `begin` 回完。留著，第一次填樹之後再處理。
    early_tree: Option<(u64, Value)>,
    tree_limit: Duration,
    tree_since: Option<Instant>,
    tree_reached: HashSet<(FiberId, State)>,
    tree_moved: bool,
    sites: HashMap<String, String>,
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|all| all.get(key))
}

fn parse_rows(value: Option<&Value>) -> Result<Vec<RowDef>, String> {
    let Some(Value::Array(defs)) = value else {
        return Err("rows 要是陣列".to_string());
    };
    defs.iter()
        .enumerate()
        .map(|(index, def)| {
            let at = |why: String| format!("rows[{index}]：{why}");
            if let Some(extra) = def.as_object().and_then(|all| {
                all.keys()
                    .find(|key| !matches!(key.as_str(), "manifest" | "config" | "site"))
            }) {
                return Err(at(format!("不認得欄位 {extra}")));
            }
            let manifest = field(def, "manifest")
                .ok_or_else(|| at("少了 manifest".to_string()))?
                .clone();
            let config = field(def, "config").cloned().unwrap_or(Value::Null);
            let site = match field(def, "site") {
                None => None,
                Some(Value::String(site)) => Some(site.clone()),
                Some(_) => return Err(at("site 要是字串".to_string())),
            };
            Ok(RowDef {
                manifest,
                config,
                site,
            })
        })
        .collect()
}

fn service_error(message: String) -> CallError {
    CallError {
        code: ErrorCode::ServiceError,
        message,
    }
}

impl KernelHost {
    /// 讀 `--tree` 的檔、建內核與 `host` 列的服務。檔不合就回錯，什麼都不留。
    pub fn open(path: &Path, now: Instant) -> Result<KernelHost, String> {
        let bytes = std::fs::read(path)
            .map_err(|err| format!("讀不到 --tree {}：{err}", path.display()))?;
        let doc = json::parse(&bytes).map_err(|err| format!("--tree 不是合法的 JSON：{err}"))?;
        let Value::Object(top) = &doc else {
            return Err("--tree 要是物件".to_string());
        };
        if let Some(extra) = top
            .keys()
            .find(|key| !matches!(key.as_str(), "host" | "rows"))
        {
            return Err(format!("--tree 不認得欄位 {extra}"));
        }
        let host = parse_host(top.get("host"))?;
        let initial = parse_rows(top.get("rows"))?;

        let link = LeafLink::new();
        #[cfg(feature = "test-hooks")]
        if std::env::var_os("NEXUS_COMPOSITION_TEST_NO_ATOMIC_REVOKE").is_some() {
            link.set_mutation(Mutation {
                drop_stale: true,
                atomic_revoke: false,
            });
        }
        let port = LeafPort::new(&link);
        let limits = Limits::default();
        #[cfg(feature = "test-hooks")]
        let limits = Limits {
            tree: std::env::var("NEXUS_COMPOSITION_TEST_TREE_MS")
                .ok()
                .and_then(|ms| ms.parse().ok())
                .map_or(limits.tree, Duration::from_millis),
            ..limits
        };
        let mut booting = Booting::new(limits, now);
        booting.set_log(|line| say!("內核：{line}"));
        for host in &host {
            let spec = host_spec(host);
            let root = booting.root();
            booting
                .mount(root, &spec, Value::Null)
                .map_err(|err| format!("掛不上 host 的 {}：{err}", host.name))?;
        }
        let mut rows = Rows::new(&link);
        rows.rows(&initial)?;
        let names = initial
            .iter()
            .filter_map(|def| field(&def.manifest, "name").and_then(Value::as_str))
            .map(String::from)
            .collect();
        let mut sites = HashMap::new();
        note_sites(&mut sites, &initial);
        Ok(KernelHost {
            core: Core::Booting(booting),
            link,
            port,
            rows,
            initial,
            names,
            loaded: false,
            leaf_pid: None,
            begun: false,
            tree_call: None,
            replaced: Vec::new(),
            switched: false,
            reply: None,
            early_tree: None,
            tree_limit: limits.tree,
            tree_since: None,
            tree_reached: HashSet::new(),
            tree_moved: false,
            sites,
        })
    }

    /// 橋上的一個事件。要斷橋的（握手被拒）在這裡就斷。
    pub fn on_event(&mut self, pair: &mut Pair, event: &PairEvent, now: Instant) {
        if let PairEvent::Call {
            id,
            method,
            payload,
            ..
        } = event
        {
            if method == METHOD_TREE {
                self.on_tree(pair, *id, payload, now);
                return;
            }
            if method == METHOD_TAKE {
                self.on_take(pair, *id, payload);
                return;
            }
        }
        let forwarded = match event {
            PairEvent::Connected { pid } => {
                self.leaf_pid = Some(*pid);
                self.begun = false;
                None
            }
            PairEvent::Registered { .. } => {
                if std::mem::replace(&mut self.begun, true) {
                    return;
                }
                self.leaf_pid.map(|pid| PairEvent::Connected { pid })
            }
            PairEvent::Disconnected { .. } => {
                self.begun = false;
                self.tree_call = None;
                self.reply = None;
                self.early_tree = None;
                self.tree_since = None;
                Some(event.clone())
            }
            other => Some(other.clone()),
        };
        let Some(forwarded) = forwarded else { return };
        for port_event in self.port.on_event(pair, forwarded) {
            match port_event {
                PortEvent::Handshaken { era } => {
                    say!("葉子握手成功（世代 {era}）");
                    if !std::mem::replace(&mut self.loaded, true) {
                        self.first_fill(now);
                        if let Some((id, payload)) = self.early_tree.take() {
                            self.on_tree(pair, id, &payload, now);
                        }
                    }
                }
                PortEvent::Refused { why } => {
                    say!("葉子握手被拒：{why}");
                    self.cut(pair);
                }
                PortEvent::LeafLost => {
                    self.core.kernel().fail_commit("葉子斷線".to_string());
                    let ids = self.row_fibers();
                    let era = self.link.revoke(self.core.kernel(), &ids).era;
                    say!("葉子斷線，換到世代 {era}，撤掉 {} 列", ids.len());
                    let stale = self.link.stale_pointers(self.core.view(), &ids);
                    say!(
                        "換世代檢查：查 {} 列，指向舊世代 {} 個：{}",
                        ids.len(),
                        stale.len(),
                        stale.join("；")
                    );
                }
            }
        }
    }

    fn first_fill(&mut self, now: Instant) {
        let rows = match self.rows.rows(&self.initial) {
            Ok(rows) => rows,
            Err(why) => {
                say!("掛不上期望樹：{why}");
                Vec::new()
            }
        };
        match std::mem::replace(&mut self.core, Core::Gone) {
            Core::Booting(mut booting) => {
                let root = booting.root();
                if let Err(err) = booting.load(root, &rows) {
                    say!("掛不上期望樹：{err}");
                }
                self.core = Core::Running(booting.start());
            }
            other => self.core = other,
        }
        self.watch_from(now);
    }

    fn on_tree(&mut self, pair: &mut Pair, id: u64, payload: &Value, now: Instant) {
        let refuse = |pair: &mut Pair, code: ErrorCode, message: String| {
            let _ = pair.finish(id, Err(CallError { code, message }));
        };
        if self.tree_call.is_some() || self.reply.is_some() || self.early_tree.is_some() {
            refuse(pair, ErrorCode::Busy, "上一則 tree 還沒回".to_string());
            return;
        }
        if matches!(self.core, Core::Booting(_)) && !self.loaded {
            self.early_tree = Some((id, payload.clone()));
            return;
        }
        if !matches!(self.core, Core::Running(_)) {
            refuse(pair, ErrorCode::ServiceError, "內核還沒開始跑".to_string());
            return;
        }
        let known = payload.as_object().is_some_and(|all| {
            all.keys()
                .all(|key| matches!(key.as_str(), "rows" | "host"))
        });
        if !known {
            refuse(
                pair,
                ErrorCode::BadPayload,
                "tree 只收 rows 與 host 兩個欄位".to_string(),
            );
            return;
        }
        let rows = parse_rows(field(payload, "rows")).and_then(|defs| {
            // 宿主服務的列排在前面：同一次提交裡依賴它的列在它起來之後才看。
            let mut rows: Vec<Row> = parse_host(field(payload, "host"))?
                .iter()
                .map(|host| self.rows.host_row(host))
                .collect();
            rows.extend(self.rows.rows(&defs)?);
            note_sites(&mut self.sites, &defs);
            let names = defs
                .iter()
                .filter_map(|def| field(&def.manifest, "name").and_then(Value::as_str))
                .map(String::from);
            self.names.extend(names);
            Ok(rows)
        });
        let rows = match rows {
            Ok(rows) => rows,
            Err(why) => {
                refuse(pair, ErrorCode::BadPayload, why);
                return;
            }
        };
        match self.core.kernel().commit(&Tree::new(rows)) {
            Ok(_) => {
                self.tree_call = Some(id);
                self.switched = false;
                self.replaced = self.core.view().replaced_by_commit();
                self.watch_from(now);
            }
            Err(err) => refuse(pair, ErrorCode::ServiceError, err.to_string()),
        }
    }

    /// 葉子在取一個宿主服務之前問內核：`{ row, service }`。這一列的 manifest 沒宣告 `provider: host` 的 `service`，
    /// 內核授權（[`crate::kernel::Kernel::authorize`]）回 `Denied` 並送 [`KernelEvent::AccessDenied`]（稽核）；這裡把它回成 `service_error`，
    /// 訊息以 `denied:` 開頭。判斷只在這裡，葉子那一側不另做一份。
    fn on_take(&mut self, pair: &mut Pair, id: u64, payload: &Value) {
        let fail = |pair: &mut Pair, code: ErrorCode, message: String| {
            let _ = pair.finish(id, Err(CallError { code, message }));
        };
        let known = payload.as_object().is_some_and(|all| {
            all.keys()
                .all(|key| matches!(key.as_str(), "row" | "service"))
        });
        let row = field(payload, "row").and_then(Value::as_str);
        let service = field(payload, "service").and_then(Value::as_str);
        let (true, Some(row), Some(service)) = (known, row, service) else {
            fail(
                pair,
                ErrorCode::BadPayload,
                "take_service 要有字串的 row 與 service，不收別的欄位".to_string(),
            );
            return;
        };
        if !HOST_SERVICES.iter().any(|(name, _)| *name == service) {
            fail(
                pair,
                ErrorCode::ServiceError,
                format!("denied: {service} 不是宿主提供的服務"),
            );
            return;
        }
        let Some(fiber) = self
            .core
            .view()
            .report()
            .into_iter()
            .find(|fiber| fiber.name == row && self.names.contains(&fiber.name))
            .map(|fiber| fiber.id)
        else {
            fail(
                pair,
                ErrorCode::ServiceError,
                format!("denied: 樹上沒有 {row} 這一列"),
            );
            return;
        };
        let outcome = self.core.kernel().authorize(fiber, service, "take");
        let _ = match outcome {
            Ok(_) => pair.finish(id, Ok(Value::Null)),
            Err(err) => pair.finish(
                id,
                Err(CallError {
                    code: ErrorCode::ServiceError,
                    message: format!("denied: {err}"),
                }),
            ),
        };
    }

    fn cut(&mut self, pair: &mut Pair) {
        if let Some(pid) = self.leaf_pid {
            pair.set_leaf(pid);
        }
    }

    fn row_fibers(&self) -> Vec<FiberId> {
        self.core
            .view()
            .report()
            .into_iter()
            .filter(|fiber| self.names.contains(&fiber.name))
            .map(|fiber| fiber.id)
            .collect()
    }

    pub fn run(&mut self, pair: &mut Pair, now: Instant) {
        self.core.kernel().run(now);
        for (key, info) in self.rows.take_pending() {
            self.port.describe(key, info);
        }
        self.port.pump(pair);
        self.drain_events();
        self.settle_converged();
        self.watch_tree(now);
        if let Some(kill) = self.link.take_kill() {
            say!("內核要殺世代 {} 的葉子（{}），斷橋", kill.era, kill.why);
            self.cut(pair);
        }
        if let Some((id, outcome)) = self.reply.take() {
            use crate::pair::SendError;
            if let Err(SendError::Paused | SendError::Busy) = pair.finish(id, outcome.clone()) {
                self.reply = Some((id, outcome));
            }
        }
    }

    fn drain_events(&mut self) {
        for event in self.core.kernel().drain_events() {
            match event {
                KernelEvent::Status {
                    fiber,
                    name,
                    from,
                    to,
                } => {
                    self.tree_moved |= self.tree_reached.insert((fiber, to));
                    say!("內核：{name} {from:?} → {to:?}")
                }
                KernelEvent::Committed { .. } => self.switched = true,
                KernelEvent::CommitFailed { error, .. } => {
                    say!("內核：提交失敗：{error}");
                    self.settle_tree(Err(service_error(error)));
                }
                KernelEvent::TreeStuck { elapsed, fibers } => {
                    let rows: Vec<String> = fibers.iter().map(describe_stuck).collect();
                    say!(
                        "內核：整棵樹 {} 毫秒沒有進展、還沒收斂，卡住 {} 列：{}",
                        elapsed.as_millis(),
                        rows.len(),
                        rows.join("；")
                    );
                }
                other => say!("內核：{other:?}"),
            }
        }
    }

    fn watch_from(&mut self, now: Instant) {
        self.tree_since = Some(now);
        self.tree_reached.clear();
    }

    fn watch_tree(&mut self, now: Instant) {
        let moved = std::mem::take(&mut self.tree_moved);
        let Some(since) = self.tree_since.as_mut() else {
            return;
        };
        if moved {
            *since = now;
        }
        let since = *since;
        if self.settled() {
            self.tree_since = None;
            return;
        }
        let elapsed = now.saturating_duration_since(since);
        if elapsed < self.tree_limit {
            return;
        }
        self.tree_since = None;
        let stuck: Vec<StuckFiber> = self
            .row_fibers()
            .into_iter()
            .filter_map(|id| self.core.view().stuck_fiber(id))
            .filter(|fiber| !row_settled(&fiber.health))
            .map(|mut fiber| {
                fiber.sites = self
                    .sites
                    .get(&fiber.name)
                    .cloned()
                    .into_iter()
                    .chain(self.port.sites(&fiber.name).iter().cloned())
                    .collect();
                fiber
            })
            .collect();
        self.core.kernel().tree_stuck(elapsed, stuck);
        self.drain_events();
        self.link.ask_kill("整棵樹逾時");
    }

    /// 切換過的提交收斂了就回 `tree`：換掉的 fiber 都收完、正式列都停下來（含依賴換了的重掛）。被退回的候選不等。
    /// 收不完的由內核的 apply 與收尾時限、整棵樹的時限斷橋。
    fn settle_converged(&mut self) {
        if !self.switched || self.tree_call.is_none() {
            return;
        }
        let kernel = self.core.view();
        if kernel.has_pending_steps() || self.replaced.iter().any(|id| kernel.state(*id).is_some())
        {
            return;
        }
        let formal = kernel.formal_rows();
        if !formal.iter().all(|fiber| row_settled(&fiber.health)) {
            return;
        }
        let rows: serde_json::Map<String, Value> = formal
            .iter()
            .filter(|fiber| self.names.contains(&fiber.name))
            .map(|fiber| {
                (
                    fiber.name.clone(),
                    listed_row(self.link.row_of(fiber.id), &fiber.health),
                )
            })
            .collect();
        let cuts: Vec<Value> = kernel
            .cut_edges()
            .iter()
            .map(|cut| json!({ "row": cut.row, "service": cut.service, "cycle": cut.cycle }))
            .collect();
        let mut reply = json!({ "rows": rows });
        if !cuts.is_empty() {
            reply["cuts"] = Value::Array(cuts);
        }
        self.settle_tree(Ok(reply));
    }

    fn settle_tree(&mut self, outcome: Result<Value, CallError>) {
        self.switched = false;
        self.replaced.clear();
        if let Some(id) = self.tree_call.take() {
            self.reply = Some((id, outcome));
        }
    }

    /// 開始收尾。葉子握過手而且還連著才有東西要卸；回 `true` 表示之後要等 [`KernelHost::quiet`]。
    pub fn start_shutdown(&mut self) -> bool {
        // 收尾會把列全部收掉，等收斂的那一則不能回成空名單。
        if self.switched {
            self.settle_tree(Err(service_error("組合行程正在收尾".to_string())));
        }
        if !self.loaded || !self.link.alive() {
            return false;
        }
        let kernel = self.core.kernel();
        let root = kernel.root();
        kernel.dispose(root).is_ok()
    }

    /// 葉子上的列都收完了。
    pub fn quiet(&self) -> bool {
        self.row_fibers().is_empty()
    }

    pub fn deadline(&self) -> Option<Instant> {
        let tree = self
            .tree_since
            .and_then(|since| since.checked_add(self.tree_limit));
        self.core
            .view()
            .next_deadline()
            .into_iter()
            .chain(tree)
            .min()
    }

    /// 第一次握手之後，每一列都不在「還要動」的狀態：Active、失敗、自我停用，或停在等待依賴的服務；而且沒有一則 `tree` 還在提交。
    pub fn settled(&self) -> bool {
        if !self.loaded || self.tree_call.is_some() || self.reply.is_some() {
            return false;
        }
        let report = self.core.view().report();
        self.names.iter().all(|name| {
            report
                .iter()
                .filter(|fiber| &fiber.name == name)
                .all(|fiber| row_settled(&fiber.health))
        })
    }
}

fn row_settled(health: &Health) -> bool {
    match health {
        Health::Active | Health::Failed(_) | Health::SelfDisabled(_) | Health::Sealed => true,
        Health::Waiting { missing } => !missing.is_empty(),
        Health::Loading | Health::Unloading | Health::Disposed => false,
    }
}

/// `tree` 回覆裡的一列。`key` 是葉子認得的列編號；沒掛好的帶原因。
fn listed_row(key: Option<u32>, health: &Health) -> Value {
    let (state, reason) = match health {
        Health::Active => ("active", None),
        Health::Waiting { missing } => ("waiting", Some(format!("缺服務 {}", missing.join("、")))),
        Health::Failed(error) => ("failed", Some(error.clone())),
        Health::SelfDisabled(why) => ("disabled", Some(why.clone())),
        Health::Sealed => ("sealed", Some("這一列的主體被封住".to_string())),
        Health::Loading | Health::Unloading | Health::Disposed => {
            unreachable!("收斂的列不會在 {health:?}")
        }
    };
    let mut row = json!({ "state": state });
    if let Some(key) = key {
        row["key"] = json!(key);
    }
    if let Some(reason) = reason {
        row["reason"] = json!(reason);
    }
    row
}

fn note_sites(sites: &mut HashMap<String, String>, defs: &[RowDef]) {
    for def in defs {
        let Some(name) = field(&def.manifest, "name").and_then(Value::as_str) else {
            continue;
        };
        match &def.site {
            Some(site) => sites.insert(name.to_string(), site.clone()),
            None => sites.remove(name),
        };
    }
}

fn describe_stuck(fiber: &StuckFiber) -> String {
    let edges: Vec<String> = fiber
        .stuck
        .iter()
        .map(|edge| format!("{}（{:?}）", edge.service, edge.reason))
        .collect();
    format!(
        "{}（{:?}，effect [{}]，登記位置 [{}]，卡住的邊 [{}]）",
        fiber.name,
        fiber.health,
        fiber.effects.join("、"),
        fiber.sites.join("、"),
        edges.join("、")
    )
}
