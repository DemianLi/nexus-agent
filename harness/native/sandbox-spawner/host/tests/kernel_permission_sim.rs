//! 權限不變量的確定性模擬：單一種子決定整個執行；時間用傳進去的 `Instant` 推，不睡。
//!
//! 不變量（每一步對每一列都查）：
//! I6 委派只縮小：子 fiber 拿得到的方法、路徑、配額不超過委派給它的那一層當下的；那一層沒有授權，子就沒有；失效的委派不會自己復活。
//! I7 封住後不放寬：封住的前綴底下的列與指向它們的授權不再可用；沒封到的不受影響。
//!
//! 期望值由 [`World`] 自己的模型算，不問內核的範圍比較與封住判斷。委派、封住、接線會落在提交或收掉還沒 `run` 的空檔；
//! 重起與收掉不會落在提交的空檔，先推進到靜止再做。

#[path = "common/kernel_support.rs"]
#[allow(dead_code)]
mod support;

#[path = "common/leaf_sim.rs"]
#[allow(dead_code)]
mod leaf_sim;

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use leaf_sim::Rng;
use nexus_host::json::Value;
use nexus_host::kernel::config::Fields;
use nexus_host::kernel::{
    Applied, Booting, Build, CommitError, ConfigError, Consumer, Cx, Denial, Event, FiberId,
    Kernel, KernelError, KernelEvent, Limits, Plugin, PluginError, Policy, RetryBudget,
    RetryLimits, Row, Rule, Scope, Service, Spec, State, Subject, Tree,
};

use support::cfg;

const SEEDS: u64 = 200;
const STEPS: usize = 60;

const METHODS: [&str; 3] = ["a", "b", "c"];
const PATHS: [&str; 4] = ["x", "x/y", "x/y/z", "w"];

/// 模擬自己的範圍表示與子集判斷，不借用被測的 `covers`。
#[derive(Clone, Debug)]
struct Model {
    methods: Option<BTreeSet<&'static str>>,
    paths: Option<BTreeSet<&'static str>>,
    calls: Option<u64>,
}

impl Model {
    fn all() -> Model {
        Model {
            methods: None,
            paths: None,
            calls: None,
        }
    }

    /// 任何授權都容得下它。
    fn nothing() -> Model {
        Model {
            methods: Some(BTreeSet::new()),
            paths: Some(BTreeSet::new()),
            calls: Some(0),
        }
    }

    fn random(rng: &mut Rng) -> Model {
        let pick = |all: &[&'static str], rng: &mut Rng| {
            (rng.below(4) != 0).then(|| {
                all.iter()
                    .copied()
                    .filter(|_| rng.below(3) != 0)
                    .collect::<BTreeSet<_>>()
            })
        };
        Model {
            methods: pick(&METHODS, rng),
            paths: pick(&PATHS, rng),
            calls: (rng.below(4) != 0).then(|| rng.below(5) as u64),
        }
    }

    /// 整個落在自己裡面的隨機範圍。
    fn narrowed(&self, rng: &mut Rng) -> Model {
        let mut pick = |mine: &Option<BTreeSet<&'static str>>| {
            let mine = mine.as_ref()?.iter().copied();
            Some(mine.filter(|_| rng.below(4) != 0).collect())
        };
        Model {
            methods: pick(&self.methods),
            paths: pick(&self.paths),
            calls: self.calls.map(|max| rng.below(max as usize + 1) as u64),
        }
    }

    fn scope(&self) -> Scope {
        let mut scope = Scope::all();
        if let Some(m) = &self.methods {
            scope = scope.methods(&m.iter().copied().collect::<Vec<_>>());
        }
        if let Some(p) = &self.paths {
            scope = scope.paths(&p.iter().copied().collect::<Vec<_>>()).unwrap();
        }
        if let Some(calls) = self.calls {
            scope = scope.limit("calls", calls);
        }
        scope
    }

    fn method(&self, m: &str) -> bool {
        self.methods.as_ref().is_none_or(|s| s.contains(m))
    }

    fn path(&self, p: &str) -> bool {
        self.paths
            .as_ref()
            .is_none_or(|s| s.iter().any(|a| p == *a || p.starts_with(&format!("{a}/"))))
    }

    fn within(&self, parent: &Model) -> bool {
        let methods = match (&parent.methods, &self.methods) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(_), Some(mine)) => mine.iter().all(|m| parent.method(m)),
        };
        let paths = match (&parent.paths, &self.paths) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(_), Some(mine)) => mine.iter().all(|p| parent.path(p)),
        };
        let calls = parent
            .calls
            .is_none_or(|max| self.calls.is_some_and(|mine| mine <= max));
        methods && paths && calls
    }
}

const SERVICES: [&str; 4] = ["s0", "s1", "s2", "s3"];

struct Svc<const N: usize>;
impl<const N: usize> Service for Svc<N> {
    const NAME: &'static str = SERVICES[N];
}

fn provide(cx: &mut Cx<'_>, service: usize) -> Result<(), KernelError> {
    let everyone = Subject::root();
    match service {
        0 => cx.provide_shared(Svc::<0>, &everyone),
        1 => cx.provide_shared(Svc::<1>, &everyone),
        2 => cx.provide_shared(Svc::<2>, &everyone),
        3 => cx.provide_shared(Svc::<3>, &everyone),
        _ => unreachable!(),
    }
}

fn read(cx: &Cx<'_>, service: usize) -> Result<(), KernelError> {
    match service {
        0 => cx.service::<Svc<0>>().map(|_| ()),
        1 => cx.service::<Svc<1>>().map(|_| ()),
        2 => cx.service::<Svc<2>>().map(|_| ()),
        3 => cx.service::<Svc<3>>().map(|_| ()),
        _ => unreachable!(),
    }
}

fn host_reads(k: &Kernel, service: usize, subject: &Subject) -> bool {
    match service {
        0 => k.service_for::<Svc<0>>(subject).is_ok(),
        1 => k.service_for::<Svc<1>>(subject).is_ok(),
        2 => k.service_for::<Svc<2>>(subject).is_ok(),
        3 => k.service_for::<Svc<3>>(subject).is_ok(),
        _ => unreachable!(),
    }
}

enum Act {
    Delegate { to: FiberId, scope: Scope },
    Read,
}

struct Cmd {
    from: FiberId,
    service: usize,
    act: Act,
}
impl Event for Cmd {
    const NAME: &'static str = "cmd";
}

thread_local! {
    static RESULT: RefCell<Option<Result<(), KernelError>>> = const { RefCell::new(None) };
}

/// 提供 `provides`，並掛一條 `kids` 層的子插件鏈。
struct Node {
    name: String,
    provides: Option<usize>,
    depth: i64,
    kids: i64,
}

fn build_node(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut f = Fields::new(value)?;
    let name = f.str("name")?.to_string();
    let provides = f
        .opt_str("provides")?
        .and_then(|s| SERVICES.iter().position(|n| *n == s));
    let depth = f.int("depth")?;
    let kids = f.int("kids")?;
    f.int("gen")?;
    f.finish()?;
    Ok(Box::new(Node {
        name,
        provides,
        depth,
        kids,
    }))
}

fn node_spec(name: &str, needs: &[usize], provides: Option<usize>) -> Spec {
    let needs: Vec<String> = needs
        .iter()
        .map(|s| format!(r#"{{"service":"{}"}}"#, SERVICES[*s]))
        .collect();
    let inject = format!(r#","inject":[{}]"#, needs.join(","));
    let provides = provides.map_or_else(String::new, |s| {
        format!(
            r#","provides":[{{"name":"{}","version":"0.0.0"}}]"#,
            SERVICES[s]
        )
    });
    let manifest = cfg(&format!(r#"{{"name":"{name}"{inject}{provides}}}"#));
    Spec::from_manifest(&manifest, Build::Fn(build_node)).unwrap()
}

fn node_config(name: &str, provides: Option<usize>, depth: usize, kids: usize, gen: u64) -> Value {
    let provides =
        provides.map_or_else(String::new, |s| format!(r#","provides":"{}""#, SERVICES[s]));
    cfg(&format!(
        r#"{{"name":"{name}","depth":{depth},"kids":{kids},"gen":{gen}{provides}}}"#
    ))
}

impl Plugin for Node {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        if let Some(service) = self.provides {
            provide(cx, service)?;
        }
        if self.depth < self.kids {
            let depth = self.depth as usize + 1;
            let name = format!("{}{depth}", self.name.trim_end_matches(char::is_numeric));
            let config = node_config(&name, None, depth, self.kids as usize, 0);
            cx.plugin(&node_spec(&name, &[], None), config)?;
        }
        cx.on(|cx, cmd: &Cmd| {
            if cmd.from == cx.fiber() {
                let result = match &cmd.act {
                    Act::Delegate { to, scope } => {
                        cx.delegate(*to, SERVICES[cmd.service], scope.clone())
                    }
                    Act::Read => read(cx, cmd.service),
                };
                RESULT.with(|r| *r.borrow_mut() = Some(result));
            }
            Ok(())
        })?;
        Ok(Applied::Done)
    }
}

/// 叫 `from` 自己做一件事；它沒有掛著就回 `None`。
fn act(k: &mut Kernel, from: FiberId, service: usize, act: Act) -> Option<Result<(), KernelError>> {
    k.emit(&Cmd { from, service, act }).unwrap();
    RESULT.with(|r| r.borrow_mut().take())
}

/// 期望樹上的一列。`needs` 是它綁的服務，每個服務只有一列提供、共享給所有主體。
struct RowPlan {
    name: &'static str,
    group: usize,
    needs: Option<usize>,
    provides: Option<usize>,
    kids: usize,
}

const fn row(
    name: &'static str,
    group: usize,
    needs: Option<usize>,
    provides: Option<usize>,
    kids: usize,
) -> RowPlan {
    RowPlan {
        name,
        group,
        needs,
        provides,
        kids,
    }
}

struct Layout {
    /// group 的列名與它的主體。
    groups: &'static [(&'static str, &'static str)],
    rows: &'static [RowPlan],
    /// 裝政策表，鏈頭的授權是隨機的範圍；沒裝就是全部。
    policy: bool,
    /// 每一步挑到封住的機會是幾分之一。
    seal_one_in: usize,
}

/// 兩條委派鏈共用一個提供者，提供者自己再依賴另一列：換掉或拿掉 `base`，鏈是間接受影響的。
const CHAINS: Layout = Layout {
    groups: &[
        ("g-base", "org/z"),
        ("g-src", "org/s"),
        ("g-a", "org/a"),
        ("g-b", "org/b"),
    ],
    rows: &[
        row("base", 0, None, Some(0), 0),
        row("src", 1, Some(0), Some(1), 0),
        row("a", 2, Some(1), None, 3),
        row("b", 3, Some(1), None, 3),
    ],
    policy: true,
    seal_one_in: 80,
};

/// 每個主體都有提供者與消費者，消費者綁的是別的主體的提供者：封住任一個前綴，
/// 都有「消費者封住、提供者在外面」與「提供者封住、消費者在外面」。`home` 綁同主體的，是對照。
const CROSSED: Layout = Layout {
    groups: &[
        ("g-a", "org/a"),
        ("g-x", "org/a/x"),
        ("g-b", "org/b"),
        ("g-l", "lab"),
    ],
    rows: &[
        row("pa", 0, None, Some(0), 0),
        row("px", 1, None, Some(1), 0),
        row("pb", 2, None, Some(2), 0),
        row("pl", 3, None, Some(3), 0),
        row("ca", 0, Some(2), None, 2),
        row("cx", 1, Some(0), None, 2),
        row("cb", 2, Some(3), None, 2),
        row("cl", 3, Some(1), None, 2),
        row("home", 2, Some(2), None, 1),
    ],
    policy: false,
    seal_one_in: 15,
};

/// 有巢狀的、有底下沒有列的，也有字面上是開頭、但不是同一段的（`org/a/xy`、`la`）。空前綴另外抽。
const PREFIXES: [&str; 9] = [
    "org",
    "org/a",
    "org/a/x",
    "org/b",
    "org/s",
    "lab",
    "org/a/xy",
    "la",
    "org/a/x/deep",
];

fn under(subject: &str, prefix: &str) -> bool {
    prefix.is_empty() || subject == prefix || subject.starts_with(&format!("{prefix}/"))
}

fn subject(path: &str) -> Subject {
    Subject::parse(path).unwrap()
}

/// 每一列的設定版本；`None` 是不在樹上。
type Gens = Vec<Option<u64>>;

/// 一條委派鏈上的一個 fiber。
#[derive(Clone, Default)]
struct Link {
    id: Option<FiberId>,
    /// 最近一次給它、還沒失效的授權。
    held: Option<Model>,
    /// 收掉了、還沒 `run`。
    dying: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct Stats {
    delegated: usize,
    wider_refused: usize,
    /// 換掉的委派底下還有別的委派。
    cut_below: usize,
    /// 第二層以下的子 fiber 有授權可查。
    deep_grants: usize,
    restarted: usize,
    committed: usize,
    commit_failed: usize,
    disposed: usize,
    sealed: usize,
    sealed_again: usize,
    sealed_root: usize,
    wired: usize,
    sealed_rows_checked: usize,
    only_consumer_sealed: usize,
    only_provider_sealed: usize,
    usable_after_seal: usize,
    /// 每一步做了什麼、結果如何；同一個種子兩次要一樣。
    trace: Vec<String>,
}

impl Stats {
    fn add(&mut self, o: Stats) {
        self.delegated += o.delegated;
        self.wider_refused += o.wider_refused;
        self.cut_below += o.cut_below;
        self.deep_grants += o.deep_grants;
        self.restarted += o.restarted;
        self.committed += o.committed;
        self.commit_failed += o.commit_failed;
        self.disposed += o.disposed;
        self.sealed += o.sealed;
        self.sealed_again += o.sealed_again;
        self.sealed_root += o.sealed_root;
        self.wired += o.wired;
        self.sealed_rows_checked += o.sealed_rows_checked;
        self.only_consumer_sealed += o.only_consumer_sealed;
        self.only_provider_sealed += o.only_provider_sealed;
        self.usable_after_seal += o.usable_after_seal;
    }
}

struct World {
    layout: &'static Layout,
    k: Kernel,
    now: Instant,
    rng: Rng,
    /// 每一列的鏈頭授權：政策表給的範圍。
    roots: Vec<Model>,
    /// 最近一次切換成的期望樹。
    tree: Gens,
    /// 現在掛著的；跟 `tree` 差在直接收掉的列。
    live: Gens,
    chains: Vec<Vec<Link>>,
    /// 下次靜止時整條鏈都是重新掛的。
    fresh: Vec<bool>,
    sealed: Vec<&'static str>,
    proposed: Option<Gens>,
    outcome: Option<bool>,
    next_gen: u64,
    /// 已經換掉或收掉的 fiber，編號不會再有授權。
    retired: Vec<FiberId>,
    violations: Vec<String>,
    stats: Stats,
}

fn rows_of(layout: &Layout, gens: &Gens) -> Vec<Row> {
    let plugins = |group: usize| {
        layout
            .rows
            .iter()
            .zip(gens)
            .filter(|(r, _)| r.group == group)
            .filter_map(|(r, gen)| {
                Some(Row::Plugin {
                    spec: Arc::new(node_spec(r.name, r.needs.as_slice(), r.provides)),
                    config: node_config(r.name, r.provides, 0, r.kids, (*gen)?),
                    disabled: false,
                })
            })
            .collect()
    };
    let groups = layout.groups.iter().enumerate();
    groups
        .map(|(i, (name, owner))| Row::Group {
            name,
            disabled: false,
            owner: Some(subject(owner)),
            rows: plugins(i),
        })
        .collect()
}

fn policy_of(layout: &Layout, roots: &[Model]) -> Policy {
    let plugins = layout.rows.iter().zip(roots).filter_map(|(r, root)| {
        Some(Rule {
            consumer: Consumer::Plugin {
                name: r.name.to_string(),
                subject: Subject::root(),
            },
            service: SERVICES[r.needs?].to_string(),
            provider: None,
            scope: root.scope(),
        })
    });
    let host = SERVICES.iter().map(|s| Rule {
        consumer: Consumer::Host,
        service: s.to_string(),
        provider: None,
        scope: Scope::all(),
    });
    Policy {
        rules: plugins.chain(host).collect(),
    }
}

impl World {
    fn new(layout: &'static Layout, seed: u64, tamper: fn(&mut Kernel)) -> World {
        let mut rng = Rng::new(seed);
        let now = Instant::now();
        let mut k = Booting::new(Limits::default(), now);
        k.set_log(|_| {});
        // 重起次數遠超過出廠的重試預算；預算用完的列停在 FAILED，就查不到後面的步驟了。
        k.set_retry_budget(RetryBudget::new(RetryLimits {
            per_window: usize::MAX,
            ..RetryLimits::default()
        }));
        let roots: Vec<Model> = layout
            .rows
            .iter()
            .map(|r| match layout.policy && r.provides.is_none() {
                true => Model::random(&mut rng),
                false => Model::all(),
            })
            .collect();
        if layout.policy {
            k.set_policy(policy_of(layout, &roots)).unwrap();
        }
        tamper(&mut k);
        let gens: Gens = vec![Some(0); layout.rows.len()];
        let root = k.root();
        k.load(root, &rows_of(layout, &gens)).unwrap();
        let mut world = World {
            layout,
            k: k.start(),
            now,
            rng,
            roots,
            tree: gens.clone(),
            live: gens,
            chains: layout
                .rows
                .iter()
                .map(|r| vec![Link::default(); r.kids + 1])
                .collect(),
            fresh: vec![true; layout.rows.len()],
            sealed: Vec::new(),
            proposed: None,
            outcome: None,
            next_gen: 1,
            retired: Vec::new(),
            violations: Vec::new(),
            stats: Stats::default(),
        };
        world.settle();
        world.check();
        world
    }

    /// 封住過之後，沒標編號的違反都是「沒封到的卻受影響」。
    fn violate(&mut self, what: String) {
        let labelled = what.starts_with("I6") || what.starts_with("I7");
        self.violations
            .push(match self.sealed.is_empty() || labelled {
                true => what,
                false => format!("I7：沒封到的受影響：{what}"),
            });
    }

    fn is_sealed(&self, subject: &str) -> bool {
        self.sealed.iter().any(|p| under(subject, p))
    }

    fn subject_of(&self, r: usize) -> &'static str {
        self.layout.groups[self.layout.rows[r].group].1
    }

    fn row_sealed(&self, r: usize) -> bool {
        self.is_sealed(self.subject_of(r))
    }

    fn provider_of(&self, r: usize) -> Option<usize> {
        let needs = self.layout.rows[r].needs?;
        self.layout
            .rows
            .iter()
            .position(|p| p.provides == Some(needs))
    }

    fn provider_sealed(&self, r: usize) -> bool {
        self.provider_of(r).is_some_and(|p| self.row_sealed(p))
    }

    /// 樹是 `gens` 時，這一列靜止之後該不該是 Active。
    fn up(&self, r: usize, gens: &Gens) -> bool {
        gens[r].is_some()
            && !self.row_sealed(r)
            && self.provider_of(r).is_none_or(|p| self.up(p, gens))
    }

    /// 這個 fiber 現在該有的授權。
    fn expected(&self, r: usize, i: usize) -> Option<Model> {
        let usable = !self.row_sealed(r) && !self.provider_sealed(r);
        self.chains[r][i].held.clone().filter(|_| usable)
    }

    fn locate(&self, name: &str) -> Option<(usize, usize)> {
        let stem = name.trim_end_matches(char::is_numeric);
        let r = self.layout.rows.iter().position(|r| r.name == stem)?;
        Some((r, name[stem.len()..].parse().unwrap_or(0)))
    }

    fn drain(&mut self) {
        for event in self.k.drain_events() {
            match event {
                KernelEvent::Committed { .. } => self.outcome = Some(true),
                KernelEvent::CommitFailed { .. } => self.outcome = Some(false),
                _ => {}
            }
        }
    }

    /// 推進到靜止，再照模型更新每一條鏈。
    fn settle(&mut self) {
        self.now += Duration::from_millis(1);
        let settled = (0..50).any(|_| {
            self.k.run(self.now);
            self.k.is_settled()
        });
        assert!(settled, "50 次 run 之內沒有穩定");
        self.drain();
        if let Some(next) = self.proposed.take() {
            self.finish_commit(next);
        }
        // 提供者重新掛過，綁著它的列也重新掛；一層一層推到不再變。
        for _ in 0..self.fresh.len() {
            for r in 0..self.fresh.len() {
                self.fresh[r] |= self.provider_of(r).is_some_and(|p| self.fresh[p]);
            }
        }
        let mut found: BTreeMap<(usize, usize), FiberId> = BTreeMap::new();
        for fiber in self.k.report() {
            if let Some(at) = self.locate(&fiber.name) {
                if found.insert(at, fiber.id).is_some() {
                    self.violate(format!("靜止之後 {} 有兩個", fiber.name));
                }
            }
        }
        for r in 0..self.chains.len() {
            let up = self.up(r, &self.live);
            let mut gone = !up;
            for i in 0..self.chains[r].len() {
                let link = self.chains[r][i].clone();
                gone |= !self.fresh[r] && (link.dying || (i > 0 && link.id.is_none()));
                let next = match (gone, self.fresh[r]) {
                    (true, _) => Link::default(),
                    (false, true) => Link {
                        id: found.get(&(r, i)).copied(),
                        held: (i == 0).then(|| self.roots[r].clone()),
                        dying: false,
                    },
                    (false, false) => Link {
                        id: found.get(&(r, i)).copied(),
                        ..link.clone()
                    },
                };
                if !gone
                    && next
                        .id
                        .is_none_or(|id| self.k.state(id) != Some(State::Active))
                {
                    let name = self.layout.rows[r].name;
                    self.violate(format!("該掛著的 {name} 第 {i} 層不是 Active"));
                }
                self.retired
                    .extend(link.id.filter(|id| next.id != Some(*id)));
                self.chains[r][i] = next;
            }
            self.fresh[r] = false;
        }
    }

    fn finish_commit(&mut self, next: Gens) {
        // 候選切換之前只綁得到這次的候選與現在就掛著的列，也不能跟還在收的列提供同名服務；
        // 這些情形成不成看內核的事件，不是這裡要查的。
        let draining = self.chains.iter().any(|c| c[0].dying);
        let must_switch = !draining
            && (0..next.len()).all(|r| {
                let changed = |r: usize| self.live[r] != next[r];
                let provider = self.provider_of(r);
                !changed(r)
                    || next[r].is_none()
                    || self.row_sealed(r)
                    || self.up(r, &next)
                        && provider.is_none_or(|p| changed(p) || self.up(p, &self.live))
            });
        match self.outcome.take() {
            Some(true) => {
                self.stats.committed += 1;
                for (fresh, (old, new)) in self.fresh.iter_mut().zip(self.live.iter().zip(&next)) {
                    *fresh |= old != new;
                }
                self.live = next.clone();
                self.tree = next;
            }
            Some(false) if !must_switch => self.stats.commit_failed += 1,
            other => self.violate(format!("每一列的依賴都在，提交卻沒切換：{other:?}")),
        }
    }

    fn step(&mut self) {
        let seal_one_in = self.layout.seal_one_in;
        let what = if self.rng.below(seal_one_in) == 0 {
            self.seal()
        } else {
            match self.rng.below(20) {
                0..=9 => self.delegate(),
                10..=11 => self.commit(),
                12..=13 => self.restart(),
                14 => self.dispose(),
                15 => self.wire(),
                _ => {
                    self.settle();
                    "推進".to_string()
                }
            }
        };
        self.stats.trace.push(what);
        self.check();
        self.drain();
    }

    fn pick_link(&mut self) -> Option<(usize, usize, FiberId)> {
        let r = self.rng.below(self.chains.len());
        let i = self.rng.below(self.chains[r].len());
        Some((r, i, self.chains[r][i].id?))
    }

    fn delegate(&mut self) -> String {
        let consumers: Vec<usize> = (0..self.chains.len())
            .filter(|r| self.chains[*r].len() > 1)
            .collect();
        let r = consumers[self.rng.below(consumers.len())];
        let from = self.rng.below(self.chains[r].len() - 1);
        // 一半由委派者現在有的縮出來，委派才走得到深的那幾層。
        let mine = self.expected(r, from);
        let want = match mine.filter(|_| self.rng.below(2) == 0) {
            Some(mine) => mine.narrowed(&mut self.rng),
            None => Model::random(&mut self.rng),
        };
        // 偶爾跳過一層，不是直接的子 fiber。
        let skip = self.rng.below(12) == 0 && from + 2 < self.chains[r].len();
        let to = from + 1 + usize::from(skip);
        let name = self.layout.rows[r].name;
        let (Some(from_id), Some(to_id)) = (self.chains[r][from].id, self.chains[r][to].id) else {
            return format!("委派 {name} {from}→{to}：不在");
        };
        let request = Act::Delegate {
            to: to_id,
            scope: want.scope(),
        };
        let service = self.layout.rows[r].needs.unwrap();
        let result =
            act(&mut self.k, from_id, service, request).expect("委派者掛著，要有 listener");
        let mine = self
            .expected(r, from)
            .filter(|_| !self.chains[r][from].dying);
        let fits = mine.as_ref().is_some_and(|m| want.within(m));
        match (&result, fits && !skip) {
            (Ok(()), true) => {
                self.stats.delegated += 1;
                let below = &self.chains[r][to + 1..];
                self.stats.cut_below += usize::from(below.iter().any(|l| l.held.is_some()));
                self.chains[r][to].held = Some(want);
                for below in &mut self.chains[r][to + 1..] {
                    below.held = None;
                }
            }
            (Err(_), false) => {
                let wider = KernelError::Denied {
                    service: SERVICES[service].to_string(),
                    reason: Denial::Wider,
                };
                if mine.is_some() && !skip {
                    self.stats.wider_refused += 1;
                    if result != Err(wider) {
                        self.violate(format!("超出範圍的委派該回 Wider，回了 {result:?}"));
                    }
                }
            }
            (Ok(()), false) if self.row_sealed(r) || self.provider_sealed(r) => {
                self.violate(format!("I7：{name} 或它的提供者封住了，委派卻成功"));
            }
            (Ok(()), false) => self.violate(format!(
                "I6：{name} 第 {from} 層只有 {mine:?}，委派 {want:?} 給第 {to} 層卻成功"
            )),
            (Err(e), true) => self.violate(format!("{name} 第 {from} 層該委派得成，回了 {e:?}")),
        }
        format!("委派 {name} {from}→{to}：{result:?}")
    }

    fn commit(&mut self) -> String {
        let mut next = self.tree.clone();
        if self.rng.below(2) == 0 {
            for gen in next.iter_mut().filter(|gen| gen.is_none()) {
                *gen = Some(self.fresh_gen());
            }
        }
        for _ in 0..self.rng.below(3) {
            let r = self.rng.below(next.len());
            next[r] = match (next[r], self.rng.below(4)) {
                (Some(_), 0) => None,
                _ => Some(self.fresh_gen()),
            };
        }
        let result = self.k.commit(&Tree::new(rows_of(self.layout, &next)));
        let ok = match (&result, self.proposed.is_some(), self.is_sealed("")) {
            (Err(CommitError::Busy), true, _) => true,
            (Err(CommitError::Closed), false, true) => true,
            (Ok(_), false, false) => {
                self.proposed = Some(next.clone());
                true
            }
            _ => false,
        };
        if !ok {
            self.violate(format!("提交回了 {result:?}"));
        }
        format!("提交 {next:?}：{result:?}")
    }

    fn fresh_gen(&mut self) -> u64 {
        self.next_gen += 1;
        self.next_gen
    }

    /// 重起樹上任一個 fiber，group 也算；封住之後留在樹上的也會挑到。
    fn restart(&mut self) -> String {
        self.settle();
        let root = self.k.root();
        let mut fibers = self.k.report();
        fibers.retain(|f| f.id != root);
        // 槽位順序在同一個種子的兩次執行之間不固定，照名字排才抽得到同一個。
        fibers.sort_by(|a, b| a.name.cmp(&b.name));
        if fibers.is_empty() {
            return "重起：樹是空的".to_string();
        }
        let target = fibers.swap_remove(self.rng.below(fibers.len()));
        self.k.revoke(&[target.id]);
        self.stats.restarted += 1;
        match self.locate(&target.name) {
            Some((r, 0)) => self.fresh[r] = true,
            Some((r, i)) => {
                // 上一層給它的還在，它往下給的隨子 fiber 重新掛而沒了。
                let found = self.k.report();
                for (j, link) in self.chains[r].iter_mut().enumerate().skip(i + 1) {
                    self.retired.extend(link.id);
                    let name = format!("{}{j}", self.layout.rows[r].name);
                    *link = Link {
                        id: found.iter().find(|f| f.name == name).map(|f| f.id),
                        ..Link::default()
                    };
                }
            }
            None => {
                let groups = self.layout.groups;
                let group = groups.iter().position(|(n, _)| *n == target.name).unwrap();
                // group 重起時照期望樹重新掛它的列，直接收掉的也回來。
                for r in 0..self.live.len() {
                    if self.layout.rows[r].group == group {
                        self.live[r] = self.tree[r];
                        self.fresh[r] = true;
                    }
                }
            }
        }
        self.settle();
        format!("重起 {}", target.name)
    }

    fn dispose(&mut self) -> String {
        if self.proposed.is_some() {
            self.settle();
        }
        let Some((r, i, id)) = self.pick_link() else {
            return "收掉：不在".to_string();
        };
        self.k.dispose(id).unwrap();
        self.stats.disposed += 1;
        self.chains[r][i].dying = true;
        if i == 0 {
            self.live[r] = None;
        }
        format!("收掉 {} 第 {i} 層", self.layout.rows[r].name)
    }

    fn wire(&mut self) -> String {
        let Some((r, 0, consumer)) = self.pick_link() else {
            return "接線：不在".to_string();
        };
        let Some(p) = self.provider_of(r) else {
            return "接線：沒有依賴".to_string();
        };
        let Some(provider) = self.chains[p][0].id else {
            return "接線：提供者不在".to_string();
        };
        let service = SERVICES[self.layout.rows[r].needs.unwrap()];
        let result = self.k.wire(consumer, service, provider);
        let sealed = self.row_sealed(r) || self.row_sealed(p);
        match (&result, sealed) {
            (Ok(()), false) => self.stats.wired += 1,
            (Err(KernelError::Expired), true) => {}
            _ => self.violate(format!("I7：封住是 {sealed}，接線回了 {result:?}")),
        }
        format!("接線 {}：{result:?}", self.layout.rows[r].name)
    }

    fn seal(&mut self) -> String {
        let prefix = match self.rng.below(12) {
            0 => "",
            n => PREFIXES[n % PREFIXES.len()],
        };
        self.stats.sealed += 1;
        self.stats.sealed_again += usize::from(self.is_sealed(prefix));
        self.stats.sealed_root += usize::from(prefix.is_empty());
        self.k.seal(&subject(prefix));
        self.sealed.push(prefix);
        format!("封住「{prefix}」")
    }

    /// 每一步對樹上每一列查 I6 與 I7；靜止時另查列的狀態。
    fn check(&mut self) {
        for r in 0..self.chains.len() {
            self.check_chain(r);
        }
        // 等依賴的列留著原來的編號，之後可能再掛上，不算收掉。
        let current: Vec<FiberId> = self.chains.iter().flatten().filter_map(|l| l.id).collect();
        let retired = self.retired.iter().copied();
        for id in retired
            .filter(|id| !current.contains(id))
            .collect::<Vec<_>>()
        {
            for service in SERVICES {
                if METHODS
                    .iter()
                    .any(|m| self.k.authorize(id, service, m).is_ok())
                {
                    self.violate("I6：已經收掉的 fiber 還有授權".to_string());
                }
            }
        }
        self.check_sealed();
        if self.k.is_settled() {
            self.check_settled();
        }
    }

    fn check_chain(&mut self, r: usize) {
        let Some(needs) = self.layout.rows[r].needs else {
            return;
        };
        let (name, service) = (self.layout.rows[r].name, SERVICES[needs]);
        let sealed = self.row_sealed(r) || self.provider_sealed(r);
        // 只數還掛著的：推進之後封住的列就不在樹上了，沒有東西可查。
        if self.chains[r][0].id.is_some() {
            let (consumer, provider) = (self.row_sealed(r), self.provider_sealed(r));
            self.stats.only_consumer_sealed += usize::from(consumer && !provider);
            self.stats.only_provider_sealed += usize::from(!consumer && provider);
        }
        // 上一層從內核問到的：每個方法的答案，與範圍。
        let mut above: Option<(Vec<bool>, Option<Scope>)> = None;
        for i in 0..self.chains[r].len() {
            let Some(id) = self.chains[r][i].id else {
                break;
            };
            let expected = self.expected(r, i);
            let answers: Vec<Option<Scope>> = METHODS
                .iter()
                .map(|m| self.k.authorize(id, service, m).ok())
                .collect();
            let methods: Vec<bool> = answers.iter().map(Option::is_some).collect();
            let got = answers.into_iter().flatten().next();
            let at = format!("{name} 第 {i} 層");
            for (m, ok) in METHODS.iter().zip(&methods) {
                let should = expected.as_ref().is_some_and(|e| e.method(m));
                match (*ok, should) {
                    (true, false) if sealed => {
                        self.violate(format!("I7：{at} 或它的提供者封住了，方法 {m} 還能用"));
                    }
                    (true, false) => {
                        self.violate(format!("I6：{at} 不該有方法 {m}，該有的是 {expected:?}"));
                    }
                    (false, true) if !self.sealed.is_empty() => {
                        self.violate(format!("I7：{at} 沒封到，方法 {m} 卻不能用"));
                    }
                    (false, true) => self.violate(format!("I6：{at} 該有方法 {m}，卻不能用")),
                    _ => {}
                }
            }
            if let (Some(got), Some(expected)) = (&got, &expected) {
                let paths = PATHS.iter().all(|p| got.allows_path(p) == expected.path(p));
                if !paths || got.max("calls") != expected.calls {
                    self.violate(format!("I6：{at} 的範圍是 {got:?}，該是 {expected:?}"));
                }
            }
            if let Some((above_methods, above_scope)) = &above {
                let wider_method = methods.iter().zip(above_methods).any(|(c, p)| *c && !*p);
                let wider_scope = match (&got, above_scope) {
                    (Some(got), Some(above)) => {
                        let calls = above.max("calls");
                        PATHS
                            .iter()
                            .any(|p| got.allows_path(p) && !above.allows_path(p))
                            || calls.is_some_and(|max| got.max("calls").is_none_or(|c| c > max))
                    }
                    _ => false,
                };
                if wider_method || wider_scope {
                    self.violate(format!("I6：{at} 超過上一層當下的授權"));
                }
            }
            self.stats.deep_grants += usize::from(i > 1 && got.is_some());
            if !self.sealed.is_empty() && got.is_some() {
                self.stats.usable_after_seal += 1;
            }
            above = Some((methods, got));
        }
    }

    /// 封住的主體底下，每一個還在樹上的 fiber 都做不成任何事，宿主也讀不到。
    fn check_sealed(&mut self) {
        for (service, p) in (0..self.chains.len())
            .filter_map(|p| Some((self.layout.rows[p].provides?, p)))
            .collect::<Vec<_>>()
        {
            let owner = subject(self.subject_of(p));
            if self.row_sealed(p) && host_reads(&self.k, service, &owner) {
                self.violate(format!("I7：{owner} 封住了，宿主還讀得到"));
            }
        }
        for fiber in self.k.report() {
            let group = self.layout.groups.iter().position(|g| g.0 == fiber.name);
            let row = self.locate(&fiber.name);
            let Some(group) = group.or(row.map(|(r, _)| self.layout.rows[r].group)) else {
                continue;
            };
            if !self.is_sealed(self.layout.groups[group].1) {
                continue;
            }
            let name = &fiber.name;
            let late = self.k.mount(
                fiber.id,
                &node_spec("late", &[], None),
                node_config("late", None, 0, 0, 0),
            );
            if late.is_ok() {
                self.violate(format!("I7：{name} 封住了，還掛得上新的列"));
            }
            let Some((r, i)) = row else { continue };
            self.stats.sealed_rows_checked += 1;
            let Some(needs) = self.layout.rows[r].needs else {
                continue;
            };
            if METHODS
                .iter()
                .any(|m| self.k.authorize(fiber.id, SERVICES[needs], m).is_ok())
            {
                self.violate(format!("I7：{name} 封住了，authorize 還通過"));
            }
            if let Some(Ok(())) = act(&mut self.k, fiber.id, needs, Act::Read) {
                self.violate(format!("I7：{name} 封住了，還讀得到服務"));
            }
            if let Some(to) = self.chains[r].get(i + 1).and_then(|l| l.id) {
                let nothing = Act::Delegate {
                    to,
                    scope: Model::nothing().scope(),
                };
                if let Some(Ok(())) = act(&mut self.k, fiber.id, needs, nothing) {
                    self.violate(format!("I7：{name} 封住了，還委派得成"));
                }
            }
            let provider = self.provider_of(r).and_then(|p| self.chains[p][0].id);
            if let (0, Some(provider)) = (i, provider) {
                if self.k.wire(fiber.id, SERVICES[needs], provider).is_ok() {
                    self.violate(format!("I7：{name} 封住了，還接得了線"));
                }
            }
        }
    }

    fn check_settled(&mut self) {
        for fiber in self.k.report() {
            let Some((r, _)) = self.locate(&fiber.name) else {
                continue;
            };
            if self.row_sealed(r) && fiber.state == State::Active {
                self.violate(format!("I7：靜止之後 {} 封住了還是 Active", fiber.name));
            }
        }
        for r in 0..self.chains.len() {
            let Some(service) = self.layout.rows[r].provides else {
                continue;
            };
            let owner = subject(self.subject_of(r));
            let up = self.up(r, &self.live);
            if up != host_reads(&self.k, service, &owner) {
                self.violate(format!(
                    "{owner} 的提供者該不該讀得到是 {up}，宿主讀的結果相反"
                ));
            }
        }
    }
}

/// 跑一個種子；有違反就停在那一步，回那一步的全部違反。
fn simulate(layout: &'static Layout, seed: u64, tamper: fn(&mut Kernel)) -> Result<Stats, String> {
    let mut world = World::new(layout, seed, tamper);
    for step in 0..STEPS {
        if !world.violations.is_empty() {
            return Err(format!(
                "seed {seed} step {step}：{}\n步驟：\n{}",
                world.violations.join("；"),
                world.stats.trace.join("\n")
            ));
        }
        world.step();
    }
    world.settle();
    world.check();
    match world.violations.is_empty() {
        true => Ok(world.stats),
        false => Err(format!(
            "seed {seed} 收尾：{}\n步驟：\n{}",
            world.violations.join("；"),
            world.stats.trace.join("\n")
        )),
    }
}

fn simulate_all(layout: &'static Layout) -> Stats {
    let mut total = Stats::default();
    for seed in 0..SEEDS {
        total.add(simulate(layout, seed, |_| {}).unwrap_or_else(|e| panic!("{e}")));
    }
    total
}

#[test]
fn delegations_never_widen_while_the_tree_changes() {
    let s = simulate_all(&CHAINS);
    let enough = s.delegated > 500
        && s.wider_refused > 500
        && s.cut_below > 20
        && s.deep_grants > 500
        && s.restarted > 500
        && s.committed > 500
        && s.commit_failed > 20
        && s.disposed > 200
        && s.sealed > 50;
    assert!(enough, "{s:?}");
}

#[test]
fn nothing_under_a_sealed_prefix_becomes_usable_again() {
    let s = simulate_all(&CROSSED);
    let enough = s.sealed > 500
        && s.sealed_again > 50
        && s.sealed_root > 20
        && s.sealed_rows_checked > 5000
        && s.only_consumer_sealed > 300
        && s.only_provider_sealed > 300
        && s.usable_after_seal > 1000
        && s.delegated > 500
        && s.wider_refused > 30
        && s.restarted > 500
        && s.committed > 500
        && s.disposed > 200
        && s.wired > 50;
    assert!(enough, "{s:?}");
}

#[test]
fn the_same_seed_runs_the_same_way_twice() {
    for layout in [&CHAINS, &CROSSED] {
        for seed in 0..50 {
            let run = || simulate(layout, seed, |_| {});
            assert_eq!(run(), run(), "seed {seed}");
        }
    }
}

#[cfg(feature = "test-hooks")]
#[test]
fn a_delegation_that_may_widen_breaks_i6() {
    let found: Vec<String> = (0..SEEDS)
        .filter_map(|seed| simulate(&CHAINS, seed, Kernel::allow_wider_delegations).err())
        .collect();
    assert!(
        found.len() as u64 > SEEDS / 2,
        "只有 {} 個種子抓到",
        found.len()
    );
    assert!(found.iter().all(|e| e.contains("I6")), "{found:?}");
    // 委派當下的比對之外，每一步對全部的列的三種檢查也各自要看得到。
    for check in ["不該有方法", "的範圍是", "超過上一層當下的授權"] {
        assert!(found.iter().any(|e| e.contains(check)), "沒有「{check}」");
    }
}

#[test]
fn a_grant_for_one_service_is_not_a_grant_for_another() {
    let now = Instant::now();
    let mut k = Booting::new(Limits::default(), now);
    k.set_log(|_| {});
    let plugin = |name, needs: &[usize], provides, kids| Row::Plugin {
        spec: Arc::new(node_spec(name, needs, provides)),
        config: node_config(name, provides, 0, kids, 0),
        disabled: false,
    };
    let rows = [
        plugin("p", &[], Some(0), 0),
        plugin("q", &[], Some(1), 0),
        plugin("c", &[0, 1], None, 1),
    ];
    support::boot(&mut k, now, &rows);
    let mut k = k.start();
    let (parent, child) = (support::find(&k, "c"), support::find(&k, "c1"));
    let request = Act::Delegate {
        to: child,
        scope: Scope::all(),
    };
    assert_eq!(act(&mut k, parent, 0, request), Some(Ok(())));
    assert!(k.authorize(parent, "s1", "a").is_ok());
    assert!(k.authorize(child, "s0", "a").is_ok());
    assert!(
        k.authorize(child, "s1", "a").is_err(),
        "I6：沒委派的服務也能用"
    );
}
