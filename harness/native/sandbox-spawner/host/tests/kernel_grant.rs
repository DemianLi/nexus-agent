#[path = "common/kernel_support.rs"]
#[allow(dead_code)]
mod support;

use std::cell::RefCell;
use std::sync::Arc;
use std::time::Instant;

use nexus_host::json::Value;
use nexus_host::kernel::config::Fields;
use nexus_host::kernel::remote::{CallKey, MethodKind, Progress, Remote};
use nexus_host::kernel::{
    Applied, Booting, Build, ConfigError, Consumer, Cx, Denial, Event, FiberId, Health, Kernel,
    KernelError, KernelEvent, Limits, Plugin, PluginError, Policy, Row, Rule, Scope, Service, Spec,
    State, Subject, Tree,
};

use support::{cfg, find, settle};

thread_local! {
    static RESULTS: RefCell<Vec<Result<(), KernelError>>> = const { RefCell::new(Vec::new()) };
}

struct Store;
impl Service for Store {
    const NAME: &'static str = "store";
}

struct Bridge;
impl Service for Bridge {
    const NAME: &'static str = "bridge";
}
impl Remote for Bridge {
    fn method(&self, _: &str) -> Option<MethodKind> {
        None
    }
    fn start(&mut self, _: CallKey, _: &str, _: Value, _: Instant, _: &mut Vec<Value>) -> Progress {
        Progress::Pending
    }
    fn poll(&mut self, _: CallKey, _: Instant, _: &mut Vec<Value>) -> Progress {
        Progress::Pending
    }
    fn cancel(&mut self, _: CallKey) {}
}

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

struct Actor {
    tag: String,
    provide: bool,
    expose: bool,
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
    let expose = f.opt_bool("expose")?.unwrap_or(false);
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
        expose,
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
        if self.expose {
            cx.expose(Bridge)?;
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
fn without_a_policy_every_bound_host_row_may_call_everything() {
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
fn a_rule_for_one_service_does_not_let_the_consumer_bind_another() {
    let state_with_rule_for = |service: &str| {
        let only = Rule {
            service: service.to_string(),
            ..rule("c", Scope::all())
        };
        let (k, _) = boot(Some(vec![only]), &[provider("p"), plug("c", true, "")]);
        k.state(find(&k, "c"))
    };
    assert_eq!(state_with_rule_for("store"), Some(State::Active));
    assert_eq!(state_with_rule_for("other"), Some(State::Pending));
}

#[test]
fn the_first_matching_rule_wins() {
    let write_with = |rules: Vec<Scope>| {
        let rules = rules.into_iter().map(|scope| rule("c", scope)).collect();
        let (mut k, _) = boot(Some(rules), &[provider("p"), plug("c", true, "")]);
        call(&mut k, "c", "write")
    };
    let narrow = Scope::all().methods(&["read"]);
    assert_eq!(
        write_with(vec![narrow.clone(), Scope::all()]),
        Err(denied(Denial::Method("write".to_string())))
    );
    assert_eq!(write_with(vec![Scope::all(), narrow]), Ok(Scope::all()));
}

#[test]
fn a_scope_covers_another_only_if_every_limit_holds() {
    let limits = |bytes, calls| Scope::all().limit("bytes", bytes).limit("calls", calls);
    let mine = limits(5, 5);
    assert!(mine.covers(&limits(5, 5)));
    assert!(!mine.covers(&limits(5, 6)));
    assert!(!mine.covers(&limits(6, 5)));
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

fn host_rule(service: &str) -> Rule {
    Rule {
        consumer: Consumer::Host,
        service: service.to_string(),
        ..rule("unused", Scope::all())
    }
}

fn bridge(tag: &str) -> Row {
    plug(tag, false, r#""expose":true"#)
}

fn polled(k: &mut Kernel) -> Vec<&'static str> {
    let mut names = Vec::new();
    k.for_each_remote(|name, _| names.push(name));
    names
}

#[test]
fn a_host_rule_for_another_service_does_not_open_this_one() {
    let (k, _) = boot(Some(vec![host_rule("other")]), &[provider("p")]);
    assert_eq!(k.service::<Store>().err(), Some(denied(Denial::NotGranted)));
}

#[test]
fn the_host_reaches_a_remote_by_name_only_with_its_own_rule() {
    let reached = |rules| {
        let (mut k, _) = boot(rules, &[bridge("b")]);
        let reached = k.remote("bridge").is_some();
        reached
    };
    assert!(reached(None), "沒裝政策表");
    assert!(!reached(Some(Vec::new())), "空的政策表");
    assert!(!reached(Some(vec![host_rule("other")])), "只列了別的服務");
    assert!(reached(Some(vec![host_rule("bridge")])));
}

#[test]
fn for_each_remote_polls_only_what_the_table_gives_the_host() {
    let polled_with = |rules| polled(&mut boot(rules, &[provider("p"), bridge("b")]).0);
    assert_eq!(
        polled_with(None),
        ["bridge"],
        "沒裝政策表，`store` 沒有過橋"
    );
    assert!(polled_with(Some(Vec::new())).is_empty(), "空的政策表");
    assert!(
        polled_with(Some(vec![host_rule("other")])).is_empty(),
        "只列了別的服務"
    );
    assert_eq!(polled_with(Some(vec![host_rule("bridge")])), ["bridge"]);
}

#[test]
fn a_rule_naming_another_provider_does_not_hide_a_later_match() {
    let from = |provider: &str| Rule {
        provider: Some(provider.to_string()),
        ..rule("c", Scope::all())
    };
    let state_with = |rules| {
        let (k, _) = boot(Some(rules), &[provider("p"), plug("c", true, "")]);
        k.state(find(&k, "c"))
    };
    assert_eq!(state_with(vec![from("q")]), Some(State::Pending));
    assert_eq!(
        state_with(vec![from("q"), rule("c", Scope::all())]),
        Some(State::Active)
    );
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

    k.revoke(&[group]);
    settle(&mut k, t0);
    assert_eq!(health(&k, "alice"), Health::Sealed);
}

/// `p` 的主體是 `gov/a`，它的子 `other` 是更窄的 `gov/a/x`：封住 `gov/a/x` 只封到子。
fn parent_with_a_narrower_child() -> Kernel {
    let (k, _) = boot(
        None,
        &[owned(
            "gov/a",
            vec![
                plug("src", false, r#""provide":true,"share":"gov/a""#),
                plug("p", true, r#""group_owner":"gov/a/x""#),
            ],
        )],
    );
    k
}

#[test]
fn sealing_only_the_child_expires_its_delegated_grant_at_once() {
    let mut k = parent_with_a_narrower_child();
    delegate(&mut k, "p", "other", Scope::all()).unwrap();
    assert!(call(&mut k, "other", "read").is_ok());
    k.seal(&subject("gov/a/x"));
    assert_eq!(call(&mut k, "other", "read"), Err(KernelError::Expired));
    assert!(call(&mut k, "p", "read").is_ok(), "父沒有被封住");
}

#[test]
fn a_sealed_child_cannot_be_delegated_to() {
    let mut k = parent_with_a_narrower_child();
    assert_eq!(delegate(&mut k, "p", "other", Scope::all()), Ok(()));
    k.seal(&subject("gov/a/x"));
    assert_eq!(
        delegate(&mut k, "p", "other", Scope::all()),
        Err(KernelError::Expired)
    );
    assert!(call(&mut k, "p", "read").is_ok(), "父沒有被封住");
}

#[test]
fn for_each_remote_skips_a_sealed_provider_before_the_next_run() {
    let (mut k, _) = boot(
        None,
        &[
            owned("gov/alice", vec![bridge("ba")]),
            owned("gov/bob", vec![bridge("bb")]),
        ],
    );
    assert_eq!(polled(&mut k), ["bridge", "bridge"]);
    k.seal(&subject("gov/alice"));
    assert_eq!(k.state(find(&k, "ba")), Some(State::Active), "還沒 run");
    assert_eq!(polled(&mut k), ["bridge"]);
    k.seal(&subject("gov/bob"));
    assert!(polled(&mut k).is_empty());
}

#[test]
fn a_remote_of_a_sealed_provider_is_unreachable_by_name_before_the_next_run() {
    let (mut k, _) = boot(None, &[bridge("b")]);
    assert!(k.remote("bridge").is_some());
    k.seal(&Subject::root());
    assert_eq!(k.state(find(&k, "b")), Some(State::Active), "還沒 run");
    assert!(k.remote("bridge").is_none());
}

#[test]
fn for_each_remote_skips_a_provider_that_is_still_loading() {
    let slow = plug("slow", false, r#""expose":true,"stuck":true"#);
    let ready = owned("gov/bob", vec![bridge("ready")]);
    let t0 = Instant::now();
    let mut booting = Booting::new(Limits::default(), t0);
    booting.set_log(|_| {});
    let root = booting.root();
    booting.load(root, &[slow, ready]).unwrap();
    let mut k = booting.start();
    k.run(t0);
    assert_eq!(k.state(find(&k, "slow")), Some(State::Loading));
    assert_eq!(k.state(find(&k, "ready")), Some(State::Active));
    assert_eq!(polled(&mut k), ["bridge"], "只有 ready 的那一個");
}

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
