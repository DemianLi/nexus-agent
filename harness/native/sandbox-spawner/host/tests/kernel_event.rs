#[path = "common/leaf_sim.rs"]
#[allow(dead_code)]
mod leaf_sim;

use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Instant;

use leaf_sim::Rng;
use nexus_host::json::{self, Value};
use nexus_host::kernel::graph::replay;
use nexus_host::kernel::{
    Applied, Booting, Build, Cx, Event, EventKey, FiberId, Flow, GraphChange, Inject, Kernel,
    KernelError, KernelEvent, Limits, Mode, Plugin, PluginError, RetryBudget, RetryLimits, Row,
    Service, Spec, State, Subject, SubscribeOptions, Tree, WaterfallEvent,
};

thread_local! {
    static LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

fn log(line: impl Into<String>) {
    LOG.with(|l| l.borrow_mut().push(line.into()));
}

fn take_log() -> Vec<String> {
    LOG.with(|l| std::mem::take(&mut *l.borrow_mut()))
}

struct Note;
impl Event for Note {
    const NAME: &'static str = "test/note";
}

struct Step;
impl Event for Step {
    const NAME: &'static str = "test/step";
    const MODE: Mode = Mode::Serial;
}

#[derive(Debug, PartialEq, Eq)]
struct Chain(Vec<String>);
impl Event for Chain {
    const NAME: &'static str = "test/chain";
    const SCHEMA_HASH: &'static str = "v1";
    const MODE: Mode = Mode::Waterfall;
}
impl WaterfallEvent for Chain {
    fn record(&self) -> String {
        self.0.join(",")
    }
}

fn chain(ids: &[&str]) -> Chain {
    Chain(ids.iter().map(|s| s.to_string()).collect())
}

macro_rules! gates {
    ($($t:ident $name:literal $i:literal),*) => {
        $(struct $t; impl Service for $t { const NAME: &'static str = $name; })*
        const GATE_NAMES: [&str; 4] = [$($name),*];
        fn provide_gate(cx: &mut Cx<'_>, n: usize) -> Result<(), PluginError> {
            match n {
                $($i => cx.provide($t).map_err(PluginError::from),)*
                _ => unreachable!(),
            }
        }
    };
}
gates!(G0 "gate-0" 0, G1 "gate-1" 1, G2 "gate-2" 2, G3 "gate-3" 3);

struct Gate(usize);
impl Plugin for Gate {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        provide_gate(cx, self.0)?;
        Ok(Applied::Done)
    }
}

fn gate_rows() -> Vec<Row> {
    (0..GATE_NAMES.len())
        .map(|n| Row::Plugin {
            spec: Arc::new(spec(
                GATE_NAMES[n],
                n.checked_sub(1).map(|p| GATE_NAMES[p]),
                Build::Dyn(Arc::new(move |_| Ok(Box::new(Gate(n))))),
            )),
            config: Value::Null,
            disabled: false,
        })
        .collect()
}

fn spec(name: &str, gate: Option<&'static str>, build: Build) -> Spec {
    Spec {
        name: name.to_string().into(),
        inject: gate.map(Inject::new).into_iter().collect::<Vec<_>>().into(),
        required: false,
        build,
        events: Vec::new().into(),
        provides: Default::default(),
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
struct Leaf {
    id: String,
    gate: usize,
    once: bool,
    fail: bool,
}

struct Listens(Leaf);
impl Plugin for Listens {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        let options = SubscribeOptions {
            once: self.0.once,
            from: None,
        };
        let outcome = |id: &str, fail: bool| -> Result<(), PluginError> {
            log(id);
            if fail {
                Err(format!("{id} 失敗").into())
            } else {
                Ok(())
            }
        };
        let (id, fail) = (self.0.id.clone(), self.0.fail);
        cx.on_with::<Note>(options.clone(), move |_, _| outcome(&id, fail))?;
        let (id, fail) = (self.0.id.clone(), self.0.fail);
        cx.on_with::<Step>(options.clone(), move |_, _| outcome(&id, fail))?;
        let (id, fail) = (self.0.id.clone(), self.0.fail);
        cx.on_waterfall::<Chain>(options, move |_, value| {
            outcome(&id, fail)?;
            let mut next = value.0.clone();
            next.push(id.clone());
            Ok(Chain(next))
        })?;
        Ok(Applied::Done)
    }
}

fn leaf(id: &str, gate: usize) -> Leaf {
    Leaf {
        id: id.to_string(),
        gate,
        once: false,
        fail: false,
    }
}

#[derive(Clone)]
enum Node {
    Leaf(Leaf),
    Group(&'static str, Vec<Node>),
}

fn leaf_row(leaf: &Leaf) -> Row {
    let built = leaf.clone();
    Row::Plugin {
        spec: Arc::new(spec(
            &leaf.id,
            Some(GATE_NAMES[leaf.gate]),
            Build::Dyn(Arc::new(move |_| Ok(Box::new(Listens(built.clone()))))),
        )),
        config: json::parse(
            format!(
                r#"{{"once":{},"fail":{},"gate":{}}}"#,
                leaf.once, leaf.fail, leaf.gate
            )
            .as_bytes(),
        )
        .unwrap(),
        disabled: false,
    }
}

#[derive(Default)]
struct Rows(Vec<(Leaf, Row)>);

impl Rows {
    fn of(&mut self, nodes: &[Node]) -> Vec<Row> {
        nodes
            .iter()
            .map(|node| match node {
                Node::Leaf(leaf) => {
                    if let Some((_, row)) = self.0.iter().find(|(l, _)| l == leaf) {
                        return row.clone();
                    }
                    let row = leaf_row(leaf);
                    self.0.push((leaf.clone(), row.clone()));
                    row
                }
                Node::Group(name, children) => Row::Group {
                    name,
                    disabled: false,
                    owner: None,
                    rows: self.of(children),
                },
            })
            .collect()
    }

    fn tree(&mut self, nodes: &[Node]) -> Vec<Row> {
        let mut rows = self.of(nodes);
        rows.extend(self.gates());
        rows
    }

    fn gates(&mut self) -> Vec<Row> {
        if self.0.iter().all(|(l, _)| l.id != "\0gates") {
            for (n, row) in gate_rows().into_iter().enumerate() {
                self.0.push((leaf("\0gates", n), row));
            }
        }
        self.0
            .iter()
            .filter(|(l, _)| l.id == "\0gates")
            .map(|(_, r)| r.clone())
            .collect()
    }
}

fn leaves(nodes: &[Node]) -> Vec<Leaf> {
    nodes
        .iter()
        .flat_map(|node| match node {
            Node::Leaf(leaf) => vec![leaf.clone()],
            Node::Group(_, children) => leaves(children),
        })
        .collect()
}

fn settle(k: &mut Kernel, now: Instant) {
    for _ in 0..50 {
        k.run(now);
        if k.is_settled() {
            return;
        }
    }
    panic!("50 次 run 之內沒有穩定");
}

fn boot(rows: &[Row]) -> (Kernel, Instant) {
    take_log();
    let t0 = Instant::now();
    let mut k = Booting::new(Limits::default(), t0);
    k.set_log(|_| {});
    let root = k.root();
    k.load(root, rows).unwrap();
    let mut k = k.start();
    settle(&mut k, t0);
    k.drain_events();
    (k, t0)
}

fn boot_nodes(rows: &mut Rows, nodes: &[Node]) -> (Kernel, Instant) {
    let tree = rows.tree(nodes);
    boot(&tree)
}

fn commit(k: &mut Kernel, now: Instant, rows: &mut Rows, nodes: &[Node]) {
    k.commit(&Tree::new(rows.tree(nodes))).unwrap();
    settle(k, now);
    assert!(k
        .drain_events()
        .iter()
        .any(|e| matches!(e, KernelEvent::Committed { .. })));
}

fn find(k: &Kernel, name: &str) -> FiberId {
    k.report().into_iter().find(|r| r.name == name).unwrap().id
}

fn failed_listeners(events: &[KernelEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|e| match e {
            KernelEvent::ListenerFailed { name, .. } => Some(name.clone()),
            _ => None,
        })
        .collect()
}

fn emitted(k: &mut Kernel) -> Vec<String> {
    k.emit(&Note).unwrap();
    take_log()
}

#[test]
fn serial_runs_the_rest_after_one_listener_fails() {
    let nodes = [
        Node::Leaf(leaf("a", 0)),
        Node::Leaf(Leaf {
            fail: true,
            ..leaf("b", 0)
        }),
        Node::Leaf(leaf("c", 0)),
    ];
    let (mut k, _) = boot_nodes(&mut Rows::default(), &nodes);
    k.serial(&Step).unwrap();
    assert_eq!(take_log(), ["a", "b", "c"]);
    assert_eq!(failed_listeners(&k.drain_events()), ["b"]);
}

#[test]
fn waterfall_hands_each_result_to_the_next() {
    let nodes = [Node::Leaf(leaf("a", 0)), Node::Leaf(leaf("b", 0))];
    let (mut k, _) = boot_nodes(&mut Rows::default(), &nodes);
    assert_eq!(
        k.waterfall(chain(&["start"])),
        Ok(Flow::Completed(chain(&["start", "a", "b"])))
    );
    assert!(failed_listeners(&k.drain_events()).is_empty());
}

#[test]
fn waterfall_stops_at_the_failure_and_records_the_previous_output() {
    let nodes = [
        Node::Leaf(leaf("a", 0)),
        Node::Leaf(Leaf {
            fail: true,
            ..leaf("b", 0)
        }),
        Node::Leaf(leaf("c", 0)),
    ];
    let (mut k, _) = boot_nodes(&mut Rows::default(), &nodes);
    assert_eq!(
        k.waterfall(chain(&["start"])),
        Ok(Flow::Stopped(chain(&["start", "a"])))
    );
    assert_eq!(take_log(), ["a", "b"], "後面的不跑");
    let events = k.drain_events();
    assert_eq!(failed_listeners(&events), ["b"]);
    assert!(events.contains(&KernelEvent::WaterfallStopped {
        fiber: find(&k, "b"),
        name: "b".to_string(),
        event: "test/chain",
        completed: 1,
        output: "start,a".to_string(),
    }));
}

#[test]
fn a_waterfall_with_no_listener_returns_the_input() {
    let (mut k, _) = boot_nodes(&mut Rows::default(), &[]);
    assert_eq!(
        k.waterfall(chain(&["start"])),
        Ok(Flow::Completed(chain(&["start"])))
    );
}

#[test]
fn a_reentrant_waterfall_listener_stops_the_nested_chain() {
    struct Again;
    impl Plugin for Again {
        fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
            cx.on_waterfall::<Chain>(SubscribeOptions::default(), |cx, value| {
                if value.0.is_empty() {
                    let nested = cx.waterfall(chain(&["nested"]))?;
                    log(format!("{nested:?}"));
                }
                Ok(chain(&["done"]))
            })?;
            Ok(Applied::Done)
        }
    }
    let rows = [Row::Plugin {
        spec: Arc::new(spec("again", None, Build::Fn(|_| Ok(Box::new(Again))))),
        config: Value::Null,
        disabled: false,
    }];
    let (mut k, _) = boot(&rows);
    assert_eq!(
        k.waterfall(chain(&[])),
        Ok(Flow::Completed(chain(&["done"])))
    );
    assert_eq!(
        take_log(),
        [format!("{:?}", Flow::Stopped(chain(&["nested"])))]
    );
    let events = k.drain_events();
    assert!(events
        .iter()
        .any(|e| matches!(e, KernelEvent::ListenerFailed { error, .. } if error.contains("重入"))));
}

fn note_registrations(k: &Kernel) -> Vec<String> {
    k.graph_log()
        .iter()
        .filter_map(|e| match &e.change {
            GraphChange::Subscribed {
                owner,
                event: "test/note",
                ..
            } => k
                .report()
                .into_iter()
                .find(|r| r.id == *owner)
                .map(|r| r.name),
            _ => None,
        })
        .collect()
}

#[test]
fn listeners_run_in_tree_order_even_when_they_registered_in_reverse() {
    let nodes = [
        Node::Leaf(leaf("a", 3)),
        Node::Leaf(leaf("b", 2)),
        Node::Leaf(leaf("c", 0)),
    ];
    let (mut k, _) = boot_nodes(&mut Rows::default(), &nodes);
    let registered = note_registrations(&k);
    assert_eq!(registered, ["c", "b", "a"], "前提：登記順序跟樹相反");
    assert_eq!(emitted(&mut k), ["a", "b", "c"]);
    k.serial(&Step).unwrap();
    assert_eq!(take_log(), ["a", "b", "c"]);
    assert_eq!(
        k.waterfall(chain(&[])),
        Ok(Flow::Completed(chain(&["a", "b", "c"])))
    );
}

#[test]
fn a_restarted_or_replaced_row_keeps_its_place() {
    let mut rows = Rows::default();
    let nodes = [
        Node::Leaf(leaf("a", 0)),
        Node::Group("g", vec![Node::Leaf(leaf("b", 0))]),
        Node::Leaf(leaf("c", 0)),
    ];
    let (mut k, t0) = boot_nodes(&mut rows, &nodes);
    assert_eq!(emitted(&mut k), ["a", "b", "c"]);

    let a = find(&k, "a");
    k.revoke(&[a]);
    settle(&mut k, t0);
    assert_eq!(emitted(&mut k), ["a", "b", "c"], "重新 apply");

    let nodes = [
        Node::Leaf(leaf("a", 1)),
        Node::Group("g", vec![Node::Leaf(leaf("b", 1))]),
        Node::Leaf(leaf("c", 0)),
    ];
    commit(&mut k, t0, &mut rows, &nodes);
    assert_ne!(find(&k, "a"), a, "前提：a 換了一個 fiber");
    assert_eq!(emitted(&mut k), ["a", "b", "c"], "提交換掉");
}

#[test]
fn a_commit_that_inserts_or_moves_rows_reorders_the_listeners() {
    let mut rows = Rows::default();
    let nodes = [Node::Leaf(leaf("a", 0)), Node::Leaf(leaf("b", 0))];
    let (mut k, t0) = boot_nodes(&mut rows, &nodes);

    let nodes = [
        Node::Leaf(leaf("c", 0)),
        Node::Leaf(leaf("a", 0)),
        Node::Leaf(leaf("b", 0)),
    ];
    commit(&mut k, t0, &mut rows, &nodes);
    assert_eq!(emitted(&mut k), ["c", "a", "b"]);

    let nodes = [
        Node::Leaf(leaf("b", 0)),
        Node::Leaf(leaf("c", 0)),
        Node::Leaf(leaf("a", 0)),
    ];
    commit(&mut k, t0, &mut rows, &nodes);
    assert_eq!(emitted(&mut k), ["b", "c", "a"]);
}

#[test]
fn a_parent_runs_before_its_children_and_mounted_plugins_run_after_rows() {
    struct Parent;
    impl Plugin for Parent {
        fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
            let mounted = spec(
                "mounted",
                None,
                Build::Fn(|_| Ok(Box::new(Listens(leaf("mounted", 0))))),
            );
            cx.plugin(&mounted, Value::Null)?;
            cx.load(&[leaf_row(&leaf("first", 1))])?;
            cx.load(&[leaf_row(&leaf("second", 0))])?;
            cx.on::<Note>(|_, _| {
                log("parent");
                Ok(())
            })?;
            Ok(Applied::Done)
        }
    }
    let mut rows = vec![Row::Plugin {
        spec: Arc::new(spec("parent", None, Build::Fn(|_| Ok(Box::new(Parent))))),
        config: Value::Null,
        disabled: false,
    }];
    rows.extend(gate_rows());
    let (mut k, _) = boot(&rows);
    assert_eq!(emitted(&mut k), ["parent", "first", "second", "mounted"]);
}

#[test]
fn a_candidate_that_loads_twice_keeps_the_second_batch_after_the_first() {
    struct Parent;
    impl Plugin for Parent {
        fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
            cx.load(&[leaf_row(&leaf("first", 2))])?;
            cx.load(&[leaf_row(&leaf("second", 0))])?;
            cx.load(&gate_rows())?;
            Ok(Applied::Done)
        }
    }
    let (mut k, t0) = boot(&[]);
    let tree = vec![Row::Plugin {
        spec: Arc::new(spec("parent", None, Build::Fn(|_| Ok(Box::new(Parent))))),
        config: Value::Null,
        disabled: false,
    }];
    k.commit(&Tree::new(tree)).unwrap();
    settle(&mut k, t0);
    assert_eq!(
        note_registrations(&k),
        ["second", "first"],
        "前提：登記順序跟樹相反"
    );
    assert_eq!(emitted(&mut k), ["first", "second"]);
}

#[test]
fn a_candidate_runs_after_the_current_rows_until_the_commit_switches() {
    struct Waits;
    impl Plugin for Waits {
        fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
            cx.on::<Note>(|_, _| {
                log("new");
                Ok(())
            })?;
            Ok(Applied::Pending)
        }
        fn poll(&mut self, _cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
            Ok(if READY.with(|r| *r.borrow()) {
                Applied::Done
            } else {
                Applied::Pending
            })
        }
    }
    thread_local! {
        static READY: RefCell<bool> = const { RefCell::new(false) };
    }
    let mut rows = Rows::default();
    let nodes = [Node::Leaf(leaf("pre", 0)), Node::Leaf(leaf("old", 0))];
    let (mut k, t0) = boot_nodes(&mut rows, &nodes);
    let mut tree = vec![Row::Plugin {
        spec: Arc::new(spec("new", None, Build::Fn(|_| Ok(Box::new(Waits))))),
        config: Value::Null,
        disabled: false,
    }];
    tree.extend(rows.tree(&nodes));
    k.commit(&Tree::new(tree)).unwrap();
    k.run(t0);
    assert_eq!(emitted(&mut k), ["pre", "old", "new"]);
    READY.with(|r| *r.borrow_mut() = true);
    settle(&mut k, t0);
    assert_eq!(emitted(&mut k), ["new", "pre", "old"]);
}

#[test]
fn a_once_listener_runs_once_and_its_subscription_edge_goes_away() {
    let nodes = [Node::Leaf(Leaf {
        once: true,
        fail: true,
        ..leaf("a", 0)
    })];
    let (mut k, t0) = boot_nodes(&mut Rows::default(), &nodes);
    assert_eq!(k.graph().subscriptions.len(), 3);
    assert_eq!(emitted(&mut k), ["a"], "回錯也算觸發過");
    assert_eq!(emitted(&mut k), Vec::<String>::new());
    assert_eq!(k.graph().subscriptions.len(), 2);
    assert_eq!(replay(k.graph_log()), k.graph());
    let gone = k
        .graph_log()
        .iter()
        .filter(|e| matches!(e.change, GraphChange::Unsubscribed { .. }))
        .count();
    assert_eq!(gone, 1);
    let a = find(&k, "a");
    k.dispose(a).unwrap();
    settle(&mut k, t0);
    assert_eq!(replay(k.graph_log()), k.graph(), "卸載不重複刪邊");
}

#[test]
fn a_nested_dispatch_spends_a_once_listener_for_the_outer_one_too() {
    struct Nests;
    impl Plugin for Nests {
        fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
            let mut depth = 0;
            cx.on::<Note>(move |cx, _| {
                depth += 1;
                if depth == 1 {
                    cx.emit(&Note)?;
                }
                Ok(())
            })?;
            cx.on_with::<Note>(
                SubscribeOptions {
                    once: true,
                    from: None,
                },
                |_, _| {
                    log("once");
                    Ok(())
                },
            )?;
            Ok(Applied::Done)
        }
    }
    let rows = [Row::Plugin {
        spec: Arc::new(spec("nests", None, Build::Fn(|_| Ok(Box::new(Nests))))),
        config: Value::Null,
        disabled: false,
    }];
    let (mut k, _) = boot(&rows);
    assert_eq!(emitted(&mut k), ["once"]);
}

#[test]
fn the_subject_prefix_filter_runs_before_the_listener_and_does_not_spend_once() {
    struct Hears(&'static str, bool);
    impl Plugin for Hears {
        fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
            let tag = self.0;
            if self.1 {
                let options = SubscribeOptions {
                    once: true,
                    from: Some(Subject::parse("org/a").unwrap()),
                };
                cx.on_with::<Note>(options, move |_, _| {
                    log(tag);
                    Ok(())
                })?;
            }
            cx.on::<Step>(move |cx, _| Ok(cx.emit(&Note)?))?;
            Ok(Applied::Done)
        }
    }
    let row = |name: &'static str, listens: bool| Row::Plugin {
        spec: Arc::new(spec(
            name,
            None,
            Build::Dyn(Arc::new(move |_| Ok(Box::new(Hears(name, listens))))),
        )),
        config: Value::Null,
        disabled: false,
    };
    let owned = |owner: &str, rows: Vec<Row>| Row::Group {
        name: "owned",
        disabled: false,
        owner: Some(Subject::parse(owner).unwrap()),
        rows,
    };
    let rows = [
        row("listener", true),
        owned("org/ab", vec![row("ab", false)]),
        owned("org/a/user", vec![row("a", false)]),
    ];
    let (mut k, t0) = boot(&rows);
    let ab = find(&k, "ab");
    let a = find(&k, "a");

    k.emit(&Note).unwrap();
    assert!(take_log().is_empty(), "宿主送的是空主體");
    k.dispose(a).unwrap();
    settle(&mut k, t0);
    k.serial(&Step).unwrap();
    assert!(take_log().is_empty(), "org/ab 不以 org/a 開頭");
    assert_eq!(k.state(ab), Some(State::Active));

    let (mut k, _) = boot(&rows);
    k.serial(&Step).unwrap();
    assert_eq!(
        take_log(),
        ["listener"],
        "org/a/user 以 org/a 開頭，once 還在"
    );
}

#[test]
fn each_entry_point_only_takes_its_own_mode() {
    let wrong = |event, mode| Err(KernelError::WrongMode { event, mode });
    let (mut k, _) = boot(&[]);
    assert_eq!(k.emit(&Step), wrong("test/step", Mode::Serial));
    assert_eq!(k.serial(&Note), wrong("test/note", Mode::Emit));

    struct Misuses;
    impl Plugin for Misuses {
        fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
            struct Loose;
            impl Event for Loose {
                const NAME: &'static str = "test/loose";
            }
            impl WaterfallEvent for Loose {
                fn record(&self) -> String {
                    String::new()
                }
            }
            log(format!("{:?}", cx.on::<Chain>(|_, _| Ok(()))));
            log(format!(
                "{:?}",
                cx.on_waterfall::<Loose>(SubscribeOptions::default(), |_, _| Ok(Loose))
            ));
            log(format!("{:?}", cx.emit(&Step)));
            log(format!("{:?}", cx.waterfall(Loose).map(|_| ())));
            Ok(Applied::Done)
        }
    }
    let rows = [Row::Plugin {
        spec: Arc::new(spec("misuses", None, Build::Fn(|_| Ok(Box::new(Misuses))))),
        config: Value::Null,
        disabled: false,
    }];
    let (k, _) = boot(&rows);
    assert!(k.graph().subscriptions.is_empty());
    let expected: Vec<Result<(), KernelError>> = vec![
        wrong("test/chain", Mode::Waterfall),
        wrong("test/loose", Mode::Emit),
        wrong("test/step", Mode::Serial),
        wrong("test/loose", Mode::Emit),
    ];
    assert_eq!(
        take_log(),
        expected
            .iter()
            .map(|r| format!("{r:?}"))
            .collect::<Vec<_>>()
    );
}

fn manifest(text: &str) -> Result<Spec, String> {
    Spec::from_manifest(
        &json::parse(text.as_bytes()).unwrap(),
        Build::Fn(|_| Ok(Box::new(Declares))),
    )
    .map_err(|e| e.0)
}

struct Declares;
impl Plugin for Declares {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        for outcome in [
            cx.on::<Note>(|_, _| Ok(())),
            cx.emit(&Note),
            cx.on_waterfall::<Chain>(SubscribeOptions::default(), |_, v| Ok(chain(&[&v.0[0]]))),
            cx.on::<Step>(|_, _| Ok(())),
        ] {
            log(match outcome {
                Ok(()) => "ok".to_string(),
                Err(KernelError::EventMismatch { declared, actual }) => {
                    assert_eq!(declared.name, actual.name);
                    format!("mismatch {}", declared.name)
                }
                Err(other) => format!("{other:?}"),
            });
        }
        Ok(Applied::Done)
    }
}

#[test]
fn a_declared_event_must_match_the_type_it_is_used_with() {
    let spec = manifest(
        r#"{"name":"declares","events":[
            {"name":"test/note","mode":"serial"},
            {"name":"test/chain","mode":"waterfall","schemaHash":"v2"}
        ]}"#,
    )
    .unwrap();
    assert_eq!(
        spec.events[1],
        EventKey {
            name: "test/chain".into(),
            schema_hash: "v2".into(),
            mode: Mode::Waterfall,
        }
    );
    let (k, _) = boot(&[Row::Plugin {
        spec: Arc::new(spec),
        config: Value::Null,
        disabled: false,
    }]);
    assert_eq!(
        take_log(),
        [
            "mismatch test/note",
            "mismatch test/note",
            "mismatch test/chain",
            "ok"
        ],
        "宣告模式不同、雜湊不同都拒絕；沒宣告的不查"
    );
    assert_eq!(k.graph().subscriptions.len(), 1);

    let matching = manifest(
        r#"{"name":"declares","events":[
            {"name":"test/note","mode":"emit"},
            {"name":"test/chain","mode":"waterfall","schemaHash":"v1"}
        ]}"#,
    )
    .unwrap();
    boot(&[Row::Plugin {
        spec: Arc::new(matching),
        config: Value::Null,
        disabled: false,
    }]);
    assert_eq!(take_log(), ["ok", "ok", "ok", "ok"]);
}

#[test]
fn a_manifest_event_declaration_is_parsed_strictly() {
    for (events, says) in [
        (r#"{}"#, "events 必須是陣列"),
        (r#"[{"mode":"emit"}]"#, "events[0]"),
        (r#"[{"name":"x"}]"#, "events[0]"),
        (r#"[{"name":"","mode":"emit"}]"#, "不能用"),
        (r#"[{"name":"internal/x","mode":"emit"}]"#, "不能用"),
        (r#"[{"name":"x","mode":"bail"}]"#, "不認得的派發模式"),
        (r#"[{"name":"x","mode":"emit","extra":1}]"#, "events[0]"),
        (
            r#"[{"name":"x","mode":"emit"},{"name":"x","mode":"serial"}]"#,
            "兩次",
        ),
    ] {
        let Err(error) = manifest(&format!(r#"{{"name":"p","events":{events}}}"#)) else {
            panic!("{events} 要被拒絕");
        };
        assert!(error.contains(says), "{events} → {error}");
    }
}

fn random_nodes(rng: &mut Rng, depth: usize, next: &mut usize) -> Vec<Node> {
    (0..1 + rng.below(4))
        .map(|_| {
            if depth < 2 && rng.below(4) == 0 {
                let name = ["g0", "g1", "g2"][rng.below(3)];
                Node::Group(name, random_nodes(rng, depth + 1, next))
            } else {
                Node::Leaf(random_leaf(rng, next))
            }
        })
        .collect()
}

fn random_leaf(rng: &mut Rng, next: &mut usize) -> Leaf {
    *next += 1;
    Leaf {
        id: format!("l{next}"),
        gate: rng.below(4),
        once: rng.below(5) == 0,
        fail: rng.below(6) == 0,
    }
}

fn mutate(rng: &mut Rng, nodes: &mut Vec<Node>, next: &mut usize, fresh: &mut HashSet<String>) {
    for i in (1..nodes.len()).rev() {
        nodes.swap(i, rng.below(i + 1));
    }
    if !nodes.is_empty() && rng.below(4) == 0 {
        nodes.remove(rng.below(nodes.len()));
    }
    for node in nodes.iter_mut() {
        match node {
            Node::Leaf(leaf) if rng.below(5) == 0 => {
                leaf.gate = (leaf.gate + 1) % 4;
                fresh.insert(leaf.id.clone());
            }
            Node::Leaf(_) => {}
            Node::Group(_, children) => mutate(rng, children, next, fresh),
        }
    }
    if rng.below(2) == 0 {
        let added = random_leaf(rng, next);
        fresh.insert(added.id.clone());
        nodes.insert(rng.below(nodes.len() + 1), Node::Leaf(added));
    }
}

fn moved_groups(old: &[Node], new: &[Node], fresh: &mut HashSet<String>) {
    let mut seen = std::collections::HashMap::new();
    for node in new {
        let Node::Group(name, children) = node else {
            continue;
        };
        let nth = seen.entry(*name).or_insert(0usize);
        let matched = old
            .iter()
            .filter_map(|n| match n {
                Node::Group(n, c) if n == name => Some(c),
                _ => None,
            })
            .nth(*nth);
        *nth += 1;
        match matched {
            Some(previous) => {
                let before: HashSet<String> = leaves(previous).into_iter().map(|l| l.id).collect();
                fresh.extend(
                    leaves(children)
                        .into_iter()
                        .map(|l| l.id)
                        .filter(|id| !before.contains(id)),
                );
                moved_groups(previous, children, fresh);
            }
            None => fresh.extend(leaves(children).into_iter().map(|l| l.id)),
        }
    }
}

const MODES: [Mode; 3] = [Mode::Emit, Mode::Serial, Mode::Waterfall];

fn check_dispatch(
    k: &mut Kernel,
    nodes: &[Node],
    mode: Mode,
    spent: &mut HashSet<(String, usize)>,
    seed: u64,
) {
    let slot = MODES.iter().position(|m| *m == mode).unwrap();
    let mut calls = Vec::new();
    let mut failed = Vec::new();
    let mut output = vec!["start".to_string()];
    let mut stopped = false;
    for leaf in leaves(nodes) {
        if spent.contains(&(leaf.id.clone(), slot)) {
            continue;
        }
        calls.push(leaf.id.clone());
        if leaf.once {
            spent.insert((leaf.id.clone(), slot));
        }
        if leaf.fail {
            failed.push(leaf.id.clone());
            if mode == Mode::Waterfall {
                stopped = true;
                break;
            }
        } else {
            output.push(leaf.id.clone());
        }
    }
    k.drain_events();
    match mode {
        Mode::Emit => k.emit(&Note).unwrap(),
        Mode::Serial => k.serial(&Step).unwrap(),
        Mode::Waterfall => {
            let flow = k.waterfall(chain(&["start"])).unwrap();
            let expected = Chain(output);
            let expected = if stopped {
                Flow::Stopped(expected)
            } else {
                Flow::Completed(expected)
            };
            assert_eq!(flow, expected, "seed {seed}");
        }
    }
    assert_eq!(take_log(), calls, "seed {seed} {mode:?}");
    assert_eq!(failed_listeners(&k.drain_events()), failed, "seed {seed}");
    assert_eq!(replay(k.graph_log()), k.graph(), "seed {seed}");
}

const MORE_RETRIES_THAN_ONE_SEED_ASKS_FOR: usize = 100;

#[test]
fn simulated_trees_dispatch_in_tree_order_across_restarts_and_commits() {
    for seed in 0..300 {
        let mut rng = Rng::new(seed);
        let mut next = 0;
        let mut rows = Rows::default();
        let mut nodes = random_nodes(&mut rng, 0, &mut next);
        let (mut k, t0) = boot_nodes(&mut rows, &nodes);
        k.set_retry_budget(RetryBudget::new(RetryLimits {
            per_window: MORE_RETRIES_THAN_ONE_SEED_ASKS_FOR,
            ..RetryLimits::default()
        }));
        let mut spent = HashSet::new();
        for _ in 0..12 {
            match rng.below(5) {
                0 => {
                    let live = leaves(&nodes);
                    if live.is_empty() {
                        continue;
                    }
                    let id = live[rng.below(live.len())].id.clone();
                    let fiber = find(&k, &id);
                    k.revoke(&[fiber]);
                    settle(&mut k, t0);
                    assert_eq!(k.state(fiber), Some(State::Active), "seed {seed}");
                    spent.retain(|(spent_id, _)| *spent_id != id);
                }
                1 => {
                    let before = nodes.clone();
                    let mut fresh = HashSet::new();
                    mutate(&mut rng, &mut nodes, &mut next, &mut fresh);
                    moved_groups(&before, &nodes, &mut fresh);
                    commit(&mut k, t0, &mut rows, &nodes);
                    spent.retain(|(id, _)| !fresh.contains(id));
                }
                n => check_dispatch(&mut k, &nodes, MODES[n - 2], &mut spent, seed),
            }
        }
        for mode in MODES {
            check_dispatch(&mut k, &nodes, mode, &mut spent, seed);
        }
    }
}
