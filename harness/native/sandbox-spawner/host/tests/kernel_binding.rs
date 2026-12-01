//! 綁定圖與擁有者檢查（#3402）：一條測試釘一條語意。

use std::cell::RefCell;
use std::sync::Arc;
use std::time::Instant;

use nexus_host::json::{self, Value};
use nexus_host::kernel::config::Fields;
use nexus_host::kernel::{
    Applied, Build, ConfigError, Cx, FiberId, Health, Kernel, KernelError, KernelEvent, Limits,
    Plugin, PluginError, Row, Service, Spec, State, Subject, Tree,
};

thread_local! {
    static LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

fn log(line: String) {
    LOG.with(|l| l.borrow_mut().push(line));
}

fn take_log() -> Vec<String> {
    LOG.with(|l| std::mem::take(&mut *l.borrow_mut()))
}

struct Counter(i64);
impl Service for Counter {
    const NAME: &'static str = "counter";
}

struct Gate;
impl Service for Gate {
    const NAME: &'static str = "gate";
}

struct Probe {
    tag: String,
    gate: bool,
    provide: Option<i64>,
    share: Option<Subject>,
    read: bool,
}

fn build_probe(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut f = Fields::new(value)?;
    let tag = f.str("tag")?.to_string();
    let provide = f.opt_int("provide")?;
    let share = f.opt_str("share")?.map(Subject::parse).transpose()?;
    let read = f.opt_bool("read")?.unwrap_or(false);
    let gate = f.opt_bool("gate")?.unwrap_or(false);
    f.opt_bool("gated")?;
    f.finish()?;
    Ok(Box::new(Probe {
        tag,
        gate,
        provide,
        share,
        read,
    }))
}

impl Plugin for Probe {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        log(format!("{}:apply", self.tag));
        if self.gate {
            cx.provide(Gate)?;
        }
        if let Some(v) = self.provide {
            match &self.share {
                Some(prefix) => cx.provide_shared(Counter(v), prefix)?,
                None => cx.provide(Counter(v))?,
            }
        }
        if self.read {
            let v = cx.service::<Counter>()?.0;
            log(format!("{}:read:{v}", self.tag));
        }
        Ok(Applied::Done)
    }
}

fn cfg(text: &str) -> Value {
    json::parse(text.as_bytes()).expect("測試設定要是合法 JSON")
}

/// 一列插件，列名就是 `tag`，方便在樹上找。`read` 的要 inject `counter`。
fn plug(tag: &str, extra: &str) -> Row {
    let read = extra.contains(r#""read":true"#);
    let inject = if read {
        r#","inject":[{"service":"counter"}]"#
    } else if extra.contains(r#""gated":true"#) {
        r#","inject":[{"service":"gate"}]"#
    } else {
        ""
    };
    let manifest = cfg(&format!(r#"{{"name":"{tag}"{inject}}}"#));
    let spec = Spec::from_manifest(&manifest, Build::Fn(build_probe)).unwrap();
    let comma = if extra.is_empty() { "" } else { "," };
    Row::Plugin {
        spec: Arc::new(spec),
        config: cfg(&format!(r#"{{"tag":"{tag}"{comma}{extra}}}"#)),
        disabled: false,
    }
}

fn owned(name: &'static str, owner: &str, rows: Vec<Row>) -> Row {
    Row::Group {
        name,
        disabled: false,
        owner: Some(Subject::parse(owner).unwrap()),
        rows,
    }
}

fn kernel() -> (Kernel, Instant) {
    let t0 = Instant::now();
    let mut k = Kernel::new(Limits::default(), t0);
    k.set_log(|line| log(format!("log:{line}")));
    (k, t0)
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

fn boot(k: &mut Kernel, t0: Instant, rows: &[Row]) {
    k.load(k.root(), rows).unwrap();
    settle(k, t0);
}

fn find(k: &Kernel, name: &str) -> FiberId {
    k.report()
        .into_iter()
        .find(|r| r.name == name)
        .unwrap_or_else(|| panic!("樹上沒有 {name}"))
        .id
}

fn waiting_for(k: &Kernel, name: &str) -> Vec<String> {
    let report = k.report().into_iter().find(|r| r.name == name).unwrap();
    match report.health {
        Health::Waiting { missing } => missing,
        other => panic!("{name} 不是在等：{other:?}"),
    }
}

#[test]
fn two_owners_each_get_their_own_provider_and_cannot_see_the_other() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("pa", r#""provide":1"#), plug("ca", r#""read":true"#)],
            ),
            owned(
                "bob",
                "gov/unit/bob",
                vec![plug("pb", r#""provide":2"#), plug("cb", r#""read":true"#)],
            ),
        ],
    );
    let log = take_log();
    assert!(log.contains(&"ca:read:1".to_string()), "{log:?}");
    assert!(log.contains(&"cb:read:2".to_string()), "{log:?}");
    assert_eq!(k.state(find(&k, "pa")), Some(State::Active));
    assert_eq!(k.state(find(&k, "pb")), Some(State::Active));
    let alice = Subject::parse("gov/unit/alice").unwrap();
    let bob = Subject::parse("gov/unit/bob").unwrap();
    assert_eq!(k.service_for::<Counter>(&alice).unwrap().0, 1);
    assert_eq!(k.service_for::<Counter>(&bob).unwrap().0, 2);
    assert!(
        k.service::<Counter>().is_err(),
        "主機層沒有自己的那一份，別人的不算"
    );
}

#[test]
fn a_consumer_never_binds_to_another_owners_provider() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned("bob", "gov/unit/bob", vec![plug("pb", r#""provide":2"#)]),
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("ca", r#""read":true"#)],
            ),
        ],
    );
    let ca = find(&k, "ca");
    assert_eq!(
        k.state(ca),
        Some(State::Pending),
        "別人的提供者看不到，要等"
    );
    assert_eq!(waiting_for(&k, "ca"), vec!["counter".to_string()]);
    k.drain_events();

    let pb = find(&k, "pb");
    let err = k.wire(ca, "counter", pb).unwrap_err();
    assert!(matches!(err, KernelError::Denied { .. }), "{err:?}");
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Pending), "接線被拒，還是沒綁");
    assert!(k.bindings().is_empty());
    let denied: Vec<_> = k
        .drain_events()
        .into_iter()
        .filter(|e| matches!(e, KernelEvent::BindingDenied { .. }))
        .collect();
    assert_eq!(denied.len(), 1, "跨擁有者的接線進稽核：{denied:?}");
}

#[test]
fn a_wire_to_a_provider_that_has_not_provided_yet_is_checked_when_it_does() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("ca", r#""read":true"#)],
            ),
            owned(
                "bob",
                "gov/unit/bob",
                vec![plug("pb", r#""provide":2,"gated":true"#)],
            ),
        ],
    );
    let (ca, pb, bob) = (find(&k, "ca"), find(&k, "pb"), find(&k, "bob"));
    assert_eq!(
        k.state(pb),
        Some(State::Pending),
        "等 gate，還沒提供 counter"
    );
    k.wire(ca, "counter", pb).expect("還沒提供，先記下");
    k.drain_events();
    k.mount(
        bob,
        &Spec::from_manifest(&cfg(r#"{"name":"gate"}"#), Build::Fn(build_probe)).unwrap(),
        cfg(r#"{"tag":"gate","gate":true}"#),
    )
    .unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(pb), Some(State::Active));
    assert_eq!(k.state(ca), Some(State::Pending), "提供了，檢查不過，沒綁");
    assert!(k.bindings().iter().all(|b| b.consumer != ca));
    let denied = k
        .drain_events()
        .into_iter()
        .filter(|e| matches!(e, KernelEvent::BindingDenied { .. }))
        .count();
    assert_eq!(denied, 1, "同一個提供者只送一次");
}

#[test]
fn a_provider_shared_to_a_prefix_binds_only_below_that_prefix() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "service",
                "gov",
                vec![plug("shared", r#""provide":7,"share":"gov/unit""#)],
            ),
            owned(
                "inside",
                "gov/unit/alice",
                vec![plug("c-in", r#""read":true"#)],
            ),
            owned(
                "sibling-prefix",
                "gov/unitx/carol",
                vec![plug("c-sibling", r#""read":true"#)],
            ),
            owned(
                "outside",
                "other/bob",
                vec![plug("c-out", r#""read":true"#)],
            ),
        ],
    );
    let log = take_log();
    assert!(log.contains(&"c-in:read:7".to_string()), "{log:?}");
    assert_eq!(k.state(find(&k, "c-in")), Some(State::Active));
    assert_eq!(
        k.state(find(&k, "c-sibling")),
        Some(State::Pending),
        "前綴逐段比：gov/unitx 不在 gov/unit 底下"
    );
    assert_eq!(k.state(find(&k, "c-out")), Some(State::Pending));
}

#[test]
fn several_visible_providers_need_an_explicit_wire() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "host-side",
                "gov",
                vec![plug("shared", r#""provide":7,"share":"gov/unit""#)],
            ),
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("pa", r#""provide":1"#), plug("ca", r#""read":true"#)],
            ),
        ],
    );
    let ca = find(&k, "ca");
    assert_eq!(
        k.state(ca),
        Some(State::Pending),
        "自己的與共享的兩個，不猜"
    );
    let events = k.drain_events();
    let ambiguous: Vec<_> = events
        .iter()
        .filter(|e| matches!(e, KernelEvent::Ambiguous { .. }))
        .collect();
    assert_eq!(ambiguous.len(), 1, "{events:?}");

    let shared = find(&k, "shared");
    k.wire(ca, "counter", shared).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Active));
    assert!(take_log().contains(&"ca:read:7".to_string()));
    let bindings = k.bindings();
    assert_eq!(bindings.len(), 1);
    assert_eq!(bindings[0].consumer, ca);
    assert_eq!(bindings[0].provider, shared);
    assert_eq!(k.dependents_of(shared), vec![ca], "反向邊");
    assert!(k.dependents_of(find(&k, "pa")).is_empty());
}

#[test]
fn a_bound_consumer_does_not_reload_when_another_entity_shows_up() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("pa", r#""provide":1"#), plug("ca", r#""read":true"#)],
            ),
            owned("host-side", "gov", vec![plug("later", "")]),
        ],
    );
    let ca = find(&k, "ca");
    take_log();
    k.drain_events();

    let host_side = find(&k, "host-side");
    k.mount(
        host_side,
        &Spec::from_manifest(&cfg(r#"{"name":"shared"}"#), Build::Fn(build_probe)).unwrap(),
        cfg(r#"{"tag":"shared","provide":7,"share":"gov/unit"}"#),
    )
    .unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Active));
    assert_eq!(
        take_log(),
        vec!["shared:apply".to_string()],
        "消費者綁的實體沒變，新出現的看得到的實體不讓它重載"
    );
    assert!(!k
        .drain_events()
        .iter()
        .any(|e| matches!(e, KernelEvent::Status { fiber, .. } if *fiber == ca)));
}

#[test]
fn losing_the_bound_provider_reloads_the_consumer_onto_what_is_left() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("pa", r#""provide":1"#), plug("ca", r#""read":true"#)],
            ),
            owned(
                "host-side",
                "gov",
                vec![plug("shared", r#""provide":7,"share":"gov/unit""#)],
            ),
        ],
    );
    let ca = find(&k, "ca");
    assert_eq!(k.state(ca), Some(State::Active), "先綁了自己那份");
    assert!(take_log().contains(&"ca:read:1".to_string()));
    k.dispose(find(&k, "pa")).unwrap();
    settle(&mut k, t0);
    assert_eq!(
        k.state(ca),
        Some(State::Active),
        "自己的那份收掉，剩共享的一個，自動接上"
    );
    assert!(take_log().contains(&"ca:read:7".to_string()));
}

#[test]
fn the_same_owner_cannot_provide_a_name_twice() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[owned(
            "alice",
            "gov/unit/alice",
            vec![plug("p1", r#""provide":1"#), plug("p2", r#""provide":2"#)],
        )],
    );
    assert_eq!(k.state(find(&k, "p2")), Some(State::Failed));
    let expected = KernelError::AlreadyProvided {
        service: "counter",
        by: "p1".to_string(),
    }
    .to_string();
    assert!(k
        .drain_events()
        .iter()
        .any(|e| matches!(e, KernelEvent::ApplyFailed { error, .. } if *error == expected)));
}

#[test]
fn the_provider_stays_until_its_bound_consumers_have_left() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[owned(
            "alice",
            "gov/unit/alice",
            vec![plug("pa", r#""provide":1"#), plug("ca", r#""read":true"#)],
        )],
    );
    let (pa, ca) = (find(&k, "pa"), find(&k, "ca"));
    assert_eq!(k.dependents_of(pa), vec![ca]);
    k.dispose(pa).unwrap();
    k.run(t0);
    assert!(
        k.report().iter().all(|r| r.id != pa) || k.state(pa) != Some(State::Disposed),
        "提供者在消費者離開之前不會直接消失"
    );
    settle(&mut k, t0);
    assert!(k.state(pa).is_none());
    assert!(k.dependents_of(pa).is_empty());
    assert_eq!(k.state(ca), Some(State::Pending));
}

#[test]
fn per_owner_makes_one_group_per_owner_from_one_template() {
    let (mut k, t0) = kernel();
    let owners = [
        Subject::parse("gov/unit/alice").unwrap(),
        Subject::parse("gov/unit/bob").unwrap(),
    ];
    let template = vec![plug("p", r#""provide":5"#), plug("c", r#""read":true"#)];
    boot(&mut k, t0, &Row::per_owner("per-user", &owners, &template));
    for owner in &owners {
        assert_eq!(k.service_for::<Counter>(owner).unwrap().0, 5);
    }
    let consumers: Vec<FiberId> = k
        .report()
        .into_iter()
        .filter(|r| r.name == "c")
        .map(|r| r.id)
        .collect();
    assert_eq!(consumers.len(), 2);
    let subjects: Vec<Subject> = consumers.iter().map(|c| k.subject(*c).unwrap()).collect();
    assert_eq!(subjects, owners.to_vec());
    assert_eq!(k.bindings().len(), 2, "每個消費者綁自己那份");
    for b in k.bindings() {
        assert_eq!(k.subject(b.consumer), k.subject(b.provider));
    }
}

#[test]
fn committing_a_group_with_another_owner_replaces_it() {
    let (mut k, t0) = kernel();
    let rows = |owner: &str| {
        vec![owned(
            "g",
            owner,
            vec![plug("p", r#""provide":1"#), plug("c", r#""read":true"#)],
        )]
    };
    boot(&mut k, t0, &rows("gov/unit/alice"));
    let old = find(&k, "p");
    k.commit(&Tree::new(rows("gov/unit/bob"))).unwrap();
    settle(&mut k, t0);
    let new = find(&k, "p");
    assert_ne!(old, new, "擁有者換了就是另一個 group");
    assert_eq!(
        k.subject(new),
        Some(Subject::parse("gov/unit/bob").unwrap())
    );
    assert!(k
        .service_for::<Counter>(&Subject::parse("gov/unit/alice").unwrap())
        .is_err());
    assert_eq!(
        k.service_for::<Counter>(&Subject::parse("gov/unit/bob").unwrap())
            .unwrap()
            .0,
        1
    );
}

#[test]
fn subject_paths_are_parsed_segment_by_segment() {
    assert_eq!(Subject::parse("").unwrap(), Subject::root());
    assert!(Subject::parse("a//b").is_err());
    assert!(Subject::parse("/a").is_err());
    let unit = Subject::parse("gov/unit").unwrap();
    assert!(Subject::parse("gov/unit/alice").unwrap().starts_with(&unit));
    assert!(unit.starts_with(&unit));
    assert!(!Subject::parse("gov/unitx").unwrap().starts_with(&unit));
    assert!(!Subject::parse("gov").unwrap().starts_with(&unit));
    assert!(unit.starts_with(&Subject::root()));
}
