//! 能力授權、委派只縮小、封住與撤銷主體前綴（#3407）：一條測試釘一條語意。

#[path = "common/leaf_sim.rs"]
#[allow(dead_code)]
mod leaf_sim;

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Instant;

use leaf_sim::Rng;
use nexus_host::json::{self, Value};
use nexus_host::kernel::config::Fields;
use nexus_host::kernel::{
    Applied, Booting, Build, ConfigError, Consumer, Cx, Denial, Event, FiberId, Health, Kernel,
    KernelError, KernelEvent, Limits, Plugin, PluginError, Policy, Row, Rule, Scope, Service, Spec,
    State, Subject, Tree,
};

thread_local! {
    static RESULTS: RefCell<Vec<Result<(), KernelError>>> = const { RefCell::new(Vec::new()) };
}

struct Store;
impl Service for Store {
    const NAME: &'static str = "store";
}

/// 叫名叫 `from` 的插件做一件只有 `Cx` 做得到的事。
enum Act {
    Delegate { to: FiberId, scope: Scope },
    Read,
}

struct Cmd {
    from: String,
    act: Act,
}
impl Event for Cmd {
    const NAME: &'static str = "cmd";
}

/// `provide`：提供 `store`；`share`：共享給這個前綴；`spawn`：依序往下一層掛一個子插件（一條鏈）；`wants`：子插件宣告 inject；
/// `kids_provide`：子插件提供 `store`；`group_owner`：另掛一個這個擁有者的空 group `other`。
struct Actor {
    tag: String,
    provide: bool,
    share: Option<Subject>,
    spawn: Vec<String>,
    wants: bool,
    kids_provide: bool,
    group_owner: Option<Subject>,
    stuck: bool,
}

fn build_actor(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut f = Fields::new(value)?;
    let tag = f.str("tag")?.to_string();
    let provide = f.opt_bool("provide")?.unwrap_or(false);
    let share = f.opt_str("share")?.map(Subject::parse).transpose()?;
    let spawn = f
        .opt_str("spawn")?
        .map_or_else(Vec::new, |s| s.split(',').map(str::to_string).collect());
    let wants = f.opt_bool("wants")?.unwrap_or(false);
    let kids_provide = f.opt_bool("kids_provide")?.unwrap_or(false);
    let group_owner = f.opt_str("group_owner")?.map(Subject::parse).transpose()?;
    let stuck = f.opt_bool("stuck")?.unwrap_or(false);
    f.finish()?;
    Ok(Box::new(Actor {
        tag,
        provide,
        share,
        spawn,
        wants,
        kids_provide,
        group_owner,
        stuck,
    }))
}

fn spec(name: &str, inject: bool) -> Spec {
    let inject = if inject {
        r#","inject":[{"service":"store"}]"#
    } else {
        ""
    };
    let manifest = cfg(&format!(r#"{{"name":"{name}"{inject}}}"#));
    Spec::from_manifest(&manifest, Build::Fn(build_actor)).unwrap()
}

impl Plugin for Actor {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        if self.provide {
            match &self.share {
                Some(prefix) => cx.provide_shared(Store, prefix)?,
                None => cx.provide(Store)?,
            }
        }
        if let Some((first, rest)) = self.spawn.split_first() {
            let mut config = format!(r#"{{"tag":"{first}""#);
            if !rest.is_empty() {
                config += &format!(r#","spawn":"{}""#, rest.join(","));
            }
            if self.wants {
                config += r#","wants":true"#;
            }
            if self.kids_provide {
                config += r#","provide":true"#;
            }
            config += "}";
            cx.plugin(&spec(first, self.wants), cfg(&config))?;
        }
        if let Some(owner) = &self.group_owner {
            cx.load(&[Row::Group {
                name: "other",
                disabled: false,
                owner: Some(owner.clone()),
                rows: Vec::new(),
            }])?;
        }
        let tag = self.tag.clone();
        cx.on(move |cx, cmd: &Cmd| {
            if cmd.from == tag {
                let result = match &cmd.act {
                    Act::Delegate { to, scope } => cx.delegate(*to, "store", scope.clone()),
                    Act::Read => cx.service::<Store>().map(|_| ()),
                };
                RESULTS.with(|r| r.borrow_mut().push(result));
            }
            Ok(())
        })?;
        Ok(if self.stuck {
            Applied::Pending
        } else {
            Applied::Done
        })
    }

    fn poll(&mut self, _cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        Ok(Applied::Pending)
    }
}

fn cfg(text: &str) -> Value {
    json::parse(text.as_bytes()).expect("測試設定要是合法 JSON")
}

fn plug(tag: &str, inject: bool, extra: &str) -> Row {
    let comma = if extra.is_empty() { "" } else { "," };
    Row::Plugin {
        spec: Arc::new(spec(tag, inject)),
        config: cfg(&format!(r#"{{"tag":"{tag}"{comma}{extra}}}"#)),
        disabled: false,
    }
}

fn provider(tag: &str) -> Row {
    plug(tag, false, r#""provide":true"#)
}

/// 名字是主體路徑最後一段的 group。
fn owned(owner: &'static str, rows: Vec<Row>) -> Row {
    Row::Group {
        name: owner.rsplit('/').next().unwrap(),
        disabled: false,
        owner: Some(subject(owner)),
        rows,
    }
}

fn subject(path: &str) -> Subject {
    Subject::parse(path).unwrap()
}

fn rule(name: &str, scope: Scope) -> Rule {
    Rule {
        consumer: Consumer::Plugin {
            name: name.to_string(),
            subject: Subject::root(),
        },
        service: "store".to_string(),
        provider: None,
        scope,
    }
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

fn boot(policy: Option<Vec<Rule>>, rows: &[Row]) -> (Kernel, Instant) {
    let t0 = Instant::now();
    let mut k = Booting::new(Limits::default(), t0);
    k.set_log(|_| {});
    if let Some(rules) = policy {
        k.set_policy(Policy { rules }).unwrap();
    }
    let root = k.root();
    k.load(root, rows).unwrap();
    let mut k = k.start();
    settle(&mut k, t0);
    (k, t0)
}

fn find(k: &Kernel, name: &str) -> FiberId {
    k.report()
        .into_iter()
        .find(|r| r.name == name)
        .unwrap_or_else(|| panic!("樹上沒有 {name}"))
        .id
}

fn health(k: &Kernel, name: &str) -> Health {
    k.report()
        .into_iter()
        .find(|r| r.name == name)
        .unwrap_or_else(|| panic!("樹上沒有 {name}"))
        .health
}

fn act(k: &mut Kernel, from: &str, act: Act) -> Result<(), KernelError> {
    k.emit(&Cmd {
        from: from.to_string(),
        act,
    })
    .unwrap();
    RESULTS
        .with(|r| r.borrow_mut().pop())
        .unwrap_or_else(|| panic!("{from} 沒有 listener"))
}

fn delegate(k: &mut Kernel, from: &str, to: &str, scope: Scope) -> Result<(), KernelError> {
    let to = find(k, to);
    act(k, from, Act::Delegate { to, scope })
}

fn call(k: &mut Kernel, who: &str, method: &str) -> Result<Scope, KernelError> {
    let id = find(k, who);
    k.authorize(id, "store", method)
}

fn denied(reason: Denial) -> KernelError {
    KernelError::Denied {
        service: "store".to_string(),
        reason,
    }
}

#[test]
fn a_method_outside_the_table_is_denied_and_audited() {
    let (mut k, _) = boot(
        Some(vec![rule("c", Scope::all().methods(&["read"]))]),
        &[provider("p"), plug("c", true, "")],
    );
    assert!(call(&mut k, "c", "read").is_ok());
    k.drain_events();
    assert_eq!(
        call(&mut k, "c", "write"),
        Err(denied(Denial::Method("write".to_string())))
    );
    let events = k.drain_events();
    assert!(
        events.iter().any(|e| matches!(e,
            KernelEvent::AccessDenied { name, reason: Denial::Method(m), .. } if name == "c" && m == "write")),
        "{events:?}"
    );
}

#[test]
fn without_a_policy_every_bound_consumer_may_call_everything() {
    let (mut k, _) = boot(None, &[provider("p"), plug("c", true, "")]);
    assert!(call(&mut k, "c", "write").is_ok());
    assert!(k.service::<Store>().is_ok());
}

#[test]
fn binding_params_reach_the_caller_of_authorize() {
    let scope = Scope::all().paths(&["/data/a"]).unwrap().limit("calls", 3);
    let (mut k, _) = boot(
        Some(vec![rule("c", scope)]),
        &[provider("p"), plug("c", true, "")],
    );
    let got = call(&mut k, "c", "read").unwrap();
    assert!(got.allows_path("/data/a/x"));
    assert!(!got.allows_path("/data/ab"));
    assert!(!got.allows_path("/data/a/../b"));
    assert_eq!(got.max("calls"), Some(3));
    assert!(Scope::all().paths(&["a/../b"]).is_err());
}

#[test]
fn a_consumer_the_table_does_not_list_cannot_bind_and_is_audited() {
    let t0 = Instant::now();
    let mut k = Booting::new(Limits::default(), t0);
    k.set_log(|_| {});
    k.set_policy(Policy {
        rules: vec![Rule {
            provider: Some("q".to_string()),
            ..rule("c", Scope::all())
        }],
    })
    .unwrap();
    let root = k.root();
    k.load(root, &[provider("p"), plug("c", true, "")]).unwrap();
    let mut k = k.start();
    settle(&mut k, t0);
    assert_eq!(k.state(find(&k, "c")), Some(State::Pending));
    let events = k.drain_events();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, KernelEvent::BindingDenied { name, .. } if name == "c")),
        "{events:?}"
    );
    let (c, p) = (find(&k, "c"), find(&k, "p"));
    assert!(matches!(
        k.wire(c, "store", p),
        Err(KernelError::Denied {
            reason: Denial::Policy { .. },
            ..
        })
    ));
}

#[test]
fn the_host_reads_services_only_with_its_own_rule() {
    let (k, _) = boot(Some(Vec::new()), &[provider("p")]);
    assert_eq!(k.service::<Store>().err(), Some(denied(Denial::NotGranted)));
    let host = Rule {
        consumer: Consumer::Host,
        ..rule("unused", Scope::all())
    };
    let (k, _) = boot(Some(vec![host]), &[provider("p")]);
    assert!(k.service::<Store>().is_ok());
}

#[test]
fn the_policy_can_only_be_installed_before_any_plugin() {
    let (mut k, _) = boot(None, &[provider("p")]);
    assert_eq!(
        k.set_policy(Policy::default()),
        Err(KernelError::PolicyAfterMount)
    );
}

fn base_scope() -> Scope {
    Scope::all()
        .methods(&["read", "write"])
        .paths(&["data"])
        .unwrap()
        .limit("calls", 10)
}

/// `p` 掛 `c`、`c` 掛 `g` 的一條鏈；只有 `p` 在政策表裡。
fn chain() -> (Kernel, Instant) {
    boot(
        Some(vec![rule("p", base_scope()), rule("c", Scope::all())]),
        &[provider("src"), plug("p", true, r#""spawn":"c,g""#)],
    )
}

#[test]
fn a_child_has_nothing_until_it_is_delegated_even_if_its_name_is_in_the_table() {
    let (mut k, _) = chain();
    assert_eq!(call(&mut k, "c", "read"), Err(denied(Denial::NotGranted)));
}

#[test]
fn delegation_narrows_and_a_wider_request_is_refused_whole() {
    let (mut k, _) = chain();
    let narrow = Scope::all()
        .methods(&["read"])
        .paths(&["data/x"])
        .unwrap()
        .limit("calls", 5);
    k.drain_events();
    delegate(&mut k, "p", "c", narrow.clone()).unwrap();
    assert!(k.drain_events().iter().any(
        |e| matches!(e, KernelEvent::Delegated { name, service, .. } if name == "c" && service == "store")
    ));
    assert_eq!(call(&mut k, "c", "read"), Ok(narrow.clone()));
    assert_eq!(
        call(&mut k, "c", "write"),
        Err(denied(Denial::Method("write".to_string())))
    );

    let wider = [
        (
            "沒限方法",
            Scope::all().paths(&["data"]).unwrap().limit("calls", 1),
        ),
        (
            "多一個方法",
            base_scope().methods(&["read", "write", "drop"]),
        ),
        ("路徑跳出去", base_scope().paths(&["data", "etc"]).unwrap()),
        (
            "不限路徑",
            Scope::all().methods(&["read"]).limit("calls", 1),
        ),
        ("配額調高", base_scope().limit("calls", 11)),
        (
            "拿掉配額",
            Scope::all().methods(&["read"]).paths(&["data"]).unwrap(),
        ),
    ];
    for (what, scope) in wider {
        assert_eq!(
            delegate(&mut k, "p", "c", scope),
            Err(denied(Denial::Wider)),
            "{what}"
        );
        assert_eq!(call(&mut k, "c", "read"), Ok(narrow.clone()), "{what}");
    }
    assert!(k.drain_events().iter().any(|e| matches!(
        e,
        KernelEvent::AccessDenied {
            reason: Denial::Wider,
            ..
        }
    )));
}

#[test]
fn delegation_goes_only_to_a_direct_child() {
    let (mut k, _) = chain();
    for to in ["g", "src", "p"] {
        assert_eq!(
            delegate(
                &mut k,
                "p",
                to,
                Scope::all().methods(&["read"]).limit("calls", 1)
            ),
            Err(denied(Denial::NotChild)),
            "{to}"
        );
    }
}

#[test]
fn a_grandchild_never_keeps_more_than_its_parent_has_now() {
    let (mut k, _) = chain();
    let wide = base_scope();
    delegate(&mut k, "p", "c", wide.clone()).unwrap();
    delegate(&mut k, "c", "g", wide.clone()).unwrap();
    assert!(call(&mut k, "g", "write").is_ok());
    delegate(&mut k, "p", "c", base_scope().methods(&["read"])).unwrap();
    assert_eq!(call(&mut k, "g", "write"), Err(KernelError::Expired));
    assert!(call(&mut k, "c", "read").is_ok());
    delegate(&mut k, "p", "c", wide).unwrap();
    assert_eq!(
        call(&mut k, "g", "write"),
        Err(KernelError::Expired),
        "父放寬不會讓舊委派復活"
    );
}

#[test]
fn delegated_grants_expire_with_the_delegators_binding() {
    let (mut k, t0) = chain();
    delegate(&mut k, "p", "c", base_scope()).unwrap();
    let c = find(&k, "c");
    let src = find(&k, "src");
    k.dispose(src).unwrap();
    settle(&mut k, t0);
    assert_eq!(k.authorize(c, "store", "read"), Err(KernelError::Expired));
}

#[test]
fn a_child_of_another_owner_cannot_be_handed_a_provider_it_cannot_see() {
    let (mut k, _) = boot(
        None,
        &[owned(
            "gov/a",
            vec![provider("src"), plug("p", true, r#""group_owner":"gov/b""#)],
        )],
    );
    assert!(matches!(
        delegate(&mut k, "p", "other", Scope::all()),
        Err(KernelError::Denied {
            reason: Denial::Owner { .. },
            ..
        })
    ));
}

#[test]
fn a_child_with_its_own_inject_does_not_bind_from_the_table() {
    let (mut k, _) = boot(
        Some(vec![rule("p", base_scope()), rule("c", Scope::all())]),
        &[
            provider("src"),
            plug("p", true, r#""spawn":"c","wants":true"#),
        ],
    );
    assert_eq!(k.state(find(&k, "c")), Some(State::Pending));
    assert_eq!(call(&mut k, "c", "drop"), Err(denied(Denial::NotGranted)));
    assert!(k
        .drain_events()
        .iter()
        .any(|e| matches!(e, KernelEvent::BindingDenied { name, .. } if name == "c")));
}

#[test]
fn a_child_cannot_pose_as_the_provider_the_table_names() {
    let from_src = Rule {
        provider: Some("src".to_string()),
        ..rule("c", Scope::all())
    };
    let (k, _) = boot(
        Some(vec![from_src]),
        &[
            plug("maker", false, r#""spawn":"src","kids_provide":true"#),
            plug("c", true, ""),
        ],
    );
    assert_eq!(k.state(find(&k, "src")), Some(State::Active));
    assert_eq!(k.state(find(&k, "c")), Some(State::Pending));
}

#[test]
fn a_rule_applies_only_under_its_subject_prefix() {
    let for_alice = Rule {
        consumer: Consumer::Plugin {
            name: "c".to_string(),
            subject: subject("gov/alice"),
        },
        ..rule("c", Scope::all())
    };
    let (k, _) = boot(
        Some(vec![for_alice]),
        &[
            owned("gov/alice", vec![provider("pa"), plug("c", true, "")]),
            owned("gov/bob", vec![provider("pb"), plug("c", true, "")]),
        ],
    );
    let states: Vec<State> = k
        .report()
        .into_iter()
        .filter(|r| r.name == "c")
        .map(|r| r.state)
        .collect();
    assert_eq!(states, [State::Active, State::Pending]);
}

/// 登出：`alice` 已綁定的消費者與委派出去的子插件，撤銷的當下就 `Expired`，不等下一次 `run`。
#[test]
fn revoking_a_prefix_expires_existing_bindings_at_once() {
    let rows = [
        owned(
            "gov/alice",
            vec![provider("pa"), plug("ca", true, r#""spawn":"cc""#)],
        ),
        owned("gov/bob", vec![provider("pb"), plug("cb", true, "")]),
    ];
    let (mut k, t0) = boot(None, &rows);
    delegate(&mut k, "ca", "cc", Scope::all().methods(&["read"])).unwrap();
    let alice = subject("gov/alice");
    assert!(act(&mut k, "ca", Act::Read).is_ok());
    assert!(call(&mut k, "ca", "read").is_ok());
    assert!(call(&mut k, "cc", "read").is_ok());
    assert!(k.service_for::<Store>(&alice).is_ok());
    k.drain_events();

    k.seal(&alice);

    // 還沒 run，fiber 仍是 ACTIVE。
    assert_eq!(k.state(find(&k, "ca")), Some(State::Active));
    assert_eq!(act(&mut k, "ca", Act::Read), Err(KernelError::Expired));
    assert_eq!(call(&mut k, "ca", "read"), Err(KernelError::Expired));
    assert_eq!(call(&mut k, "cc", "read"), Err(KernelError::Expired));
    assert_eq!(
        k.service_for::<Store>(&alice).err(),
        Some(KernelError::Expired)
    );
    assert!(call(&mut k, "cb", "read").is_ok(), "別人不受影響");
    assert!(k.service_for::<Store>(&subject("gov/bob")).is_ok());
    assert!(k
        .drain_events()
        .iter()
        .any(|e| matches!(e, KernelEvent::Sealed { prefix } if prefix == "gov/alice")));

    // 拒新授權。
    assert_eq!(
        delegate(&mut k, "ca", "cc", Scope::all().methods(&["read"])),
        Err(KernelError::Expired)
    );
    let (ca, pa) = (find(&k, "ca"), find(&k, "pa"));
    assert_eq!(k.wire(ca, "store", pa), Err(KernelError::Expired));
    assert_eq!(
        k.mount(ca, &spec("late", false), cfg(r#"{"tag":"late"}"#)),
        Err(KernelError::Expired)
    );

    let ca = find(&k, "ca");
    let group = find(&k, "alice");
    settle(&mut k, t0);
    assert_eq!(health(&k, "alice"), Health::Sealed);
    assert_eq!(k.state(group), Some(State::Pending));
    assert_eq!(k.state(ca), None, "group 的列是它的 effect，隨它收掉");
    assert_eq!(k.authorize(ca, "store", "read"), Err(KernelError::Expired));
    assert_eq!(health(&k, "cb"), Health::Active);

    // 葉子重起不會讓封住的列回來。
    k.revoke(&[group]);
    settle(&mut k, t0);
    assert_eq!(health(&k, "alice"), Health::Sealed);
}

/// 提交帶著封住主體底下的新列：照樣接受、切換，那些列不 apply。
#[test]
fn a_commit_still_switches_with_rows_under_a_sealed_prefix() {
    let (mut k, t0) = boot(None, &[]);
    k.seal(&subject("gov/alice"));
    k.commit(&Tree::new(vec![
        owned("gov/alice", vec![provider("pa")]),
        provider("host-p"),
    ]))
    .unwrap();
    settle(&mut k, t0);
    let events = k.drain_events();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, KernelEvent::Committed { .. })),
        "{events:?}"
    );
    assert_eq!(health(&k, "alice"), Health::Sealed);
    assert!(k.report().iter().all(|r| r.name != "pa"), "沒有掛上");
    assert_eq!(health(&k, "host-p"), Health::Active);
}

#[test]
fn sealing_cancels_an_apply_in_flight() {
    let t0 = Instant::now();
    let mut booting = Booting::new(Limits::default(), t0);
    booting.set_log(|_| {});
    let root = booting.root();
    booting
        .load(root, &[plug("slow", false, r#""stuck":true"#)])
        .unwrap();
    let mut k = booting.start();
    k.run(t0);
    assert_eq!(k.state(find(&k, "slow")), Some(State::Loading));
    k.seal(&Subject::root());
    settle(&mut k, t0);
    assert_eq!(health(&k, "slow"), Health::Sealed);
}

/// 共享出去的服務：提供者的主人被撤銷，別人手上指向它的授權也立刻失效。
#[test]
fn grants_pointing_at_a_revoked_provider_expire_too() {
    let (mut k, _) = boot(
        None,
        &[
            owned(
                "gov/alice",
                vec![plug("pa", false, r#""provide":true,"share":"gov""#)],
            ),
            owned("gov/bob", vec![plug("cb", true, "")]),
        ],
    );
    assert!(call(&mut k, "cb", "read").is_ok());
    k.seal(&subject("gov/alice"));
    assert_eq!(call(&mut k, "cb", "read"), Err(KernelError::Expired));
    assert_eq!(act(&mut k, "cb", Act::Read), Err(KernelError::Expired));
}

#[test]
fn sealing_the_empty_prefix_shuts_the_whole_tree() {
    let (mut k, t0) = boot(None, &[provider("p"), plug("c", true, "")]);
    k.seal(&Subject::root());
    settle(&mut k, t0);
    assert_eq!(health(&k, "p"), Health::Sealed);
    assert_eq!(health(&k, "c"), Health::Sealed);
    assert_eq!(k.service::<Store>().err(), Some(KernelError::Expired));
    let root = k.root();
    assert_eq!(
        k.mount(root, &spec("late", false), cfg(r#"{"tag":"late"}"#)),
        Err(KernelError::Expired)
    );
}

const METHODS: [&str; 3] = ["a", "b", "c"];
const PATHS: [&str; 4] = ["x", "x/y", "x/y/z", "w"];

/// 模擬自己的範圍表示與子集判斷，不借用被測的 `covers`。
#[derive(Clone, Debug)]
struct Model {
    methods: Option<BTreeSet<&'static str>>,
    paths: Option<BTreeSet<&'static str>>,
    calls: Option<u64>,
}

impl Model {
    fn random(rng: &mut Rng) -> Model {
        let pick = |all: &[&'static str], rng: &mut Rng| {
            (rng.below(4) != 0).then(|| {
                all.iter()
                    .copied()
                    .filter(|_| rng.below(3) != 0)
                    .collect::<BTreeSet<_>>()
            })
        };
        Model {
            methods: pick(&METHODS, rng),
            paths: pick(&PATHS, rng),
            calls: (rng.below(4) != 0).then(|| rng.below(5) as u64),
        }
    }

    fn scope(&self) -> Scope {
        let mut scope = Scope::all();
        if let Some(m) = &self.methods {
            scope = scope.methods(&m.iter().copied().collect::<Vec<_>>());
        }
        if let Some(p) = &self.paths {
            scope = scope.paths(&p.iter().copied().collect::<Vec<_>>()).unwrap();
        }
        if let Some(calls) = self.calls {
            scope = scope.limit("calls", calls);
        }
        scope
    }

    fn method(&self, m: &str) -> bool {
        self.methods.as_ref().is_none_or(|s| s.contains(m))
    }

    fn path(&self, p: &str) -> bool {
        self.paths
            .as_ref()
            .is_none_or(|s| s.iter().any(|a| p == *a || p.starts_with(&format!("{a}/"))))
    }

    fn within(&self, parent: &Model) -> bool {
        let methods = match (&parent.methods, &self.methods) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(_), Some(mine)) => mine.iter().all(|m| parent.method(m)),
        };
        let paths = match (&parent.paths, &self.paths) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(_), Some(mine)) => mine.iter().all(|p| parent.path(p)),
        };
        let calls = parent
            .calls
            .is_none_or(|max| self.calls.is_some_and(|mine| mine <= max));
        methods && paths && calls
    }
}

/// 固定種子的隨機委派：一條四層的鏈。內核接受與否要跟模型一致，而且任何一步之後，
/// 每一層實際做得到的事（方法、路徑、配額）都不超過上一層。
#[test]
fn simulated_delegations_never_widen() {
    const NAMES: [&str; 4] = ["n0", "n1", "n2", "n3"];
    let (mut accepted, mut refused) = (0, 0);
    for seed in 0..200 {
        let mut rng = Rng::new(seed);
        let root = Model::random(&mut rng);
        let (mut k, _) = boot(
            Some(vec![rule("n0", root.scope())]),
            &[provider("src"), plug("n0", true, r#""spawn":"n1,n2,n3""#)],
        );
        // 每一層現在該有的授權；`None` 是沒有或已失效。
        let mut held: [Option<Model>; 4] = [Some(root), None, None, None];
        for step in 0..40 {
            let from = rng.below(3);
            let want = Model::random(&mut rng);
            let result = delegate(&mut k, NAMES[from], NAMES[from + 1], want.scope());
            match &held[from] {
                None => assert!(result.is_err(), "seed {seed} step {step}：沒有授權卻委派成"),
                Some(mine) if want.within(mine) => {
                    assert_eq!(result, Ok(()), "seed {seed} step {step}");
                    accepted += 1;
                    held[from + 1] = Some(want);
                    // 換掉一層的授權，它往下的全部失效。
                    for below in &mut held[from + 2..] {
                        *below = None;
                    }
                }
                Some(_) => {
                    assert_eq!(
                        result,
                        Err(denied(Denial::Wider)),
                        "seed {seed} step {step}"
                    );
                    refused += 1;
                }
            }
            let mut above: Option<Scope> = None;
            for (i, name) in NAMES.iter().enumerate() {
                let id = find(&k, name);
                let got = METHODS
                    .iter()
                    .find_map(|m| k.authorize(id, "store", m).ok());
                if let (Some(got), Some(model)) = (&got, &held[i]) {
                    for p in PATHS {
                        assert_eq!(got.allows_path(p), model.path(p), "seed {seed} {name} {p}");
                    }
                }
                for m in METHODS {
                    let ok = k.authorize(id, "store", m).is_ok();
                    let expected = held[i].as_ref().is_some_and(|h| h.method(m));
                    assert_eq!(ok, expected, "seed {seed} step {step} {name} {m}");
                }
                if let (Some(got), Some(above)) = (&got, &above) {
                    for p in PATHS {
                        assert!(
                            !got.allows_path(p) || above.allows_path(p),
                            "seed {seed} {name} 的路徑超過上一層：{p}"
                        );
                    }
                    if let Some(max) = above.max("calls") {
                        assert!(
                            got.max("calls").is_some_and(|c| c <= max),
                            "seed {seed} {name} 的配額超過上一層"
                        );
                    }
                }
                above = got;
            }
            k.drain_events();
        }
    }
    assert!(accepted > 100 && refused > 100, "{accepted} {refused}");
}
