//! 證明檢查程式會紅（`standards.md`「護欄要證明會紅」）。
//!
//! `canaries/` 裡每個檔名的開頭是它必須弄紅的那一項檢查：
//! `ok-` 是對照組，必須全部通過；`release-` 在發布模式下必須讓 `plan` 變紅，平常模式下不可以。

use std::collections::BTreeMap;
use std::path::Path;

use standard_check::{
    check, parse, ratchet_compare, ratchet_tighten, Check, Date, Options, Ratchet,
};

const TODAY: Date = Date {
    year: 2026,
    month: 12,
    day: 21,
};

fn options(release: bool) -> Options {
    Options {
        release,
        today: TODAY,
    }
}

enum Expect {
    AllGreen,
    Red(Check),
    RedOnlyInRelease,
}

fn expected(name: &str) -> Expect {
    let prefix = name.split('-').next().unwrap_or("");
    match prefix {
        "ok" => Expect::AllGreen,
        "release" => Expect::RedOnlyInRelease,
        "coverage" => Expect::Red(Check::Coverage),
        "clauses" => Expect::Red(Check::Clauses),
        "mece" => Expect::Red(Check::Mece),
        "canary" => Expect::Red(Check::Canary),
        "oracle" => Expect::Red(Check::Oracle),
        "plan" => Expect::Red(Check::Plan),
        "consistency" => Expect::Red(Check::Consistency),
        other => panic!("壞樣本 {name} 的開頭 {other} 不是任何一項檢查"),
    }
}

#[test]
fn every_canary_turns_its_check_red_and_the_control_stays_green() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("canaries");
    let mut seen = 0;
    for entry in std::fs::read_dir(&dir).expect("讀不到 canaries/") {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("toml") {
            continue;
        }
        let name = path.file_stem().unwrap().to_str().unwrap().to_owned();
        let model = parse(&std::fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|e| panic!("{name} 格式不對：{e}"));
        let normal = check(&model, options(false));
        assert!(
            !normal.failed(Check::Schema),
            "{name} 本身寫錯了：{:?}",
            normal.findings
        );
        match expected(&name) {
            Expect::AllGreen => {
                assert!(
                    normal.ok(),
                    "對照組 {name} 應該全部通過：{:?}",
                    normal.findings
                );
                let release = check(&model, options(true));
                assert!(
                    release.ok(),
                    "對照組 {name} 在發布模式也應該通過：{:?}",
                    release.findings
                );
            }
            Expect::Red(c) => assert!(
                normal.failed(c),
                "壞樣本 {name} 沒有讓 {} 變紅：{:?}",
                c.name(),
                normal.findings
            ),
            Expect::RedOnlyInRelease => {
                assert!(
                    !normal.failed(Check::Plan),
                    "{name} 在平常模式不應該讓 plan 變紅：{:?}",
                    normal.findings
                );
                let release = check(&model, options(true));
                assert!(
                    release.failed(Check::Plan),
                    "壞樣本 {name} 在發布模式沒有讓 plan 變紅：{:?}",
                    release.findings
                );
            }
        }
        seen += 1;
    }
    assert!(seen >= 15, "壞樣本太少：{seen}");
}

#[test]
fn the_conflict_names_exactly_the_minimal_set() {
    let text = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("canaries/consistency-conflict.toml"),
    )
    .unwrap();
    let report = check(&parse(&text).unwrap(), options(false));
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
