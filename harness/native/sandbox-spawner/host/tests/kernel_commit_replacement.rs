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
    Applied, Booting, ConfigError, Consumer, Cx, Event, Health, Inject, Interval, Kernel,
    KernelEvent, Limits, Plugin, PluginError, Policy, Provision, Range, RetryBudget, RetryLimits,
    Row, Rule, Scope, Spec, State, Subject, Tree, Version,
};

use support::{cfg, find, owned, Counter};

struct Relayed(i64);
impl Service for Relayed {
    const NAME: &'static str = "relayed";
}

struct Passed(i64);
impl Service for Passed {
    const NAME: &'static str = "passed";
}

struct Carried;
impl Service for Carried {
    const NAME: &'static str = "carried";
}

struct Node {
    tag: i64,
    give: Option<i64>,
    relay: bool,
    pass: bool,
    need: Option<&'static str>,
    hang: bool,
    boom: bool,
    version: Option<String>,
    share: Option<String>,
    early: bool,
    /// 多等幾次 poll 才起來。
    slow: i64,
    left: i64,
    /// 沒帶到依賴時當成讀到壞值。
    must: bool,
    carry: bool,
}

fn build(value: &Value) -> Result<Box<dyn Plugin>, ConfigError> {
    let mut f = Fields::new(value)?;
    let node = Node {
        tag: f.opt_int("tag")?.unwrap_or(0),
        give: f.opt_int("give")?,
        relay: f.opt_bool("relay")?.unwrap_or(false),
        pass: f.opt_bool("pass")?.unwrap_or(false),
        need: match f.opt_str("need")? {
            Some("counter") => Some(Counter::NAME),
            Some("relayed") => Some(Relayed::NAME),
            Some("passed") => Some(Passed::NAME),
            _ => None,
        },
        hang: f.opt_bool("hang")?.unwrap_or(false),
        boom: f.opt_bool("boom")?.unwrap_or(false),
        version: f.opt_str("version")?.map(str::to_string),
        share: f.opt_str("share")?.map(str::to_string),
        early: f.opt_bool("early")?.unwrap_or(false),
        slow: f.opt_int("slow")?.unwrap_or(0),
        left: 0,
        must: f.opt_bool("must")?.unwrap_or(false),
        carry: f.opt_bool("carry")?.unwrap_or(false),
    };
    f.finish()?;
    Ok(Box::new(node))
}

impl Plugin for Node {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        self.left = self.slow;
        if let (true, Some(v), Some(share)) = (self.early, self.give, &self.share) {
            cx.provide_shared(Counter(v), &Subject::parse(share).unwrap())?;
        }
        Ok(Applied::Pending)
    }

    fn poll(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        if self.hang {
            return Ok(Applied::Pending);
        }
        if self.left > 0 {
            self.left -= 1;
            return Ok(Applied::Pending);
        }
        let seen = match self.need {
            Some(Counter::NAME) => cx.service::<Counter>().ok().map(|c| c.0),
            Some(Relayed::NAME) => cx.service::<Relayed>().ok().map(|c| c.0),
            Some(Passed::NAME) => cx.service::<Passed>().ok().map(|c| c.0),
            _ => None,
        };
        if let Some(v) = seen {
            SEEN.with(|s| s.borrow_mut().insert(self.tag, v));
        }
        let seen = seen.or(self.must.then_some(-1));
        if self.boom || (!self.relay && !self.pass && seen.is_some_and(|v| v < 0)) {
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
        if self.pass {
            cx.provide(Passed(seen.unwrap_or(0)))?;
        }
        if self.carry {
            cx.provide(Carried)?;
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
    let (mut k, mut now) = booted(&rows(-1));
    assert!(matches!(health(&k, "c"), Health::Failed(_)));
    commit(&mut k, &mut now, rows(2)).expect("改回好設定");
    for name in ["c", "d"] {
        assert_eq!(health(&k, name), Health::Active, "{name}");
    }
    for tag in [1, 2] {
        assert_eq!(value_seen(tag), 2, "{tag}");
    }
    commit(&mut k, &mut now, rows(-1)).expect_err("c 與 d 掛失敗");
    commit(&mut k, &mut now, rows(3)).expect("再改壞再改回");
    assert_eq!(value_seen(1), 3);
}

#[test]
fn a_replacement_under_another_name_is_waited_for() {
    let (mut k, mut now) = booted(&[provider(-1), consumer(READ)]);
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
    let (mut k, mut now) = booted(&[provider(-1), optional(READ)]);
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
    let (mut k, mut now) = booted(&rows(-1, 0));
    commit(&mut k, &mut now, rows(2, 2)).expect("三列都有變");
    assert_eq!(health(&k, "e"), Health::Active);
    assert_eq!(value_seen(22), 2);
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

/// `^<major>.0.0`。
fn caret(major: u64) -> Range {
    let at = |major| Version {
        major,
        minor: 0,
        patch: 0,
    };
    Range {
        text: format!("^{major}.0.0").into(),
        intervals: vec![Interval {
            lo: at(major),
            hi: Some(at(major + 1)),
        }]
        .into(),
    }
}

fn ranged(give: i64, version: &str, consumer_config: &str) -> Vec<Row> {
    let Row::Plugin { spec, config, .. } = consumer(consumer_config) else {
        unreachable!("consumer 是插件列")
    };
    let mut spec = Spec::clone(&spec);
    spec.inject.to_mut()[0].range = Some(caret(1));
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
    let (mut k, mut now) = booted(&fan(-1, 6));
    assert_eq!(commit(&mut k, &mut now, fan(1, 6)), Ok(()));
}

#[test]
fn a_good_provider_is_taken_back_after_the_bad_one_was_reopened() {
    let (mut k, mut now) = booted(&fan(-1, 1));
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
        let (mut k, mut now) = booted(&rows(-1));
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
        let (mut k, mut now) = booted(&rows(-1));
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

/// 提供者起著、給的是壞值，`c` 因此掛失敗的樹。啟動時的第一次填樹不整份退回，所以走得到。
fn broken(rows: impl Fn(i64) -> Vec<Row>) -> (Booting, Instant) {
    let (k, now) = booted(&rows(-1));
    assert_eq!(health(&k, "p"), Health::Active, "提供者自己起得來");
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

fn lacks(name: &'static str, provides: Option<&'static str>, needs: &'static str) -> Row {
    node(name, provides, Some((needs, false)), "{}")
}

fn versioned(row: Row, major: u64) -> Row {
    with_spec(row, |spec| {
        spec.inject.to_mut()[0].range = Some(caret(major))
    })
}

/// 提交之後樹上停在等待的列與各自缺的服務，照名字排。
fn all_waiting(k: &Kernel) -> Vec<(String, Vec<String>)> {
    let mut rows: Vec<_> = k
        .report()
        .into_iter()
        .filter_map(|row| match row.health {
            Health::Waiting { missing } => Some((row.name, missing)),
            _ => None,
        })
        .collect();
    rows.sort();
    rows
}

type Waits = &'static [(&'static str, &'static [&'static str])];

/// 提供者在的時候是什麼樣子，換成哪一份，換完哪幾列在等什麼。
fn lacking_trees() -> Vec<(&'static str, Vec<Row>, Vec<Row>, Waits)> {
    vec![
        (
            "拿掉提供者",
            vec![provider(1), consumer(READ)],
            vec![consumer(READ)],
            &[("c", &["counter"])],
        ),
        (
            "隔一層",
            vec![provider(1), relay("c", 1), end_of_chain(2)],
            vec![relay("c", 1), end_of_chain(2)],
            &[("c", &["counter"]), ("d", &["relayed"])],
        ),
        (
            "服務名打錯的新列",
            vec![provider(1), consumer(READ)],
            vec![provider(1), consumer(READ), lacks("x", None, "countre")],
            &[("x", &["countre"])],
        ),
        (
            "原本起著的列改成要沒有人提供的服務",
            vec![provider(1), consumer(READ)],
            vec![lacks("p", Some("counter"), "countre"), consumer(READ)],
            &[("c", &["counter"]), ("p", &["countre"])],
        ),
        (
            "拿掉的提供者本來就不合它要的版本",
            vec![provider(1)],
            vec![versioned(lacks("x", None, "counter"), 2)],
            &[("x", &["counter"])],
        ),
        (
            "新的提供者自己缺依賴",
            vec![provider(1)],
            vec![
                lacks("y", None, "extra"),
                lacks("x", Some("extra"), "countre"),
            ],
            &[("x", &["countre"]), ("y", &["extra"])],
        ),
        (
            "除了拿掉的那一個，還缺別的",
            vec![provider(1)],
            vec![with_spec(lacks("x", None, "counter"), |spec| {
                spec.inject.to_mut().push(Inject::new("countre"))
            })],
            &[("x", &["counter", "countre"])],
        ),
        (
            "本來就在等的列沒動，新加的列靠它",
            vec![lacks("m", Some("relayed"), "countre")],
            vec![lacks("m", Some("relayed"), "countre"), end_of_chain(1)],
            &[("d", &["relayed"]), ("m", &["countre"])],
        ),
        (
            "改一列本來就在等的",
            vec![consumer(READ)],
            vec![consumer(READ_2)],
            &[("c", &["counter"])],
        ),
        (
            "靠一列馬上要停下來的",
            vec![provider(1), relay("c", 1)],
            vec![relay("c", 1), end_of_chain(2)],
            &[("c", &["counter"]), ("d", &["relayed"])],
        ),
        (
            "兩個提供者都只是缺服務",
            vec![provider(1)],
            vec![
                relay("c", 1),
                lacks("q", Some("relayed"), "countre"),
                end_of_chain(2),
            ],
            &[
                ("c", &["counter"]),
                ("d", &["relayed"]),
                ("q", &["countre"]),
            ],
        ),
        (
            "在等的列一直綁不上的那個提供者也拿掉了",
            vec![
                provider(1),
                versioned(lacks("m", Some("relayed"), "counter"), 2),
            ],
            vec![
                versioned(lacks("m", Some("relayed"), "counter"), 2),
                end_of_chain(1),
            ],
            &[("d", &["relayed"]), ("m", &["counter"])],
        ),
        (
            "在等的列缺的這次補上，新加的列靠它",
            vec![relay("c", 1)],
            vec![relay("c", 1), provider(1), end_of_chain(2)],
            &[],
        ),
        (
            "選配依賴的版本不合不影響放行",
            vec![provider(1)],
            vec![
                provider(1),
                with_spec(lacks("x", None, "countre"), |spec| {
                    spec.inject
                        .to_mut()
                        .push(Inject::with_range("counter", caret(9)).optional())
                }),
            ],
            &[("x", &["countre"])],
        ),
        (
            "自己提供的不算別的列",
            vec![provider(1)],
            vec![lacks("x", Some("counter"), "counter")],
            &[("x", &["counter"])],
        ),
    ]
}

#[test]
fn the_same_rows_wait_from_an_empty_tree_and_from_the_old_one() {
    for (what, before, rows, waits) in lacking_trees() {
        let expected: Vec<(String, Vec<String>)> = waits
            .iter()
            .map(|(name, missing)| {
                let missing = missing.iter().map(|s| s.to_string()).collect();
                (name.to_string(), missing)
            })
            .collect();
        for (from, start) in [("空樹", Vec::new()), ("舊樹", before)] {
            let (mut k, mut now) = booted(&start);
            assert_eq!(
                commit(&mut k, &mut now, rows.clone()),
                Ok(()),
                "{what}，從{from}"
            );
            assert_eq!(all_waiting(&k), expected, "{what}，從{from}");
        }
    }
}

/// 主體被封住的候選再也不會 apply：不擋別的列，也不講成缺服務。
#[test]
fn a_sealed_candidate_neither_fails_the_commit_nor_counts_as_lacking() {
    let (mut k, mut now) = booted(&[provider(1)]);
    k.set_log(|line| support::log(line));
    support::take_log();
    let team = owned("g", "t/a", vec![consumer(READ)]);
    let slow = node("e", None, None, r#"{"slow":3}"#);
    k.commit(&Tree::new(vec![provider(1), team, slow])).unwrap();
    k.run(now);
    k.seal(&Subject::parse("t/a").unwrap());
    settle(&mut k, &mut now);
    let events = k.drain_events();
    let committed = |e: &KernelEvent| matches!(e, KernelEvent::Committed { .. });
    assert!(events.iter().any(committed), "{events:?}");
    assert_eq!(health(&k, "e"), Health::Active);
    assert_eq!(support::take_log(), Vec::<String>::new());
}

#[test]
fn a_row_that_only_optionally_needs_a_stopping_row_is_not_reported_as_lacking() {
    let (mut k, mut now) = booted(&[provider(1), relay("n", 1)]);
    k.set_log(|line| support::log(line));
    support::take_log();
    let x = node("x", None, Some(("relayed", true)), "{}");
    assert_eq!(commit(&mut k, &mut now, vec![relay("n", 1), x]), Ok(()));
    assert_eq!(health(&k, "x"), Health::Active);
    assert_eq!(support::take_log(), Vec::<String>::new());
}

/// 有提供者卻綁不上、或必要依賴繞成一圈的：從哪一棵樹換過去都整份退回，舊樹不動。
#[test]
fn a_row_whose_provider_is_there_but_unusable_fails_from_either_tree() {
    let stale = || versioned(relay("n", 1), 1);
    let old = |version| {
        let config = format!(r#"{{"give":1,"version":"{version}"}}"#);
        with_spec(node("p", Some("counter"), None, &config), |spec| {
            spec.provides.to_mut()[0].version = Version::parse(version).unwrap();
        })
    };
    let both_shared = || -> Vec<Row> {
        let shared = |name, give: i64| {
            let config = format!(r#"{{"give":{give},"share":"t/a"}}"#);
            node(name, Some("counter"), None, &config)
        };
        vec![
            owned("u", "t", vec![shared("q", 2)]),
            owned("v", "t/b", vec![shared("r", 3)]),
        ]
    };
    let ambiguous = |more: Vec<Row>| {
        let rows = [vec![relay("m", 1)], more].concat();
        vec![owned("g", "t/a", rows)]
    };
    // n 同時靠 counter 與 passed；provider 換成要靠 d 的，d 又靠 n。
    let both = || {
        with_spec(relay("n", 1), |spec| {
            spec.inject.to_mut().push(Inject::new("passed"))
        })
    };
    type Case = (
        &'static str,
        Vec<Row>,
        Vec<Row>,
        &'static [&'static str],
        &'static [&'static str],
    );
    let cases: Vec<Case> = vec![
        (
            "兩列互缺",
            vec![provider(1)],
            vec![
                lacks("x", Some("left"), "right"),
                lacks("y", Some("right"), "left"),
            ],
            &["x", "y"],
            &["x", "y"],
        ),
        (
            "跟一列本來就在等、這次沒動的繞成圈",
            vec![lacks("m", Some("left"), "right")],
            vec![
                lacks("m", Some("left"), "right"),
                lacks("d", Some("right"), "left"),
            ],
            &["d", "m"],
            &["d"],
        ),
        (
            "兩個提供者，一個只是缺服務、一個在圈裡",
            vec![],
            vec![
                relay("c", 1),
                lacks("q", Some("relayed"), "right"),
                lacks("r", Some("right"), "relayed"),
                end_of_chain(1),
            ],
            &["d", "q", "r"],
            &["d", "q", "r"],
        ),
        (
            "起著的提供者版本不合",
            vec![old("1.0.0")],
            vec![old("1.0.0"), versioned(consumer(READ), 2)],
            &["c"],
            &["c"],
        ),
        (
            "缺的一個沒有人提供，另一個版本不合",
            vec![old("1.0.0")],
            vec![
                old("1.0.0"),
                with_spec(versioned(consumer(READ), 2), |spec| {
                    spec.inject.to_mut().push(Inject::new("countre"))
                }),
            ],
            &["c"],
            &["c"],
        ),
        (
            "宣告了卻沒有真的提供",
            vec![],
            vec![node("p", Some("counter"), None, "{}"), consumer(READ)],
            &["c"],
            &["c"],
        ),
        (
            "在等的列，這次補上的提供者宣告了卻沒有真的提供",
            vec![relay("m", 1)],
            vec![
                relay("m", 1),
                node("p", Some("counter"), None, "{}"),
                end_of_chain(2),
            ],
            &["d", "m"],
            &["d"],
        ),
        (
            "在等的列，這次補上的提供者版本不合",
            vec![versioned(relay("m", 1), 2)],
            vec![versioned(relay("m", 1), 2), old("1.0.0"), end_of_chain(2)],
            &["d", "m"],
            &["d"],
        ),
        (
            "新加的列靠一列分不出要綁哪一個的",
            [both_shared(), ambiguous(vec![])].concat(),
            [both_shared(), ambiguous(vec![end_of_chain(2)])].concat(),
            &["d", "m"],
            &["d"],
        ),
        (
            "新加的列靠一列跟不上提供者新版本的",
            vec![old("1.0.0"), stale()],
            vec![old("2.0.0"), stale(), end_of_chain(2)],
            &["d", "n"],
            &["d"],
        ),
        (
            "靠一列馬上要停下來的，又跟它繞成圈",
            vec![
                provider(1),
                node("z", Some("passed"), None, r#"{"pass":true}"#),
                both(),
            ],
            vec![
                with_spec(provider(2), |spec| {
                    spec.inject.to_mut().push(Inject::new("carried"))
                }),
                both(),
                node(
                    "d",
                    Some("carried"),
                    Some(("relayed", false)),
                    r#"{"carry":true}"#,
                ),
            ],
            &["d", "n", "p"],
            &["d", "p"],
        ),
    ];
    for (what, before, rows, blamed_empty, blamed_old) in cases {
        for (from, start, blamed) in [
            ("空樹", Vec::new(), blamed_empty),
            ("舊樹", before, blamed_old),
        ] {
            let (mut k, mut now) = booted(&start);
            let report = k.report();
            let error = commit(&mut k, &mut now, rows.clone())
                .expect_err(&format!("{what}，從{from}：要整份退回"));
            assert_eq!(unstable(&error), blamed, "{what}，從{from}");
            assert_eq!(k.report(), report, "{what}，從{from}");
        }
    }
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
    let bad = [provider(-1), required(consumer(READ))];
    let (mut k, mut now) = booted(&bad);
    assert_eq!(health(&k, "p"), Health::Active, "提供者自己起得來");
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

/// 提供者還在：`c` 的主體本來就看不到它的，等同沒有人提供；看得到卻不給綁的，整份退回。
#[test]
fn a_provider_that_stays_blocks_only_the_rows_it_offers_to() {
    enum Outcome {
        Binds,
        Waits,
        Fails,
    }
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
        ("別的主體、沒共享", "tenant/b", live, None, Outcome::Waits),
        ("別的主體、共享給它", "tenant/b", to_a, None, Outcome::Binds),
        (
            "別的主體、共享給它、政策不准",
            "tenant/b",
            to_a,
            Some("other"),
            Outcome::Fails,
        ),
        (
            "同主體、政策不准",
            "tenant/a",
            live,
            Some("other"),
            Outcome::Fails,
        ),
        (
            "同主體、政策准",
            "tenant/a",
            live,
            Some("p"),
            Outcome::Binds,
        ),
    ];
    for (what, subject, config, policy, outcome) in cases {
        let mut now = Instant::now();
        let mut k = Booting::new(Limits::default(), now);
        k.set_log(|_| {});
        if let Some(provider) = policy {
            k.set_policy(allow(provider)).unwrap();
        }
        let p = || {
            owned(
                "old",
                subject,
                vec![node("p", Some("counter"), None, config)],
            )
        };
        k.load(k.root(), &[p()]).unwrap();
        settle(&mut k, &mut now);
        k.drain_events();
        let rows = vec![p(), owned("g", "tenant/a", vec![consumer(READ)])];
        let result = commit(&mut k, &mut now, rows);
        match outcome {
            Outcome::Binds => assert_eq!(health(&k, "c"), Health::Active, "{what}：{result:?}"),
            Outcome::Waits => assert_eq!(health(&k, "c"), waiting("counter"), "{what}：{result:?}"),
            Outcome::Fails => assert_eq!(unstable(&result.expect_err(what)), ["c"], "{what}"),
        }
    }
}

/// 接線指的那一列才算提供者：別的列給得了也不看。
#[test]
fn a_wired_candidate_only_counts_the_row_it_is_wired_to() {
    let shared = || node("q", Some("counter"), None, r#"{"give":3,"share":""}"#);
    let elsewhere = || owned("u", "t", vec![shared()]);
    let other = || node("other", None, None, "{}");
    for (what, target, expected) in [
        (
            "指到拿掉的列：切換後接線沒了，照平常解析",
            "p",
            Health::Active,
        ),
        ("指到沒提供它的列", "other", waiting("counter")),
        ("指到提供它的列", "q", Health::Active),
    ] {
        let (mut k, mut now) = booted(&[provider(1), other(), elsewhere()]);
        k.commit(&Tree::new(vec![other(), elsewhere(), consumer(READ)]))
            .unwrap();
        let (c, provider) = (find(&k, "c"), find(&k, target));
        k.wire(c, "counter", provider).unwrap();
        settle(&mut k, &mut now);
        let switched = k
            .drain_events()
            .iter()
            .any(|e| matches!(e, KernelEvent::Committed { .. }));
        assert!(switched, "{what}");
        assert_eq!(health(&k, "c"), expected, "{what}");
    }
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
fn a_rebuilt_row_that_starts_is_not_reported_as_waiting() {
    let (mut k, mut now) = booted(&[provider(1), consumer(READ)]);
    k.set_log(|line| support::log(line));
    support::take_log();
    let next = vec![provider(2), consumer(READ)];
    assert_eq!(commit(&mut k, &mut now, next), Ok(()));
    assert_eq!(value_seen(1), 2);
    assert_eq!(support::take_log(), Vec::<String>::new());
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

/// 依賴 `counter`、轉成 `relayed` 的中間列。
fn middle() -> Row {
    node(
        "m",
        Some("relayed"),
        Some(("counter", false)),
        r#"{"need":"counter","relay":true}"#,
    )
}

/// 讀 `service` 的末端列，讀到壞值就掛失敗。
fn end(name: &'static str, service: &'static str, tag: i64) -> Row {
    let config = format!(r#"{{"need":"{service}","tag":{tag}}}"#);
    node(name, None, Some((service, false)), &config)
}

/// 給提供者的值，回整棵樹；`c` 是其中一個末端列。
type Shape = (&'static str, fn(i64) -> Vec<Row>, &'static [i64]);

const SHAPES: [Shape; 5] = [
    (
        "隔一層",
        |give| vec![provider(give), middle(), end("c", "relayed", 1)],
        &[1],
    ),
    (
        "隔兩層，清單上消費者在前",
        |give| {
            let pass = r#"{"need":"relayed","pass":true}"#;
            vec![
                end("c", "passed", 1),
                node("n", Some("passed"), Some(("relayed", false)), pass),
                middle(),
                provider(give),
            ]
        },
        &[1],
    ),
    (
        "一個提供者多個消費者，直接的與隔一層的都有",
        |give| {
            vec![
                provider(give),
                end("d", "counter", 2),
                middle(),
                end("c", "relayed", 1),
                end("e", "relayed", 3),
            ]
        },
        &[1, 2, 3],
    ),
    (
        "中間列是選配依賴",
        |give| {
            let optional = with_spec(middle(), |spec| spec.inject.to_mut()[0].optional = true);
            vec![provider(give), optional, end("c", "relayed", 1)]
        },
        &[1],
    ),
    (
        "列在 group 裡，提供者共享給它",
        |give| {
            let config = format!(r#"{{"give":{give},"share":"t"}}"#);
            vec![
                node("p", Some("counter"), None, &config),
                owned("g", "t", vec![middle(), end("c", "relayed", 1)]),
            ]
        },
        &[1],
    ),
];

#[test]
fn breaking_a_provider_rejects_the_tree_and_repairing_it_reaches_every_row_below() {
    for (what, rows, tags) in SHAPES {
        let (mut k, mut now) = booted(&rows(1));
        let before = k.report();
        for round in 0..2 {
            let error = commit(&mut k, &mut now, rows(-1)).expect_err(what);
            assert!(!blames(&error, "p"), "{what}：{error}");
            assert!(error.contains("讀到壞值"), "{what} 第 {round} 次：{error}");
            assert_eq!(k.report(), before, "{what}：樹沒動");
        }
        assert_eq!(commit(&mut k, &mut now, rows(1)), Ok(()), "{what}：改回");
        assert_eq!(k.report(), before, "{what}：改回就是原來那一份");

        assert_eq!(
            commit(&mut k, &mut now, rows(2)),
            Ok(()),
            "{what}：換一份好的"
        );
        for tag in tags {
            assert_eq!(value_seen(*tag), 2, "{what}：{tag}");
        }
        assert!(k.report().iter().all(|f| f.health == Health::Active));
    }
}

/// 起點是「提供者起著、給的是壞值，末端列掛失敗」。
#[test]
fn a_row_that_failed_below_a_healthy_middle_row_recovers_with_the_provider() {
    for (what, rows, tags) in SHAPES {
        let (mut k, mut now) = booted(&rows(-1));
        assert!(matches!(health(&k, "c"), Health::Failed(_)), "{what}");
        assert_eq!(commit(&mut k, &mut now, rows(2)), Ok(()), "{what}");
        for tag in tags {
            assert_eq!(value_seen(*tag), 2, "{what}：{tag}");
        }
        assert!(k.report().iter().all(|f| f.health == Health::Active));
    }
}

#[test]
fn rebuilt_rows_run_beside_the_old_ones_until_the_switch() {
    let rows = |give| vec![provider(give), middle(), end("c", "relayed", 1)];
    let (mut k, mut now) = booted(&rows(1));
    let old = ["p", "m", "c"].map(|name| find(&k, name));
    k.commit(&Tree::new(rows(2))).unwrap();
    assert_eq!(k.replaced_by_commit(), old);
    let mut beside = false;
    for _ in 0..50 {
        if k.is_settled() {
            break;
        }
        let switched = k
            .drain_events()
            .iter()
            .any(|e| matches!(e, KernelEvent::Committed { .. }));
        let all = k.report();
        let active = |name: &str| {
            let on =
                |f: &&nexus_host::kernel::FiberReport| f.name == name && f.health == Health::Active;
            all.iter().filter(on).count()
        };
        beside |= !switched && active("m") == 2;
        k.run(now);
    }
    assert!(beside, "中間列的新舊兩份同時起著");
    settle(&mut k, &mut now);
    for id in old {
        assert_eq!(k.state(id), None);
    }
}

#[test]
fn rows_that_do_not_depend_on_the_replaced_provider_are_left_alone() {
    let rows = |give| {
        vec![
            provider(give),
            consumer(READ),
            node("r", Some("relayed"), None, r#"{"relay":true}"#),
            end("e", "relayed", 2),
            node("o", None, Some(("relayed", true)), "{}"),
            owned(
                "g",
                "t",
                vec![
                    node("q", Some("counter"), None, r#"{"give":9}"#),
                    node("x", None, Some(("counter", false)), "{}"),
                ],
            ),
        ]
    };
    let (mut k, mut now) = booted(&rows(1));
    let others = ["r", "e", "o", "g", "q", "x"].map(|name| (name, find(&k, name)));
    let c = find(&k, "c");
    k.commit(&Tree::new(rows(2))).unwrap();
    settle(&mut k, &mut now);
    let events = k.drain_events();
    for (name, id) in others {
        assert_eq!(find(&k, name), id, "{name}");
        let moved =
            |e: &&KernelEvent| matches!(e, KernelEvent::Status { fiber, .. } if *fiber == id);
        assert_eq!(events.iter().find(moved), None, "{name}");
    }
    assert_ne!(find(&k, "c"), c);
}

/// 自己不提供、由掛的子插件提供 `counter` 的列。
struct Nest(i64);

impl Plugin for Nest {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        let Row::Plugin { spec, config, .. } = provider(self.0) else {
            unreachable!("provider 是插件列")
        };
        cx.plugin(&spec, config)?;
        Ok(Applied::Done)
    }
}

fn nest(give: i64) -> Row {
    let build = |config: &Value| -> Result<Box<dyn Plugin>, ConfigError> {
        let give = config.get("give").and_then(Value::as_i64).unwrap_or(0);
        Ok(Box::new(Nest(give)))
    };
    Row::Plugin {
        spec: std::sync::Arc::new(Spec::fixed("nest", &[], false, build)),
        config: cfg(&format!(r#"{{"give":{give}}}"#)),
        disabled: false,
    }
}

fn plain_group(name: &'static str, rows: Vec<Row>) -> Row {
    Row::Group {
        name,
        disabled: false,
        owner: None,
        rows,
    }
}

/// 提供者只是拿掉、沒有列頂替：依賴它的列（必掛的也是）原地停在等待，提交照樣切換。
#[test]
fn removing_a_provider_does_not_rebuild_the_rows_below_it() {
    let required = |row| with_spec(row, |spec| spec.required = true);
    let below = || vec![required(middle()), end("c", "relayed", 1)];
    let disabled = |row| match row {
        Row::Plugin { spec, config, .. } => Row::Plugin {
            spec,
            config,
            disabled: true,
        },
        group => group,
    };
    let q = |config| node("q", Some("counter"), None, config);
    let elsewhere = || owned("g", "t", vec![q(r#"{"give":9}"#)]);
    let bare = || node("p", None, None, r#"{"give":1}"#);
    let gone: [(&str, Row, Vec<Row>); 9] = [
        ("拿掉", provider(1), vec![]),
        ("拿掉的列沒宣告過", bare(), vec![]),
        ("拿掉的列由子插件提供", nest(1), vec![]),
        (
            "同名的列不再宣告提供它",
            provider(1),
            vec![node("p", None, None, "{}")],
        ),
        ("頂替的列停用著", provider(1), vec![disabled(q("{}"))]),
        (
            "頂替的列在新的 group 裡停用著",
            provider(1),
            vec![owned("g", "", vec![disabled(q("{}"))])],
        ),
        ("別的主體有一個", provider(1), vec![elsewhere()]),
        (
            "別的主體有一個，隔一層 group",
            provider(1),
            vec![plain_group("o", vec![elsewhere()])],
        ),
        (
            "頂替的列在停用的 group 裡",
            provider(1),
            vec![plain_group(
                "o",
                vec![Row::Group {
                    name: "i",
                    disabled: true,
                    owner: None,
                    rows: vec![q("{}")],
                }],
            )],
        ),
    ];
    for (what, old, first) in gone {
        let (mut k, mut now) = booted(&[vec![old], below()].concat());
        let ids = ["m", "c"].map(|name| find(&k, name));
        let result = commit(&mut k, &mut now, [first, below()].concat());
        assert_eq!(result, Ok(()), "{what}");
        assert_eq!(["m", "c"].map(|name| find(&k, name)), ids, "{what}");
        assert_eq!(health(&k, "m"), waiting("counter"), "{what}");
        assert_eq!(health(&k, "c"), waiting("relayed"), "{what}");
    }
}

/// 頂替的列換了名字、在新加的 group 裡，或新舊都沒宣告 `provides`（含子插件提供的）：一樣算換掉。
#[test]
fn a_provider_counts_as_replaced_however_the_replacement_is_listed() {
    let below = || vec![middle(), end("c", "relayed", 1)];
    let bare = |give: i64| node("p", None, None, &format!(r#"{{"give":{give}}}"#));
    let q = |give: i64| {
        let config = format!(r#"{{"give":{give}}}"#);
        node("q", Some("counter"), None, &config)
    };
    type Lists = (&'static str, Row, Box<dyn Fn(i64) -> Row>);
    let cases: [Lists; 6] = [
        ("換了列名", provider(1), Box::new(q)),
        (
            "在新加的 group 裡",
            provider(1),
            Box::new(move |give| owned("g", "", vec![q(give)])),
        ),
        (
            "在沒有自己擁有者的 group 裡",
            provider(1),
            Box::new(move |give| plain_group("g", vec![q(give)])),
        ),
        (
            "在兩層 group 裡",
            provider(1),
            Box::new(move |give| plain_group("g", vec![plain_group("i", vec![q(give)])])),
        ),
        ("由那一列掛的子插件提供", nest(1), Box::new(nest)),
        ("新舊都沒宣告", bare(1), Box::new(bare)),
    ];
    for (what, first, next) in cases {
        let (mut k, mut now) = booted(&[vec![first], below()].concat());
        let before = k.report();
        let with = |give| [vec![next(give)], below()].concat();
        let error = commit(&mut k, &mut now, with(-1)).expect_err(what);
        assert!(blames(&error, "c"), "{what}：{error}");
        assert_eq!(k.report(), before, "{what}");
        assert_eq!(commit(&mut k, &mut now, with(2)), Ok(()), "{what}");
        assert_eq!(value_seen(1), 2, "{what}");
    }
}

/// 一列同時依賴換掉的與拿掉的：拿掉的那個是必要依賴，它切換後是停在等待，不重建；是選配的才重建。
#[test]
fn a_row_that_also_loses_a_provider_is_rebuilt_only_when_it_would_come_back() {
    for (optional, rebuilt) in [(false, false), (true, true)] {
        let both = || {
            with_spec(consumer(READ), |spec| {
                spec.required = true;
                let mut lost = Inject::new("relayed");
                lost.optional = optional;
                spec.inject.to_mut().push(lost);
            })
        };
        let lost = node("r", Some("relayed"), None, r#"{"relay":true}"#);
        let (mut k, mut now) = booted(&[provider(1), lost, both()]);
        let c = find(&k, "c");
        let next = vec![provider(2), both()];
        assert_eq!(commit(&mut k, &mut now, next), Ok(()), "選配={optional}");
        assert_eq!(find(&k, "c") != c, rebuilt, "選配={optional}");
        let expected = if optional {
            Health::Active
        } else {
            waiting("relayed")
        };
        assert_eq!(health(&k, "c"), expected, "選配={optional}");
    }
}

#[test]
fn a_required_row_below_a_broken_provider_keeps_the_old_tree() {
    let rows = |give| {
        let gate = with_spec(end("c", "relayed", 1), |spec| spec.required = true);
        vec![provider(give), middle(), gate]
    };
    let (mut k, mut now) = booted(&rows(1));
    let error = commit(&mut k, &mut now, rows(-1)).expect_err("必掛的列掛失敗");
    assert!(blames(&error, "c"), "{error}");
    assert_eq!(k.check_required(), Ok(()));
    assert_eq!(value_seen(1), -1, "候選試掛過");
}

/// `c` 看得到兩個 `counter`，靠明確接線選 `q`。重建之後接線要還在，不然就分不出綁哪一個。
#[test]
fn explicit_wiring_survives_a_rebuild() {
    let shared = || node("p", Some("counter"), None, r#"{"give":1,"share":"t"}"#);
    let also = |row: Row, service: &'static str| {
        with_spec(row, |spec| spec.inject.to_mut().push(Inject::new(service)))
    };
    let r = |tag: i64| {
        let config = format!(r#"{{"relay":true,"tag":{tag}}}"#);
        node("r", Some("relayed"), None, &config)
    };
    let q = |tag: i64| {
        let config = format!(r#"{{"give":9,"tag":{tag}}}"#);
        node("q", Some("counter"), None, &config)
    };
    let q_on_r = || {
        node(
            "q",
            Some("counter"),
            Some(("relayed", false)),
            r#"{"give":9}"#,
        )
    };
    let c = || consumer(READ);
    type Team<'a> = (&'a str, Box<dyn Fn(i64) -> Vec<Row> + 'a>);
    let cases: [Team; 3] = [
        (
            "接到沒在換的列",
            Box::new(|round| vec![r(round), q(0), also(c(), "relayed")]),
        ),
        (
            "接到跟著重建的列",
            Box::new(|round| vec![r(round), q_on_r(), c()]),
        ),
        ("接到換掉的列", Box::new(|round| vec![q(round), c()])),
    ];
    for (what, team) in cases {
        let waiter = || also(node("w", None, Some(("counter", false)), "{}"), "countre");
        let rows = |round| {
            let team = [team(round), vec![waiter()]].concat();
            vec![shared(), owned("g", "t", team)]
        };
        let (mut k, mut now) = booted(&rows(1));
        let (c, w, q) = (find(&k, "c"), find(&k, "w"), find(&k, "q"));
        k.wire(c, "counter", q).unwrap();
        k.wire(w, "counter", q).unwrap();
        settle(&mut k, &mut now);
        k.drain_events();
        SEEN.with(|s| s.borrow_mut().clear());

        k.commit(&Tree::new(rows(2))).unwrap();
        settle(&mut k, &mut now);
        let events = k.drain_events();
        let switched = |e: &KernelEvent| matches!(e, KernelEvent::Committed { .. });
        assert!(events.iter().any(switched), "{what}：{events:?}");
        assert_ne!(find(&k, "c"), c, "{what}");
        assert_eq!(value_seen(1), 9, "{what}");
        let q = find(&k, "q");
        let mut wires = k.wires();
        wires.sort_by_key(|(consumer, _, _)| *consumer != find(&k, "c"));
        let on_q = |consumer| (consumer, "counter".to_string(), q);
        assert_eq!(wires, [on_q(find(&k, "c")), on_q(w)], "{what}");
    }
}

/// 接線指的那一列拿掉了：重建的列回到自動解析。
#[test]
fn a_wire_to_a_removed_row_is_not_carried_over() {
    let share = r#"{"give":1,"share":"t"}"#;
    let optional = || {
        with_spec(consumer(READ), |spec| {
            spec.inject.to_mut()[0].optional = true;
            spec.inject.to_mut().push(Inject::new("relayed"));
        })
    };
    let r = |tag: i64| {
        let config = format!(r#"{{"relay":true,"tag":{tag}}}"#);
        node("r", Some("relayed"), None, &config)
    };
    let rows = |round, q: Vec<Row>| {
        let team = [vec![r(round), optional()], q].concat();
        vec![
            node("p", Some("counter"), None, share),
            owned("g", "t", team),
        ]
    };
    let q = node("q", Some("counter"), None, r#"{"give":9}"#);
    let (mut k, mut now) = booted(&rows(1, vec![q]));
    let (c, q) = (find(&k, "c"), find(&k, "q"));
    k.wire(c, "counter", q).unwrap();
    settle(&mut k, &mut now);
    k.drain_events();
    assert_eq!(value_seen(1), 9);
    k.commit(&Tree::new(rows(2, vec![]))).unwrap();
    settle(&mut k, &mut now);
    let c = find(&k, "c");
    let reloaded = |e: &KernelEvent| matches!(e, KernelEvent::Status { fiber, to: State::Unloading, .. } if *fiber == c);
    assert!(!k.drain_events().iter().any(reloaded), "試掛時就綁對");
    assert_eq!(value_seen(1), 1);
    assert_eq!(k.wires(), []);
}

/// 自己改了設定的列是另一份設定，接線不跟著走。
#[test]
fn a_row_whose_own_config_changed_starts_without_its_wire() {
    let shared = node("p", Some("counter"), None, r#"{"give":1,"share":"t"}"#);
    let rows = |config: &str| {
        let q = node("q", Some("counter"), None, r#"{"give":9}"#);
        let c = node("c", None, Some(("counter", true)), config);
        vec![shared.clone(), owned("g", "t", vec![q, c])]
    };
    let (mut k, mut now) = booted(&rows(READ));
    let (c, q) = (find(&k, "c"), find(&k, "q"));
    k.wire(c, "counter", q).unwrap();
    settle(&mut k, &mut now);
    k.drain_events();
    assert_eq!(commit(&mut k, &mut now, rows(READ_2)), Ok(()));
    assert_eq!(k.wires(), []);
}

fn required(row: Row) -> Row {
    with_spec(row, |spec| spec.required = true)
}

fn optional(row: Row) -> Row {
    with_spec(row, |spec| spec.inject.to_mut()[0].optional = true)
}

/// 起得比依賴它的列慢的提供者。
fn slow_provider(name: &'static str, give: i64) -> Row {
    let config = format!(r#"{{"give":{give},"slow":2}}"#);
    node(name, Some("counter"), None, &config)
}

/// 選配依賴 `counter` 的中間列；沒帶到就轉出壞值。
fn eager(tag: i64) -> Row {
    let config = format!(r#"{{"need":"counter","relay":true,"must":true,"tag":{tag}}}"#);
    optional(node(
        "m",
        Some("relayed"),
        Some(("counter", false)),
        &config,
    ))
}

/// 一列一列加上去的樹：起點沒有誰是先不帶選配依賴起來的。
fn grown(rows: &[Row]) -> (Booting, Instant) {
    let (mut k, mut now) = booted(&[]);
    for upto in 1..=rows.len() {
        assert_eq!(commit(&mut k, &mut now, rows[..upto].to_vec()), Ok(()));
    }
    assert!(all_active(&k), "起點");
    (k, now)
}

fn all_active(k: &Kernel) -> bool {
    k.report().iter().all(|f| f.health == Health::Active)
}

/// 中間列只是選配依賴，提供者又起得慢：中間列先不帶它起來的那個樣子，下游的候選不該看到。
#[test]
fn a_good_provider_replaced_by_a_slow_good_one_reaches_the_rows_below_an_optional_one() {
    let p = |give| slow_provider("p", give);
    let c = || end("c", "relayed", 1);
    let passing = || {
        let config = r#"{"need":"relayed","pass":true,"must":true}"#;
        optional(node("n", Some("passed"), Some(("relayed", false)), config))
    };
    let shared_to_team = |give: i64| {
        let config = format!(r#"{{"give":{give},"slow":2,"share":"t"}}"#);
        let p = node("p", Some("counter"), None, &config);
        vec![p, owned("g", "t", vec![eager(5), c()])]
    };
    let cases: [(&str, Vec<Row>, Vec<Row>); 6] = [
        (
            "只有提供者換",
            vec![p(1), eager(5), c()],
            vec![p(2), eager(5), c()],
        ),
        (
            "中間列也改了設定",
            vec![p(1), eager(5), c()],
            vec![p(2), eager(6), c()],
        ),
        (
            "提供者換了列名",
            vec![p(1), eager(5), c()],
            vec![slow_provider("q", 2), eager(5), c()],
        ),
        (
            "隔兩層選配",
            vec![p(1), eager(5), passing(), end("c", "passed", 1)],
            vec![p(2), eager(5), passing(), end("c", "passed", 1)],
        ),
        ("全部都是新加的", vec![], vec![c(), eager(5), p(2)]),
        ("提供者共享給別的主體", shared_to_team(1), shared_to_team(2)),
    ];
    for (what, before, after) in cases {
        let (mut k, mut now) = grown(&before);
        for round in 1..=2 {
            assert_eq!(
                commit(&mut k, &mut now, after.clone()),
                Ok(()),
                "{what} 第 {round} 次"
            );
        }
        assert!(all_active(&k), "{what}");
        assert_eq!(value_seen(1), 2, "{what}");
    }
}

/// 選配依賴的替代不會來：候選不帶它起來，不會等到退回。
#[test]
fn a_candidate_goes_on_without_an_optional_dependency_that_will_not_come() {
    let q = || node("q", Some("passed"), None, r#"{"pass":true}"#);
    let needs_q = || {
        node(
            "p",
            Some("counter"),
            Some(("passed", false)),
            r#"{"give":2}"#,
        )
    };
    let gives_nothing = || node("p", Some("counter"), None, "{}");
    let m = |tag: i64| {
        let config = format!(r#"{{"need":"counter","relay":true,"tag":{tag}}}"#);
        optional(node(
            "m",
            Some("relayed"),
            Some(("counter", false)),
            &config,
        ))
    };
    // 排在 `m` 前面、等不到 `m` 就掛失敗：先放行它就會整份退回。
    let n = |tag: i64| {
        let config = format!(r#"{{"need":"relayed","must":true,"tag":{tag}}}"#);
        optional(node("n", None, Some(("relayed", false)), &config))
    };
    let cases: [(&str, Row, Health); 2] = [
        ("替代停在等待", needs_q(), waiting("passed")),
        ("替代起來了卻沒提供", gives_nothing(), Health::Active),
    ];
    for (what, replacement, expected) in cases {
        let (mut k, mut now) = grown(&[q(), provider(1), m(1), n(2)]);
        SEEN.with(|s| s.borrow_mut().clear());
        let next = vec![replacement, n(4), m(3)];
        assert_eq!(commit(&mut k, &mut now, next), Ok(()), "{what}");
        assert_eq!(health(&k, "p"), expected, "{what}");
        assert_eq!(health(&k, "m"), Health::Active, "{what}");
        assert_eq!(health(&k, "n"), Health::Active, "{what}");
        assert_eq!(
            SEEN.with(|s| s.borrow().get(&3).copied()),
            None,
            "{what}：m 沒帶到"
        );
        assert_eq!(value_seen(4), 0, "{what}：n 帶到了 m");
    }
}

/// 兩列互相選配：有一條不接，提交有結果，切換之後兩列都起著、不再重載。
#[test]
fn two_candidates_that_optionally_need_each_other_still_switch() {
    let bare = node("m", Some("relayed"), None, r#"{"relay":true}"#);
    let (mut k, now) = booted(&[provider(1), bare]);
    let p = optional(node(
        "p",
        Some("counter"),
        Some(("relayed", false)),
        r#"{"give":2}"#,
    ));
    k.commit(&Tree::new(vec![p, optional(middle())])).unwrap();
    let result = (0..50).find_map(|_| {
        k.run(now);
        k.drain_events().into_iter().find_map(|e| match e {
            KernelEvent::Committed { .. } => Some(Ok(())),
            KernelEvent::CommitFailed { error, .. } => Some(Err(error)),
            _ => None,
        })
    });
    assert_eq!(result, Some(Ok(())));
    support::settle(&mut k, now);
    assert!(all_active(&k));
}

/// `c` 綁著改壞的提供者，又因為上游的提供者拿掉而會停在等待：它不試掛，提交照切。加回來就完整。
#[test]
fn a_row_that_will_wait_is_not_tried_on_another_broken_provider() {
    let q = || node("q", Some("passed"), None, r#"{"pass":true}"#);
    let relay_from = |tag: i64| {
        let config = format!(r#"{{"need":"passed","relay":true,"tag":{tag}}}"#);
        node("m", Some("relayed"), Some(("passed", false)), &config)
    };
    let carry = || {
        let config = r#"{"need":"relayed","carry":true}"#;
        node("n", Some("carried"), Some(("relayed", false)), config)
    };
    let both = |service: &'static str| {
        with_spec(consumer(READ), |spec| {
            spec.inject.to_mut().push(Inject::new(service))
        })
    };
    type Case = (
        &'static str,
        Vec<Row>,
        Vec<Row>,
        Vec<(&'static str, Health)>,
    );
    let cases: [Case; 5] = [
        (
            "隔一層",
            vec![relay_from(1), both("relayed")],
            vec![relay_from(1), both("relayed")],
            vec![("m", waiting("passed")), ("c", waiting("relayed"))],
        ),
        (
            "隔一層，消費者在前",
            vec![both("relayed"), relay_from(1)],
            vec![both("relayed"), relay_from(1)],
            vec![("m", waiting("passed")), ("c", waiting("relayed"))],
        ),
        (
            "隔一層，中間列也改了設定",
            vec![both("relayed"), relay_from(1)],
            vec![both("relayed"), relay_from(2)],
            vec![("m", waiting("passed")), ("c", waiting("relayed"))],
        ),
        (
            "必掛的列",
            vec![relay_from(1), required(both("relayed"))],
            vec![relay_from(2), required(both("relayed"))],
            vec![("m", waiting("passed")), ("c", waiting("relayed"))],
        ),
        (
            "隔兩層",
            vec![both("carried"), carry(), relay_from(1)],
            vec![both("carried"), carry(), relay_from(1)],
            vec![
                ("m", waiting("passed")),
                ("n", waiting("relayed")),
                ("c", waiting("carried")),
            ],
        ),
    ];
    for (what, before, after, expected) in cases {
        let before = [vec![q(), provider(1)], before].concat();
        let (mut k, mut now) = booted(&before);
        assert!(all_active(&k), "{what}：起點");
        let c = find(&k, "c");
        let after = [vec![provider(-1)], after].concat();
        for round in 1..=2 {
            assert_eq!(
                commit(&mut k, &mut now, after.clone()),
                Ok(()),
                "{what} 第 {round} 次"
            );
            assert_eq!(find(&k, "c"), c, "{what}");
            for (name, health_now) in &expected {
                assert_eq!(health(&k, name), *health_now, "{what}：{name}");
            }
        }
        assert_eq!(commit(&mut k, &mut now, before), Ok(()), "{what}：加回");
        assert!(all_active(&k), "{what}：加回");
    }
}

/// 替代給的版本不在依賴者要的範圍，對它就等於拿掉：它停在等待，其餘照切。
#[test]
fn a_replacement_outside_the_range_only_costs_the_row_that_cannot_take_it() {
    for declared in [true, false] {
        for is_required in [false, true] {
            let what = format!("宣告的跟給的一樣={declared}，必掛={is_required}");
            let tree = |give: i64, major: u64| {
                let mut rows = ranged(give, &format!("{major}.0.0"), READ);
                let c = rows.pop().unwrap();
                let p = rows.pop().unwrap();
                let p = with_spec(p, |spec| {
                    if declared {
                        spec.provides.to_mut()[0].version.major = major;
                    }
                });
                let c = if is_required { required(c) } else { c };
                vec![p, c]
            };
            let (mut k, mut now) = grown(&tree(1, 1));
            let c = find(&k, "c");
            for round in 1..=3 {
                let result = commit(&mut k, &mut now, tree(2, 2));
                assert_eq!(result, Ok(()), "{what} 第 {round} 次");
                assert_eq!(health(&k, "p"), Health::Active, "{what}");
                assert_eq!(health(&k, "c"), waiting("counter"), "{what}");
            }
            if declared {
                assert_eq!(find(&k, "c"), c, "{what}：沒有試掛");
            }
        }
    }
}

/// `m` 會因為版本不合停在等待，`e` 只是選配依賴 `m`、沒帶到就掛失敗：不拿它這個樣子來擋切換。
#[test]
fn a_row_below_one_that_loses_its_version_is_not_tried_without_it() {
    let rows = |major: u64| {
        let version = |spec: &mut Spec| spec.provides.to_mut()[0].version.major = major;
        let p = ranged(1, &format!("{major}.0.0"), READ).swap_remove(0);
        let m = with_spec(middle(), |spec| {
            spec.inject.to_mut()[0].range = Some(caret(1))
        });
        let e = node(
            "e",
            None,
            Some(("relayed", false)),
            r#"{"need":"relayed","must":true}"#,
        );
        vec![with_spec(p, version), m, optional(e)]
    };
    let (mut k, mut now) = grown(&rows(1));
    let m = find(&k, "m");
    assert_eq!(commit(&mut k, &mut now, rows(2)), Ok(()));
    assert_eq!(find(&k, "m"), m);
    assert_eq!(health(&k, "m"), waiting("counter"));
}

/// 版本不合的是選配依賴：不算停在等待，照樣用新的提供者試掛，只是不帶它。
#[test]
fn a_replacement_outside_the_range_of_an_optional_dependency_still_rebuilds_the_row() {
    let rows = |give: i64, major: u64| {
        let mut rows = ranged(give, &format!("{major}.0.0"), READ);
        let c = optional(rows.pop().unwrap());
        let version = |spec: &mut Spec| spec.provides.to_mut()[0].version.major = major;
        vec![with_spec(rows.pop().unwrap(), version), c]
    };
    let (mut k, mut now) = booted(&rows(1, 1));
    let c = find(&k, "c");
    SEEN.with(|s| s.borrow_mut().clear());
    assert_eq!(commit(&mut k, &mut now, rows(2, 2)), Ok(()));
    assert_ne!(find(&k, "c"), c);
    assert_eq!(health(&k, "c"), Health::Active);
    assert_eq!(SEEN.with(|s| s.borrow().get(&1).copied()), None);
}

/// 接線指的那一列改壞了：候選接到替代、試掛就失敗，不會照切。
#[test]
fn a_wired_row_is_tried_on_the_replacement_of_the_row_it_is_wired_to() {
    let rows = |give: i64| {
        let config = format!(r#"{{"give":{give}}}"#);
        vec![node("q", Some("counter"), None, &config), consumer(READ)]
    };
    let (mut k, mut now) = booted(&rows(1));
    let (c, q) = (find(&k, "c"), find(&k, "q"));
    k.wire(c, "counter", q).unwrap();
    settle(&mut k, &mut now);
    k.drain_events();
    let error = commit(&mut k, &mut now, rows(-1)).expect_err("c 掛失敗");
    assert!(blames(&error, "c"), "{error}");
}

/// 接線指的列換了列名：不接到新的那一列，分不出綁哪一個就停在等待。
#[test]
fn a_wire_does_not_follow_a_renamed_provider() {
    let shared = || node("p", Some("counter"), None, r#"{"give":1,"share":"t"}"#);
    let rows = |name: &'static str| {
        let q = node(name, Some("counter"), None, r#"{"give":9}"#);
        vec![shared(), owned("g", "t", vec![q, consumer(READ)])]
    };
    let (mut k, mut now) = booted(&rows("q"));
    let (c, q) = (find(&k, "c"), find(&k, "q"));
    k.wire(c, "counter", q).unwrap();
    settle(&mut k, &mut now);
    k.drain_events();
    assert_eq!(commit(&mut k, &mut now, rows("q2")), Ok(()));
    assert_eq!(health(&k, "c"), waiting("counter"));
    assert_eq!(k.wires(), []);
}

/// 列宣告了、由它掛的子插件提供，替代不再宣告：算拿掉，必掛的依賴者原地停在等待。
#[test]
fn a_service_a_child_provides_counts_as_declared_when_its_row_declares_it() {
    let version = Version {
        major: 1,
        minor: 0,
        patch: 0,
    };
    let declared = with_spec(nest(1), |spec| {
        spec.provides.to_mut().push(Provision {
            name: "counter",
            version,
        })
    });
    let c = || required(consumer(READ));
    let (mut k, mut now) = booted(&[declared, c()]);
    let id = find(&k, "c");
    let next = vec![node("nest", None, None, "{}"), c()];
    assert_eq!(commit(&mut k, &mut now, next), Ok(()));
    assert_eq!(find(&k, "c"), id);
    assert_eq!(health(&k, "c"), waiting("counter"));
}

/// 沒宣告的提供者在換了擁有者的 group 裡：看的是 group 有替代，所以依賴者重建；新的 group 沒有它，就停在等待、照樣切換。
#[test]
fn an_undeclared_provider_follows_its_group_and_its_consumer_waits() {
    let bare = node("p", None, None, r#"{"give":1}"#);
    let c = || required(consumer(READ));
    let (mut k, mut now) = booted(&[plain_group("g", vec![bare]), c()]);
    let id = find(&k, "c");
    let next = vec![owned("g", "t", vec![]), c()];
    assert_eq!(commit(&mut k, &mut now, next), Ok(()));
    assert_ne!(find(&k, "c"), id);
    assert_eq!(health(&k, "c"), waiting("counter"));
}

/// 新的列在有自己擁有者的 group 裡：算頂替同一個 group 裡的提供者。
#[test]
fn a_provider_renamed_inside_an_owned_group_counts_as_replaced() {
    let team = |p: Row| vec![owned("g", "t", vec![p, middle(), end("c", "relayed", 1)])];
    let (mut k, mut now) = booted(&team(provider(1)));
    let q = node("q", Some("counter"), None, r#"{"give":-1}"#);
    let error = commit(&mut k, &mut now, team(q)).expect_err("c 掛失敗");
    assert!(blames(&error, "c"), "{error}");
}

struct Ping;
impl Event for Ping {
    const NAME: &'static str = "test/ping";
}

/// 跟著重建的列留在清單上原來的位置：監聽者照清單順序被叫到。
#[test]
fn a_rebuilt_row_keeps_its_place_in_the_list() {
    fn listener(name: &'static str, needs: Option<(&'static str, bool)>) -> Row {
        struct Listens(String);
        impl Plugin for Listens {
            fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
                let name = self.0.clone();
                cx.on::<Ping>(move |_, _| {
                    support::log(name.clone());
                    Ok(())
                })?;
                Ok(Applied::Done)
            }
        }
        let build = |config: &Value| -> Result<Box<dyn Plugin>, ConfigError> {
            let name = config.get("name").and_then(Value::as_str).unwrap_or("");
            Ok(Box::new(Listens(name.to_string())))
        };
        let config = format!(r#"{{"name":"{name}"}}"#);
        with_spec(node(name, None, needs, &config), |spec| {
            spec.build = nexus_host::kernel::Build::Fn(build)
        })
    }
    let rows = |give| {
        vec![
            provider(give),
            listener("x", None),
            listener("y", Some(("counter", false))),
            listener("z", None),
        ]
    };
    let (mut k, mut now) = booted(&rows(1));
    for give in [1, 2] {
        assert_eq!(commit(&mut k, &mut now, rows(give)), Ok(()));
        support::take_log();
        k.emit(&Ping).unwrap();
        assert_eq!(support::take_log(), ["x", "y", "z"], "{give}");
    }
}

/// `c` 在等 `counter`，也要 `relayed`。`counter` 回來時 `m` 也要帶著它重載：`c` 等 `m` 重載完才起來，不會先綁上舊的樣子。
#[test]
fn a_waiting_row_starts_only_after_the_rows_above_it_reloaded() {
    let c = || {
        let config = r#"{"need":"relayed","tag":1}"#;
        with_spec(node("c", None, Some(("counter", false)), config), |spec| {
            spec.inject.to_mut().push(Inject::new("relayed"))
        })
    };
    for (what, below) in [
        ("消費者在前", vec![c(), eager(5)]),
        ("消費者在後", vec![eager(5), c()]),
    ] {
        let (mut k, mut now) = booted(&below);
        assert_eq!(health(&k, "c"), waiting("counter"), "{what}");
        let back = [vec![provider(2)], below].concat();
        assert_eq!(commit(&mut k, &mut now, back), Ok(()), "{what}");
        assert!(all_active(&k), "{what}");
        assert_eq!(value_seen(1), 2, "{what}");
    }
}

/// `n` 等 `z`，`z` 缺的必要依賴要等 `m`，`m` 等一個不會來的：先放行 `m`，`n` 等得到 `z`。
#[test]
fn the_row_at_the_end_of_the_waiting_line_is_let_go_first() {
    let must = |tag: i64| {
        let config = format!(r#"{{"need":"passed","must":true,"tag":{tag}}}"#);
        optional(node("n", None, Some(("passed", false)), &config))
    };
    let z = |tag: i64| {
        let config = format!(r#"{{"need":"relayed","pass":true,"tag":{tag}}}"#);
        node("z", Some("passed"), Some(("relayed", false)), &config)
    };
    let (mut k, mut now) = grown(&[provider(1), optional(middle()), z(1), must(2)]);
    let gives_nothing = node("p", Some("counter"), None, "{}");
    let next = vec![gives_nothing, must(4), z(3), optional(middle())];
    assert_eq!(commit(&mut k, &mut now, next), Ok(()));
    assert!(all_active(&k));
    assert_eq!(value_seen(4), 0);
}

/// 放棄等選配依賴之後，還缺必要依賴的候選：照停在等待的規則算，提交不會沒有結果。
#[test]
fn a_candidate_that_also_lacks_a_required_dependency_does_not_hold_the_commit() {
    let q = node("q", Some("passed"), None, r#"{"pass":true}"#);
    fn needs_q(name: &'static str, provides: Option<&'static str>, config: &str) -> Row {
        node(name, provides, Some(("passed", false)), config)
    }
    let m = |config: &str| {
        with_spec(needs_q("m", None, config), |spec| {
            spec.inject.to_mut().push(Inject::new("counter").optional())
        })
    };
    let (mut k, mut now) = grown(&[q, provider(1), m("{}")]);
    let next = vec![
        needs_q("p", Some("counter"), r#"{"give":2}"#),
        m(r#"{"tag":1}"#),
    ];
    assert_eq!(commit(&mut k, &mut now, next), Ok(()));
    assert_eq!(health(&k, "p"), waiting("passed"));
    assert_eq!(health(&k, "m"), waiting("passed"));
}

/// 綁不上的（別的主體的、自己提供的）不等：第一次 `run` 就開始 apply。
#[test]
fn a_candidate_does_not_wait_for_what_it_could_not_bind() {
    let other = |give: i64| owned("o", "other", vec![slow_provider("p", give)]);
    let own = |tag: i64| {
        let config = format!(r#"{{"give":1,"tag":{tag}}}"#);
        optional(node(
            "w",
            Some("counter"),
            Some(("counter", false)),
            &config,
        ))
    };
    let reader = |tag: i64| {
        let config = format!(r#"{{"tag":{tag}}}"#);
        optional(node("w", None, Some(("counter", false)), &config))
    };
    for (what, before, after) in [
        (
            "別的主體的",
            vec![other(1), reader(1)],
            vec![other(2), reader(2)],
        ),
        // 另一列還在起，才分得出「在等」與「等不到、已經放行」。
        ("自己提供的", vec![own(1), other(1)], vec![own(2), other(2)]),
    ] {
        let (mut k, now) = booted(&before);
        let old = find(&k, "w");
        k.commit(&Tree::new(after)).unwrap();
        k.run(now);
        let candidate = k
            .report()
            .into_iter()
            .find(|f| f.name == "w" && f.id != old);
        let health = candidate.expect("候選在樹上").health;
        assert!(
            !matches!(health, Health::Waiting { .. }),
            "{what}：{health:?}"
        );
    }
}

/// 不在這次提交裡的列不等：它現在沒有選配依賴，重載也照樣不帶它起來。
#[test]
fn a_row_outside_the_commit_does_not_wait_for_a_new_optional_provider() {
    let outside = || optional(node("o", None, Some(("counter", false)), READ));
    let (mut k, mut now) = booted(&[outside()]);
    let id = find(&k, "o");
    let stuck = node("p", Some("counter"), None, r#"{"give":2,"hang":true}"#);
    k.commit(&Tree::new(vec![stuck, outside()])).unwrap();
    k.run(now);
    k.revoke(&[id]);
    for _ in 0..3 {
        k.run(now);
    }
    assert_eq!(health(&k, "o"), Health::Active);
    settle(&mut k, &mut now);
}

/// `p` 改壞了、不會停在等待，依賴它的列就要拿它試掛、整份退回。
#[test]
fn a_broken_replacement_that_does_start_is_always_tried() {
    let bad = |needs, config: &str| node("p", Some("counter"), needs, config);
    let r = || node("r", Some("relayed"), None, r#"{"relay":true}"#);
    let on = |service, optional| {
        let give = r#"{"give":-1}"#;
        bad(Some((service, optional)), give)
    };
    let c = || consumer(READ);
    let version = |minor: u64| {
        let mut rows = ranged(1 - 2 * minor as i64, &format!("1.{minor}.0"), READ);
        let p = with_spec(rows.remove(0), |spec| {
            spec.provides.to_mut()[0].version.minor = minor
        });
        rows.insert(0, p);
        rows
    };
    let was_needing = || {
        let config = r#"{"give":1}"#;
        vec![r(), bad(Some(("relayed", false)), config), c()]
    };
    let cases: [(&str, Vec<Row>, Vec<Row>); 5] = [
        (
            "選配依賴沒有人提供",
            vec![provider(1), c()],
            vec![on("passed", true), c()],
        ),
        (
            "必要依賴由留下來的列提供",
            vec![r(), provider(1), c()],
            vec![r(), on("relayed", false), c()],
        ),
        (
            "必要依賴由這次新加的列提供",
            vec![provider(1), c()],
            vec![r(), on("relayed", false), c()],
        ),
        (
            "舊的那一份要的服務拿掉了，新的不要它",
            was_needing(),
            vec![provider(-1), c()],
        ),
        ("版本換了、還在範圍裡", version(0), version(1)),
    ];
    for (what, before, after) in cases {
        let (mut k, mut now) = grown(&before);
        let error = commit(&mut k, &mut now, after).expect_err(what);
        assert!(blames(&error, "c"), "{what}：{error}");
    }
}

/// 留下來的提供者在別的主體、沒有共享：對這次新掛的列不算有人提供，它會停在等待，下游不試掛。
#[test]
fn a_provider_out_of_reach_does_not_keep_a_new_row_from_waiting() {
    let pass = |name| node(name, Some("passed"), None, r#"{"pass":true}"#);
    let m = |tag: i64| {
        let config = format!(r#"{{"need":"passed","relay":true,"tag":{tag}}}"#);
        node("m", Some("relayed"), Some(("passed", false)), &config)
    };
    let c = || {
        with_spec(consumer(READ), |spec| {
            spec.inject.to_mut().push(Inject::new("relayed").optional())
        })
    };
    let far = || owned("o", "other", vec![pass("q2")]);
    let must = || {
        let config = r#"{"need":"relayed","must":true}"#;
        optional(node("e", None, Some(("relayed", false)), config))
    };
    let (mut k, mut now) = grown(&[pass("q"), far(), provider(1), m(1), c(), must()]);
    let next = vec![far(), provider(2), m(2), c(), must()];
    assert_eq!(commit(&mut k, &mut now, next), Ok(()));
    assert_eq!(health(&k, "m"), waiting("passed"));
    assert_eq!(value_seen(1), 2);
}

/// 有提供者但版本不合的 `d`，在接了一條不相干的線之後提交的結果。
fn unusable_provider_with_an_unrelated_wire(wired: &str, service: &str) -> Result<(), String> {
    let other = || node("other", None, None, "{}");
    let d = with_spec(node("d", None, Some(("counter", false)), READ_2), |spec| {
        spec.inject.to_mut()[0].range = Some(caret(9));
        spec.inject.to_mut().push(Inject::new("passed"));
    });
    let (mut k, mut now) = booted(&[provider(1), other()]);
    k.commit(&Tree::new(vec![provider(1), other(), consumer(READ), d]))
        .unwrap();
    let (row, target) = (find(&k, wired), find(&k, "other"));
    k.wire(row, service, target).unwrap();
    settle(&mut k, &mut now);
    k.drain_events()
        .into_iter()
        .find_map(|e| match e {
            KernelEvent::Committed { .. } => Some(Ok(())),
            KernelEvent::CommitFailed { error, .. } => Some(Err(error)),
            _ => None,
        })
        .expect("提交要有結果")
}

#[test]
fn a_wire_of_another_consumer_does_not_hide_an_unusable_provider() {
    let error = unusable_provider_with_an_unrelated_wire("c", "counter").expect_err("版本不合");
    assert_eq!(unstable(&error), ["d"]);
}

#[test]
fn a_wire_for_another_service_does_not_hide_an_unusable_provider() {
    let error = unusable_provider_with_an_unrelated_wire("d", "passed").expect_err("版本不合");
    assert_eq!(unstable(&error), ["d"]);
}
