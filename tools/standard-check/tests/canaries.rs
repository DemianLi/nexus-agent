//! 證明檢查程式會紅（`standards.md`「護欄要證明會紅」）。
//!
//! `canaries/` 裡每個檔名的開頭是它必須弄紅的那一項檢查，每一項至少要有一個。
//! `ok-` 是對照組，必須全部通過；`overdue-` 是過期的計畫護欄，要列出來，但也必須全部通過。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use standard_check::{
    check, parse, ratchet_compare, ratchet_tighten, Check, Date, Model, Options, Ratchet,
};

const TODAY: Date = Date {
    year: 2026,
    month: 12,
    day: 21,
};

fn options() -> Options<'static> {
    Options {
        root: Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../..")),
        today: TODAY,
    }
}

fn canary(name: &str) -> Model {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("canaries")
        .join(name);
    parse(&std::fs::read_to_string(&path).unwrap())
        .unwrap_or_else(|e| panic!("{name} 格式不對：{e}"))
}

#[test]
fn every_canary_turns_its_check_red_and_the_control_stays_green() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("canaries");
    let mut proven = BTreeSet::new();
    for entry in std::fs::read_dir(&dir).expect("讀不到 canaries/") {
        let name = entry.unwrap().file_name().into_string().unwrap();
        let report = check(&canary(&name), options());
        let prefix = name.split('-').next().unwrap();
        let Some(expected) = Check::ALL.into_iter().find(|c| c.name() == prefix) else {
            assert!(
                ["ok", "overdue"].contains(&prefix),
                "{name} 的開頭不是任何一項檢查"
            );
            assert!(
                report.ok(),
                "{name} 不應該有任何發現：{:?}",
                report.findings
            );
            assert_eq!(report.overdue.is_empty(), prefix == "ok", "{name}");
            continue;
        };
        // 剛好一項：每個壞樣本只犯一個錯，變紅的就是它要證明的那個判斷。
        assert_eq!(
            report.counts()[prefix],
            1,
            "壞樣本 {name} 要讓 {prefix} 剛好多一項：{:?}",
            report.findings
        );
        assert!(
            expected == Check::Schema || !report.failed(Check::Schema),
            "{name} 本身寫錯了：{:?}",
            report.findings
        );
        proven.insert(expected);
    }
    for c in Check::ALL {
        assert!(proven.contains(&c), "{} 沒有壞樣本", c.name());
    }
}

/// 同一份模型只動一處：少一個視角、少最後一條護欄，各讓自己的計數多一。
#[test]
fn losing_a_view_and_losing_the_last_guardrail_raise_different_counts() {
    let counts = |unbuilt: &[&str]| {
        let mut model = canary("ok-minimal.toml");
        for g in &mut model.guardrail {
            if unbuilt.contains(&g.id.as_str()) {
                g.status = "計畫".into();
            }
        }
        let counts = check(&model, options()).counts();
        (counts["coverage"], counts["views"])
    };
    assert_eq!(counts(&[]), (0, 0));
    assert_eq!(counts(&["G-2"]), (0, 1));
    // G-1 是 FM-b 唯一的護欄，也是 FM-a 的一個視角。
    assert_eq!(counts(&["G-1"]), (1, 1));
    assert_eq!(counts(&["G-1", "G-2"]), (2, 0));
}

#[test]
fn a_guardrail_is_overdue_only_after_its_due_date() {
    let mut model = canary("overdue-dated.toml");
    model.guardrail[0].due = "2026-12-21".into();
    assert!(check(&model, options()).overdue.is_empty());
    model.guardrail[0].due = "2026-12-20".into();
    assert_eq!(
        check(&model, options()).overdue,
        ["計畫護欄 G-1（#1）的期限是 2026-12-20"]
    );
}

#[test]
fn the_conflict_names_exactly_the_minimal_set() {
    let report = check(&canary("consistency-conflict.toml"), options());
    let messages: Vec<&str> = report
        .findings
        .iter()
        .filter(|f| f.check == Check::Consistency)
        .map(|f| f.message.as_str())
        .collect();
    // 期望值手寫，不取自被測物。
    assert_eq!(messages, vec!["這幾條規則不能同時成立：R-1、R-2、R-3"]);
}

#[test]
fn the_ratchet_refuses_a_higher_count_and_never_raises_itself() {
    let mut recorded = Ratchet::new();
    recorded.insert(
        "m.toml".into(),
        BTreeMap::from([("coverage".into(), 2), ("mece".into(), 0)]),
    );
    let worse = BTreeMap::from([("coverage".to_owned(), 3), ("mece".to_owned(), 0)]);
    let (over, lower) = ratchet_compare(&recorded, "m.toml", &worse);
    assert_eq!(over, vec!["m.toml 的 coverage：3 項，記錄是 2 項"]);
    assert!(lower.is_empty());

    ratchet_tighten(&mut recorded, "m.toml", &worse);
    assert_eq!(recorded["m.toml"]["coverage"], 2, "寫回不可以調高記錄");

    let better = BTreeMap::from([("coverage".to_owned(), 1), ("mece".to_owned(), 0)]);
    ratchet_tighten(&mut recorded, "m.toml", &better);
    assert_eq!(recorded["m.toml"]["coverage"], 1, "較低的計數要寫回");
}

#[test]
fn a_model_missing_from_the_ratchet_may_have_no_findings() {
    let recorded = Ratchet::new();
    let current = BTreeMap::from([("coverage".to_owned(), 1)]);
    let (over, _) = ratchet_compare(&recorded, "new.toml", &current);
    assert_eq!(over, vec!["new.toml 的 coverage：1 項，記錄是 0 項"]);
}

#[test]
fn unix_days_convert_to_the_calendar() {
    // 期望值手寫：1970-01-01 是第 0 天；2026-12-21 是第 20808 天。
    assert_eq!(Date::from_unix_days(0).to_string(), "1970-01-01");
    assert_eq!(Date::from_unix_days(20_808).to_string(), "2026-12-21");
    assert_eq!(Date::from_unix_days(11_016).to_string(), "2000-02-29");
}
