//! 提供者的 `apply` 回 `Pending`、下一次 `poll` 才提供，跟葉子列一樣非同步。

#[path = "common/kernel_support.rs"]
#[allow(dead_code)]
mod support;

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashMap;
use std::time::{Duration, Instant};

use nexus_host::json::Value;
use nexus_host::kernel::config::Fields;
use nexus_host::kernel::Service;
use nexus_host::kernel::{
    Applied, Booting, ConfigError, Consumer, Cx, Health, Inject, Kernel, KernelEvent, Limits,
    Plugin, PluginError, Policy, Provision, Row, Rule, Scope, Spec, Subject, Tree, Version,
};

use support::{cfg, find, owned, Counter};

struct Relayed(i64);
impl Service for Relayed {
    const NAME: &'static str = "relayed";
}

struct Node {
    tag: i64,
    give: Option<i64>,
    relay: bool,
    need: Option<&'static str>,
    hang: bool,
    boom: bool,
    version: Option<String>,
    share: Option<String>,
    early: bool,
}

fn build(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut f = Fields::new(value)?;
    let node = Node {
        tag: f.opt_int("tag")?.unwrap_or(0),
        give: f.opt_int("give")?,
        relay: f.opt_bool("relay")?.unwrap_or(false),
        need: match f.opt_str("need")? {
            Some("counter") => Some(Counter::NAME),
            Some("relayed") => Some(Relayed::NAME),
            _ => None,
        },
        hang: f.opt_bool("hang")?.unwrap_or(false),
        boom: f.opt_bool("boom")?.unwrap_or(false),
        version: f.opt_str("version")?.map(str::to_string),
        share: f.opt_str("share")?.map(str::to_string),
        early: f.opt_bool("early")?.unwrap_or(false),
    };
    f.finish()?;
    Ok(Box::new(node))
}

impl Plugin for Node {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        if let (true, Some(v), Some(share)) = (self.early, self.give, &self.share) {
            cx.provide_shared(Counter(v), &Subject::parse(share).unwrap())?;
        }
        Ok(Applied::Pending)
    }

    fn poll(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        if self.hang {
            return Ok(Applied::Pending);
        }
        let seen = match self.need {
            Some(Counter::NAME) => cx.service::<Counter>().ok().map(|c| c.0),
            Some(Relayed::NAME) => cx.service::<Relayed>().ok().map(|c| c.0),
            _ => None,
        };
        if let Some(v) = seen {
            SEEN.with(|s| s.borrow_mut().insert(self.tag, v));
        }
        if self.boom || (!self.relay && seen.is_some_and(|v| v < 0)) {
            return Err("讀到壞值或設定叫它失敗".into());
        }
        if let Some(v) = self.give.filter(|_| !self.early) {
            match (&self.version, &self.share) {
                (Some(version), _) => cx.provide_versioned(Counter(v), version)?,
                (None, Some(share)) => {
                    cx.provide_shared(Counter(v), &Subject::parse(share).unwrap())?
                }
                (None, None) => cx.provide(Counter(v))?,
            }
        }
        if self.relay {
            cx.provide(Relayed(seen.unwrap_or(0)))?;
        }
        Ok(Applied::Done)
    }
}

fn node(
    name: &'static str,
    provides: Option<&'static str>,
    needs: Option<(&'static str, bool)>,
    config: &str,
) -> Row {
    let inject: Vec<Inject> = needs
        .into_iter()
        .map(|(service, optional)| {
            let mut inject = Inject::new(service);
            inject.optional = optional;
            inject
        })
        .collect();
    let spec = Spec {
        inject: Cow::Owned(inject),
        provides: Cow::Owned(
            provides
                .into_iter()
                .map(|name| Provision {
                    name,
                    version: Version {
                        major: 1,
                        minor: 0,
                        patch: 0,
                    },
                })
                .collect(),
        ),
        ..Spec::fixed(name, &[], false, build)
    };
    Row::Plugin {
        spec: std::sync::Arc::new(spec),
        config: cfg(config),
        disabled: false,
    }
}

fn provider(give: i64) -> Row {
    node("p", Some("counter"), None, &format!(r#"{{"give":{give}}}"#))
}

fn consumer(config: &str) -> Row {
    node("c", None, Some(("counter", false)), config)
}

const READ: &str = r#"{"need":"counter","tag":1}"#;
const READ_2: &str = r#"{"need":"counter","tag":2}"#;

fn settle(k: &mut Kernel, now: &mut Instant) {
    for round in 0..50 {
        k.run(*now);
        if k.is_settled() {
            return;
        }
        if round >= 10 {
            *now += Limits::default().apply + Duration::from_millis(1);
        }
    }
    panic!("50 次 run 之內沒有穩定");
}

fn booted(rows: &[Row]) -> (Booting, Instant) {
    let mut now = Instant::now();
    let mut k = Booting::new(Limits::default(), now);
    k.set_log(|_| {});
    k.load(k.root(), rows).unwrap();
    settle(&mut k, &mut now);
    k.drain_events();
    (k, now)
}

fn commit(k: &mut Kernel, now: &mut Instant, rows: Vec<Row>) -> Result<(), String> {
    k.commit(&Tree::new(rows)).expect("這棵樹應該被接受");
    settle(k, now);
    k.drain_events()
        .into_iter()
        .find_map(|e| match e {
            KernelEvent::Committed { .. } => Some(Ok(())),
            KernelEvent::CommitFailed { error, .. } => Some(Err(error)),
            _ => None,
        })
        .expect("提交要有結果")
}

fn health(k: &Kernel, name: &str) -> Health {
    let id = find(k, name);
    let row = k.report().into_iter().find(|r| r.id == id);
    row.expect("樹上有這一列").health
}

thread_local! {
    static SEEN: RefCell<HashMap<i64, i64>> = RefCell::default();
}

fn value_seen(tag: i64) -> i64 {
    SEEN.with(|s| *s.borrow().get(&tag).expect("這一列讀過值"))
}

fn blames(error: &str, row: &str) -> bool {
    error.starts_with(&format!("{row}："))
        || error
            .strip_prefix("沒有穩定成 ACTIVE：")
            .is_some_and(|rows| rows.split('、').any(|name| name == row))
}

#[test]
fn a_candidate_waits_for_the_replacement_of_its_provider() {
    let rows = |give| {
        vec![
            provider(give),
            consumer(READ),
            node("d", None, Some(("counter", false)), READ_2),
        ]
    };
    let (mut k, mut now) = booted(&rows(1));
    commit(&mut k, &mut now, rows(-1)).unwrap();
    assert!(matches!(health(&k, "c"), Health::Failed(_)));
    commit(&mut k, &mut now, rows(2)).expect("改回好設定");
    for name in ["c", "d"] {
        assert_eq!(health(&k, name), Health::Active, "{name}");
    }
    for tag in [1, 2] {
        assert_eq!(value_seen(tag), 2, "{tag}");
    }
    commit(&mut k, &mut now, rows(-1)).unwrap();
    commit(&mut k, &mut now, rows(3)).expect("再改壞再改回");
    assert_eq!(value_seen(1), 3);
}

#[test]
fn a_replacement_under_another_name_is_waited_for() {
    let (mut k, mut now) = booted(&[provider(1), consumer(READ)]);
    commit(&mut k, &mut now, vec![provider(-1), consumer(READ)]).unwrap();
    let swapped = vec![
        node("q", Some("counter"), None, r#"{"give":2}"#),
        consumer(READ),
    ];
    commit(&mut k, &mut now, swapped).expect("改回時換了列名");
    assert_eq!(value_seen(1), 2);
}

#[test]
fn an_optional_dependency_is_reloaded_with_the_replacement() {
    let optional = |config| node("c", None, Some(("counter", true)), config);
    let (mut k, mut now) = booted(&[provider(1), optional(READ)]);
    commit(&mut k, &mut now, vec![provider(-1), optional(READ)]).unwrap();
    commit(&mut k, &mut now, vec![provider(2), optional(READ)]).expect("改回好設定");
    assert_eq!(health(&k, "c"), Health::Active);
    assert_eq!(value_seen(1), 2);
}

#[test]
fn a_chain_of_changed_rows_waits_link_by_link() {
    let rows = |give, round: i64| {
        vec![
            provider(give),
            node(
                "m",
                Some("relayed"),
                Some(("counter", false)),
                &format!(r#"{{"need":"counter","relay":true,"tag":{}}}"#, 10 + round),
            ),
            node(
                "e",
                None,
                Some(("relayed", false)),
                &format!(r#"{{"need":"relayed","tag":{}}}"#, 20 + round),
            ),
        ]
    };
    let (mut k, mut now) = booted(&rows(1, 0));
    commit(&mut k, &mut now, rows(-1, 0)).unwrap();
    commit(&mut k, &mut now, rows(2, 2)).expect("三列都有變");
    assert_eq!(health(&k, "e"), Health::Active);
    assert_eq!(value_seen(22), 2);
}

/// 記錄現況，不是想要的樣子：中間那一列沒變、仍綁舊提供者，它下游的候選讀到舊值（#4406）。
#[test]
fn a_dependency_one_row_removed_still_fails_the_commit() {
    let rows = |give| {
        vec![
            provider(give),
            node(
                "m",
                Some("relayed"),
                Some(("counter", false)),
                r#"{"need":"counter","relay":true}"#,
            ),
            node("e", None, Some(("relayed", false)), r#"{"need":"relayed"}"#),
        ]
    };
    let (mut k, mut now) = booted(&rows(1));
    commit(&mut k, &mut now, rows(-1)).unwrap();
    let error = commit(&mut k, &mut now, rows(2)).expect_err("#4406 修好後改這一條");
    assert!(error.starts_with("e："), "{error}");
}

#[test]
fn a_replacement_that_cannot_start_fails_the_commit_and_nothing_waits_forever() {
    let base = [provider(1), consumer(READ)];
    for (broken, names) in [
        (
            node("p", Some("counter"), None, r#"{"give":2,"boom":true}"#),
            "p",
        ),
        (
            node("p", Some("counter"), None, r#"{"give":2,"hang":true}"#),
            "p",
        ),
        (
            node(
                "p",
                Some("counter"),
                Some(("relayed", false)),
                r#"{"give":2}"#,
            ),
            "p",
        ),
    ] {
        let (mut k, mut now) = booted(&base);
        let before = k.report();
        let changed = vec![broken, consumer(r#"{"need":"counter","hang":false}"#)];
        let error = commit(&mut k, &mut now, changed).expect_err("新提供者起不來");
        assert!(blames(&error, names), "{error}");
        assert_eq!(k.report(), before);
    }
}

#[test]
fn a_provider_nobody_replaces_is_still_bound() {
    let changed = consumer(r#"{"need":"counter","tag":1,"hang":false}"#);
    let cases: [(&str, Vec<Row>); 5] = [
        ("提供者拿掉", vec![changed.clone()]),
        (
            "替代列不再宣告提供它",
            vec![node("p", None, None, "{}"), changed.clone()],
        ),
        (
            "替代列宣告的是別的服務",
            vec![node("p", Some("relayed"), None, "{}"), changed.clone()],
        ),
        (
            "別的主體底下加了同名的提供者",
            vec![
                changed.clone(),
                owned(
                    "g",
                    "tenant/a",
                    vec![node("q", Some("counter"), None, r#"{"give":9}"#)],
                ),
            ],
        ),
        (
            "新加的列宣告提供它，但舊提供者沒有要收掉",
            vec![
                provider(1),
                changed.clone(),
                node("q", Some("counter"), None, "{}"),
            ],
        ),
    ];
    for (what, rows) in cases {
        let (mut k, mut now) = booted(&[provider(1), consumer(READ)]);
        SEEN.with(|s| s.borrow_mut().clear());
        k.commit(&Tree::new(rows)).unwrap();
        k.run(now);
        k.run(now);
        assert_eq!(value_seen(1), 1, "{what}");
        settle(&mut k, &mut now);
    }
}

#[test]
fn a_candidate_does_not_wait_for_itself() {
    let wrapper = |give| {
        node(
            "w",
            Some("counter"),
            Some(("counter", false)),
            &format!(r#"{{"need":"counter","give":{give}}}"#),
        )
    };
    let (mut k, mut now) = booted(&[provider(1)]);
    k.commit(&Tree::new(vec![wrapper(5)])).unwrap();
    settle(&mut k, &mut now);
    let events = k.drain_events();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, KernelEvent::Committed { .. })),
        "{events:?}"
    );
}

#[test]
fn a_row_outside_the_commit_keeps_seeing_the_old_provider_while_it_runs() {
    let outside = node("o", None, Some(("counter", false)), READ);
    let (mut k, mut now) = booted(&[provider(1), outside.clone()]);
    let stuck = node("p", Some("counter"), None, r#"{"give":2,"hang":true}"#);
    k.commit(&Tree::new(vec![stuck, outside])).unwrap();
    k.run(now);
    let id = find(&k, "o");
    SEEN.with(|s| s.borrow_mut().clear());
    k.revoke(&[id]);
    k.run(now);
    k.run(now);
    assert_eq!(value_seen(1), 1);
    settle(&mut k, &mut now);
}

fn ranged(give: i64, version: &str, consumer_config: &str) -> Vec<Row> {
    let Row::Plugin { spec, config, .. } = consumer(consumer_config) else {
        unreachable!("consumer 是插件列")
    };
    let mut spec = Spec::clone(&spec);
    spec.inject.to_mut()[0].range = Some(Cow::Borrowed("^1.0.0"));
    vec![
        node(
            "p",
            Some("counter"),
            None,
            &format!(r#"{{"give":{give},"version":"{version}"}}"#),
        ),
        Row::Plugin {
            spec: std::sync::Arc::new(spec),
            config,
            disabled: false,
        },
    ]
}

#[test]
fn a_changed_consumer_that_cannot_start_on_the_replacement_rejects_the_whole_tree() {
    for (what, next) in [
        ("讀到新值就拋錯", ranged(-1, "1.0.0", READ_2)),
        ("版本不合範圍", ranged(2, "2.0.0", READ_2)),
        (
            "永不回",
            ranged(2, "1.0.0", r#"{"need":"counter","hang":true}"#),
        ),
    ] {
        let (mut k, mut now) = booted(&ranged(1, "1.0.0", READ));
        assert_eq!(health(&k, "c"), Health::Active, "{what}");
        let before = k.report();
        let error = commit(&mut k, &mut now, next).expect_err(what);
        assert!(blames(&error, "c"), "{what}：{error}");
        assert_eq!(k.report(), before, "{what}");
        commit(&mut k, &mut now, ranged(3, "1.0.0", READ_2)).expect(what);
        assert_eq!(value_seen(2), 3, "{what}");
    }
}

#[test]
fn waiting_for_a_replacement_does_not_pick_the_other_of_two_providers() {
    let shared = |give: i64| {
        node(
            "p",
            Some("counter"),
            None,
            &format!(r#"{{"give":{give},"share":"tenant/a"}}"#),
        )
    };
    let team = |tag: i64| {
        owned(
            "g",
            "tenant/a",
            vec![
                node("q", Some("counter"), None, r#"{"give":9}"#),
                consumer(&format!(r#"{{"need":"counter","tag":{tag}}}"#)),
            ],
        )
    };
    let (mut k, mut now) = booted(&[shared(1), team(1)]);
    k.commit(&Tree::new(vec![shared(2), team(2)])).unwrap();
    settle(&mut k, &mut now);
    let events = k.drain_events();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, KernelEvent::Ambiguous { .. })),
        "{events:?}"
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, KernelEvent::CommitFailed { error, .. } if blames(error, "c"))),
        "{events:?}"
    );
}

#[test]
fn a_replacement_that_provides_before_it_is_active_is_still_waited_for() {
    let shared = |give: i64| {
        node(
            "p",
            Some("counter"),
            None,
            &format!(r#"{{"give":{give},"share":"tenant/a","early":true}}"#),
        )
    };
    let team = |tag: i64| {
        owned(
            "g",
            "tenant/a",
            vec![
                node("q", Some("counter"), None, r#"{"give":9}"#),
                consumer(&format!(r#"{{"need":"counter","tag":{tag}}}"#)),
            ],
        )
    };
    let (mut k, mut now) = booted(&[shared(1), team(1)]);
    k.commit(&Tree::new(vec![shared(2), team(2)])).unwrap();
    settle(&mut k, &mut now);
    let events = k.drain_events();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, KernelEvent::Ambiguous { .. })),
        "{events:?}"
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, KernelEvent::CommitFailed { error, .. } if blames(error, "c"))),
        "{events:?}"
    );
}

#[test]
fn a_replacement_the_candidate_cannot_bind_does_not_make_it_wait() {
    let other = |config: &str| {
        owned(
            "other",
            "tenant/b",
            vec![node("p", Some("counter"), None, config)],
        )
    };
    let team = |tag: i64| {
        owned(
            "g",
            "tenant/a",
            vec![
                node("q", Some("counter"), None, r#"{"give":9}"#),
                consumer(&format!(r#"{{"need":"counter","tag":{tag}}}"#)),
            ],
        )
    };
    let (mut k, mut now) = booted(&[other(r#"{"give":1}"#), team(1)]);
    assert_eq!(commit(&mut k, &mut now, vec![other("{}"), team(2)]), Ok(()));
    assert_eq!(value_seen(2), 9);
}

#[test]
fn a_replacement_the_policy_denies_does_not_make_the_candidate_wait() {
    let other = |config: &str| {
        owned(
            "other",
            "tenant/b",
            vec![node("p", Some("counter"), None, config)],
        )
    };
    let team = |tag: i64| {
        owned(
            "g",
            "tenant/a",
            vec![
                node("q", Some("counter"), None, r#"{"give":9}"#),
                consumer(&format!(r#"{{"need":"counter","tag":{tag}}}"#)),
            ],
        )
    };
    let mut now = Instant::now();
    let mut k = Booting::new(Limits::default(), now);
    k.set_log(|_| {});
    k.set_policy(Policy {
        rules: vec![Rule {
            consumer: Consumer::Plugin {
                name: "c".to_string(),
                subject: Subject::root(),
            },
            service: Counter::NAME.to_string(),
            provider: Some("q".to_string()),
            scope: Scope::all(),
        }],
    })
    .unwrap();
    let root = k.root();
    k.load(root, &[other(r#"{"give":1,"share":"tenant/a"}"#), team(1)])
        .unwrap();
    settle(&mut k, &mut now);
    k.drain_events();
    assert_eq!(commit(&mut k, &mut now, vec![other("{}"), team(2)]), Ok(()));
    assert_eq!(value_seen(2), 9);
}

fn fan(give: i64, consumers: usize) -> Vec<Row> {
    const NAMES: [&str; 6] = ["c1", "c2", "c3", "c4", "c5", "c6"];
    let mut rows = vec![provider(give)];
    rows.extend(NAMES[..consumers].iter().map(|name| {
        node(
            name,
            None,
            Some(("counter", false)),
            r#"{"need":"counter"}"#,
        )
    }));
    rows
}

#[test]
fn a_good_provider_is_taken_back_by_six_consumers() {
    let (mut k, mut now) = booted(&fan(1, 6));
    let _ = commit(&mut k, &mut now, fan(-1, 6));
    assert_eq!(commit(&mut k, &mut now, fan(1, 6)), Ok(()));
}

#[test]
fn a_good_provider_is_taken_back_after_the_bad_one_was_reopened() {
    let (mut k, mut now) = booted(&fan(1, 1));
    for _ in 0..6 {
        let _ = commit(&mut k, &mut now, fan(-1, 1));
    }
    assert_eq!(commit(&mut k, &mut now, fan(1, 1)), Ok(()));
}

#[test]
fn the_same_bad_provider_still_runs_out_of_retries() {
    let (mut k, mut now) = booted(&fan(1, 1));
    let results: Vec<Result<(), String>> = (0..8)
        .map(|_| commit(&mut k, &mut now, fan(-1, 1)))
        .collect();
    for late in &results[6..] {
        assert!(
            late.as_ref().is_err_and(|e| e.contains("重試預算用完")),
            "{results:?}"
        );
    }
}

#[test]
fn a_bad_provider_seen_before_is_still_charged_after_another_bad_one() {
    let (mut k, mut now) = booted(&fan(1, 1));
    for _ in 0..7 {
        let _ = commit(&mut k, &mut now, fan(-1, 1));
    }
    let other = commit(&mut k, &mut now, fan(-2, 1)).expect_err("另一份壞設定照試");
    assert!(!other.contains("重試預算用完"), "{other}");
    let again = commit(&mut k, &mut now, fan(-1, 1)).expect_err("回到試過的壞設定");
    assert!(again.contains("重試預算用完"), "{again}");
}

#[test]
fn every_providers_config_tells_attempts_apart() {
    for order in [
        [Counter::NAME, Relayed::NAME],
        [Relayed::NAME, Counter::NAME],
    ] {
        let rows = |give: i64| {
            let mut consumer = node("c", None, Some((order[0], false)), r#"{"need":"counter"}"#);
            if let Row::Plugin { spec, .. } = &mut consumer {
                std::sync::Arc::get_mut(spec).unwrap().inject =
                    Cow::Owned(order.map(Inject::new).to_vec());
            }
            let relay = node("r", Some(Relayed::NAME), None, r#"{"relay":true}"#);
            vec![provider(give), relay, consumer]
        };
        let (mut k, mut now) = booted(&rows(1));
        for _ in 0..7 {
            let _ = commit(&mut k, &mut now, rows(-1));
        }
        assert_eq!(commit(&mut k, &mut now, rows(1)), Ok(()), "{order:?}");
    }
}

#[test]
fn a_providers_config_tells_attempts_apart_whether_optional_and_after_the_switch() {
    for optional in [false, true] {
        let rows = |give: i64| {
            let needs = Some(("counter", optional));
            vec![provider(give), node("c", None, needs, READ)]
        };
        let (mut k, mut now) = booted(&rows(1));
        for _ in 0..7 {
            let _ = commit(&mut k, &mut now, rows(-1));
        }
        assert_eq!(commit(&mut k, &mut now, rows(1)), Ok(()), "可選={optional}");
        assert_eq!(commit(&mut k, &mut now, rows(2)), Ok(()), "可選={optional}");
        assert_eq!(
            health(&k, "c"),
            Health::Active,
            "可選={optional}：換另一份好設定"
        );
        assert_eq!(value_seen(1), 2);
    }
}
