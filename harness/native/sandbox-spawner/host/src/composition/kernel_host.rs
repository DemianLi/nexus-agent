//! 組合行程裡的內核：`--tree` 給了才有。這一層只把已有的零件接起來：期望樹的列變成 [`LeafRow`]，內核的指令經 [`LeafPort`]
//! 送上橋，葉子的 `report` 經 [`crate::kernel::leaf::LeafLink::accept`] 收。收斂、順序、依賴、過時回報的判斷都在內核，這裡不判。
//!
//! # `--tree` 的檔
//!
//! ```text
//! { "host": ["tools"], "rows": [ { "manifest": { "name": "echo", "inject": [{ "service": "tools", "range": "^2.0.0" }] }, "config": { … } } ] }
//! ```
//!
//! - `manifest` 照 [`crate::kernel::Spec::from_manifest`]，多出來的欄位拒收；`config` 選填（預設 `null`）。
//! - `host` 是內核這一側自己提供的服務（今天只有 `tools`，版本 `2.0.0`）。列依賴的服務不在，那一列停在等待（[`crate::kernel::Health::Waiting`]），不拋。
//! - 整份檔在起來時一次讀完；讀不過就不起來（結束碼 2）。
//!
//! # 順序
//!
//! 1. 葉子在橋上 `register` 之後才對它 `begin`（連線一驗過就 `Connected`，那時葉子還沒登記，不送）。
//! 2. `begin` 握手成功（[`PortEvent::Handshaken`]）才第一次把列掛進內核（[`crate::kernel::Kernel::load`]）：apply 的時限從握手之後才開始算。
//!    第一次填樹用 `load` 不用 `commit`：`commit` 對依賴不在的新列判整次提交失敗、把那一列收掉，列就不會「停在等待」。
//! 3. 每一輪 [`KernelHost::run`]：內核推進、把排著的指令送上橋、處理「殺葉子」的請求。組合行程沒有殺行程的手：請求當作斷橋
//!    （[`crate::pair::Pair::set_leaf`] 把現在的連線斷掉），葉子偵測到橋斷了自己結束，監督行程再補一個新的。
//! 4. 葉子斷線：[`crate::kernel::leaf::LeafLink::revoke`] 一次做完換世代、作廢指令、卸掉葉子擁有的列，之後那些列在新世代 `begin` 成功、
//!    指令送出去之前都不會 Active。
//! 5. [`KernelHost::settled`]：每一列都 Active，或停在等待依賴、或已失敗。組合行程在它成立之前不對葉子送 `attach`，
//!    thread 組裝時葉子上的列已經掛好。
//! 6. `Refused`（葉子帶回的世代或憑證不對）：斷橋，同上。
//! 7. 收尾：stdin 讀到 EOF 或收到 SIGTERM 時，葉子還活著就先把整棵樹卸掉（`dispose` 指令照內核的順序送、等 `disposed` 回報），
//!    最多等 [`WIND_DOWN`]，再結束。葉子已經不在，就沒有東西要卸。

use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use super::leaf_exec::{LeafPort, PortEvent, RowInfo};
use crate::json::{self, Value};
use crate::kernel::leaf::{LeafLink, LeafRow};
use crate::kernel::{
    Applied, Build, Cx, FiberId, Health, Kernel, KernelEvent, Limits, Plugin, PluginError, Row,
    Service, Spec,
};
use crate::pair::{Pair, PairEvent};

macro_rules! say {
    ($($arg:tt)*) => { eprintln!("nexus-composition: {}", format_args!($($arg)*)) };
}

/// 內核這一側提供的 `tools`：葉子上的 `tools` handle 由它對應。
struct ToolsHost;

impl Service for ToolsHost {
    const NAME: &'static str = "tools";
}

const TOOLS_VERSION: &str = "2.0.0";

struct ProvideTools;

impl Plugin for ProvideTools {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        cx.provide_versioned(ToolsHost, TOOLS_VERSION)?;
        Ok(Applied::Done)
    }
}

/// 收尾時等葉子回 `disposed` 的上限：內核自己對一個 effect 的收尾時限是 [`Limits::dispose`]，這裡留一點餘裕。
pub const WIND_DOWN: std::time::Duration = std::time::Duration::from_secs(12);

struct Loaded {
    rows: Vec<Row>,
    names: Vec<String>,
}

pub struct KernelHost {
    kernel: Kernel,
    link: LeafLink,
    port: LeafPort,
    tree: Loaded,
    /// 第一次握手成功、列已經掛進內核。
    loaded: bool,
    leaf_pid: Option<u32>,
    /// 現在這條連線已經登記過、而且已經把 `Connected` 交給 [`LeafPort`]。
    begun: bool,
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|all| all.get(key))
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
        let host = match top.get("host") {
            None => Vec::new(),
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| match item.as_str() {
                    Some("tools") => Ok("tools"),
                    other => Err(format!("host 只認得 tools，收到 {other:?}")),
                })
                .collect::<Result<Vec<_>, _>>()?,
            Some(_) => return Err("host 要是陣列".to_string()),
        };
        let Some(Value::Array(defs)) = top.get("rows") else {
            return Err("rows 要是陣列".to_string());
        };

        let link = LeafLink::new();
        let mut port = LeafPort::new(&link);
        let mut kernel = Kernel::new(Limits::default(), now);
        kernel.set_log(|line| say!("內核：{line}"));
        if host.contains(&"tools") {
            let provider = Spec {
                name: "host:tools".into(),
                inject: Vec::new().into(),
                required: false,
                build: Build::Dyn(Arc::new(|_| Ok(Box::new(ProvideTools)))),
            };
            let root = kernel.root();
            kernel
                .mount(root, &provider, Value::Null)
                .map_err(|err| format!("掛不上 host 的 tools：{err}"))?;
        }

        let mut rows = Vec::new();
        let mut names = Vec::new();
        for (index, def) in defs.iter().enumerate() {
            let at = |why: String| format!("rows[{index}]：{why}");
            if let Some(extra) = def.as_object().and_then(|all| {
                all.keys()
                    .find(|key| !matches!(key.as_str(), "manifest" | "config"))
            }) {
                return Err(at(format!("不認得欄位 {extra}")));
            }
            let manifest = field(def, "manifest").ok_or_else(|| at("少了 manifest".to_string()))?;
            let config = field(def, "config").cloned().unwrap_or(Value::Null);
            let key = u32::try_from(index).map_err(|_| at("列太多".to_string()))?;
            let row_link = link.clone();
            let spec = Spec::from_manifest(
                manifest,
                Build::Dyn(Arc::new(move |_| {
                    Ok(Box::new(LeafRow::new(&row_link, key)))
                })),
            )
            .map_err(|err| at(err.to_string()))?;
            port.describe(
                key,
                RowInfo {
                    plugin: spec.name.to_string(),
                    config: config.clone(),
                    handles: spec
                        .inject
                        .iter()
                        .map(|inject| inject.name.to_string())
                        .collect(),
                },
            );
            names.push(spec.name.to_string());
            rows.push(Row::Plugin {
                spec: Arc::new(spec),
                config,
                disabled: false,
            });
        }
        Ok(KernelHost {
            kernel,
            link,
            port,
            tree: Loaded { rows, names },
            loaded: false,
            leaf_pid: None,
            begun: false,
        })
    }

    /// 橋上的一個事件。要斷橋的（握手被拒）在這裡就斷。
    pub fn on_event(&mut self, pair: &mut Pair, event: &PairEvent) {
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
                        let root = self.kernel.root();
                        if let Err(err) = self.kernel.load(root, &self.tree.rows) {
                            say!("掛不上期望樹：{err}");
                        }
                    }
                }
                PortEvent::Refused { why } => {
                    say!("葉子握手被拒：{why}");
                    self.cut(pair);
                }
                PortEvent::LeafLost => {
                    let ids = self.row_fibers();
                    let era = self.link.revoke(&mut self.kernel, &ids).era;
                    say!("葉子斷線，換到世代 {era}，撤掉 {} 列", ids.len());
                }
            }
        }
    }

    fn cut(&mut self, pair: &mut Pair) {
        if let Some(pid) = self.leaf_pid {
            pair.set_leaf(pid);
        }
    }

    fn row_fibers(&self) -> Vec<FiberId> {
        self.kernel
            .report()
            .into_iter()
            .filter(|fiber| self.tree.names.contains(&fiber.name))
            .map(|fiber| fiber.id)
            .collect()
    }

    /// 每一輪呼叫：內核推進、把指令送上橋、處理殺葉子的請求。
    pub fn run(&mut self, pair: &mut Pair, now: Instant) {
        self.kernel.run(now);
        self.port.pump(pair);
        if let Some(kill) = self.link.take_kill() {
            say!("內核要殺世代 {} 的葉子（{}），斷橋", kill.era, kill.why);
            self.cut(pair);
        }
        for event in self.kernel.drain_events() {
            match event {
                KernelEvent::Status { name, from, to, .. } => {
                    say!("內核：{name} {from:?} → {to:?}")
                }
                other => say!("內核：{other:?}"),
            }
        }
    }

    /// 開始收尾。葉子握過手而且還連著才有東西要卸；回 `true` 表示之後要等 [`KernelHost::quiet`]。
    pub fn start_shutdown(&mut self) -> bool {
        if !self.loaded || !self.link.alive() {
            return false;
        }
        let root = self.kernel.root();
        self.kernel.dispose(root).is_ok()
    }

    /// 葉子上的列都收完了。
    pub fn quiet(&self) -> bool {
        self.row_fibers().is_empty()
    }

    pub fn deadline(&self) -> Option<Instant> {
        self.kernel.next_deadline()
    }

    /// 第一次握手之後，每一列都不在「還要動」的狀態：Active、失敗、自我停用，或停在等待依賴的服務。
    pub fn settled(&self) -> bool {
        if !self.loaded {
            return false;
        }
        let report = self.kernel.report();
        self.tree.names.iter().all(|name| {
            report
                .iter()
                .filter(|fiber| &fiber.name == name)
                .all(|fiber| match &fiber.health {
                    Health::Active | Health::Failed(_) | Health::SelfDisabled(_) => true,
                    Health::Waiting { missing } => !missing.is_empty(),
                    Health::Loading | Health::Unloading | Health::Disposed => false,
                })
        })
    }
}
