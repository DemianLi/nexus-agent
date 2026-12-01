use std::time::{Duration, Instant};

use nexus_host::json::{self, Value};
use nexus_host::kernel::config::Fields;
use nexus_host::kernel::{
    Applied, Booting, CommitError, ConfigError, Cx, FiberId, Health, Inject, Kernel, KernelEvent,
    Limits, Plugin, PluginError, Row, Service, Spec, State, Tree,
};

struct Counter(i64);
impl Service for Counter {
    const NAME: &'static str = "counter";
}

struct Node {
    provide: Option<i64>,
    read: bool,
    fail: bool,
    disable: bool,
    stuck: bool,
}

fn build_node(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut f = Fields::new(value)?;
    let node = Node {
        provide: f.opt_int("provide")?,
        read: f.opt_bool("read")?.unwrap_or(false),
        fail: f.opt_bool("fail")?.unwrap_or(false),
        disable: f.opt_bool("disable")?.unwrap_or(false),
        stuck: f.opt_bool("stuck")?.unwrap_or(false),
    };
    f.opt_str("tag")?;
    f.finish()?;
    Ok(Box::new(node))
}

impl Plugin for Node {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        if let Some(v) = self.provide {
            cx.provide(Counter(v))?;
        }
        if self.read {
            cx.service::<Counter>()?;
        }
        if self.fail {
            return Err("設定叫它失敗".into());
        }
        if self.disable {
            return Ok(Applied::Disabled("設定叫它停用".into()));
        }
        if self.stuck {
            return Ok(Applied::Pending);
        }
        Ok(Applied::Done)
    }

    fn poll(&mut self, _cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        Ok(Applied::Pending)
    }
}

macro_rules! node_spec {
    ($ident:ident, $name:literal, $required:literal, [$($inject:expr),*]) => {
        static $ident: Spec = {
            const INJECT: &[Inject] = &[$($inject),*];
            Spec::fixed($name, INJECT, $required, build_node)
        };
    };
}

node_spec!(PROVIDER, "provider", false, []);
node_spec!(CONSUMER, "consumer", false, [Inject::new("counter")]);
node_spec!(REQUIRED, "required", true, []);
node_spec!(LEAF_A, "leaf-a", false, []);
node_spec!(LEAF_B, "leaf-b", false, []);
node_spec!(LEAF_C, "leaf-c", false, []);

fn cfg(text: &str) -> Value {
    json::parse(text.as_bytes()).expect("測試設定要是合法 JSON")
}

fn row(spec: &Spec, config: &str) -> Row {
    Row::Plugin {
        spec: std::sync::Arc::new(spec.clone()),
        config: cfg(config),
        disabled: false,
    }
}

fn group(name: &'static str, rows: Vec<Row>) -> Row {
    Row::Group {
        name,
        disabled: false,
        owner: None,
        rows,
    }
}

struct Clock {
    now: Instant,
}

impl Clock {
    fn settle(&mut self, k: &mut Kernel) {
        for round in 0..50 {
            k.run(self.now);
            if k.is_settled() {
                return;
            }
            if round >= 2 {
                self.now += Limits::default().apply + Duration::from_millis(1);
            }
        }
        panic!("50 次 run 之內沒有穩定");
    }
}

fn kernel() -> (Booting, Clock) {
    let now = Instant::now();
    let mut k = Booting::new(Limits::default(), now);
    k.set_log(|_| {});
    (k, Clock { now })
}

fn boot(k: &mut Booting, clock: &mut Clock, rows: &[Row]) {
    k.load(k.root(), rows).unwrap();
    clock.settle(k);
    k.drain_events();
}

fn commit(k: &mut Kernel, clock: &mut Clock, rows: Vec<Row>) -> Vec<KernelEvent> {
    k.commit(&Tree::new(rows)).expect("這棵樹應該被接受");
    clock.settle(k);
    k.drain_events()
}

fn find(k: &Kernel, name: &str) -> FiberId {
    k.report()
        .into_iter()
        .find(|r| r.name == name)
        .unwrap_or_else(|| panic!("樹上沒有 {name}"))
        .id
}

fn position(events: &[KernelEvent], pred: impl FnMut(&KernelEvent) -> bool) -> Option<usize> {
    events.iter().position(pred)
}

fn status_at(events: &[KernelEvent], fiber: FiberId, to: State) -> Option<usize> {
    position(
        events,
        |e| matches!(e, KernelEvent::Status { fiber: f, to: t, .. } if *f == fiber && *t == to),
    )
}

fn is_committed(e: &KernelEvent) -> bool {
    matches!(e, KernelEvent::Committed { .. })
}

fn is_failed(e: &KernelEvent) -> bool {
    matches!(e, KernelEvent::CommitFailed { .. })
}

#[test]
fn a_tree_without_a_required_row_is_rejected_and_the_old_tree_does_not_move() {
    let (mut k, mut clock) = kernel();
    boot(
        &mut k,
        &mut clock,
        &[
            row(&REQUIRED, "{}"),
            row(&PROVIDER, r#"{"provide":1}"#),
            row(&CONSUMER, r#"{"read":true}"#),
        ],
    );
    let before = k.report();

    let error = k
        .commit(&Tree::new(vec![row(&PROVIDER, r#"{"provide":2}"#)]))
        .unwrap_err();
    assert_eq!(
        error,
        CommitError::MissingRequired {
            name: "required".to_string()
        }
    );
    let disabled = Row::Plugin {
        spec: std::sync::Arc::new(REQUIRED.clone()),
        config: cfg("{}"),
        disabled: true,
    };
    assert_eq!(
        k.commit(&Tree::new(vec![
            disabled,
            row(&PROVIDER, r#"{"provide":2}"#)
        ]))
        .unwrap_err(),
        CommitError::MissingRequired {
            name: "required".to_string()
        },
        "停用也算沒有"
    );
    clock.settle(&mut k);

    assert_eq!(k.report(), before, "連 fiber 都沒建，狀態一個都沒動");
    let events = k.drain_events();
    assert!(
        events.len() == 2
            && events
                .iter()
                .all(|e| matches!(e, KernelEvent::CommitRejected { .. })),
        "事件只有拒絕那兩筆：{events:?}"
    );
    assert_eq!(k.service::<Counter>().unwrap().0, 1);
    assert_eq!(k.check_required(), Ok(()));
}

#[test]
fn a_bad_config_anywhere_in_the_tree_rejects_the_whole_tree() {
    let (mut k, mut clock) = kernel();
    boot(&mut k, &mut clock, &[row(&PROVIDER, r#"{"provide":1}"#)]);
    let before = k.report();
    let tree = Tree::new(vec![
        row(&PROVIDER, r#"{"provide":2}"#),
        group("g", vec![row(&LEAF_A, r#"{"typo":1}"#)]),
    ]);
    match k.commit(&tree) {
        Err(CommitError::Config { row, .. }) => assert_eq!(row, "g/leaf-a"),
        other => panic!("{other:?}"),
    }
    clock.settle(&mut k);
    assert_eq!(k.report(), before, "好的那一列也沒有換");
    assert_eq!(k.service::<Counter>().unwrap().0, 1);
}

#[test]
fn only_one_commit_runs_at_a_time() {
    let (mut k, mut clock) = kernel();
    boot(&mut k, &mut clock, &[row(&PROVIDER, r#"{"provide":1}"#)]);
    k.commit(&Tree::new(vec![row(&PROVIDER, r#"{"provide":2}"#)]))
        .unwrap();
    assert_eq!(
        k.commit(&Tree::new(vec![row(&PROVIDER, r#"{"provide":3}"#)])),
        Err(CommitError::Busy)
    );
    clock.settle(&mut k);
    k.commit(&Tree::new(vec![row(&PROVIDER, r#"{"provide":3}"#)]))
        .expect("上一次切換完就能再提交");
}

#[test]
fn a_failed_candidate_leaves_the_old_version_serving() {
    for (name, broken) in [
        ("apply 回錯", r#"{"provide":2,"fail":true}"#),
        ("自我停用", r#"{"provide":2,"disable":true}"#),
        ("apply 逾時", r#"{"provide":2,"stuck":true}"#),
    ] {
        let (mut k, mut clock) = kernel();
        boot(
            &mut k,
            &mut clock,
            &[
                row(&PROVIDER, r#"{"provide":1}"#),
                row(&CONSUMER, r#"{"read":true}"#),
            ],
        );
        let old_provider = find(&k, "provider");
        let consumer = find(&k, "consumer");
        let before = k.report();

        let events = commit(
            &mut k,
            &mut clock,
            vec![row(&PROVIDER, broken), row(&CONSUMER, r#"{"read":true}"#)],
        );

        assert!(
            events.iter().any(is_failed) && !events.iter().any(is_committed),
            "{name}：{events:?}"
        );
        assert_eq!(k.report(), before, "{name}：舊的 fiber 一個都沒動");
        assert_eq!(k.state(old_provider), Some(State::Active), "{name}");
        assert_eq!(k.state(consumer), Some(State::Active), "{name}");
        assert_eq!(k.service::<Counter>().unwrap().0, 1, "{name}：舊版繼續服務");
        assert!(
            !events.iter().any(|e| matches!(e,
                KernelEvent::Status { fiber, .. } if *fiber == old_provider || *fiber == consumer)),
            "{name}：舊的 fiber 沒有任何狀態轉換：{events:?}"
        );
    }
}

#[test]
fn a_removal_is_not_applied_when_another_row_fails() {
    let (mut k, mut clock) = kernel();
    boot(
        &mut k,
        &mut clock,
        &[row(&LEAF_A, "{}"), row(&LEAF_B, r#"{"tag":"b"}"#)],
    );
    let leaf_a = find(&k, "leaf-a");
    let before = k.report();
    let events = commit(
        &mut k,
        &mut clock,
        vec![row(&LEAF_B, r#"{"tag":"b","fail":true}"#)],
    );
    assert!(events.iter().any(is_failed));
    assert_eq!(
        k.state(leaf_a),
        Some(State::Active),
        "純移除的列也等切換才收"
    );
    assert_eq!(k.report(), before);
}

#[test]
fn a_healthy_candidate_takes_over_and_the_old_one_goes_after_the_switch() {
    let (mut k, mut clock) = kernel();
    boot(
        &mut k,
        &mut clock,
        &[
            row(&PROVIDER, r#"{"provide":1}"#),
            row(&CONSUMER, r#"{"read":true}"#),
            row(&LEAF_A, "{}"),
        ],
    );
    let old_provider = find(&k, "provider");
    let consumer = find(&k, "consumer");
    let leaf_a = find(&k, "leaf-a");

    let events = commit(
        &mut k,
        &mut clock,
        vec![
            row(&PROVIDER, r#"{"provide":2}"#),
            row(&CONSUMER, r#"{"read":true}"#),
            row(&LEAF_B, "{}"),
        ],
    );

    let new_provider = find(&k, "provider");
    assert_ne!(new_provider, old_provider);
    assert_eq!(k.state(old_provider), None);
    assert_eq!(k.state(leaf_a), None, "樹上沒有了的列在切換時收掉");
    assert_eq!(k.service::<Counter>().unwrap().0, 2, "名字表指向新版");
    assert_eq!(k.state(consumer), Some(State::Active));

    let candidate_active = status_at(&events, new_provider, State::Active).expect("候選 ACTIVE");
    let committed = position(&events, is_committed).expect("切換");
    let old_unloading = status_at(&events, old_provider, State::Unloading).expect("舊的卸載");
    let leaf_unloading = status_at(&events, leaf_a, State::Unloading).expect("移除的卸載");
    assert!(candidate_active < committed, "候選健康了才切：{events:?}");
    assert!(
        committed < old_unloading,
        "舊的在切換之後才卸載：{events:?}"
    );
    assert!(committed < leaf_unloading, "{events:?}");
    let reloaded = status_at(&events, consumer, State::Unloading).expect("依賴者重載");
    assert!(committed < reloaded, "依賴者在切換之後才重載：{events:?}");
    assert!(
        reloaded < old_unloading
            || status_at(&events, old_provider, State::Disposed).unwrap() > reloaded,
        "舊的提供者等依賴者卸載完才收"
    );
}

#[test]
fn a_candidate_may_provide_the_same_name_while_the_old_one_still_serves() {
    let (mut k, mut clock) = kernel();
    boot(&mut k, &mut clock, &[row(&PROVIDER, r#"{"provide":1}"#)]);
    let old = find(&k, "provider");
    k.commit(&Tree::new(vec![row(
        &PROVIDER,
        r#"{"provide":2,"stuck":true}"#,
    )]))
    .unwrap();
    k.run(clock.now);
    let providers: Vec<_> = k
        .report()
        .into_iter()
        .filter(|r| r.name == "provider")
        .collect();
    assert_eq!(providers.len(), 2, "候選還在 apply，兩個並存");
    assert_eq!(k.state(old), Some(State::Active));
    assert_eq!(
        k.service::<Counter>().unwrap().0,
        1,
        "切換之前名字表還指著舊的"
    );
    clock.settle(&mut k);
    assert_eq!(k.state(old), Some(State::Active), "候選逾時失敗，舊的不動");
    assert_eq!(k.service::<Counter>().unwrap().0, 1);
}

#[test]
fn rows_added_together_see_each_others_services_before_the_switch() {
    let (mut k, mut clock) = kernel();
    boot(&mut k, &mut clock, &[row(&LEAF_A, "{}")]);
    let events = commit(
        &mut k,
        &mut clock,
        vec![
            row(&LEAF_A, "{}"),
            row(&CONSUMER, r#"{"read":true}"#),
            row(&PROVIDER, r#"{"provide":9}"#),
        ],
    );
    assert!(events.iter().any(is_committed), "{events:?}");
    assert_eq!(k.state(find(&k, "consumer")), Some(State::Active));
}

#[test]
fn a_new_row_whose_service_is_missing_fails_the_commit() {
    let (mut k, mut clock) = kernel();
    boot(&mut k, &mut clock, &[row(&LEAF_A, "{}")]);
    let before = k.report();
    let events = commit(
        &mut k,
        &mut clock,
        vec![row(&LEAF_A, "{}"), row(&CONSUMER, r#"{"read":true}"#)],
    );
    let error = events.iter().find_map(|e| match e {
        KernelEvent::CommitFailed { error, .. } => Some(error.clone()),
        _ => None,
    });
    assert!(error.is_some_and(|e| e.contains("consumer")), "{events:?}");
    assert_eq!(k.report(), before);
}

#[test]
fn only_the_changed_row_inside_a_group_is_touched() {
    let (mut k, mut clock) = kernel();
    boot(
        &mut k,
        &mut clock,
        &[group(
            "g",
            vec![
                row(&LEAF_A, r#"{"tag":"1"}"#),
                row(&LEAF_B, r#"{"tag":"1"}"#),
            ],
        )],
    );
    let g = find(&k, "g");
    let a = find(&k, "leaf-a");
    let b = find(&k, "leaf-b");
    let events = commit(
        &mut k,
        &mut clock,
        vec![group(
            "g",
            vec![
                row(&LEAF_A, r#"{"tag":"1"}"#),
                row(&LEAF_B, r#"{"tag":"2"}"#),
            ],
        )],
    );
    assert!(events.iter().any(is_committed));
    assert_eq!(k.state(g), Some(State::Active), "group 沒有重掛");
    assert_eq!(k.state(a), Some(State::Active), "沒變的列沒有動");
    assert_eq!(k.state(b), None);
    assert!(!events.iter().any(|e| matches!(e,
        KernelEvent::Status { fiber, .. } if *fiber == g || *fiber == a)));

    let events = commit(
        &mut k,
        &mut clock,
        vec![group(
            "g",
            vec![
                row(&LEAF_A, r#"{"tag":"1"}"#),
                row(&LEAF_B, r#"{"tag":"2"}"#),
                row(&LEAF_C, "{}"),
            ],
        )],
    );
    assert!(events.iter().any(is_committed));
    assert_eq!(k.state(g), Some(State::Active));
    assert_eq!(
        k.report()
            .iter()
            .filter(|r| r.name.starts_with("leaf"))
            .count(),
        3
    );
}

#[test]
fn committing_the_same_tree_again_changes_nothing() {
    let (mut k, mut clock) = kernel();
    let rows = vec![
        row(&PROVIDER, r#"{"provide":1}"#),
        group("g", vec![row(&LEAF_A, "{}")]),
    ];
    boot(&mut k, &mut clock, &rows);
    let before = k.report();
    let events = commit(&mut k, &mut clock, rows);
    assert_eq!(k.report(), before);
    assert_eq!(events.len(), 1);
    assert!(is_committed(&events[0]), "{events:?}");
}

#[test]
fn a_disabled_row_does_not_shift_which_same_named_row_is_matched() {
    let (mut k, mut clock) = kernel();
    let off = Row::Plugin {
        spec: std::sync::Arc::new(REQUIRED.clone()),
        config: cfg("{}"),
        disabled: true,
    };
    let rows = vec![off, row(&REQUIRED, "{}")];
    boot(&mut k, &mut clock, &rows);
    let before = k.report();
    let events = commit(&mut k, &mut clock, rows);
    assert_eq!(k.report(), before, "同一棵樹再提交，沒有任何 fiber 被換");
    assert!(events.iter().any(is_committed));
}

#[test]
fn a_candidate_whose_health_is_not_active_is_not_switched_in() {
    let (mut k, mut clock) = kernel();
    boot(&mut k, &mut clock, &[row(&PROVIDER, r#"{"provide":1}"#)]);
    let events = commit(
        &mut k,
        &mut clock,
        vec![
            row(&PROVIDER, r#"{"provide":2}"#),
            row(&CONSUMER, r#"{"read":true}"#),
            row(&LEAF_A, r#"{"fail":true}"#),
        ],
    );
    assert!(events.iter().any(is_failed), "{events:?}");
    let report = k.report();
    assert!(
        report
            .iter()
            .all(|r| r.health == Health::Active || r.name == "root"),
        "{report:?}"
    );
    assert_eq!(k.service::<Counter>().unwrap().0, 1);
}

/// 確定性的偽亂數（splitmix64），種子決定整個模擬。
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    fn chance(&mut self, per_hundred: u64) -> bool {
        self.below(100) < per_hundred
    }
}

fn fault(rng: &mut Rng) -> &'static str {
    match rng.below(10) {
        0 => r#","fail":true"#,
        1 => r#","disable":true"#,
        2 => r#","stuck":true"#,
        _ => "",
    }
}

fn random_rows(rng: &mut Rng, faults: bool) -> Vec<Row> {
    let f = |rng: &mut Rng| if faults { fault(rng) } else { "" };
    let mut rows = Vec::new();
    if rng.chance(95) {
        rows.push(row(&REQUIRED, "{}"));
    }
    if rng.chance(70) {
        let config = format!(r#"{{"provide":{}{}}}"#, rng.below(4), f(rng));
        rows.push(row(&PROVIDER, &config));
    }
    if rng.chance(50) {
        let config = format!(r#"{{"read":true{}}}"#, f(rng));
        rows.push(row(&CONSUMER, &config));
    }
    for spec in [&LEAF_A, &LEAF_B] {
        if rng.chance(50) {
            let config = format!(r#"{{"tag":"{}"{}}}"#, rng.below(3), f(rng));
            rows.push(row(spec, &config));
        }
    }
    if rng.chance(50) {
        let mut inner = Vec::new();
        if rng.chance(60) {
            let config = format!(r#"{{"tag":"{}"{}}}"#, rng.below(3), f(rng));
            inner.push(row(&LEAF_C, &config));
        }
        if rng.chance(30) {
            let config = format!(r#"{{"read":true{}}}"#, f(rng));
            inner.push(row(&CONSUMER, &config));
        }
        rows.push(group("g", inner));
    }
    rows
}

fn simulate(seed: u64) {
    let mut rng = Rng(seed);
    let (mut k, mut clock) = kernel();
    let mut first = random_rows(&mut rng, false);
    first.retain(|r| {
        !matches!(r, Row::Plugin { spec, .. } if spec.name == REQUIRED.name || spec.name == PROVIDER.name)
    });
    first.push(row(&REQUIRED, "{}"));
    first.push(row(&PROVIDER, r#"{"provide":0}"#));
    let ctx = |step: usize| format!("種子 {seed}，第 {step} 次提交");
    k.load(k.root(), &first).unwrap();
    clock.settle(&mut k);
    k.drain_events();

    for step in 0..8 {
        let tree = Tree::new(random_rows(&mut rng, true));
        let before = k.report();
        let old_ids: Vec<FiberId> = before.iter().map(|r| r.id).collect();
        let result = k.commit(&tree);
        clock.settle(&mut k);
        let events = k.drain_events();
        let touches_old = |i: usize| match &events[i] {
            KernelEvent::Status { fiber, .. } => old_ids.contains(fiber),
            _ => false,
        };

        match result {
            Err(_) => {
                assert_eq!(k.report(), before, "{}：拒絕時舊樹被動了", ctx(step));
                assert!(
                    events.len() == 1 && matches!(events[0], KernelEvent::CommitRejected { .. }),
                    "{}：拒絕時事件不只拒絕那一筆：{events:?}",
                    ctx(step)
                );
            }
            Ok(_) => {
                let end = position(&events, |e| is_committed(e) || is_failed(e))
                    .unwrap_or_else(|| panic!("{}：接受了卻沒有結果：{events:?}", ctx(step)));
                assert!(
                    (0..end).all(|i| !touches_old(i)),
                    "{}：結果之前舊 fiber 有狀態轉換：{events:?}",
                    ctx(step)
                );
                if is_failed(&events[end]) {
                    assert_eq!(k.report(), before, "{}：失敗時舊樹被動了", ctx(step));
                    assert!(
                        (0..events.len()).all(|i| !touches_old(i)),
                        "{}：失敗時舊 fiber 有狀態轉換：{events:?}",
                        ctx(step)
                    );
                } else {
                    for r in k.report() {
                        let waiting_for_counter = r.health
                            == Health::Waiting {
                                missing: vec!["counter".to_string()],
                            };
                        assert!(
                            r.name == "root" || r.health == Health::Active || waiting_for_counter,
                            "{}：切換之後有 fiber 不是 ACTIVE：{:?}",
                            ctx(step),
                            r
                        );
                    }
                }
            }
        }
        assert_eq!(k.check_required(), Ok(()), "{}：必掛的列不見了", ctx(step));
    }
}

#[test]
fn seeded_commits_with_injected_faults_keep_the_old_tree_until_the_candidate_is_healthy() {
    for seed in 0..300 {
        simulate(seed);
    }
}
