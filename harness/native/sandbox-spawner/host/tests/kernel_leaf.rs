mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use common::leaf_sim::run_mem;
use nexus_host::json::{self, Value};
use nexus_host::kernel::graph::replay;
use nexus_host::kernel::leaf::{
    Command, HandshakeError, LeafLink, LeafRow, Outcome, Report, Verb, Verdict,
};
use nexus_host::kernel::{
    Applied, Build, ConfigError, Cx, FiberId, Inject, Kernel, KernelEvent, Limits, Plugin,
    PluginError, Service, Spec, State,
};

struct Provided;
impl Service for Provided {
    const NAME: &'static str = "leaf-svc";
}

struct Consumer;
impl Plugin for Consumer {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        cx.service::<Provided>()?;
        Ok(Applied::Done)
    }
}

fn leaf_spec(link: &LeafLink, key: u32) -> Spec {
    let link = link.clone();
    Spec {
        name: format!("leaf-{key}").into(),
        inject: Vec::new().into(),
        required: false,
        events: Vec::new().into(),
        provides: Default::default(),
        build: Build::Dyn(Arc::new(move |_| {
            Ok(Box::new(
                LeafRow::new(&link, key).providing(|cx| cx.provide(Provided).map_err(Into::into)),
            ))
        })),
    }
}

fn consumer_spec() -> Spec {
    Spec {
        name: "consumer".into(),
        inject: vec![Inject::owned("leaf-svc", None)].into(),
        required: false,
        events: Vec::new().into(),
        provides: Default::default(),
        build: Build::Dyn(Arc::new(|_| Ok(Box::new(Consumer)))),
    }
}

fn limits() -> Limits {
    Limits {
        apply: Duration::from_millis(100),
        dispose: Duration::from_millis(100),
        ..Limits::default()
    }
}

struct Rig {
    kernel: Kernel,
    link: LeafLink,
    now: Instant,
}

impl Rig {
    fn new() -> Rig {
        let now = Instant::now();
        let mut kernel = Kernel::new(limits(), now);
        kernel.set_log(|_| {});
        let link = LeafLink::new();
        let hs = link.pending_handshake().unwrap();
        link.handshake(hs.era, &hs.credential).unwrap();
        Rig { kernel, link, now }
    }

    fn mount_leaf(&mut self, key: u32) -> FiberId {
        let root = self.kernel.root();
        let spec = leaf_spec(&self.link, key);
        self.kernel.mount(root, &spec, Value::Null).unwrap()
    }

    fn run(&mut self, after: Duration) {
        self.now += after;
        self.kernel.run(self.now);
    }

    fn report(&self, cmd: Command, outcome: Outcome) -> Verdict {
        self.link.accept(Report {
            row: cmd.row,
            era: cmd.era,
            seq: cmd.seq,
            outcome,
        })
    }

    fn only_command(&self) -> Command {
        let mut cmds = self.link.take_commands();
        assert_eq!(cmds.len(), 1, "{cmds:?}");
        cmds.remove(0)
    }
}

#[test]
fn a_stale_report_changes_nothing() {
    let mut rig = Rig::new();
    let fiber = rig.mount_leaf(1);
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    assert_eq!(
        (apply.verb, apply.row, apply.era, apply.seq),
        (Verb::Apply, 1, 1, 1)
    );
    assert_eq!(rig.kernel.state(fiber), Some(State::Loading));
    rig.kernel.drain_events();
    let log_before = rig.kernel.graph_log().len();

    for (era, seq) in [(0, 1), (2, 1), (1, 2), (1, 0)] {
        let verdict = rig.link.accept(Report {
            row: 1,
            era,
            seq,
            outcome: Outcome::Applied,
        });
        assert_eq!(verdict, Verdict::Stale, "era {era} seq {seq}");
    }
    assert_eq!(
        rig.link.accept(Report {
            row: 9,
            era: 1,
            seq: 1,
            outcome: Outcome::Applied
        }),
        Verdict::Stale,
        "沒有這一列"
    );
    assert_eq!(
        rig.report(apply, Outcome::Disposed),
        Verdict::Stale,
        "種類跟期望不符"
    );
    assert_eq!(rig.link.stale_dropped(), 6);
    rig.run(Duration::ZERO);
    assert_eq!(rig.kernel.state(fiber), Some(State::Loading));
    assert_eq!(rig.link.active_era(1), None);
    assert_eq!(rig.kernel.graph_log().len(), log_before);
    assert_eq!(rig.kernel.drain_events(), []);

    assert_eq!(rig.report(apply, Outcome::Applied), Verdict::Taken);
    rig.run(Duration::ZERO);
    assert_eq!(rig.kernel.state(fiber), Some(State::Active));
    assert_eq!(
        rig.report(apply, Outcome::Applied),
        Verdict::Stale,
        "同一則再送一次"
    );
    rig.run(Duration::ZERO);
    assert_eq!(rig.kernel.state(fiber), Some(State::Active));
    assert_eq!(rig.link.stale_dropped(), 7);
}

#[test]
fn the_credential_is_good_for_one_handshake_of_its_own_era() {
    let link = LeafLink::new();
    assert!(!link.alive());
    let hs = link.pending_handshake().unwrap();
    assert_eq!(hs.era, 1);
    assert_eq!(
        link.handshake(2, &hs.credential),
        Err(HandshakeError::WrongEra)
    );
    assert_eq!(
        link.handshake(1, "猜的"),
        Err(HandshakeError::BadCredential)
    );
    assert!(!link.alive());
    assert_eq!(link.handshake(1, &hs.credential), Ok(()));
    assert!(link.alive());
    assert_eq!(
        link.handshake(1, &hs.credential),
        Err(HandshakeError::BadCredential),
        "用過一次就作廢"
    );
    assert_eq!(link.pending_handshake(), None);

    let mut kernel = Kernel::new(limits(), Instant::now());
    let next = link.revoke(&mut kernel, &[]);
    assert_eq!(next.era, 2);
    assert_ne!(next.credential, hs.credential);
    assert!(!link.alive());
    assert_eq!(
        link.handshake(1, &hs.credential),
        Err(HandshakeError::WrongEra)
    );
    assert_eq!(
        link.handshake(2, &hs.credential),
        Err(HandshakeError::BadCredential),
        "舊世代的憑證不能開新世代"
    );
    assert_eq!(link.handshake(2, &next.credential), Ok(()));
}

#[test]
fn commands_wait_for_the_handshake() {
    let now = Instant::now();
    let mut kernel = Kernel::new(limits(), now);
    kernel.set_log(|_| {});
    let link = LeafLink::new();
    let root = kernel.root();
    kernel
        .mount(root, &leaf_spec(&link, 1), Value::Null)
        .unwrap();
    kernel.run(now);
    assert_eq!(link.queued(), 1);
    assert_eq!(link.take_commands(), []);
    let hs = link.pending_handshake().unwrap();
    link.handshake(hs.era, &hs.credential).unwrap();
    assert_eq!(link.take_commands().len(), 1);
}

#[test]
fn revoking_the_era_takes_down_what_the_old_leaf_owned_and_keeps_the_wires() {
    let mut rig = Rig::new();
    let provider = rig.mount_leaf(1);
    let root = rig.kernel.root();
    let consumer = rig
        .kernel
        .mount(root, &consumer_spec(), Value::Null)
        .unwrap();
    rig.kernel.wire(consumer, "leaf-svc", provider).unwrap();
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    rig.report(apply, Outcome::Applied);
    rig.run(Duration::ZERO);
    assert_eq!(rig.kernel.state(provider), Some(State::Active));
    assert_eq!(rig.kernel.state(consumer), Some(State::Active));
    let old_uid = rig.kernel.bindings()[0].uid;
    assert_eq!(rig.link.active_era(1), Some(1));

    let hs = rig.link.revoke(&mut rig.kernel, &[provider]);
    assert_eq!(hs.era, 2);
    assert_eq!(rig.link.active_era(1), None, "撤除之後協定那一側沒有舊世代");
    assert!(
        rig.kernel.bindings().iter().all(|b| b.uid != old_uid),
        "沒有綁定指向舊世代提供的實體：{:?}",
        rig.kernel.bindings()
    );
    assert_eq!(
        rig.kernel.state(consumer),
        Some(State::Pending),
        "反向邊上的消費者回到等提供者"
    );
    assert_eq!(rig.kernel.state(provider), Some(State::Loading));
    assert_eq!(
        rig.kernel.wires(),
        [(consumer, "leaf-svc".to_string(), provider)],
        "明確接線留著，指的還是同一個 fiber"
    );
    assert_eq!(rig.link.take_commands(), [], "新葉子握手之前沒有指令");
    assert_eq!(replay(rig.kernel.graph_log()), rig.kernel.graph());

    rig.link.handshake(hs.era, &hs.credential).unwrap();
    let again = rig.only_command();
    assert_eq!((again.verb, again.era), (Verb::Apply, 2));
    assert_eq!(
        rig.report(apply, Outcome::Applied),
        Verdict::Stale,
        "舊世代的回報晚到"
    );
    rig.run(Duration::ZERO);
    assert_eq!(rig.kernel.state(provider), Some(State::Loading));
    assert_eq!(rig.report(again, Outcome::Applied), Verdict::Taken);
    rig.run(Duration::ZERO);
    assert_eq!(rig.kernel.state(provider), Some(State::Active));
    assert_eq!(rig.kernel.state(consumer), Some(State::Active));
    assert_ne!(rig.kernel.bindings()[0].uid, old_uid);
    assert_eq!(replay(rig.kernel.graph_log()), rig.kernel.graph());
}

/// 一個提供者列加一個消費者，兩邊都 ACTIVE。
fn active_provider_and_consumer(rig: &mut Rig) -> FiberId {
    let provider = rig.mount_leaf(1);
    let root = rig.kernel.root();
    let consumer = rig
        .kernel
        .mount(root, &consumer_spec(), Value::Null)
        .unwrap();
    rig.kernel.wire(consumer, "leaf-svc", provider).unwrap();
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    rig.report(apply, Outcome::Applied);
    rig.run(Duration::ZERO);
    assert_eq!(rig.kernel.state(consumer), Some(State::Active));
    provider
}

#[test]
fn nothing_points_at_the_old_era_after_a_revoke() {
    let mut rig = Rig::new();
    let provider = active_provider_and_consumer(&mut rig);
    rig.link.revoke(&mut rig.kernel, &[provider]);
    assert_eq!(
        rig.link.stale_pointers(&rig.kernel, &[provider]),
        Vec::<String>::new()
    );
}

#[cfg(feature = "test-hooks")]
#[test]
fn a_revoke_that_is_not_atomic_is_reported_as_stale_pointers() {
    let mut rig = Rig::new();
    let provider = active_provider_and_consumer(&mut rig);
    // 第二列的 apply 指令排著沒取走。
    let waiting = rig.mount_leaf(2);
    rig.run(Duration::ZERO);
    rig.link.set_mutation(nexus_host::kernel::leaf::Mutation {
        drop_stale: true,
        atomic_revoke: false,
    });
    rig.link.revoke(&mut rig.kernel, &[provider, waiting]);
    assert_eq!(
        rig.link.stale_pointers(&rig.kernel, &[provider, waiting]),
        [
            "列 leaf-1 仍是 Active",
            "consumer 的 leaf-svc 還綁著 leaf-1",
            "協定鍵 1 停在世代 1",
            "協定鍵 2 排著世代 1 的指令",
        ]
    );
}

#[test]
fn an_apply_that_times_out_asks_for_the_leaf_to_be_killed() {
    let mut rig = Rig::new();
    let fiber = rig.mount_leaf(1);
    rig.run(Duration::ZERO);
    rig.only_command();
    rig.run(Duration::from_millis(50));
    assert_eq!(rig.link.take_kill(), None, "還沒到時限");
    rig.run(Duration::from_millis(100));
    let kill = rig.link.take_kill().expect("到了時限要殺葉子");
    assert_eq!(kill.era, 1);
    assert_eq!(rig.link.take_kill(), None, "請求只交一次");
    let events = rig.kernel.drain_events();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, KernelEvent::ApplyFailed { fiber: f, .. } if *f == fiber)),
        "{events:?}"
    );
}

#[test]
fn a_superseded_apply_is_waited_for_and_never_kills() {
    let mut rig = Rig::new();
    let fiber = rig.mount_leaf(1);
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    rig.kernel.dispose(fiber).unwrap();
    rig.run(Duration::from_millis(10));
    assert_eq!(
        rig.link.take_commands(),
        [],
        "apply 還沒回報之前不發 dispose"
    );
    assert_eq!(rig.kernel.state(fiber), Some(State::Unloading));
    rig.report(apply, Outcome::Applied);
    rig.run(Duration::ZERO);
    let dispose = rig.only_command();
    assert_eq!(dispose.verb, Verb::Dispose);
    assert!(dispose.seq > apply.seq);
    rig.report(dispose, Outcome::Disposed);
    rig.run(Duration::ZERO);
    assert_eq!(rig.kernel.state(fiber), None);
    assert_eq!(rig.link.take_kill(), None);
    assert_eq!(rig.link.active_era(1), None);
}

#[test]
fn a_dispose_that_never_comes_back_asks_for_the_leaf_to_be_killed() {
    let mut rig = Rig::new();
    let fiber = rig.mount_leaf(1);
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    rig.report(apply, Outcome::Applied);
    rig.run(Duration::ZERO);
    rig.kernel.dispose(fiber).unwrap();
    rig.run(Duration::ZERO);
    assert_eq!(rig.only_command().verb, Verb::Dispose);
    assert_eq!(rig.link.take_kill(), None);
    rig.run(Duration::from_millis(150));
    assert!(rig.link.take_kill().is_some());
}

#[test]
fn a_failed_report_fails_the_fiber_with_the_leafs_message() {
    let mut rig = Rig::new();
    let fiber = rig.mount_leaf(1);
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    assert_eq!(
        rig.report(apply, Outcome::Failed("葉子說不行".to_string())),
        Verdict::Taken
    );
    rig.run(Duration::ZERO);
    assert_eq!(rig.kernel.state(fiber), Some(State::Failed));
    let events = rig.kernel.drain_events();
    assert!(
        events.iter().any(|e| matches!(
            e,
            KernelEvent::ApplyFailed { error, .. } if error == "葉子說不行"
        )),
        "{events:?}"
    );
    assert_eq!(rig.link.take_commands(), [], "失敗的列沒有東西要收");
    assert_eq!(rig.link.take_kill(), None);
}

#[test]
fn the_kernel_orders_dependencies_and_the_run_converges() {
    let s = run_mem(300, 300, true, |_| {});
    assert_eq!(s.first_violation, None);
    assert_eq!(s.seeds_with_violation, 0);
    assert_eq!(s.seeds_not_converged, 0);
    assert!(s.restarts > 1000, "故障要真的注入過：{}", s.restarts);
    assert!(
        s.stale_dropped > 500,
        "過時的回報要真的來過：{}",
        s.stale_dropped
    );
    assert!(s.kills_by_deadline > 0, "逾時殺葉子的路要走過");
}

#[cfg(feature = "test-hooks")]
mod mutations {
    use super::*;
    use nexus_host::kernel::leaf::Mutation;

    const SEEDS: u64 = 300;
    const STEPS: u64 = 300;

    #[test]
    fn not_dropping_stale_reports_breaks_i1() {
        let s = run_mem(SEEDS, STEPS, true, |link| {
            link.set_mutation(Mutation {
                drop_stale: false,
                atomic_revoke: true,
            });
        });
        assert!(s.seeds_with_violation > 0, "{s:?}");
        assert!(s
            .first_violation
            .as_deref()
            .is_some_and(|v| v.contains("I1")));
    }

    #[test]
    fn a_revoke_that_is_not_atomic_breaks_i1() {
        let s = run_mem(SEEDS, STEPS, true, |link| {
            link.set_mutation(Mutation {
                drop_stale: true,
                atomic_revoke: false,
            });
        });
        assert!(s.seeds_with_violation > 0, "{s:?}");
        assert!(s
            .first_violation
            .as_deref()
            .is_some_and(|v| v.contains("I1")));
    }

    #[test]
    fn ordering_by_the_leafs_reports_instead_of_the_kernel_breaks_i3_or_i4() {
        let s = run_mem(SEEDS, STEPS, false, |_| {});
        assert!(s.seeds_with_violation > 0, "{s:?}");
        assert!(s
            .first_violation
            .as_deref()
            .is_some_and(|v| v.contains("I3") || v.contains("I4")));
    }
}

fn manifest_row(rig: &mut Rig, manifest: &str, key: u32) -> FiberId {
    let link = rig.link.clone();
    let manifest = json::parse(manifest.as_bytes()).unwrap();
    let probe =
        Spec::from_manifest(&manifest, Build::Fn(|_| Err(ConfigError(String::new())))).unwrap();
    let provides = probe.provides.clone();
    let spec = Spec::from_manifest(
        &manifest,
        Build::Dyn(Arc::new(move |_| {
            let provides = provides.clone();
            Ok(Box::new(LeafRow::new(&link, key).providing(move |cx| {
                for provision in provides.iter() {
                    cx.provide_leaf(provision, key)?;
                }
                Ok(())
            })))
        })),
    )
    .unwrap();
    let root = rig.kernel.root();
    rig.kernel.mount(root, &spec, Value::Null).unwrap()
}

#[test]
fn a_declared_service_is_provided_on_applied_and_the_consumer_is_told_which_row() {
    let mut rig = Rig::new();
    let consumer = manifest_row(
        &mut rig,
        r#"{"name":"c","inject":[{"service":"declared","range":"^1.0.0"}]}"#,
        2,
    );
    let provider = manifest_row(
        &mut rig,
        r#"{"name":"p","provides":[{"name":"declared","version":"1.2.0"}]}"#,
        1,
    );
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    assert_eq!(
        apply.row, 1,
        "葉子還沒回 applied，服務不能用，消費者不發 apply"
    );
    assert_eq!(rig.report(apply, Outcome::Applied), Verdict::Taken);
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    assert_eq!(apply.row, 2);
    assert_eq!(rig.link.bound(2), vec![("declared".to_string(), 1)]);
    assert_eq!(rig.kernel.state(provider), Some(State::Active));
    assert_eq!(rig.kernel.state(consumer), Some(State::Loading));
}

#[test]
fn a_second_row_providing_the_same_name_fails_with_already_provided() {
    let mut rig = Rig::new();
    let declared = r#"[{"name":"declared","version":"1.0.0"}]"#;
    let first = manifest_row(
        &mut rig,
        &format!(r#"{{"name":"a","provides":{declared}}}"#),
        1,
    );
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    rig.report(apply, Outcome::Applied);
    rig.run(Duration::ZERO);
    let second = manifest_row(
        &mut rig,
        &format!(r#"{{"name":"b","provides":{declared}}}"#),
        2,
    );
    rig.run(Duration::ZERO);
    let apply = rig.only_command();
    rig.kernel.drain_events();
    rig.report(apply, Outcome::Applied);
    rig.run(Duration::ZERO);
    assert!(rig.kernel.drain_events().iter().any(|event| matches!(
        event,
        KernelEvent::ApplyFailed { fiber, error, .. }
            if *fiber == second && error.contains("服務 declared 已經由 a 提供")
    )));
    assert_eq!(rig.kernel.state(first), Some(State::Active));
}

#[test]
fn a_manifest_provides_declaration_is_parsed_strictly() {
    for (provides, says) in [
        (r#"{}"#, "provides 必須是陣列"),
        (r#"[1]"#, "provides[0]"),
        (r#"[{"version":"1.0.0"}]"#, "provides[0]"),
        (r#"[{"name":"x"}]"#, "provides[0]"),
        (r#"[{"name":"","version":"1.0.0"}]"#, "不能是空字串"),
        (r#"[{"name":"x","version":"1.0"}]"#, "provides[0]"),
        (
            r#"[{"name":"x","version":"1.0.0","extra":1}]"#,
            "provides[0]",
        ),
        (
            r#"[{"name":"x","version":"1.0.0"},{"name":"x","version":"2.0.0"}]"#,
            "兩次",
        ),
    ] {
        let manifest =
            json::parse(format!(r#"{{"name":"p","provides":{provides}}}"#).as_bytes()).unwrap();
        let Err(error) =
            Spec::from_manifest(&manifest, Build::Fn(|_| Err(ConfigError(String::new()))))
        else {
            panic!("{provides} 要被拒絕");
        };
        assert!(error.to_string().contains(says), "{provides} → {error}");
    }
}
