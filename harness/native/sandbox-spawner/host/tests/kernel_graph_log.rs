#[path = "common/kernel_support.rs"]
#[allow(dead_code)]
mod support;

use std::sync::Arc;
use std::time::Instant;

use nexus_host::json::Value;
use nexus_host::kernel::config::Fields;
use nexus_host::kernel::graph::replay;
use nexus_host::kernel::{
    Applied, Booting, Build, ConfigError, Cx, Event, GraphChange, Kernel, Limits, Plugin,
    PluginError, Row, Spec, State, StuckReason, Subject,
};

use support::{boot, cfg, find, owned, row, settle, Counter};
struct Ping;
impl Event for Ping {
    const NAME: &'static str = "test/ping";
}

struct Probe {
    provide: Option<i64>,
    read: bool,
    listen: bool,
    fail: bool,
}

fn build_probe(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut f = Fields::new(value)?;
    let provide = f.opt_int("provide")?;
    let read = f.opt_bool("read")?.unwrap_or(false);
    let listen = f.opt_bool("listen")?.unwrap_or(false);
    let fail = f.opt_bool("fail")?.unwrap_or(false);
    f.finish()?;
    Ok(Box::new(Probe {
        provide,
        read,
        listen,
        fail,
    }))
}

impl Plugin for Probe {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        if let Some(v) = self.provide {
            cx.provide(Counter(v))?;
        }
        if self.read {
            let _ = cx.service::<Counter>()?.0;
        }
        if self.listen {
            cx.on::<Ping>(|_, _| Ok(()))?;
        }
        if self.fail {
            return Err(PluginError("apply 失敗".to_string()));
        }
        Ok(Applied::Done)
    }
}

fn plug(name: &str, extra: &str) -> Row {
    let inject = if extra.contains(r#""read":true"#) {
        r#","inject":[{"service":"counter"}]"#
    } else {
        ""
    };
    let spec = Spec::from_manifest(
        &cfg(&format!(r#"{{"name":"{name}"{inject}}}"#)),
        Build::Fn(build_probe),
    )
    .unwrap();
    Row::Plugin {
        spec: Arc::new(spec),
        config: cfg(&format!("{{{extra}}}")),
        disabled: false,
    }
}

fn kernel() -> (Booting, Instant) {
    let t0 = Instant::now();
    let mut k = Booting::new(Limits::default(), t0);
    k.set_log(|_| {});
    (k, t0)
}

fn assert_replay_matches(k: &Kernel) {
    assert_eq!(
        replay(k.graph_log()),
        k.graph(),
        "重放紀錄得到的圖要等於當下的圖"
    );
}

#[test]
fn every_graph_change_is_one_entry_and_replay_rebuilds_the_graph() {
    let (mut k, t0) = kernel();
    assert!(k.graph_log().is_empty());
    boot(
        &mut k,
        t0,
        &[
            plug("p", r#""provide":1"#),
            plug("c", r#""read":true,"listen":true"#),
        ],
    );
    let (p, c) = (find(&k, "p"), find(&k, "c"));
    let log = k.graph_log();
    assert!(
        log.iter()
            .any(|e| matches!(&e.change, GraphChange::Bound { consumer, provider, .. } if *consumer == c && *provider == p)),
        "綁定一筆：{log:?}"
    );
    assert!(
        log.iter().any(|e| matches!(&e.change, GraphChange::Subscribed { owner, event, .. } if *owner == c && *event == "test/ping")),
        "訂閱一筆：{log:?}"
    );
    assert_eq!(
        log.iter().map(|e| e.seq).collect::<Vec<_>>(),
        (1..=log.len() as u64).collect::<Vec<_>>(),
        "編號從 1 連號"
    );
    assert_eq!(k.graph().bindings.len(), 1);
    assert_eq!(k.graph().subscriptions.len(), 1);
    assert_replay_matches(&k);

    k.wire(c, "counter", p).unwrap();
    assert_replay_matches(&k);
    assert_eq!(k.graph().wires.len(), 1);
    k.unwire(c, "counter");
    assert!(k.graph().wires.is_empty());
    assert_replay_matches(&k);
}

#[test]
fn a_disposed_subscriber_loses_its_edge_and_the_log_records_it() {
    let (mut k, t0) = kernel();
    boot(&mut k, t0, &[plug("s", r#""listen":true"#)]);
    let s = find(&k, "s");
    let id = k.graph().subscriptions[0].id;
    assert_eq!(k.graph().subscriptions[0].owner, s);
    let before = k.graph_log().len();
    k.dispose(s).unwrap();
    settle(&mut k, t0);
    assert!(k.graph().subscriptions.is_empty(), "邊被刪");
    let tail = &k.graph_log()[before..];
    assert_eq!(
        tail.iter()
            .filter(|e| e.change == GraphChange::Unsubscribed { id })
            .count(),
        1,
        "紀錄有一筆：{tail:?}"
    );
    assert_replay_matches(&k);
}

#[test]
fn a_failed_apply_rolls_back_its_subscription_edge_too() {
    let (mut k, t0) = kernel();
    boot(&mut k, t0, &[plug("bad", r#""listen":true,"fail":true"#)]);
    assert_eq!(k.state(find(&k, "bad")), Some(State::Failed));
    assert!(k.graph().subscriptions.is_empty());
    let log = k.graph_log();
    assert_eq!(
        log.iter()
            .filter(|e| matches!(e.change, GraphChange::Subscribed { .. }))
            .count(),
        log.iter()
            .filter(|e| matches!(e.change, GraphChange::Unsubscribed { .. }))
            .count(),
        "登記幾次、註銷幾次"
    );
    assert_replay_matches(&k);
}

#[test]
fn unbinding_and_released_wires_are_logged_so_replay_stays_equal() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[plug("p", r#""provide":1"#), plug("c", r#""read":true"#)],
    );
    let (p, c) = (find(&k, "p"), find(&k, "c"));
    k.wire(c, "counter", p).unwrap();
    k.dispose(c).unwrap();
    settle(&mut k, t0);
    assert!(k.graph().bindings.is_empty());
    assert!(k.graph().wires.is_empty(), "消費者收掉，接線一起清");
    assert!(k
        .graph_log()
        .iter()
        .any(|e| matches!(e.change, GraphChange::Unbound { .. })));
    assert_replay_matches(&k);
}

#[test]
fn the_log_only_grows_and_earlier_entries_never_change() {
    let (mut k, t0) = kernel();
    boot(&mut k, t0, &[plug("p", r#""provide":1"#)]);
    let first: Vec<_> = k.graph_log().to_vec();
    boot(&mut k, t0, &[plug("c", r#""read":true,"listen":true"#)]);
    let later = k.graph_log().to_vec();
    assert!(later.len() > first.len());
    assert_eq!(&later[..first.len()], first.as_slice(), "舊的筆原樣留著");
    let c = find(&k, "c");
    k.dispose(c).unwrap();
    settle(&mut k, t0);
    assert!(k.graph_log().len() >= later.len());
}

#[test]
fn replay_with_a_skipped_entry_gives_a_different_graph() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            plug("p", r#""provide":1"#),
            plug("c", r#""read":true,"listen":true"#),
        ],
    );
    let full = k.graph_log().to_vec();
    for skip in 0..full.len() {
        let mut cut = full.clone();
        cut.remove(skip);
        assert_ne!(
            replay(&cut),
            k.graph(),
            "略過第 {} 筆（{:?}）重放的圖不能等於當下的圖",
            full[skip].seq,
            full[skip].change
        );
    }
}

#[test]
fn the_snapshot_shows_the_graph_and_the_stuck_edges() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned("bob", "gov/bob", vec![plug("pb", r#""provide":2"#)]),
            owned("alice", "gov/alice", vec![plug("ca", r#""read":true"#)]),
            plug("free", ""),
        ],
    );
    let ca = find(&k, "ca");
    let snap = k.snapshot();
    assert_eq!(snap.graph, k.graph());
    assert_eq!(snap.stuck.len(), 1, "{:?}", snap.stuck);
    assert_eq!(snap.stuck[0].consumer, ca);
    assert_eq!(snap.stuck[0].service, "counter");
    assert_eq!(snap.stuck[0].reason, StuckReason::NoProvider);

    let pb = find(&k, "pb");
    let _ = k.wire(ca, "counter", pb);
    let snap = k.snapshot();
    assert_eq!(
        snap.stuck[0].reason,
        StuckReason::NoProvider,
        "接線被拒，沒記，還是沒有綁得上的提供者"
    );
}

#[test]
fn a_bound_edge_is_not_a_stuck_edge() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[plug("p1", r#""provide":1"#), plug("c", r#""read":true"#)],
    );
    assert_eq!(k.state(find(&k, "c")), Some(State::Active));
    assert!(k.snapshot().stuck.is_empty(), "綁上了就不在卡住的邊裡");
}

#[test]
fn a_missing_optional_dependency_is_not_a_stuck_edge() {
    let (mut k, t0) = kernel();
    let spec = Spec::from_manifest(
        &cfg(
            r#"{"name":"c","inject":[{"service":"other","optional":true},{"service":"counter"}]}"#,
        ),
        Build::Fn(build_probe),
    )
    .unwrap();
    boot(&mut k, t0, &[row(&spec, "{}")]);
    let c = find(&k, "c");
    let stuck = k.snapshot().stuck;
    assert_eq!(
        stuck
            .iter()
            .map(|e| (e.consumer, e.service.as_str()))
            .collect::<Vec<_>>(),
        [(c, "counter")],
        "只列必填依賴"
    );
}

#[test]
fn a_sealed_row_is_not_a_stuck_edge() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned("bob", "gov/bob", vec![plug("cb", r#""read":true"#)]),
            owned("alice", "gov/alice", vec![plug("ca", r#""read":true"#)]),
        ],
    );
    let (ca, cb) = (find(&k, "ca"), find(&k, "cb"));
    let consumers = |k: &Kernel| {
        k.snapshot()
            .stuck
            .iter()
            .map(|e| e.consumer)
            .collect::<Vec<_>>()
    };
    assert_eq!(consumers(&k), [cb, ca]);

    k.seal(&Subject::parse("gov/alice").unwrap());
    assert_eq!(k.state(ca), Some(State::Pending), "還沒 run");
    assert_eq!(consumers(&k), [cb], "封住當下就不列");
}
