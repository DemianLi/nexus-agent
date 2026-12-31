#[path = "common/kernel_support.rs"]
#[allow(dead_code)]
mod support;

use std::sync::Arc;
use std::time::Instant;

use nexus_host::json::{self, Value};
use nexus_host::kernel::{
    Applied, Build, ConfigError, Cx, Inject, Interval, Kernel, KernelError, KernelEvent, Limits,
    Plugin, PluginError, Range, Row, Service, ServiceKey, Spec, State, Tree, Version,
};

use support::{settle, Counter};
struct CounterV2;
impl Service for CounterV2 {
    const NAME: &'static str = "counter";
    const VERSION: &'static str = "2.0.0";
}

struct CounterOtherHash;
impl Service for CounterOtherHash {
    const NAME: &'static str = "counter";
    const SCHEMA_HASH: &'static str = "abc123";
}

struct CounterTwin;
impl Service for CounterTwin {
    const NAME: &'static str = "counter";
}

struct Provides;
impl Plugin for Provides {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        cx.provide(Counter(7))?;
        Ok(Applied::Done)
    }
}

fn build_provides(_: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    Ok(Box::new(Provides))
}

struct Reads<S: Service>(std::marker::PhantomData<S>);
impl<S: Service> Plugin for Reads<S> {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        cx.service::<S>()?;
        Ok(Applied::Done)
    }
}

fn build_reads_v2(_: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    Ok(Box::new(Reads::<CounterV2>(std::marker::PhantomData)))
}

fn build_reads_counter(_: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    Ok(Box::new(Reads::<Counter>(std::marker::PhantomData)))
}

static PROVIDER: Spec = Spec::fixed("provider", &[], false, build_provides);
static READS_V2: Spec = {
    const INJECT: &[Inject] = &[Inject::new("counter")];
    Spec::fixed("reads-v2", INJECT, false, build_reads_v2)
};
static READS_SAME: Spec = {
    const INJECT: &[Inject] = &[Inject::new("counter")];
    Spec::fixed("reads-same", INJECT, false, build_reads_counter)
};

fn kernel_with_provider() -> (Kernel, Instant) {
    let t0 = Instant::now();
    let mut k = Kernel::new(Limits::default(), t0);
    k.set_log(|_| {});
    k.mount(k.root(), &PROVIDER, Value::Null).unwrap();
    settle(&mut k, t0);
    (k, t0)
}

fn key(version: &str, hash: &str) -> ServiceKey {
    ServiceKey::new("counter", version, hash)
}

#[test]
fn same_name_same_key_is_readable() {
    let (mut k, t0) = kernel_with_provider();
    assert_eq!(k.service::<Counter>().unwrap().0, 7);
    let reader = k.mount(k.root(), &READS_SAME, Value::Null).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(reader), Some(State::Active));
}

#[test]
fn a_different_version_is_a_contract_mismatch_with_both_keys() {
    let (mut k, t0) = kernel_with_provider();
    assert_eq!(
        k.service::<CounterV2>().err(),
        Some(KernelError::ContractMismatch {
            service: "counter",
            provided: Box::new(key("0.0.0", "")),
            wanted: Box::new(key("2.0.0", "")),
        })
    );
    assert!(matches!(
        k.service_mut::<CounterV2>(),
        Err(KernelError::ContractMismatch { .. })
    ));
    let reader = k.mount(k.root(), &READS_V2, Value::Null).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.state(reader), Some(State::Failed));
    let expected = KernelError::ContractMismatch {
        service: "counter",
        provided: Box::new(key("0.0.0", "")),
        wanted: Box::new(key("2.0.0", "")),
    }
    .to_string();
    assert!(
        expected.contains("0.0.0") && expected.contains("2.0.0"),
        "訊息要附雙方版本：{expected}"
    );
    assert!(k.drain_events().iter().any(|e| matches!(
        e,
        KernelEvent::ApplyFailed { fiber, error, .. } if *fiber == reader && *error == expected
    )));
    assert_eq!(k.service::<Counter>().unwrap().0, 7, "提供者沒受影響");
}

#[test]
fn the_same_version_with_a_different_hash_is_refused() {
    let (k, _t0) = kernel_with_provider();
    assert_eq!(
        k.service::<CounterOtherHash>().err(),
        Some(KernelError::ContractMismatch {
            service: "counter",
            provided: Box::new(key("0.0.0", "")),
            wanted: Box::new(key("0.0.0", "abc123")),
        })
    );
}

#[test]
fn the_same_key_with_another_rust_type_is_still_a_type_mismatch() {
    let (k, _t0) = kernel_with_provider();
    assert_eq!(
        k.service::<CounterTwin>().err(),
        Some(KernelError::TypeMismatch { service: "counter" })
    );
}

fn manifest(text: &str) -> Value {
    json::parse(text.as_bytes()).expect("測試 manifest 要是合法 JSON")
}

#[test]
fn a_manifest_builds_a_spec_the_kernel_owns() {
    let (mut k, t0) = kernel_with_provider();
    let name = String::from("from-manifest");
    let text = format!(
        r#"{{"name":"{name}","required":true,"inject":[{{"service":"counter"}},{{"service":"other","range":"^1.2.0","intervals":[[[1,2,0],[2,0,0]]]}}]}}"#
    );
    let spec = Spec::from_manifest(&manifest(&text), Build::Fn(build_reads_counter)).unwrap();
    assert_eq!(spec.name, "from-manifest");
    assert!(spec.required);
    assert_eq!(
        spec.inject.as_ref(),
        &[
            Inject::new("counter"),
            Inject::with_range(
                "other",
                Range::new(
                    "^1.2.0",
                    &[Interval {
                        lo: Version {
                            major: 1,
                            minor: 2,
                            patch: 0,
                        },
                        hi: Some(Version {
                            major: 2,
                            minor: 0,
                            patch: 0,
                        }),
                    }],
                ),
            ),
        ]
    );
    let spec = Spec {
        inject: std::borrow::Cow::Owned(vec![Inject::owned("counter", None)]),
        ..spec
    };
    let id = k.mount(k.root(), &spec, Value::Null).unwrap();
    drop(spec);
    drop(name);
    settle(&mut k, t0);
    assert_eq!(k.state(id), Some(State::Active), "spec 丟掉之後 fiber 照常");
    assert_eq!(k.check_required(), Ok(()));
}

#[test]
fn a_manifest_spec_can_carry_a_closure_and_go_through_commit() {
    let t0 = Instant::now();
    let mut k = Kernel::new(Limits::default(), t0);
    k.set_log(|_| {});
    let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = Arc::clone(&seen);
    let build = Build::Dyn(Arc::new(move |_| {
        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(Box::new(Reads::<Counter>(std::marker::PhantomData)) as Box<dyn Plugin>)
    }));
    let spec = Spec::from_manifest(
        &manifest(r#"{"name":"dyn","inject":[{"service":"counter"}]}"#),
        build,
    )
    .unwrap();
    let rows = vec![
        Row::Plugin {
            spec: Arc::new(PROVIDER.clone()),
            config: Value::Null,
            disabled: false,
        },
        Row::Plugin {
            spec: Arc::new(spec),
            config: Value::Null,
            disabled: false,
        },
    ];
    k.commit(&Tree::new(rows)).unwrap();
    settle(&mut k, t0);
    assert!(seen.load(std::sync::atomic::Ordering::SeqCst) >= 1);
    assert!(k
        .report()
        .iter()
        .any(|r| r.name == "dyn" && r.state == State::Active));
}

#[test]
fn an_unknown_manifest_missing_a_field_is_refused() {
    let build = || Build::Fn(build_provides);
    for (text, why) in [
        (r#"{}"#, "缺 name"),
        (r#"{"name":""}"#, "name 是空字串"),
        (r#"{"name":3}"#, "name 不是字串"),
        (r#"{"name":"x","inject":[{}]}"#, "inject 缺 service"),
        (
            r#"{"name":"x","inject":[{"service":"counter","range":"1.x"}]}"#,
            "有 range 沒有 intervals",
        ),
        (
            r#"{"name":"x","inject":[{"service":"counter","range":"1.x","intervals":null}]}"#,
            "intervals 是 null 等於沒給",
        ),
        (
            r#"{"name":"x","inject":[{"service":"counter","intervals":[]}]}"#,
            "有 intervals 沒有 range",
        ),
        (r#"{"name":"x","inject":"counter"}"#, "inject 不是陣列"),
        (r#"{"name":"x","required":"yes"}"#, "required 不是布林"),
        (r#"{"name":"x","extra":1}"#, "不認得的欄位"),
        (r#"{"name":"x","__jsExpr":"1"}"#, "__jsExpr"),
    ] {
        assert!(
            Spec::from_manifest(&manifest(text), build()).is_err(),
            "{why} 應該被拒絕：{text}"
        );
    }
    assert!(Spec::from_manifest(&manifest(r#"{"name":"x"}"#), build()).is_ok());
}

#[test]
fn malformed_intervals_are_refused_and_not_read_as_any_version() {
    let parsed = |intervals: &str| {
        let text = format!(
            r#"{{"name":"x","inject":[{{"service":"counter","range":"原文","intervals":{intervals}}}]}}"#
        );
        Spec::from_manifest(&manifest(&text), Build::Fn(build_provides))
    };
    for bad in [
        r#""1.x""#,
        "{}",
        "[[1,0,0]]",
        "[[]]",
        "[[[1,0,0]]]",
        "[[[1,0,0],[2,0,0],[3,0,0]]]",
        "[[null,[2,0,0]]]",
        "[[[1,0],[2,0,0]]]",
        "[[[1,0,0,0],[2,0,0]]]",
        "[[[1,0,0],[2,0]]]",
        "[[[1,0,0],2]]",
        "[[[-1,0,0],null]]",
        "[[[1.5,0,0],null]]",
        r#"[[["1",0,0],null]]"#,
        "[[[2,0,0],[1,0,0]]]",
        "[[[1,0,0],[1,0,0]]]",
        "[[[1,0,0],[2,0,0]],7]",
    ] {
        assert!(parsed(bad).is_err(), "{bad}");
    }
    let accepts = |intervals: &str, version: &str| {
        let spec = parsed(intervals).unwrap();
        let range = spec.inject[0].range.as_ref().unwrap();
        assert_eq!(range.text, "原文");
        range.satisfies(Version::parse(version).unwrap())
    };
    assert!(accepts("[[[1,0,0],null]]", "9.0.0"));
    assert!(!accepts("[[[1,0,0],null]]", "0.9.9"));
    assert!(!accepts("[]", "0.0.0"), "空的區間清單什麼版本都不收");
}
