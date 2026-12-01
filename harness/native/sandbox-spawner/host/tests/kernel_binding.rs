//! 綁定圖與擁有者檢查（#3402）：一條測試釘一條語意。

use std::cell::RefCell;
use std::sync::Arc;
use std::time::Instant;

use nexus_host::json::{self, Value};
use nexus_host::kernel::config::Fields;
use nexus_host::kernel::{
    Applied, Booting, Build, ConfigError, Cx, FiberId, Health, Kernel, KernelError, KernelEvent,
    Limits, Plugin, PluginError, Row, Service, Spec, State, Subject, Tree,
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
    trace: bool,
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
    let trace = f.opt_bool("trace")?.unwrap_or(false);
    f.finish()?;
    Ok(Box::new(Probe {
        tag,
        gate,
        trace,
        provide,
        share,
        read,
    }))
}

impl Plugin for Probe {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        log(format!("{}:apply", self.tag));
        if self.trace {
            let tag = self.tag.clone();
            cx.on_dispose("trace", move |cx| {
                let seen = cx.service::<Counter>().map(|c| c.0).ok();
                log(format!("{tag}:dispose:{seen:?}"));
                Ok(())
            })?;
        }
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

fn kernel() -> (Booting, Instant) {
    let t0 = Instant::now();
    let mut k = Booting::new(Limits::default(), t0);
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

fn boot(k: &mut Booting, t0: Instant, rows: &[Row]) {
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
    assert_eq!(denied, 1);
    let carol = Spec::from_manifest(&cfg(r#"{"name":"pc"}"#), Build::Fn(build_probe)).unwrap();
    k.mount(k.root(), &carol, cfg(r#"{"tag":"pc","provide":3}"#))
        .unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Pending));
    let again = k
        .drain_events()
        .into_iter()
        .filter(|e| matches!(e, KernelEvent::BindingDenied { .. }))
        .count();
    assert_eq!(again, 0, "同一個提供者只送一次，之後再解析也不重送");
}

#[test]
fn unwiring_a_waiting_consumer_lets_it_resolve_on_its_own() {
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
    let (ca, pb, alice) = (find(&k, "ca"), find(&k, "pb"), find(&k, "alice"));
    k.wire(ca, "counter", pb).unwrap();
    let spec = Spec::from_manifest(&cfg(r#"{"name":"pa"}"#), Build::Fn(build_probe)).unwrap();
    k.mount(alice, &spec, cfg(r#"{"tag":"pa","provide":1}"#))
        .unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Pending), "接線指的那一列還沒提供");
    assert!(k.unwire(ca, "counter"));
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Active), "拿掉接線就照自動解析");
    assert!(take_log().contains(&"ca:read:1".to_string()));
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
            vec![
                plug("pa", r#""provide":1,"trace":true"#),
                plug("ca", r#""read":true,"trace":true"#),
            ],
        )],
    );
    let (pa, ca) = (find(&k, "pa"), find(&k, "ca"));
    assert_eq!(k.dependents_of(pa), vec![ca]);
    take_log();
    k.dispose(pa).unwrap();
    settle(&mut k, t0);
    assert_eq!(
        take_log(),
        vec![
            "ca:dispose:Some(1)".to_string(),
            "pa:dispose:None".to_string()
        ],
        "消費者先收完（收尾時還讀得到提供者），提供者才收"
    );
    assert!(k.state(pa).is_none());
    assert!(k.dependents_of(pa).is_empty());
    assert_eq!(k.state(ca), Some(State::Pending));
}

fn alice_with_shared() -> (Booting, Instant) {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "gov",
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
    (k, t0)
}

#[test]
fn wiring_a_fiber_that_does_not_exist_is_unknown_fiber() {
    let (mut k, t0) = alice_with_shared();
    let (ca, pa) = (find(&k, "ca"), find(&k, "pa"));
    let gone = find(&k, "shared");
    k.dispose(gone).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.wire(gone, "counter", pa), Err(KernelError::UnknownFiber));
    assert_eq!(k.wire(ca, "counter", gone), Err(KernelError::UnknownFiber));
    assert!(k.wires().is_empty(), "沒記");
    assert_eq!(k.wire(ca, "counter", pa), Ok(()), "存在的就記");
}

#[test]
fn wiring_a_service_the_consumer_does_not_inject_is_refused() {
    let (mut k, _) = alice_with_shared();
    let (pa, shared) = (find(&k, "pa"), find(&k, "shared"));
    assert_eq!(
        k.wire(pa, "counter", shared),
        Err(KernelError::NotInjected {
            service: "counter".to_string()
        })
    );
    assert!(k.wires().is_empty());
    let ca = find(&k, "ca");
    assert!(matches!(
        k.wire(ca, "no-such-service", pa),
        Err(KernelError::NotInjected { .. })
    ));
}

#[test]
fn unwire_says_whether_there_was_a_wire_and_a_bound_consumer_stays_bound() {
    let (mut k, t0) = alice_with_shared();
    let (ca, shared) = (find(&k, "ca"), find(&k, "shared"));
    assert!(!k.unwire(ca, "counter"), "沒接過");
    k.wire(ca, "counter", shared).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.bindings()[0].provider, shared);
    assert_eq!(k.wires().len(), 1);
    take_log();
    k.drain_events();
    assert!(k.unwire(ca, "counter"));
    assert!(!k.unwire(ca, "counter"), "第二次沒有了");
    assert!(k.wires().is_empty());
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Active));
    assert_eq!(k.bindings()[0].provider, shared, "已綁的不因拿掉接線而動");
    assert!(take_log().is_empty(), "沒有重載");
    assert!(k.drain_events().is_empty());
}

#[test]
fn rewiring_a_bound_consumer_to_another_provider_reloads_it_onto_that_one() {
    let (mut k, t0) = alice_with_shared();
    let (ca, pa, shared) = (find(&k, "ca"), find(&k, "pa"), find(&k, "shared"));
    k.wire(ca, "counter", shared).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.bindings()[0].provider, shared);
    take_log();
    k.wire(ca, "counter", pa).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Active));
    assert_eq!(k.bindings().len(), 1);
    assert_eq!(k.bindings()[0].provider, pa);
    assert_eq!(
        take_log(),
        vec!["ca:apply".to_string(), "ca:read:1".to_string()]
    );
    assert_eq!(k.wires().len(), 1, "同一個服務再接是換，不是加");
}

#[test]
fn a_wire_is_dropped_when_either_end_is_gone() {
    let (mut k, t0) = alice_with_shared();
    let (ca, pa, shared) = (find(&k, "ca"), find(&k, "pa"), find(&k, "shared"));
    k.wire(ca, "counter", shared).unwrap();
    assert_eq!(k.wires().len(), 1);
    k.dispose(shared).unwrap();
    settle(&mut k, t0);
    assert!(k.wires().is_empty(), "提供者那一列收掉，接線跟著清");
    k.wire(ca, "counter", pa).unwrap();
    assert_eq!(k.wires().len(), 1);
    k.dispose(ca).unwrap();
    settle(&mut k, t0);
    assert!(k.wires().is_empty(), "消費者收掉，接線跟著清");
}

#[test]
fn ambiguity_is_reported_once_and_again_after_it_was_resolved() {
    let (mut k, t0) = kernel();
    let rows = |extra: Vec<Row>| {
        let mut rows = vec![
            owned(
                "gov",
                "gov",
                vec![plug("shared1", r#""provide":7,"share":"gov/unit""#)],
            ),
            owned(
                "org",
                "org",
                vec![plug("shared2", r#""provide":8,"share":"gov/unit""#)],
            ),
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("pa", r#""provide":1"#), plug("ca", r#""read":true"#)],
            ),
        ];
        rows.extend(extra);
        rows
    };
    boot(&mut k, t0, &rows(vec![]));
    let ca = find(&k, "ca");
    let ambiguous = |k: &mut Kernel| {
        k.drain_events()
            .into_iter()
            .filter(|e| matches!(e, KernelEvent::Ambiguous { .. }))
            .count()
    };
    assert_eq!(k.state(ca), Some(State::Pending), "三個看得到的");
    assert_eq!(ambiguous(&mut k), 1, "boot 期間重複解析好幾次，只送一筆");
    k.run(t0);
    k.run(t0);
    assert_eq!(ambiguous(&mut k), 0);

    k.dispose(find(&k, "shared2")).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Pending), "還有兩個");
    k.dispose(find(&k, "shared1")).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Active), "剩自己那份，解析成功");
    k.drain_events();

    let org = find(&k, "org");
    let spec = Spec::from_manifest(&cfg(r#"{"name":"shared3"}"#), Build::Fn(build_probe)).unwrap();
    k.mount(
        org,
        &spec,
        cfg(r#"{"tag":"shared3","provide":9,"share":"gov/unit"}"#),
    )
    .unwrap();
    let gov = find(&k, "gov");
    let spec = Spec::from_manifest(&cfg(r#"{"name":"shared4"}"#), Build::Fn(build_probe)).unwrap();
    k.mount(
        gov,
        &spec,
        cfg(r#"{"tag":"shared4","provide":6,"share":"gov/unit"}"#),
    )
    .unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Active), "綁著的沒變，不理新來的");
    assert_eq!(ambiguous(&mut k), 0);
    k.dispose(find(&k, "pa")).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Pending));
    assert_eq!(ambiguous(&mut k), 1, "解析成功過之後再遇到歧義，要再送一次");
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

#[test]
fn a_fiber_that_provides_a_name_does_not_count_itself_among_the_providers_it_could_bind() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "gov",
                "gov",
                vec![plug("shared", r#""provide":7,"share":"gov/unit""#)],
            ),
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("both", r#""provide":5,"read":true"#)],
            ),
        ],
    );
    let both = find(&k, "both");
    assert_eq!(
        k.state(both),
        Some(State::Active),
        "自己那份不算，剩共享的一個"
    );
    let bindings = k.bindings();
    assert_eq!(bindings.len(), 1);
    assert_eq!(bindings[0].consumer, both);
    assert_eq!(bindings[0].provider, find(&k, "shared"));
}

fn ambiguous_count(k: &mut Kernel) -> usize {
    k.drain_events()
        .into_iter()
        .filter(|e| matches!(e, KernelEvent::Ambiguous { .. }))
        .count()
}

#[test]
fn a_loaded_fiber_that_rebinds_does_not_count_its_own_entity_as_a_candidate() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "gov",
                "gov",
                vec![plug("shared1", r#""provide":7,"share":"gov/unit""#)],
            ),
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("both", r#""provide":5,"read":true"#)],
            ),
        ],
    );
    let both = find(&k, "both");
    assert_eq!(k.bindings()[0].provider, find(&k, "shared1"));
    let spec = Spec::from_manifest(&cfg(r#"{"name":"shared2"}"#), Build::Fn(build_probe)).unwrap();
    k.mount(
        k.root(),
        &spec,
        cfg(r#"{"tag":"shared2","provide":8,"share":"gov/unit"}"#),
    )
    .unwrap();
    settle(&mut k, t0);
    ambiguous_count(&mut k);
    take_log();
    k.dispose(find(&k, "shared1")).unwrap();
    settle(&mut k, t0);
    assert_eq!(
        k.state(both),
        Some(State::Active),
        "候選是 shared2 一個，自己那份不算"
    );
    assert_eq!(k.bindings()[0].provider, find(&k, "shared2"));
    assert_eq!(ambiguous_count(&mut k), 0);
}

#[test]
fn a_provider_that_is_leaving_is_not_a_candidate_while_it_drains() {
    let (mut k, t0) = kernel();
    boot(
        &mut k,
        t0,
        &[
            owned(
                "alice",
                "gov/unit/alice",
                vec![plug("p1", r#""provide":1"#), plug("ca", r#""read":true"#)],
            ),
            owned(
                "gov",
                "gov",
                vec![plug("p2", r#""provide":7,"share":"gov/unit""#)],
            ),
        ],
    );
    let ca = find(&k, "ca");
    assert_eq!(k.bindings()[0].provider, find(&k, "p1"));
    ambiguous_count(&mut k);
    take_log();
    k.dispose(find(&k, "p1")).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(ca), Some(State::Active));
    assert_eq!(k.bindings()[0].provider, find(&k, "p2"));
    assert!(take_log().contains(&"ca:read:7".to_string()));
    assert_eq!(
        ambiguous_count(&mut k),
        0,
        "換手時正在收的 p1 不能綁，不算候選，不是歧義"
    );
}
