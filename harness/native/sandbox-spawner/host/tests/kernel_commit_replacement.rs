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
    Plugin, PluginError, Policy, Provision, RetryBudget, RetryLimits, Row, Rule, Scope, Spec,
    Subject, Tree, Version,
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

fn waiting(service: &str) -> Health {
    Health::Waiting {
        missing: vec![service.to_string()],
    }
}

/// 只列沒有穩定的列，照名字排。
fn unstable(error: &str) -> Vec<&str> {
    let mut rows: Vec<&str> = error
        .strip_prefix("沒有穩定成 ACTIVE：")
        .unwrap_or_else(|| panic!("不是沒穩定的失敗：{error}"))
        .split('、')
        .collect();
    rows.sort_unstable();
    rows
}

fn with_spec(row: Row, change: impl FnOnce(&mut Spec)) -> Row {
    let Row::Plugin {
        mut spec,
        config,
        disabled,
    } = row
    else {
        unreachable!("只改插件列")
    };
    change(std::sync::Arc::make_mut(&mut spec));
    Row::Plugin {
        spec,
        config,
        disabled,
    }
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

/// 舊提供者這次要收掉的，候選一律不綁它；沒有要收掉的照舊綁得到。
#[test]
fn a_candidate_never_binds_a_provider_this_commit_removes() {
    let changed = consumer(READ_2);
    let cases: [(&str, Vec<Row>, Option<i64>); 5] = [
        ("提供者拿掉", vec![changed.clone()], None),
        (
            "替代列不再宣告提供它",
            vec![node("p", None, None, "{}"), changed.clone()],
            None,
        ),
        (
            "替代列宣告的是別的服務",
            vec![node("p", Some("relayed"), None, "{}"), changed.clone()],
            None,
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
            None,
        ),
        (
            "新加的列宣告提供它，但舊提供者沒有要收掉",
            vec![
                provider(1),
                changed.clone(),
                node("q", Some("counter"), None, "{}"),
            ],
            Some(1),
        ),
    ];
    for (what, rows, seen) in cases {
        let (mut k, mut now) = booted(&[provider(1), consumer(READ)]);
        SEEN.with(|s| s.borrow_mut().clear());
        assert_eq!(commit(&mut k, &mut now, rows), Ok(()), "{what}");
        assert_eq!(SEEN.with(|s| s.borrow().get(&2).copied()), seen, "{what}");
        let expected = seen.map_or_else(|| waiting("counter"), |_| Health::Active);
        assert_eq!(health(&k, "c"), expected, "{what}");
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

/// 提供者改壞、`c` 因此掛失敗的樹。
fn broken(rows: impl Fn(i64) -> Vec<Row>) -> (Booting, Instant) {
    let (mut k, mut now) = booted(&rows(1));
    commit(&mut k, &mut now, rows(-1)).expect("提供者自己起得來");
    assert!(matches!(health(&k, "c"), Health::Failed(_)));
    (k, now)
}

#[test]
fn removing_a_broken_provider_leaves_its_consumer_waiting_until_it_is_added_back() {
    let (mut k, mut now) = broken(|give| vec![provider(give), consumer(READ)]);
    k.set_log(|line| support::log(line));
    support::take_log();
    assert_eq!(commit(&mut k, &mut now, vec![consumer(READ)]), Ok(()));
    assert_eq!(health(&k, "c"), waiting("counter"));
    let told: Vec<String> = support::take_log()
        .into_iter()
        .filter(|line| line.contains("counter"))
        .collect();
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0].contains("c "), "{told:?}");

    let before = k.report();
    assert_eq!(commit(&mut k, &mut now, vec![consumer(READ)]), Ok(()));
    assert_eq!(k.report(), before, "同一份再送一次");
    assert_eq!(support::take_log(), Vec::<String>::new());

    let back = vec![provider(2), consumer(READ)];
    assert_eq!(commit(&mut k, &mut now, back), Ok(()));
    assert_eq!(health(&k, "c"), Health::Active);
    assert_eq!(value_seen(1), 2);
}

#[test]
fn an_optional_consumer_of_a_removed_broken_provider_runs_without_it() {
    let optional = || node("c", None, Some(("counter", true)), READ);
    let (mut k, mut now) = broken(|give| vec![provider(give), optional()]);
    k.set_log(|line| support::log(line));
    support::take_log();
    SEEN.with(|s| s.borrow_mut().clear());
    assert_eq!(commit(&mut k, &mut now, vec![optional()]), Ok(()));
    assert_eq!(health(&k, "c"), Health::Active);
    assert_eq!(SEEN.with(|s| s.borrow().get(&1).copied()), None);
    assert_eq!(support::take_log(), Vec::<String>::new());
}

/// `c` 依賴 `counter`、提供 `relayed`；`d` 依賴 `relayed`。
fn relay(name: &'static str, tag: i64) -> Row {
    node(
        name,
        Some("relayed"),
        Some(("counter", false)),
        &format!(r#"{{"need":"counter","relay":true,"tag":{tag}}}"#),
    )
}

fn end_of_chain(tag: i64) -> Row {
    node(
        "d",
        None,
        Some(("relayed", false)),
        &format!(r#"{{"need":"relayed","tag":{tag}}}"#),
    )
}

#[test]
fn a_whole_chain_waits_when_the_provider_at_its_head_is_removed() {
    let changed = || vec![end_of_chain(4), relay("c", 3)];
    for (what, before) in [
        (
            "兩列都改",
            vec![provider(1), relay("c", 1), end_of_chain(2)],
        ),
        ("兩列都是新加的", vec![provider(1)]),
    ] {
        let (mut k, mut now) = booted(&before);
        k.set_log(|line| support::log(line));
        support::take_log();
        assert_eq!(commit(&mut k, &mut now, changed()), Ok(()), "{what}");
        assert_eq!(health(&k, "c"), waiting("counter"), "{what}");
        assert_eq!(health(&k, "d"), waiting("relayed"), "{what}");
        assert_eq!(support::take_log().len(), 2, "{what}：兩列各一行");

        let back = [vec![provider(5)], changed()].concat();
        assert_eq!(commit(&mut k, &mut now, back), Ok(()), "{what}");
        assert_eq!(value_seen(4), 5, "{what}");
    }
}

#[test]
fn a_row_broken_for_another_reason_still_fails_the_commit_and_only_it_is_named() {
    let new = |name, provides, needs| node(name, provides, Some((needs, false)), "{}");
    let versioned = |row, range| {
        with_spec(row, |spec| {
            spec.inject.to_mut()[0].range = Some(Cow::Borrowed(range))
        })
    };
    let cases: [(&str, Vec<Row>, &[&str]); 5] = [
        ("依賴名打錯", vec![new("x", None, "countre")], &["x"]),
        (
            "兩列互缺",
            vec![
                new("x", Some("left"), "right"),
                new("y", Some("right"), "left"),
            ],
            &["x", "y"],
        ),
        (
            "拿掉的提供者本來就不合它要的版本",
            vec![versioned(new("x", None, "counter"), "^2.0.0")],
            &["x"],
        ),
        (
            "新的提供者自己缺依賴，等它的列也不放行",
            vec![new("x", Some("extra"), "countre"), new("y", None, "extra")],
            &["x", "y"],
        ),
        (
            "除了拿掉的那一個，還缺別的",
            vec![with_spec(new("x", None, "counter"), |spec| {
                spec.inject.to_mut().push(Inject::new("countre"))
            })],
            &["x"],
        ),
    ];
    for (what, extra, blamed) in cases {
        let (mut k, mut now) = broken(|give| vec![provider(give), consumer(READ)]);
        let before = k.report();
        let error = commit(&mut k, &mut now, [vec![consumer(READ)], extra].concat())
            .expect_err("有別的列壞了");
        assert_eq!(unstable(&error), blamed, "{what}");
        assert_eq!(k.report(), before, "{what}");
    }
}

#[test]
fn a_replacement_that_lacks_a_dependency_does_not_count_as_removed() {
    let (mut k, mut now) = broken(|give| vec![provider(give), consumer(READ)]);
    let replacement = node("q", Some("counter"), Some(("countre", false)), "{}");
    let error = commit(&mut k, &mut now, vec![replacement, consumer(READ)]).expect_err("q 缺依賴");
    assert_eq!(unstable(&error), ["c", "q"]);
}

#[test]
fn two_rows_that_need_each_other_do_not_ride_on_the_removed_provider() {
    let (mut k, mut now) = broken(|give| vec![provider(give), consumer(READ)]);
    let rows = vec![
        node("x", Some("counter"), Some(("relayed", false)), "{}"),
        node("y", Some("relayed"), Some(("counter", false)), "{}"),
    ];
    let error = commit(&mut k, &mut now, rows).expect_err("x 與 y 互缺");
    assert_eq!(unstable(&error), ["x", "y"]);
}

#[test]
fn an_ambiguous_dependency_still_fails_when_a_third_provider_is_removed() {
    let shared = |name, give: i64| {
        let config = format!(r#"{{"give":{give},"share":"t/a"}}"#);
        node(name, Some("counter"), None, &config)
    };
    let staying = || {
        vec![
            owned("u", "t", vec![shared("q", 2)]),
            owned("v", "t/b", vec![shared("r", 3)]),
        ]
    };
    let (mut k, mut now) = booted(&[vec![shared("p", 1)], staying()].concat());
    let team = owned("g", "t/a", vec![consumer(READ)]);
    let rows = [staying(), vec![team]].concat();
    let error = commit(&mut k, &mut now, rows).expect_err("q 與 r 分不出來");
    assert_eq!(unstable(&error), ["c"]);
}

#[test]
fn removing_one_of_two_providers_binds_the_one_that_stays() {
    let shared = node(
        "p",
        Some("counter"),
        None,
        r#"{"give":1,"share":"tenant/a"}"#,
    );
    let team = |rows| owned("g", "tenant/a", rows);
    let q = || node("q", Some("counter"), None, r#"{"give":9}"#);
    let (mut k, mut now) = booted(&[shared, team(vec![q()])]);
    let rows = vec![team(vec![q(), consumer(READ)])];
    assert_eq!(commit(&mut k, &mut now, rows), Ok(()));
    assert_eq!(value_seen(1), 9);
}

#[test]
fn a_provider_that_failed_itself_counts_through_what_it_declared() {
    let bad = || node("p", Some("counter"), None, r#"{"boom":true}"#);
    let (mut k, mut now) = broken(|give| vec![provider(give), consumer(READ)]);
    commit(&mut k, &mut now, vec![bad(), consumer(READ)]).expect_err("p 起不來");

    let (mut k, mut now) = booted(&[bad(), consumer(READ)]);
    assert!(matches!(health(&k, "p"), Health::Failed(_)));
    let changed = vec![consumer(READ_2)];
    assert_eq!(commit(&mut k, &mut now, changed), Ok(()));
    assert_eq!(health(&k, "c"), waiting("counter"));
}

#[test]
fn a_provider_out_of_retries_can_be_removed() {
    let (mut k, mut now) = broken(|give| vec![provider(give), consumer(READ)]);
    k.set_retry_budget(RetryBudget::new(RetryLimits {
        per_window: 0,
        ..RetryLimits::default()
    }));
    let p = find(&k, "p");
    k.revoke(&[p]);
    settle(&mut k, &mut now);
    k.drain_events();
    assert!(
        matches!(health(&k, "p"), Health::Failed(why) if why.contains("重試預算用完")),
        "{:?}",
        health(&k, "p")
    );
    assert_eq!(commit(&mut k, &mut now, vec![consumer(READ)]), Ok(()));
    assert_eq!(health(&k, "c"), waiting("counter"));
}

#[test]
fn what_a_removed_row_really_provides_counts_even_undeclared() {
    let undeclared = |give: i64| node("p", None, None, &format!(r#"{{"give":{give}}}"#));
    let (mut k, mut now) = broken(|give| vec![undeclared(give), consumer(READ)]);
    assert_eq!(commit(&mut k, &mut now, vec![consumer(READ)]), Ok(()));
    assert_eq!(health(&k, "c"), waiting("counter"));
}

#[test]
fn a_replacement_that_appears_late_is_bound_before_the_switch() {
    let undeclared = node("q", None, None, r#"{"give":7}"#);
    for (what, replacement) in [
        ("沒宣告 provides", undeclared.clone()),
        ("在這次新加的 group 裡", owned("g", "", vec![undeclared])),
        (
            "在 group 裡而且有宣告",
            owned(
                "g",
                "",
                vec![node("q", Some("counter"), None, r#"{"give":7}"#)],
            ),
        ),
    ] {
        let (mut k, mut now) = broken(|give| vec![provider(give), consumer(READ)]);
        k.set_log(|line| support::log(line));
        support::take_log();
        let rows = vec![consumer(READ), replacement];
        assert_eq!(commit(&mut k, &mut now, rows), Ok(()), "{what}");
        assert_eq!(value_seen(1), 7, "{what}");
        assert_eq!(support::take_log(), Vec::<String>::new(), "{what}");
    }
}

#[test]
fn a_required_row_is_never_switched_in_while_it_waits() {
    let required = |row| with_spec(row, |spec| spec.required = true);
    let good = || {
        vec![
            provider(1),
            required(consumer(READ)),
            node("e", None, None, "{}"),
        ]
    };
    let (mut k, mut now) = booted(&good());
    let bad = vec![provider(-1), required(consumer(READ))];
    commit(&mut k, &mut now, bad).expect("提供者自己起得來");
    let before = k.report();
    let gone = vec![required(consumer(READ))];
    let error = commit(&mut k, &mut now, gone).expect_err("必掛的列缺依賴");
    assert_eq!(unstable(&error), ["c"]);
    assert_eq!(k.report(), before);
    assert_eq!(commit(&mut k, &mut now, good()), Ok(()));
    assert_eq!(k.check_required(), Ok(()));

    let chain = vec![required(relay("c", 1)), end_of_chain(2)];
    let (mut k, mut now) = booted(&[provider(1)]);
    let error = commit(&mut k, &mut now, chain).expect_err("必掛的列缺依賴");
    assert_eq!(unstable(&error), ["c", "d"]);
}

#[test]
fn a_waiting_row_does_not_bind_the_old_provider_while_its_group_is_closing() {
    let early = r#"{"give":-1,"early":true,"share":""}"#;
    let old = owned("g", "", vec![node("p", Some("counter"), None, early)]);
    let both = with_spec(node("c", None, Some(("counter", false)), READ), |spec| {
        spec.inject.to_mut().push(Inject::new("relayed"))
    });
    let (mut k, mut now) = booted(&[old]);
    let rows = vec![node("r", Some("relayed"), None, r#"{"relay":true}"#), both];
    assert_eq!(commit(&mut k, &mut now, rows), Ok(()));
    assert_eq!(health(&k, "c"), waiting("counter"));
}

/// 記錄現況：提供者已經不在樹上之後，再改等它的那一列，仍整份退回。
#[test]
fn changing_a_row_that_already_waits_still_fails_the_commit() {
    let (mut k, mut now) = broken(|give| vec![provider(give), consumer(READ)]);
    commit(&mut k, &mut now, vec![consumer(READ)]).unwrap();
    let error = commit(&mut k, &mut now, vec![consumer(READ_2)]).expect_err("沒有要收掉的提供者");
    assert_eq!(unstable(&error), ["c"]);
    assert_eq!(health(&k, "c"), waiting("counter"));
}

/// 拿掉的提供者本來就給不了 `c` 的，不算數；給得了的那一種放行。
#[test]
fn only_a_removed_provider_the_row_could_have_bound_counts() {
    let failed = r#"{"boom":true}"#;
    let live = r#"{"give":1}"#;
    let to_a = r#"{"give":1,"share":"tenant/a"}"#;
    let allow = |provider: &str| Policy {
        rules: vec![Rule {
            consumer: Consumer::Plugin {
                name: "c".to_string(),
                subject: Subject::root(),
            },
            service: Counter::NAME.to_string(),
            provider: Some(provider.to_string()),
            scope: Scope::all(),
        }],
    };
    let cases = [
        ("起著、別的主體、沒共享", "tenant/b", live, None, false),
        ("起著、別的主體、共享給它", "tenant/b", to_a, None, true),
        ("失敗了、別的主體", "tenant/b", failed, None, false),
        ("失敗了、同主體", "tenant/a", failed, None, true),
        ("起著、政策不准", "tenant/a", live, Some("other"), false),
        ("起著、政策准", "tenant/a", live, Some("p"), true),
        ("失敗了、政策不准", "tenant/a", failed, Some("other"), false),
        ("失敗了、政策准", "tenant/a", failed, Some("p"), true),
    ];
    for (what, subject, config, policy, released) in cases {
        let mut now = Instant::now();
        let mut k = Booting::new(Limits::default(), now);
        k.set_log(|_| {});
        if let Some(provider) = policy {
            k.set_policy(allow(provider)).unwrap();
        }
        let p = node("p", Some("counter"), None, config);
        k.load(k.root(), &[owned("old", subject, vec![p])]).unwrap();
        settle(&mut k, &mut now);
        k.drain_events();
        let rows = vec![owned("g", "tenant/a", vec![consumer(READ)])];
        let result = commit(&mut k, &mut now, rows);
        if released {
            assert_eq!(result, Ok(()), "{what}");
            assert_eq!(health(&k, "c"), waiting("counter"), "{what}");
        } else {
            assert_eq!(unstable(&result.expect_err(what)), ["c"], "{what}");
        }
    }
}

#[test]
fn a_wired_candidate_only_counts_the_row_it_is_wired_to() {
    for (target, released) in [("p", true), ("other", false)] {
        let other = || node("other", None, None, "{}");
        let (mut k, mut now) = booted(&[provider(1), other()]);
        k.commit(&Tree::new(vec![other(), consumer(READ)])).unwrap();
        let (c, provider) = (find(&k, "c"), find(&k, target));
        k.wire(c, "counter", provider).unwrap();
        settle(&mut k, &mut now);
        let switched = k
            .drain_events()
            .iter()
            .any(|e| matches!(e, KernelEvent::Committed { .. }));
        assert_eq!(switched, released, "{target}");
    }
}

#[test]
fn a_row_waits_for_every_candidate_that_would_provide_the_service() {
    let (mut k, mut now) = booted(&[provider(1)]);
    let lacking = node("q", Some("relayed"), Some(("countre", false)), "{}");
    let rows = vec![relay("c", 1), lacking, end_of_chain(2)];
    let error = commit(&mut k, &mut now, rows).expect_err("q 缺依賴");
    assert_eq!(unstable(&error), ["d", "q"]);
}

#[test]
fn a_row_that_was_already_waiting_is_not_reported_again() {
    let bad = node("p", Some("counter"), None, r#"{"boom":true}"#);
    let (mut k, mut now) = booted(&[bad, consumer(READ)]);
    assert_eq!(health(&k, "c"), waiting("counter"));
    k.set_log(|line| support::log(line));
    support::take_log();
    assert_eq!(commit(&mut k, &mut now, vec![consumer(READ)]), Ok(()));
    assert_eq!(support::take_log(), Vec::<String>::new());
}

#[test]
fn a_removed_provider_only_counts_within_the_version_range() {
    let live = r#"{"give":1,"version":"1.2.0"}"#;
    let failed = r#"{"boom":true}"#;
    let cases = [
        ("起著、合範圍", live, "^1.0.0", true),
        ("起著、不合範圍", live, "^2.0.0", false),
        ("起著、沒有版本", r#"{"give":1}"#, "^1.0.0", false),
        ("失敗了、宣告的版本合範圍", failed, "^1.0.0", true),
        ("失敗了、宣告的版本不合", failed, "^2.0.0", false),
    ];
    for (what, config, range, released) in cases {
        let (mut k, mut now) = booted(&[node("p", Some("counter"), None, config)]);
        let row = with_spec(consumer(READ), |spec| {
            let inject = spec.inject.to_mut();
            inject[0].range = Some(Cow::Borrowed(range));
            inject.push(Inject::with_range("elsewhere", "^9.0.0").optional());
        });
        let result = commit(&mut k, &mut now, vec![row]);
        assert_eq!(result.is_ok(), released, "{what}：{result:?}");
    }
}

/// 還在樹上、自己也在等的列，不算拿掉的提供者（隔一層的在 #4406）。
#[test]
fn a_row_that_stays_and_waits_does_not_excuse_the_row_below_it() {
    let stuck = || node("m", Some("relayed"), Some(("countre", false)), "{}");
    let (mut k, mut now) = booted(&[provider(1), stuck()]);
    let rows = vec![stuck(), end_of_chain(1)];
    let error = commit(&mut k, &mut now, rows).expect_err("m 還在等");
    assert_eq!(unstable(&error), ["d"]);
}

struct Parent;

impl Plugin for Parent {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        let Row::Plugin { spec, config, .. } = provider(1) else {
            unreachable!("provider 是插件列")
        };
        cx.plugin(&spec, config)?;
        cx.provide(Relayed(1))?;
        Ok(Applied::Done)
    }
}

#[test]
fn a_waiting_row_does_not_bind_a_child_whose_parent_is_still_unloading() {
    let build = |_: &Value| -> Result<Box<dyn Plugin>, ConfigError> { Ok(Box::new(Parent)) };
    let parent = Row::Plugin {
        spec: std::sync::Arc::new(Spec::fixed("parent", &[], false, build)),
        config: cfg("{}"),
        disabled: false,
    };
    let holds_parent = node("o", None, Some(("relayed", false)), "{}");
    let (mut k, mut now) = booted(&[parent, holds_parent.clone()]);
    SEEN.with(|s| s.borrow_mut().clear());
    let both = with_spec(consumer(READ), |spec| {
        spec.inject.to_mut().push(Inject::new("relayed").optional())
    });
    let rows = vec![holds_parent, both];
    assert_eq!(commit(&mut k, &mut now, rows), Ok(()));
    assert_eq!(health(&k, "c"), waiting("counter"));
    assert_eq!(SEEN.with(|s| s.borrow().get(&1).copied()), None);
}

#[test]
fn a_row_that_loses_two_services_is_reported_with_both() {
    let two = with_spec(consumer(READ), |spec| {
        spec.inject.to_mut().push(Inject::new("relayed"))
    });
    let other = node("r", Some("relayed"), None, r#"{"relay":true}"#);
    let (mut k, mut now) = booted(&[provider(1), other]);
    k.set_log(|line| support::log(line));
    support::take_log();
    assert_eq!(commit(&mut k, &mut now, vec![two]), Ok(()));
    let told = support::take_log();
    assert_eq!(told.len(), 1, "{told:?}");
    for service in ["counter", "relayed"] {
        assert!(told[0].contains(service), "{told:?}");
    }
}
