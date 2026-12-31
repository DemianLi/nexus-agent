//! 證明檢查程式會紅（`standards.md`「護欄要證明會紅」）。
//!
//! `canaries/` 裡每個檔名的開頭是它必須弄紅的那一項檢查，每一項至少要有一個。
//! `ok-` 是對照組，必須全部通過；`overdue-` 是過期的計畫護欄，要列出來，但也必須全部通過。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use standard_check::{check, parse, ratchet_compare, Check, Date, Model, Options, Record};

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
fn every_separate_conflict_is_listed() {
    let mut model = canary("consistency-conflict.toml");
    let more = parse(
        r#"
        [[var]]
        id = "y"
        desc = "另一組"
        [[rule]]
        id = "R-4"
        desc = "y"
        at = "e"
        clauses = ["y"]
        [[rule]]
        id = "R-5"
        desc = "不是 y"
        at = "f"
        clauses = ["!y"]
        "#,
    )
    .unwrap();
    model.var.extend(more.var);
    model.rule.extend(more.rule);
    let mut messages: Vec<String> = check(&model, options())
        .findings
        .into_iter()
        .map(|f| f.message)
        .collect();
    messages.sort();
    assert_eq!(
        messages,
        [
            "這幾條規則不能同時成立：R-1、R-2、R-3",
            "這幾條規則不能同時成立：R-4、R-5"
        ]
    );
}

/// 打錯的欄位名要擋下，不然那一欄等於沒寫。
#[test]
fn a_misspelled_field_is_refused_in_every_section() {
    let text = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("canaries/ok-minimal.toml"),
    )
    .unwrap()
        + "\n[meta]\ntitle = \"t\"\n";
    assert!(parse(&text).is_ok());
    for section in [
        "[meta]",
        "[[failure_mode]]",
        "[[guardrail]]",
        "[[requirement]]",
        "[[clause]]",
        "[[overlap]]",
        "[[var]]",
        "[[rule]]",
    ] {
        let bad = text.replacen(section, &format!("{section}\ntypo = 1"), 1);
        assert_ne!(bad, text, "{section} 不在樣本裡");
        assert!(parse(&bad).is_err(), "{section} 收了打錯的欄位");
    }
    assert!(
        parse("[[guardrails]]\nid = \"G\"\n").is_err(),
        "收了打錯的段名"
    );
}

#[test]
fn only_real_calendar_dates_parse() {
    for good in [
        "2027-02-28",
        "2028-02-29",
        "2000-02-29",
        "2027-04-30",
        "2027-12-31",
    ] {
        assert_eq!(Date::parse(good).unwrap().to_string(), good);
    }
    for bad in [
        "2027-02-29",
        "2100-02-29",
        "2027-02-31",
        "2027-04-31",
        "2027-01-32",
        "2027-01-00",
        "2027-00-01",
        "2027-13-01",
        "2027-01",
        "2027-01-01-01",
        "2027/01/01",
        "",
    ] {
        assert_eq!(Date::parse(bad), None, "{bad}");
    }
}

fn record(built: &[&str], coverage: usize) -> Record {
    Record {
        built: built.iter().map(|s| s.to_string()).collect(),
        counts: BTreeMap::from([("coverage".into(), coverage)]),
    }
}

#[test]
fn the_ratchet_refuses_a_higher_count_and_never_raises_itself() {
    let mut recorded = record(&["G-1"], 2);
    let compared = ratchet_compare(&recorded, &record(&["G-1"], 3));
    assert_eq!(compared.worse, ["coverage：3 項，記錄是 2 項"]);
    assert!(compared.lower.is_empty());

    recorded.tighten(&record(&["G-1"], 3));
    assert_eq!(recorded, record(&["G-1"], 2), "寫回不可以調高記錄");
    let compared = ratchet_compare(&recorded, &record(&["G-1"], 1));
    assert_eq!(compared.lower, ["coverage：1 項，記錄是 2 項"]);
    assert!(compared.worse.is_empty());
    recorded.tighten(&record(&["G-1"], 1));
    assert_eq!(recorded, record(&["G-1"], 1), "較低的計數要寫回");

    let compared = ratchet_compare(&Record::default(), &record(&[], 1));
    assert_eq!(
        compared.worse,
        ["coverage：1 項，記錄是 0 項"],
        "沒有記錄當成 0"
    );
}

/// 計數沒變也要看得出來：一條退回、另一條同時建好。
#[test]
fn a_built_guardrail_cannot_leave_even_when_another_one_is_built() {
    let mut recorded = record(&["G-1", "G-2"], 1);
    let current = record(&["G-1", "G-3"], 1);
    let compared = ratchet_compare(&recorded, &current);
    assert_eq!(compared.worse, ["護欄 G-2 記錄是已建，現在不是已建"]);
    assert_eq!(compared.unrecorded, ["G-3"]);

    recorded.tighten(&current);
    assert_eq!(
        recorded,
        record(&["G-1", "G-2", "G-3"], 1),
        "寫回不可以拿掉護欄"
    );
    assert_eq!(
        ratchet_compare(&recorded, &recorded.clone()),
        Default::default()
    );
}

#[test]
fn unix_days_convert_to_the_calendar() {
    // 期望值手寫：1970-01-01 是第 0 天；2026-12-21 是第 20808 天。
    assert_eq!(Date::from_unix_days(0).to_string(), "1970-01-01");
    assert_eq!(Date::from_unix_days(20_808).to_string(), "2026-12-21");
    assert_eq!(Date::from_unix_days(11_016).to_string(), "2000-02-29");
}
