//! 依賴繞成一圈：真的內核把小樹窮舉一遍，每一棵都在有限步內停下來。
//!
//! 每一列提供一個跟列同名的服務。apply 與收尾都非同步，由 [`drive`] 決定下一個完成的是誰；時間從頭到尾停在同一刻，
//! 所以沒有一個結果是靠時限得到的。

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::{Rc, Weak};
use std::sync::Arc;
use std::time::Instant;

use nexus_host::kernel::{
    Applied, Booting, Build, CutEdge, Cx, Effect, FiberId, Health, Inject, Interval, Kernel,
    KernelEvent, Limits, Plugin, PluginError, Provision, Range, Row, Spec, State, Step, Subject,
    Tree, Version,
};
use serde_json::json;

struct Ticket {
    row: &'static str,
    open: Cell<bool>,
}

thread_local! {
    static TICKETS: RefCell<Vec<Weak<Ticket>>> = const { RefCell::new(Vec::new()) };
    /// 每一列 apply 時 `Cx::unbound` 列出的名字，照先後。
    static APPLIED: RefCell<Vec<(&'static str, Vec<String>)>> = const { RefCell::new(Vec::new()) };
}

fn ticket(row: &'static str) -> Rc<Ticket> {
    let ticket = Rc::new(Ticket {
        row,
        open: Cell::new(false),
    });
    TICKETS.with(|t| t.borrow_mut().push(Rc::downgrade(&ticket)));
    ticket
}

fn waiting_tickets() -> Vec<Rc<Ticket>> {
    TICKETS.with(|t| {
        let mut all = t.borrow_mut();
        all.retain(|t| t.upgrade().is_some_and(|t| !t.open.get()));
        all.iter().filter_map(Weak::upgrade).collect()
    })
}

struct Slow {
    provision: Provision,
    pending: Option<Rc<Ticket>>,
}

impl Plugin for Slow {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        APPLIED.with(|a| a.borrow_mut().push((self.provision.name, cx.unbound())));
        self.pending = Some(ticket(self.provision.name));
        Ok(Applied::Pending)
    }

    fn poll(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        if !self.pending.as_ref().is_some_and(|t| t.open.get()) {
            return Ok(Applied::Pending);
        }
        self.pending = None;
        cx.effect("收尾", SlowEnd(self.provision.name, None))?;
        cx.provide_leaf(&self.provision, 0)?;
        Ok(Applied::Done)
    }

    fn cancel(&mut self) {
        self.pending = None;
    }
}

struct SlowEnd(&'static str, Option<Rc<Ticket>>);

impl Effect for SlowEnd {
    fn dispose(&mut self, _cx: &mut Cx<'_>) -> Result<Step, PluginError> {
        self.1 = Some(ticket(self.0));
        Ok(Step::Pending)
    }

    fn poll(&mut self, _cx: &mut Cx<'_>) -> Result<Step, PluginError> {
        let open = self.1.as_ref().is_some_and(|t| t.open.get());
        Ok(if open { Step::Done } else { Step::Pending })
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Dep {
    None,
    Optional,
    Required,
}
use Dep::{Optional, Required};

/// 一列：名字、依賴（照宣告順序）、提供的主版本、設定。
#[derive(Clone, PartialEq, Debug)]
struct Decl {
    name: &'static str,
    deps: Vec<(&'static str, Dep)>,
    major: u64,
    config: i64,
}

fn decl(name: &'static str, deps: &[(&'static str, Dep)]) -> Decl {
    Decl {
        name,
        deps: deps.to_vec(),
        major: 1,
        config: 0,
    }
}

const fn version(major: u64) -> Version {
    Version {
        major,
        minor: 0,
        patch: 0,
    }
}

const ONE: &[Interval] = &[Interval {
    lo: version(1),
    hi: Some(version(2)),
}];

thread_local! {
    /// 同一份宣告沿用同一個 `Build`，內核才認得它沒變。
    static BUILDS: RefCell<BTreeMap<(&'static str, u64), Build>> = const { RefCell::new(BTreeMap::new()) };
}

fn row(d: &Decl) -> Row {
    let provision = Provision {
        name: d.name,
        version: version(d.major),
    };
    let build = BUILDS.with(|b| {
        b.borrow_mut()
            .entry((d.name, d.major))
            .or_insert_with(|| {
                Build::Dyn(Arc::new(move |_| {
                    Ok(Box::new(Slow {
                        provision,
                        pending: None,
                    }))
                }))
            })
            .clone()
    });
    let inject: Vec<Inject> = d
        .deps
        .iter()
        .filter(|(_, dep)| *dep != Dep::None)
        .map(|(name, dep)| {
            let inject = Inject::with_range(name, Range::new("^1.0.0", ONE));
            if *dep == Optional {
                inject.optional()
            } else {
                inject
            }
        })
        .collect();
    Row::Plugin {
        spec: Arc::new(Spec {
            name: d.name.into(),
            inject: inject.into(),
            required: false,
            build,
            events: Vec::new().into(),
            provides: vec![provision].into(),
        }),
        config: json!(d.config),
        disabled: false,
    }
}

fn rows(decls: &[Decl]) -> Vec<Row> {
    decls.iter().map(row).collect()
}

/// 下一個完成的是第幾張票。
type Pick<'a> = &'a mut dyn FnMut(&[Rc<Ticket>]) -> usize;

const STEPS: usize = 200;

/// 推進到停下來，時間不動。`STEPS` 步還沒停就回 `false`。
fn drive(k: &mut Kernel, now: Instant, pick: Pick<'_>) -> bool {
    for _ in 0..STEPS {
        k.run(now);
        if k.is_settled() {
            return true;
        }
        let waiting = waiting_tickets();
        let moving = k.has_pending_steps() || k.next_deadline() == Some(now);
        if !moving && !waiting.is_empty() {
            waiting[pick(&waiting)].open.set(true);
        }
    }
    false
}

/// 照固定的先後：名單上排前面的先完成。
fn in_order<'a>(order: &'a [&'static str]) -> impl FnMut(&[Rc<Ticket>]) -> usize + 'a {
    move |waiting| {
        let rank = |t: &Rc<Ticket>| order.iter().position(|name| *name == t.row);
        (0..waiting.len())
            .min_by_key(|i| rank(&waiting[*i]))
            .unwrap()
    }
}

struct Lcg(u64);

impl Lcg {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 33) as usize) % n
    }
}

/// 停下來之後的樣子：每一列的狀態與它綁著誰。
type Shape = BTreeMap<String, (bool, BTreeSet<String>)>;

fn shape(k: &Kernel) -> Shape {
    let report = k.report();
    let name = |id: FiberId| report.iter().find(|f| f.id == id).unwrap().name.clone();
    let mut out: Shape = report
        .iter()
        .filter(|f| f.parent.is_some())
        .map(|f| {
            assert!(
                matches!(f.health, Health::Active | Health::Waiting { .. }),
                "{f:?}"
            );
            (f.name.clone(), (f.state == State::Active, BTreeSet::new()))
        })
        .collect();
    for b in k.bindings() {
        assert_eq!(b.service, name(b.provider));
        out.get_mut(&name(b.consumer)).unwrap().1.insert(b.service);
    }
    out
}

fn fresh() -> (Booting, Instant) {
    let now = Instant::now();
    let mut k = Booting::new(Limits::default(), now);
    k.set_log(|_| {});
    (k, now)
}

fn loaded(decls: &[Decl], pick: Pick<'_>) -> (Booting, Instant) {
    let (mut k, now) = fresh();
    k.load(k.root(), &rows(decls)).unwrap();
    assert!(drive(&mut k, now, pick), "啟動停不下來：{decls:?}");
    k.drain_events();
    (k, now)
}

fn commit(k: &mut Kernel, now: Instant, decls: &[Decl], pick: Pick<'_>) -> bool {
    k.commit(&Tree::new(rows(decls))).unwrap();
    assert!(drive(k, now, pick), "提交停不下來：{decls:?}");
    k.drain_events()
        .into_iter()
        .find_map(|event| match event {
            KernelEvent::Committed { .. } => Some(true),
            KernelEvent::CommitFailed { .. } => Some(false),
            _ => None,
        })
        .expect("提交要有結果")
}

/// 停下來的樣子該有的性質，只從宣告重算：起不來的只有圈在必要依賴裡（或等著它們）的列；必要依賴都綁著；
/// 選配依賴沒綁著，一定是對方沒起來，或接上去會繞成一圈。
fn check(decls: &[Decl], shape: &Shape) {
    let at = |name: &str| decls.iter().find(|d| d.name == name);
    let mut up: BTreeSet<&str> = BTreeSet::new();
    loop {
        let before = up.len();
        for d in decls {
            let ready = |(name, dep): &(&str, Dep)| {
                *dep != Required || (up.contains(name) && at(name).is_some_and(|p| p.major == 1))
            };
            if d.deps.iter().all(ready) {
                up.insert(d.name);
            }
        }
        if up.len() == before {
            break;
        }
    }
    let reaches = |from: &str, to: &str| {
        let mut seen = vec![from.to_string()];
        let mut next = 0;
        while next < seen.len() {
            // 沒起來的列什麼都沒綁，它要的必要依賴仍算在圖上。
            let d = at(&seen[next]).unwrap();
            let wants = d.deps.iter().filter(|(_, dep)| *dep == Required);
            let more: Vec<String> = wants
                .map(|(name, _)| name.to_string())
                .chain(shape[&seen[next]].1.iter().cloned())
                .filter(|name| at(name).is_some() && !seen.contains(name))
                .collect();
            seen.extend(more);
            next += 1;
        }
        seen.iter().any(|name| name == to)
    };
    assert_eq!(shape.len(), decls.len(), "{decls:?}");
    for d in decls {
        let (active, bound) = &shape[d.name];
        assert_eq!(*active, up.contains(d.name), "{} 於 {decls:?}", d.name);
        for (name, dep) in d.deps.iter().filter(|_| *active) {
            let there = up.contains(name) && at(name).is_some_and(|p| p.major == 1);
            match dep {
                Dep::None => assert!(!bound.contains(*name)),
                Required => assert!(bound.contains(*name)),
                Optional => {
                    assert!(there || !bound.contains(*name));
                    // 沒起來的列之間切掉的那幾條看不到，只在全部起得來的樹上核「沒有多切」。
                    if there && up.len() == decls.len() && !bound.contains(*name) {
                        assert!(reaches(name, d.name), "{} 多切了 {name}：{decls:?}", d.name);
                    }
                }
            }
        }
    }
}

const NAMES: [&str; 3] = ["a", "b", "c"];
const DEPS: [Dep; 3] = [Dep::None, Optional, Required];

/// `names` 這幾列照這個順序排，兩兩之間的依賴全部組合。
fn all_trees(names: &[&'static str]) -> Vec<Vec<Decl>> {
    let pairs: Vec<(usize, usize)> = (0..names.len())
        .flat_map(|i| (0..names.len()).map(move |j| (i, j)))
        .filter(|(i, j)| i != j)
        .collect();
    (0..3usize.pow(pairs.len() as u32))
        .map(|mut code| {
            let mut tree: Vec<Decl> = names.iter().map(|name| decl(name, &[])).collect();
            for (i, j) in &pairs {
                tree[*i].deps.push((names[*j], DEPS[code % 3]));
                code /= 3;
            }
            tree
        })
        .collect()
}

const ORDERS: [[&str; 3]; 6] = [
    ["a", "b", "c"],
    ["a", "c", "b"],
    ["b", "a", "c"],
    ["b", "c", "a"],
    ["c", "a", "b"],
    ["c", "b", "a"],
];

#[test]
fn every_small_tree_settles_from_a_cold_start_whatever_finishes_first() {
    let trees = [all_trees(&NAMES[..2]), all_trees(&NAMES)].concat();
    assert_eq!(trees.len(), 9 + 729);
    for tree in &trees {
        let mut seen: Option<Shape> = None;
        let mut same = |now: Shape| match &seen {
            Some(first) => assert_eq!(*first, now, "樣子不只一個：{tree:?}"),
            None => seen = Some(now),
        };
        for order in &ORDERS {
            let (mut k, now) = loaded(tree, &mut in_order(order));
            check(tree, &shape(&k));
            same(shape(&k));
            // 葉子斷線重連：全部卸掉重來，停下來還是同一個樣子。
            let ids: Vec<FiberId> = tree.iter().map(|d| find(&k, d.name)).collect();
            k.revoke(&ids);
            assert!(drive(&mut k, now, &mut in_order(order)), "重連：{tree:?}");
            same(shape(&k));

            let (mut k, now) = fresh();
            let switched = commit(&mut k, now, tree, &mut in_order(order));
            // 圈在必要依賴裡的列起不來，新對話整份退回。
            let whole = seen_all_active(tree);
            assert_eq!(switched, whole, "{tree:?}");
            if switched {
                same(shape(&k));
            } else {
                assert!(shape(&k).is_empty(), "{tree:?}");
            }
        }
    }
}

/// 必要依賴自己沒有繞成一圈。
fn seen_all_active(tree: &[Decl]) -> bool {
    let mut left: Vec<&Decl> = tree.iter().collect();
    loop {
        let names: Vec<&str> = left.iter().map(|d| d.name).collect();
        let before = left.len();
        left.retain(|d| {
            let mut wants = d.deps.iter().filter(|(_, dep)| *dep == Required);
            wants.any(|(name, _)| names.contains(name))
        });
        if left.len() == before {
            return left.is_empty();
        }
    }
}

fn find(k: &Kernel, name: &str) -> FiberId {
    let found = k.report().into_iter().find(|f| f.name == name);
    found.unwrap_or_else(|| panic!("樹上沒有 {name}")).id
}

/// 起點用啟動載入（怎樣的樹都起得來），換過去之後跟後一棵直接啟動的比。
fn swap(before: &[Decl], after: &[Decl], pick: Pick<'_>) -> bool {
    let (mut k, now) = loaded(before, &mut in_order(&NAMES));
    let start = shape(&k);
    let cuts = k.cut_edges().to_vec();
    let switched = commit(&mut k, now, after, pick);
    let what = format!("{before:?} → {after:?}");
    if switched {
        let (cold, _) = loaded(after, &mut in_order(&NAMES));
        assert_eq!(shape(&k), shape(&cold), "{what}");
        assert_eq!(k.cut_edges(), cold.cut_edges(), "{what}");
    } else {
        assert_eq!(shape(&k), start, "退回卻動到了：{what}");
        assert_eq!(k.cut_edges(), cuts, "{what}");
    }
    switched
}

#[test]
fn every_swap_between_two_row_trees_ends_like_a_cold_start() {
    let (a, b) = (NAMES[0], NAMES[1]);
    let mut trees: Vec<Vec<Decl>> = vec![Vec::new()];
    for (one, other) in [(a, b), (b, a)] {
        trees.extend(DEPS.map(|dep| vec![decl(one, &[(other, dep)])]));
        trees.extend(all_trees(&[one, other]));
    }
    assert_eq!(trees.len(), 1 + 24);
    let mut switched = 0;
    for before in &trees {
        for after in &trees {
            // 後一棵的第一列另外試一次「設定也改了」。
            let mut changed = after.clone();
            changed.iter_mut().take(1).for_each(|d| d.config = 1);
            for after in [after, &changed] {
                for order in [&ORDERS[0], &ORDERS[2]] {
                    switched += u32::from(swap(before, after, &mut in_order(order)));
                }
            }
        }
    }
    assert!(switched > 1000, "幾乎都退回了：{switched}");
}

#[test]
fn sampled_swaps_between_three_row_trees_end_like_a_cold_start() {
    const SAMPLES: usize = 20_000;
    let mut rng = Lcg(4699);
    let tree = |rng: &mut Lcg| {
        let order = ORDERS[rng.below(6)];
        let mut decls: Vec<Decl> = order
            .iter()
            .map(|name| {
                let others = order.iter().filter(|other| *other != name);
                let mut d = decl(name, &[]);
                d.deps = others.map(|other| (*other, DEPS[rng.below(3)])).collect();
                d.major = if rng.below(8) == 0 { 2 } else { 1 };
                d.config = rng.below(2) as i64;
                d
            })
            .collect();
        decls.truncate(if rng.below(3) == 0 { 2 } else { 3 });
        decls
    };
    let mut switched = 0;
    for _ in 0..SAMPLES {
        let before = tree(&mut rng);
        // 一半只動順序、拿掉或加回一列、改一條依賴：沒變的列要多，才走得到「只有切的邊變」。
        let after = if rng.below(2) == 0 {
            tree(&mut rng)
        } else {
            let mut next = before.clone();
            let at = rng.below(next.len());
            let moved = next.remove(at);
            match rng.below(3) {
                0 => {}
                1 => next.insert(rng.below(next.len() + 1), moved),
                _ => {
                    let mut moved = moved;
                    moved.deps[0].1 = DEPS[rng.below(3)];
                    next.insert(at, moved);
                }
            }
            next
        };
        let mut schedule = Lcg(rng.below(usize::MAX >> 34) as u64);
        let mut pick = |waiting: &[Rc<Ticket>]| schedule.below(waiting.len());
        switched += usize::from(swap(&before, &after, &mut pick));
    }
    assert!(switched > SAMPLES / 4, "幾乎都退回了：{switched}");
}

fn cuts(k: &Kernel) -> Vec<String> {
    let line = |c: &CutEdge| format!("{} 不接 {}：{}", c.row, c.service, c.cycle.join(" → "));
    k.cut_edges().iter().map(line).collect()
}

fn applied_since() -> Vec<(&'static str, Vec<String>)> {
    APPLIED.with(|a| std::mem::take(&mut *a.borrow_mut()))
}

fn optional(name: &'static str, needs: &'static str) -> Decl {
    decl(name, &[(needs, Optional)])
}

/// 換過去之後哪幾列重掛、哪幾列還是同一個 fiber。
fn rebuilt(before: &[Decl], after: &[Decl]) -> (Vec<&'static str>, Vec<String>) {
    let (mut k, now) = loaded(before, &mut in_order(&NAMES));
    let kept: Vec<(&str, FiberId)> = before.iter().map(|d| (d.name, find(&k, d.name))).collect();
    applied_since();
    assert!(commit(&mut k, now, after, &mut in_order(&NAMES)));
    let mut names: Vec<&str> = applied_since().into_iter().map(|(name, _)| name).collect();
    names.sort_unstable();
    for (name, id) in kept {
        if after.iter().any(|d| d.name == name) {
            assert_eq!(find(&k, name) == id, !names.contains(&name), "{name}");
        }
    }
    (names, cuts(&k))
}

/// 列的內容都沒變，只是要切的邊換了：動到的只有那幾列與綁著它們的列。`d` 綁著 `a`，`e` 跟誰都無關。
#[test]
fn only_rows_whose_cut_changed_and_the_rows_bound_to_them_are_rebuilt() {
    let a = || optional("a", "b");
    let b = || optional("b", "a");
    let d = || decl("d", &[("a", Required)]);
    let e = || decl("e", &[]);
    let cut_b = "b 不接 a：b → a";
    let cut_a = "a 不接 b：a → b";

    let (names, now_cut) = rebuilt(&[a(), b(), d(), e()], &[b(), a(), d(), e()]);
    assert_eq!(names, ["a", "b", "d"], "只調順序");
    assert_eq!(now_cut, [cut_a]);

    let (names, now_cut) = rebuilt(&[a(), b(), e()], &[b(), e()]);
    assert_eq!(names, ["b"], "只拿掉一列");
    assert_eq!(now_cut, Vec::<String>::new());

    let (names, now_cut) = rebuilt(&[b(), e()], &[a(), b(), e()]);
    assert_eq!(names, ["a", "b"], "只加一列");
    assert_eq!(now_cut, [cut_b]);

    let (names, now_cut) = rebuilt(&[a(), b(), d()], &[a(), b(), d(), e()]);
    assert_eq!(names, ["e"], "加的那一列跟圈無關");
    assert_eq!(now_cut, [cut_b]);
}

/// 切掉的那一項跟缺選配依賴一樣：名字留在 `Cx::unbound`，沒被切的列綁得到、不再重掛。
#[test]
fn a_cut_dependency_looks_missing_to_the_plugin() {
    applied_since();
    let (k, _) = loaded(
        &[optional("a", "b"), optional("b", "a")],
        &mut in_order(&NAMES),
    );
    let seen = applied_since();
    let last = |row| &seen.iter().rfind(|(name, _)| *name == row).unwrap().1;
    assert_eq!(*last("a"), Vec::<String>::new());
    assert_eq!(*last("b"), ["a"]);
    assert_eq!(seen.iter().filter(|(name, _)| *name == "b").count(), 1);
    assert_eq!(k.cut_edges()[0].cycle, ["b", "a"]);
}

/// 切掉的邊寫進內核日誌：啟動一次，之後變了才再寫。
#[test]
fn the_kernel_log_tells_a_cut_again_only_when_it_changes() {
    let (a, b) = (optional("a", "b"), optional("b", "a"));
    let (mut k, now) = fresh();
    let lines = Rc::new(RefCell::new(Vec::new()));
    let sink = Rc::clone(&lines);
    k.set_log(move |line| sink.borrow_mut().push(line.to_string()));
    k.load(k.root(), &rows(&[a.clone(), b.clone()])).unwrap();
    let mut order = in_order(&NAMES);
    assert!(drive(&mut k, now, &mut order));
    let told = || std::mem::take(&mut *lines.borrow_mut());
    assert_eq!(told().len(), 1);
    assert!(commit(&mut k, now, &[a.clone(), b.clone()], &mut order));
    assert_eq!(told(), Vec::<String>::new(), "同一份");
    assert!(commit(&mut k, now, &[b, a], &mut order));
    assert_eq!(told().len(), 1, "調了順序");
}

/// 拿掉圈上的列讓 `a` 要切的邊變了，而 `a` 的必要依賴不在：它停在等待，不當成改了設定的列把整份退回。
#[test]
fn a_waiting_row_whose_cut_changes_does_not_fail_the_commit() {
    let c = || optional("c", "a");
    let a = || decl("a", &[("b", Required), ("c", Optional)]);
    let b = |major| Decl {
        major,
        ..decl("b", &[])
    };
    let waiting = |k: &Kernel| {
        let report = k.report().into_iter().find(|f| f.name == "a").unwrap();
        let missing = vec!["b".to_string()];
        assert_eq!(report.health, Health::Waiting { missing });
    };
    let mut order = in_order(&NAMES);
    let (mut k, now) = loaded(&[c(), a(), b(1)], &mut order);
    assert_eq!(cuts(&k), ["a 不接 c：a → c"]);
    assert!(commit(&mut k, now, &[c(), a()], &mut order), "拿掉 b");
    waiting(&k);
    assert!(commit(&mut k, now, &[a()], &mut order), "再拿掉 c");
    waiting(&k);
    assert!(commit(&mut k, now, &[a(), b(1)], &mut order), "加回 b");
    assert_eq!(k.state(find(&k, "a")), Some(State::Active));

    let (mut k, now) = loaded(&[c(), a(), b(1)], &mut order);
    let swapped = [a(), c(), b(2)];
    assert!(commit(&mut k, now, &swapped, &mut order), "換版本又調順序");
    waiting(&k);
    assert_eq!(cuts(&k), ["c 不接 a：c → a"]);

    // `a` 等不到它要的版本，對選配它的 `d` 就是拿掉：`d` 切換之後才重掛，不先建候選來擋提交。
    let d = || optional("d", "a");
    let (mut k, now) = loaded(&[c(), a(), b(1), d()], &mut order);
    let before = find(&k, "d");
    let swapped = [a(), c(), b(2), d()];
    assert!(commit(&mut k, now, &swapped, &mut order), "d 選配 a");
    waiting(&k);
    assert_eq!(find(&k, "d"), before);
    assert_eq!(shape(&k)["d"], (true, BTreeSet::new()));
}

/// `m` 切掉了對 `n` 的依賴，等的只有不會來的 `p`：先放行的是 `m`，`n` 等得到它，不會先不帶它掛一次。
#[test]
fn a_cut_dependency_does_not_count_as_waiting() {
    let q = decl("q", &[]);
    let p = decl("p", &[("q", Required)]);
    let n = optional("n", "m");
    let m = decl("m", &[("p", Optional), ("n", Optional)]);
    let order = ["q", "p", "n", "m"];
    let (mut k, now) = loaded(&[q], &mut in_order(&order));
    applied_since();
    assert!(commit(&mut k, now, &[p, n, m], &mut in_order(&order)));
    assert_eq!(cuts(&k), ["m 不接 n：m → n"]);
    let both = vec!["p".to_string(), "n".to_string()];
    assert_eq!(applied_since(), [("m", both), ("n", vec![])]);
}

fn off(decl: &Decl) -> Row {
    let Row::Plugin { spec, config, .. } = row(decl) else {
        unreachable!("只改插件列")
    };
    Row::Plugin {
        spec,
        config,
        disabled: true,
    }
}

fn group(name: &'static str, owner: Option<&str>, disabled: bool, rows: Vec<Row>) -> Row {
    Row::Group {
        name,
        disabled,
        owner: owner.map(|path| Subject::parse(path).unwrap()),
        rows,
    }
}

/// 宣告上綁不上的不算邊；`provider: host` 的依賴由樹上的列提供時照算。
#[test]
fn only_dependencies_that_could_bind_count() {
    let a = || optional("a", "b");
    let b = || optional("b", "a");
    let v2 = |d: Decl| Decl { major: 2, ..d };
    let host = |d: Decl| {
        let Row::Plugin {
            mut spec, config, ..
        } = row(&d)
        else {
            unreachable!("只改插件列")
        };
        for inject in Arc::make_mut(&mut spec).inject.to_mut() {
            inject.host = true;
        }
        Row::Plugin {
            spec,
            config,
            disabled: false,
        }
    };
    let ab = "b 不接 a：b → a";
    let in_g = "g/b 不接 a：g/b → a";
    let cases: Vec<(&str, Vec<Row>, Vec<&str>)> = vec![
        ("對照", vec![row(&a()), row(&b())], vec![ab]),
        ("版本不合", vec![row(&a()), row(&v2(b()))], vec![]),
        ("停用的列", vec![row(&a()), off(&b())], vec![]),
        (
            "停用的 group",
            vec![row(&a()), group("g", None, true, vec![row(&b())])],
            vec![],
        ),
        (
            "同一個主體的 group",
            vec![row(&a()), group("g", None, false, vec![row(&b())])],
            vec![in_g],
        ),
        (
            "別的主體",
            vec![row(&a()), group("g", Some("t"), false, vec![row(&b())])],
            vec![],
        ),
        (
            "停用的列在前面，標記不會標錯列",
            vec![off(&decl("c", &[])), row(&a()), row(&b())],
            vec![ab],
        ),
        ("自己選配自己", vec![row(&optional("a", "a"))], vec![]),
        (
            "停用的 group 在前面，標記不會標錯列",
            vec![
                group("g", None, true, vec![row(&decl("c", &[]))]),
                row(&a()),
                row(&b()),
            ],
            vec![ab],
        ),
        (
            "圈在必要依賴裡，又自己選配自己",
            vec![
                row(&decl("a", &[("b", Required), ("a", Optional)])),
                row(&decl("b", &[("a", Required)])),
            ],
            vec![],
        ),
        ("宿主的依賴", vec![host(a()), host(b())], vec![ab]),
    ];
    for (what, rows, expected) in cases {
        let (mut k, now) = fresh();
        k.load(k.root(), &rows).unwrap();
        assert!(drive(&mut k, now, &mut in_order(&NAMES)), "{what}");
        assert_eq!(cuts(&k), expected, "{what}：啟動");
        // 兩列互相選配，沒接上的是名單上那一列，另一列接著。
        for cut in k.cut_edges() {
            let row = cut.row.rsplit('/').next().unwrap();
            let shape = shape(&k);
            assert!(shape[row].1.is_empty(), "{what}");
            assert!(shape[&cut.service].1.contains(row), "{what}");
        }
        let (mut k, now) = fresh();
        k.commit(&Tree::new(rows)).unwrap();
        assert!(drive(&mut k, now, &mut in_order(&NAMES)), "{what}");
        assert_eq!(cuts(&k), expected, "{what}：提交");
    }
}

/// 兩列宣告同一個服務：先問到的那一列走不回來，圈在第二列上，照樣要切。
#[test]
fn every_row_that_declares_the_service_is_searched_for_a_cycle() {
    let tree = [
        decl("a", &[]),
        decl("a", &[("b", Required)]),
        optional("b", "a"),
    ];
    let (mut k, _) = fresh();
    k.load(k.root(), &rows(&tree)).unwrap();
    assert_eq!(cuts(&k), ["b 不接 a：b → a"]);
}

/// group 裡被切的標記跟著它記下的列走：提交換過清單之後，group 自己重起也不會繞回去。
#[test]
fn a_group_that_restarts_keeps_its_cuts() {
    let mut order = in_order(&NAMES);
    let tree = vec![
        row(&optional("a", "b")),
        group("g", None, false, vec![row(&optional("b", "a"))]),
    ];
    let (mut k, now) = fresh();
    k.commit(&Tree::new(tree.clone())).unwrap();
    assert!(drive(&mut k, now, &mut order));
    k.commit(&Tree::new(tree)).unwrap();
    assert!(drive(&mut k, now, &mut order));
    let before = shape(&k);
    let g = find(&k, "g");
    k.revoke(&[g]);
    assert!(drive(&mut k, now, &mut order), "group 重起之後停不下來");
    assert_eq!(shape(&k), before);
}

/// 每一批各算各的，用掛上去那一層的主體；切掉的累加。
#[test]
fn each_load_adds_its_own_cuts_under_the_subject_it_is_loaded_into() {
    let mut order = in_order(&NAMES);
    let (mut k, now) = fresh();
    let first = vec![
        row(&optional("c", "d")),
        row(&optional("d", "c")),
        group("g", Some("t"), false, vec![]),
    ];
    k.load(k.root(), &first).unwrap();
    assert!(drive(&mut k, now, &mut order));
    let g = find(&k, "g");
    let second = vec![
        row(&optional("a", "b")),
        group("h", Some("t"), false, vec![row(&optional("b", "a"))]),
    ];
    k.load(g, &second).unwrap();
    assert!(drive(&mut k, now, &mut order), "第二批停不下來");
    assert_eq!(cuts(&k), ["d 不接 c：d → c", "h/b 不接 a：h/b → a"]);
}

/// 必要依賴先進圖，選配依賴照列的順序、同一列照宣告的順序：後放的那一條被切。
#[test]
fn the_edge_that_is_cut_follows_the_row_order_then_the_declared_order() {
    let cut = |tree: &[Decl]| {
        let (k, _) = loaded(tree, &mut in_order(&NAMES));
        cuts(&k)
    };
    let needs_b = || decl("a", &[("b", Required)]);
    let b = || optional("b", "a");
    let required_first = ["b 不接 a：b → a"];
    assert_eq!(cut(&[needs_b(), b()]), required_first);
    assert_eq!(cut(&[b(), needs_b()]), required_first, "列序不影響必要依賴");

    // `a` 的兩條都走得回 `a`，要看的是兩條都切、照宣告的順序列出。
    let a = |deps: &[(&'static str, Dep)]| decl("a", deps);
    let on_a = |name| decl(name, &[("a", Required)]);
    let tree = [a(&[("c", Optional), ("b", Optional)]), on_a("b"), on_a("c")];
    assert_eq!(cut(&tree), ["a 不接 c：a → c", "a 不接 b：a → b",]);

    let ring = |names: [&'static str; 3]| {
        let needs = |name| match name {
            "a" => "b",
            "b" => "c",
            _ => "a",
        };
        names.map(|name| optional(name, needs(name)))
    };
    assert_eq!(cut(&ring(["a", "b", "c"])), ["c 不接 a：c → a → b"]);
    assert_eq!(cut(&ring(["b", "c", "a"])), ["a 不接 b：a → b → c"]);
}
