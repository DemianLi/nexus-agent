//! 選配依賴（#3462）：缺了照常起、後來出現才接上、必填的缺了就等待。

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Instant;

use nexus_host::json::{self, Value};
use nexus_host::kernel::{
    Applied, Build, Cx, FiberId, Health, Inject, Kernel, Limits, Plugin, PluginError, Row, Service,
    Spec, State, Tree,
};

struct Counter(i64);
impl Service for Counter {
    const NAME: &'static str = "counter";
}

struct Other;
impl Service for Other {
    const NAME: &'static str = "other";
}

struct Provides;
impl Plugin for Provides {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        cx.provide(Counter(7))?;
        Ok(Applied::Done)
    }
}

type Seen = Rc<RefCell<Vec<(Option<i64>, Vec<String>)>>>;

struct Consumes(Seen);
impl Plugin for Consumes {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        let counter = cx.service::<Counter>().ok().map(|c| c.0);
        self.0.borrow_mut().push((counter, cx.unbound()));
        Ok(Applied::Done)
    }
}

thread_local! {
    static SEEN: Seen = Seen::default();
}

fn consumer(inject: Vec<Inject>) -> Spec {
    Spec {
        name: "consumer".into(),
        inject: inject.into(),
        required: false,
        events: Vec::new().into(),
        provides: Default::default(),
        build: Build::Fn(|_| Ok(Box::new(Consumes(SEEN.with(Rc::clone))))),
    }
}

static PROVIDER: Spec = Spec::fixed("provider", &[], false, |_| Ok(Box::new(Provides)));

fn seen() -> Vec<(Option<i64>, Vec<String>)> {
    SEEN.with(|s| s.borrow().clone())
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

fn kernel() -> (Kernel, Instant) {
    let t0 = Instant::now();
    let mut k = Kernel::new(Limits::default(), t0);
    k.set_log(|_| {});
    (k, t0)
}

fn health(k: &Kernel, id: FiberId) -> Health {
    k.report()
        .into_iter()
        .find(|f| f.id == id)
        .expect("fiber 在")
        .health
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|n| n.to_string()).collect()
}

#[test]
fn a_missing_optional_dependency_does_not_stop_the_row_and_a_later_provider_is_bound() {
    let (mut k, t0) = kernel();
    let spec = consumer(vec![Inject::new("counter").optional()]);
    let id = k.mount(k.root(), &spec, Value::Null).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(id), Some(State::Active));
    assert_eq!(seen(), vec![(None, names(&["counter"]))]);

    let provider = k.mount(k.root(), &PROVIDER, Value::Null).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(id), Some(State::Active));
    assert_eq!(seen().last(), Some(&(Some(7), Vec::new())), "重載接上");

    k.dispose(provider).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(id), Some(State::Active), "提供者走了照樣起著");
    assert_eq!(seen().last(), Some(&(None, names(&["counter"]))));
    assert_eq!(seen().len(), 3);
}

#[test]
fn a_missing_optional_before_a_bound_one_does_not_shift_the_names() {
    let (mut k, t0) = kernel();
    k.mount(k.root(), &PROVIDER, Value::Null).unwrap();
    let spec = consumer(vec![
        Inject::new("other").optional(),
        Inject::new("counter"),
    ]);
    let id = k.mount(k.root(), &spec, Value::Null).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(id), Some(State::Active));
    assert_eq!(seen(), vec![(Some(7), names(&["other"]))]);
    assert!(k.service::<Other>().is_err());
}

#[test]
fn a_missing_required_dependency_still_waits_and_only_it_is_reported() {
    let (mut k, t0) = kernel();
    let spec = consumer(vec![
        Inject::new("other").optional(),
        Inject::new("counter"),
    ]);
    let id = k.mount(k.root(), &spec, Value::Null).unwrap();
    settle(&mut k, t0);
    assert_eq!(
        health(&k, id),
        Health::Waiting {
            missing: names(&["counter"])
        }
    );
    assert!(seen().is_empty());
}

#[test]
fn an_optional_consumer_commits_without_its_provider_and_rebinds_when_one_is_committed() {
    let (mut k, t0) = kernel();
    let spec = std::sync::Arc::new(consumer(vec![Inject::new("counter").optional()]));
    let provider = std::sync::Arc::new(PROVIDER.clone());
    let row = |spec: &std::sync::Arc<Spec>| Row::Plugin {
        spec: std::sync::Arc::clone(spec),
        config: Value::Null,
        disabled: false,
    };
    for rows in [
        vec![row(&spec)],
        vec![row(&provider), row(&spec)],
        vec![row(&spec)],
    ] {
        k.commit(&Tree::new(rows)).unwrap();
        settle(&mut k, t0);
    }
    let read: Vec<Option<i64>> = seen().into_iter().map(|(counter, _)| counter).collect();
    assert_eq!(read, vec![None, Some(7), None]);
}

#[test]
fn a_manifest_carries_optional_and_refuses_a_non_boolean() {
    let manifest = |text: &str| json::parse(text.as_bytes()).expect("合法 JSON");
    let build = || Build::Fn(|_| Ok(Box::new(Provides) as Box<dyn Plugin>));
    let spec = Spec::from_manifest(
        &manifest(
            r#"{"name":"a","inject":[{"service":"counter","optional":true},{"service":"other","optional":false}]}"#,
        ),
        build(),
    )
    .unwrap();
    assert_eq!(
        spec.inject.as_ref(),
        &[Inject::new("counter").optional(), Inject::new("other")]
    );
    assert!(Spec::from_manifest(
        &manifest(r#"{"name":"a","inject":[{"service":"counter","optional":1}]}"#),
        build()
    )
    .is_err());
}
