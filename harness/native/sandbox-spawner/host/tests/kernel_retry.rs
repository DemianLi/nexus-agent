use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use nexus_host::json::{self, Value};
use nexus_host::kernel::config::Fields;
use nexus_host::kernel::{
    Applied, Booting, Build, ConfigError, Cx, Effect, FiberId, Inject, Kernel, KernelEvent, Limits,
    Plugin, PluginError, Provision, RetryBudget, RetryLimits, Row, Service, Spec, State, Step,
    Subject, Tree, Version,
};

thread_local! {
    static APPLIES: RefCell<HashMap<String, u32>> = RefCell::new(HashMap::new());
    static BUDGETS: RefCell<HashMap<String, RetryBudget>> = RefCell::new(HashMap::new());
    static HANGING: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
}

fn applies(tag: &str) -> u32 {
    APPLIES.with(|a| a.borrow().get(tag).copied().unwrap_or(0))
}

fn hang(tag: &str) {
    HANGING.with(|h| h.borrow_mut().insert(tag.to_string()));
}

fn budget_seen_by(tag: &str) -> RetryBudget {
    BUDGETS.with(|b| b.borrow()[tag].clone())
}

struct Counter;
impl Service for Counter {
    const NAME: &'static str = "counter";
}

struct Other;
impl Service for Other {
    const NAME: &'static str = "other";
}

struct Probe {
    tag: String,
    fail: bool,
    provide: bool,
    provide_other: bool,
    disable: bool,
    slow_dispose: bool,
}

struct NeverDone;
impl Effect for NeverDone {
    fn dispose(&mut self, _cx: &mut Cx<'_>) -> Result<Step, PluginError> {
        Ok(Step::Pending)
    }

    fn poll(&mut self, _cx: &mut Cx<'_>) -> Result<Step, PluginError> {
        Ok(Step::Pending)
    }
}

impl Probe {
    fn parse(value: &Value) -> Result<Probe, ConfigError> {
        let mut f = Fields::new(value)?;
        let probe = Probe {
            tag: f.str("tag")?.to_string(),
            fail: f.opt_bool("fail")?.unwrap_or(false),
            provide: f.opt_bool("provide")?.unwrap_or(false),
            provide_other: f.opt_bool("provide_other")?.unwrap_or(false),
            disable: f.opt_bool("disable")?.unwrap_or(false),
            slow_dispose: f.opt_bool("slow_dispose")?.unwrap_or(false),
        };
        f.opt_int("revision")?;
        f.finish()?;
        Ok(probe)
    }
}

fn build_probe(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    Ok(Box::new(Probe::parse(value)?))
}

impl Plugin for Probe {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        APPLIES.with(|a| *a.borrow_mut().entry(self.tag.clone()).or_default() += 1);
        BUDGETS.with(|b| b.borrow_mut().insert(self.tag.clone(), cx.retry_budget()));
        if self.provide {
            cx.provide(Counter)?;
        }
        if self.provide_other {
            cx.provide(Other)?;
        }
        if self.slow_dispose {
            cx.effect("slow", NeverDone)?;
        }
        if self.disable {
            return Ok(Applied::Disabled("不啟用".into()));
        }
        if HANGING.with(|h| h.borrow().contains(&self.tag)) {
            return Ok(Applied::Pending);
        }
        if self.fail {
            return Err("壞了".into());
        }
        Ok(Applied::Done)
    }

    fn poll(&mut self, _cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        Ok(Applied::Pending)
    }
}

static PLAIN: Spec = Spec::fixed("plain", &[], false, build_probe);
static OTHER: Spec = Spec::fixed("other", &[], false, build_probe);
static SOURCE: Spec = Spec::fixed("source", &[], false, build_probe);
static COUNTER: [Inject; 1] = [Inject::new("counter")];
static READER: Spec = Spec::fixed("reader", &COUNTER, false, build_probe);
static EITHER: [Inject; 2] = [
    Inject::new("counter").optional(),
    Inject::new("other").optional(),
];
static CHOOSY: Spec = Spec::fixed("choosy", &EITHER, false, build_probe);
static GIVES_COUNTER: Spec = Spec::fixed("source", &[], false, build_counter_source);
static GIVES_OTHER: Spec = Spec::fixed("source", &[], false, build_other_source);

fn build_counter_source(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut probe = Probe::parse(value)?;
    probe.provide = true;
    Ok(Box::new(probe))
}

fn build_other_source(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut probe = Probe::parse(value)?;
    probe.provide_other = true;
    Ok(Box::new(probe))
}

fn row(spec: &'static Spec, config: &str) -> Row {
    Row::Plugin {
        spec: Arc::new(spec.clone()),
        config: json::parse(config.as_bytes()).unwrap(),
        disabled: false,
    }
}

const MINUTE: Duration = Duration::from_secs(60);

struct World {
    kernel: Kernel,
    now: Instant,
}

impl World {
    fn new(rows: &[Row]) -> World {
        let now = Instant::now();
        let mut booting = Booting::new(Limits::default(), now);
        booting.set_log(|_| {});
        let root = booting.root();
        booting.load(root, rows).unwrap();
        let mut world = World {
            kernel: booting.start(),
            now,
        };
        world.run();
        world
    }

    fn run(&mut self) {
        for _ in 0..8 {
            self.now += Duration::from_millis(10);
            self.kernel.run(self.now);
        }
    }

    fn commit(&mut self, rows: &[Row]) -> Vec<KernelEvent> {
        self.kernel.drain_events();
        self.kernel.commit(&Tree::new(rows.to_vec())).unwrap();
        self.run();
        self.kernel.drain_events()
    }

    fn revoke(&mut self, ids: &[FiberId]) -> Vec<KernelEvent> {
        self.kernel.drain_events();
        self.kernel.revoke(ids);
        self.run();
        self.kernel.drain_events()
    }

    fn id(&self, name: &str) -> FiberId {
        self.kernel
            .report()
            .into_iter()
            .find(|f| f.name == name)
            .unwrap()
            .id
    }

    fn state(&self, name: &str) -> State {
        self.kernel.state(self.id(name)).unwrap()
    }
}

fn exhausted(events: &[KernelEvent]) -> Vec<&str> {
    events
        .iter()
        .filter_map(|e| match e {
            KernelEvent::RetryExhausted { name, .. } => Some(name.as_str()),
            _ => None,
        })
        .collect()
}

fn fingerprints_and_counts(events: &[KernelEvent]) -> Vec<(u64, u32)> {
    events
        .iter()
        .filter_map(|e| match e {
            KernelEvent::FailureRecorded {
                fingerprint, count, ..
            } => Some((*fingerprint, *count)),
            _ => None,
        })
        .collect()
}

#[test]
fn the_default_numbers_back_off_then_refuse() {
    let budget = RetryBudget::default();
    let start = Instant::now();
    let waits: Vec<Option<u64>> = (0..6)
        .map(|_| budget.request(start, Duration::ZERO).map(|d| d.as_secs()))
        .collect();
    assert_eq!(waits, [Some(1), Some(2), Some(4), Some(8), Some(16), None]);
    assert_eq!(
        budget.request(start + 5 * MINUTE - Duration::from_secs(1), Duration::ZERO),
        None
    );
    let later = start + 5 * MINUTE;
    assert_eq!(
        budget.request(later, Duration::ZERO),
        Some(Duration::from_secs(30))
    );
    assert_eq!(
        budget.request(later, Duration::ZERO),
        Some(Duration::from_secs(30))
    );
}

#[test]
fn a_run_that_stayed_up_a_minute_starts_the_wait_over() {
    let budget = RetryBudget::default();
    let now = Instant::now();
    budget.request(now, Duration::ZERO);
    budget.request(now, Duration::ZERO);
    assert_eq!(
        budget.request(now, Duration::from_secs(59)),
        Some(Duration::from_secs(4))
    );
    assert_eq!(budget.request(now, MINUTE), Some(Duration::from_secs(1)));
}

#[test]
fn a_row_that_keeps_failing_stops_once_the_budget_is_spent() {
    let rows = [row(&PLAIN, r#"{"tag":"keeps","fail":true}"#)];
    let mut world = World::new(&rows);
    for retry in 1..=5 {
        let events = world.commit(&rows);
        assert_eq!(exhausted(&events), Vec::<&str>::new(), "第 {retry} 次");
        assert_eq!(applies("keeps"), 1 + retry);
    }
    for _ in 0..3 {
        let events = world.commit(&rows);
        assert_eq!(exhausted(&events), ["plain"]);
        assert!(events
            .iter()
            .any(|e| matches!(e, KernelEvent::CommitFailed { error, .. } if error == "plain：重試預算用完")));
    }
    assert_eq!(applies("keeps"), 6, "用完之後沒有再 apply");
    assert_eq!(world.state("plain"), State::Failed);

    world.now += 5 * MINUTE;
    world.commit(&rows);
    assert_eq!(applies("keeps"), 7, "時間窗過了才重試");
}

#[test]
fn a_remounted_row_that_failed_before_is_refused_when_the_budget_is_gone() {
    let config = r#"{"tag":"remount","fail":true}"#;
    let mut world = World::new(&[row(&PLAIN, config)]);
    budget_left(&world);
    let first = world.id("plain");
    world.kernel.dispose(first).unwrap();
    world.run();
    world.kernel.drain_events();
    let root = world.kernel.root();
    let again = world
        .kernel
        .mount(root, &PLAIN, json::parse(config.as_bytes()).unwrap())
        .unwrap();
    world.run();
    assert_eq!(applies("remount"), 1);
    assert_eq!(world.kernel.state(again), Some(State::Failed));
    assert_eq!(exhausted(&world.kernel.drain_events()), ["plain"]);
}

#[test]
fn a_first_apply_and_a_changed_input_do_not_spend() {
    let mut world = World::new(&[row(&PLAIN, r#"{"tag":"free"}"#)]);
    budget_left(&world);
    let events = world.commit(&[row(&PLAIN, r#"{"tag":"free","fail":true}"#)]);
    assert_eq!(exhausted(&events), Vec::<&str>::new());
    assert_eq!(applies("free"), 2);
    world.commit(&[row(&PLAIN, r#"{"tag":"free","fail":true,"revision":2}"#)]);
    assert_eq!(applies("free"), 3);
    world.commit(&[row(&PLAIN, r#"{"tag":"free","revision":3}"#)]);
    assert_eq!(applies("free"), 4);
    assert_eq!(world.state("plain"), State::Active);
}

#[test]
fn going_back_to_an_input_that_failed_still_costs_a_retry() {
    let a = [row(&PLAIN, r#"{"tag":"flip","fail":true}"#)];
    let b = [row(&PLAIN, r#"{"tag":"flip","fail":true,"revision":2}"#)];
    let mut world = World::new(&a);
    world.commit(&b);
    budget_left(&world);
    assert_eq!(exhausted(&world.commit(&a)), ["plain"]);
    assert_eq!(exhausted(&world.commit(&b)), ["plain"]);
    assert_eq!(applies("flip"), 2);
}

#[test]
fn the_budget_is_one_for_the_whole_conversation() {
    let healthy = [
        row(&PLAIN, r#"{"tag":"one"}"#),
        row(&OTHER, r#"{"tag":"two"}"#),
    ];
    let mut world = World::new(&healthy);
    let one = budget_seen_by("one");
    for _ in 0..4 {
        assert!(one.request(world.now, Duration::ZERO).is_some());
    }
    let two = budget_seen_by("two");
    assert!(two.request(world.now, Duration::ZERO).is_some());
    assert_eq!(two.request(world.now, Duration::ZERO), None);

    let ids = [world.id("plain")];
    assert_eq!(
        exhausted(&world.revoke(&ids)),
        ["plain"],
        "內核的重載也沒得花"
    );
}

#[test]
fn one_row_using_up_the_budget_leaves_none_for_another() {
    let a = [row(&PLAIN, r#"{"tag":"greedy","fail":true}"#)];
    let mut world = World::new(&a);
    for _ in 0..5 {
        world.commit(&a);
    }
    let only_other = [row(&OTHER, r#"{"tag":"poor","fail":true}"#)];
    world.commit(&only_other);
    assert_eq!(applies("poor"), 1);
    let events = world.commit(&only_other);
    assert_eq!(exhausted(&events), ["other"]);
    assert_eq!(applies("poor"), 1);
}

#[test]
fn the_same_failure_is_counted_and_a_changed_input_is_a_new_one() {
    let a = [row(&PLAIN, r#"{"tag":"count","fail":true}"#)];
    let b = [row(&PLAIN, r#"{"tag":"count","fail":true,"revision":2}"#)];
    let mut world = World::new(&a);
    assert_eq!(
        fingerprints_and_counts(&world.kernel.drain_events()),
        [(1, 1)]
    );
    assert_eq!(fingerprints_and_counts(&world.commit(&a)), [(1, 2)]);
    assert_eq!(fingerprints_and_counts(&world.commit(&a)), [(1, 3)]);
    assert_eq!(fingerprints_and_counts(&world.commit(&b)), [(2, 1)]);
    assert_eq!(fingerprints_and_counts(&world.commit(&a)), [(1, 4)]);
}

#[test]
fn a_restarted_provider_does_not_change_the_fingerprint() {
    let rows = [
        row(&SOURCE, r#"{"tag":"src","provide":true}"#),
        row(&READER, r#"{"tag":"rd","fail":true}"#),
    ];
    let mut world = World::new(&rows);
    assert_eq!(
        fingerprints_and_counts(&world.kernel.drain_events()),
        [(1, 1)]
    );
    let source = [world.id("source")];
    world.revoke(&source);
    assert_eq!(applies("src"), 2, "提供者換了實體");
    assert_eq!(fingerprints_and_counts(&world.commit(&rows)), [(1, 2)]);
}

#[test]
fn one_leaf_restart_costs_one_retry_however_many_rows() {
    let rows = [
        row(&PLAIN, r#"{"tag":"left"}"#),
        row(&OTHER, r#"{"tag":"right"}"#),
    ];
    let mut world = World::new(&rows);
    for _ in 0..5 {
        let ids = [world.id("plain"), world.id("other")];
        assert_eq!(exhausted(&world.revoke(&ids)), Vec::<&str>::new());
    }
    assert_eq!((applies("left"), applies("right")), (6, 6));

    let ids = [world.id("plain"), world.id("other")];
    let events = world.revoke(&ids);
    assert_eq!(exhausted(&events), ["plain", "other"]);
    assert_eq!((applies("left"), applies("right")), (6, 6));
    assert_eq!(
        (world.state("plain"), world.state("other")),
        (State::Failed, State::Failed)
    );

    let events = world.commit(&rows);
    assert!(!exhausted(&events).is_empty());
    assert_eq!((applies("left"), applies("right")), (6, 6));
}

#[test]
fn a_revoke_with_nothing_to_reload_costs_nothing() {
    let mut world = World::new(&[row(&PLAIN, r#"{"tag":"idle","fail":true}"#)]);
    let ids = [world.id("plain")];
    for _ in 0..8 {
        assert_eq!(exhausted(&world.revoke(&ids)), Vec::<&str>::new());
        assert_eq!(exhausted(&world.revoke(&[])), Vec::<&str>::new());
    }
    assert!(world
        .kernel
        .retry_budget()
        .request(world.now, Duration::ZERO)
        .is_some());
}

#[test]
fn a_replaced_budget_is_the_one_the_kernel_spends() {
    let rows = [row(&PLAIN, r#"{"tag":"swap"}"#)];
    let mut world = World::new(&rows);
    world.kernel.set_retry_budget(RetryBudget::new(RetryLimits {
        per_window: 0,
        ..RetryLimits::default()
    }));
    let ids = [world.id("plain")];
    assert_eq!(exhausted(&world.revoke(&ids)), ["plain"]);
    assert_eq!(applies("swap"), 1);
}

#[test]
fn a_retry_that_was_cancelled_before_it_finished_costs_again() {
    let a = row(&PLAIN, r#"{"tag":"slow","fail":true}"#);
    let mut world = World::new(std::slice::from_ref(&a));
    hang("slow");
    world.commit(&[a.clone(), row(&OTHER, r#"{"tag":"sinks","fail":true}"#)]);
    assert_eq!(applies("slow"), 2);
    budget_left(&world);
    assert_eq!(exhausted(&world.commit(&[a])), ["plain"]);
    assert_eq!(applies("slow"), 2);
}

#[test]
fn a_leaf_restart_during_a_retry_costs_one_not_two() {
    let config = r#"{"tag":"flight","fail":true}"#;
    let mut world = World::new(&[row(&PLAIN, config)]);
    let first = world.id("plain");
    world.kernel.dispose(first).unwrap();
    world.run();
    hang("flight");
    let root = world.kernel.root();
    let again = world
        .kernel
        .mount(root, &PLAIN, json::parse(config.as_bytes()).unwrap())
        .unwrap();
    world.run();
    world.revoke(&[again]);
    assert_eq!(applies("flight"), 3);
    let left = budget_left(&world);
    assert_eq!(left, 3, "重試一次、葉子重起一次");
}

#[test]
fn a_row_stopped_by_a_leaf_restart_did_not_fail_an_apply() {
    let rows = [row(&PLAIN, r#"{"tag":"stopped"}"#)];
    let mut world = World::new(&rows);
    budget_left(&world);
    let ids = [world.id("plain")];
    let events = world.revoke(&ids);
    assert_eq!(exhausted(&events), ["plain"]);
    assert_eq!(fingerprints_and_counts(&events), []);
    assert_eq!(exhausted(&world.commit(&rows)), ["plain"]);
    assert_eq!(applies("stopped"), 1);
}

#[test]
fn a_success_clears_what_the_input_owed() {
    let rows = [row(&PLAIN, r#"{"tag":"heals"}"#)];
    let mut world = World::new(&rows);
    let ids = [world.id("plain")];
    budget_left(&world);
    world.revoke(&ids);
    world.now += 5 * MINUTE;
    world.commit(&rows);
    assert_eq!(world.state("plain"), State::Active);
    budget_left(&world);
    world.commit(&[]);
    assert_eq!(exhausted(&world.commit(&rows)), Vec::<&str>::new());
    assert_eq!(applies("heals"), 3);
}

fn build_failing(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut probe = Probe::parse(value)?;
    probe.fail = true;
    Ok(Box::new(probe))
}

static UPGRADED: Spec = Spec::fixed("plain", &[], true, build_failing);

#[test]
fn an_upgraded_declaration_does_not_share_the_old_ones_debt() {
    let config = r#"{"tag":"ver"}"#;
    let old = [row(&PLAIN, config)];
    let new = [row(&UPGRADED, config)];
    let mut world = World::new(&old);
    world.commit(&new);
    assert_eq!(applies("ver"), 2);
    let budget = world.kernel.retry_budget();
    for _ in 0..4 {
        assert!(budget.request(world.now, Duration::ZERO).is_some());
    }

    let ids = [world.id("plain")];
    assert_eq!(exhausted(&world.revoke(&ids)), Vec::<&str>::new());
    assert_eq!(
        world.state("plain"),
        State::Active,
        "舊版只付葉子重起那一次"
    );
    assert_eq!(applies("ver"), 3);

    assert_eq!(
        exhausted(&world.commit(&new)),
        ["plain"],
        "舊版成功不清新版的帳"
    );
    assert_eq!(applies("ver"), 3);
}

#[test]
fn a_rebuilt_spec_with_the_same_declaration_is_the_same_input() {
    let fresh = || {
        [Row::Plugin {
            spec: Arc::new(Spec {
                name: "plain".into(),
                inject: Vec::new().into(),
                required: false,
                events: Vec::new().into(),
                provides: Default::default(),
                build: Build::Dyn(Arc::new(build_failing)),
            }),
            config: json::parse(br#"{"tag":"rebuilt"}"#).unwrap(),
            disabled: false,
        }]
    };
    let mut world = World::new(&fresh());
    assert_eq!(fingerprints_and_counts(&world.commit(&fresh())), [(1, 2)]);
    budget_left(&world);
    assert_eq!(exhausted(&world.commit(&fresh())), ["plain"]);
    assert_eq!(applies("rebuilt"), 2);
}

#[test]
fn changing_only_provides_changes_the_fingerprint() {
    let fresh = |provides: Vec<Provision>| {
        [Row::Plugin {
            spec: Arc::new(Spec {
                name: "plain".into(),
                inject: Vec::new().into(),
                required: false,
                events: Vec::new().into(),
                provides: provides.into(),
                build: Build::Dyn(Arc::new(build_failing)),
            }),
            config: json::parse(br#"{"tag":"provides"}"#).unwrap(),
            disabled: false,
        }]
    };
    let greeter = Provision {
        name: "greeter",
        version: Version::parse("1.0.0").unwrap(),
    };
    let mut world = World::new(&fresh(Vec::new()));
    assert_eq!(
        fingerprints_and_counts(&world.commit(&fresh(vec![greeter]))),
        [(2, 1)]
    );
}

fn budget_left(world: &World) -> usize {
    let budget = world.kernel.retry_budget();
    std::iter::from_fn(|| budget.request(world.now, Duration::ZERO))
        .take(100)
        .count()
}

#[test]
fn a_row_waiting_for_a_dependency_is_not_a_reload() {
    let mut world = World::new(&[row(&READER, r#"{"tag":"waits"}"#)]);
    let ids = [world.id("reader")];
    world.revoke(&ids);
    assert_eq!(applies("waits"), 0);
    assert_eq!(budget_left(&world), 5);
}

#[test]
fn a_row_that_is_on_its_way_out_is_not_a_reload() {
    let mut world = World::new(&[row(&PLAIN, r#"{"tag":"leaving"}"#)]);
    let id = world.id("plain");
    world.kernel.dispose(id).unwrap();
    world.revoke(&[id]);
    assert_eq!(applies("leaving"), 1);
    assert_eq!(budget_left(&world), 5);
}

#[test]
fn a_failed_row_still_cleaning_up_is_not_a_reload() {
    let mut world = World::new(&[row(
        &PLAIN,
        r#"{"tag":"dirty","fail":true,"slow_dispose":true}"#,
    )]);
    assert_eq!(world.state("plain"), State::Unloading);
    let ids = [world.id("plain")];
    world.revoke(&ids);
    assert_eq!(budget_left(&world), 5);
}

#[test]
fn a_self_disabled_row_still_cleaning_up_is_not_a_reload() {
    let mut world = World::new(&[row(
        &PLAIN,
        r#"{"tag":"off","disable":true,"slow_dispose":true}"#,
    )]);
    assert_eq!(world.state("plain"), State::Unloading);
    let ids = [world.id("plain")];
    world.revoke(&ids);
    assert_eq!(budget_left(&world), 5);
}

#[test]
fn a_missing_optional_dependency_does_not_shift_the_others_name() {
    let gives_counter = row(&GIVES_COUNTER, r#"{"tag":"src"}"#);
    let gives_other = row(&GIVES_OTHER, r#"{"tag":"src"}"#);
    let choosy = row(&CHOOSY, r#"{"tag":"choosy","fail":true}"#);
    let mut world = World::new(std::slice::from_ref(&gives_other));
    let first = world.commit(&[gives_other, choosy.clone()]);
    assert_eq!(fingerprints_and_counts(&first), [(1, 1)]);
    world.commit(&[]);
    world.commit(std::slice::from_ref(&gives_counter));
    let second = world.commit(&[gives_counter, choosy]);
    assert_eq!(fingerprints_and_counts(&second), [(2, 1)]);
    assert_eq!(budget_left(&world), 5);
}

#[test]
fn a_sealed_row_is_not_a_reload() {
    let mut world = World::new(&[row(&PLAIN, r#"{"tag":"sealed"}"#)]);
    let ids = [world.id("plain")];
    world.kernel.seal(&Subject::root());
    assert_eq!(world.state("plain"), State::Active);
    world.revoke(&ids);
    assert_eq!(applies("sealed"), 1);
    assert_eq!(budget_left(&world), 5);
}

fn group(name: &'static str, owner: Option<Subject>, rows: &[Row]) -> Row {
    Row::Group {
        name,
        disabled: false,
        owner,
        rows: rows.to_vec(),
    }
}

#[test]
fn the_same_row_under_another_owner_is_another_row() {
    let owners = [
        Subject::parse("unit/alice").unwrap(),
        Subject::parse("unit/bob").unwrap(),
    ];
    let template = [row(&PLAIN, r#"{"tag":"owned","fail":true}"#)];
    let world = World::new(&Row::per_owner("per-user", &owners, &template));
    assert_eq!(applies("owned"), 2);
    assert_eq!(budget_left(&world), 5);
}

#[test]
fn the_same_row_under_another_group_is_another_row() {
    let inner = [row(&PLAIN, r#"{"tag":"nested","fail":true}"#)];
    let world = World::new(&[group("left", None, &inner), group("right", None, &inner)]);
    assert_eq!(applies("nested"), 2);
    assert_eq!(budget_left(&world), 5);
}
