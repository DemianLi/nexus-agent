//! 結束碼與輸出：CI 只看得到這些。

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn canary(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("canaries")
        .join(name)
}

/// 每條測試各用一個暫存檔名。
fn temp(name: &str) -> PathBuf {
    let path = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_file(&path);
    path
}

fn run(today: &str, args: &[&Path]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_standard-check"))
        .args(args)
        .env("STANDARD_CHECK_TODAY", today)
        .output()
        .unwrap()
}

#[test]
fn overdue_guardrails_are_listed_but_do_not_change_the_exit_code() {
    let model = std::fs::read_to_string(canary("overdue-dated.toml"))
        .unwrap()
        .replace("2000-01-01", "2027-01-18");
    let path = temp("overdue.toml");
    std::fs::write(&path, model).unwrap();
    let summary = temp("overdue-summary.md");
    // CI 的那一條路：有 ratchet。
    let ratchet = temp("overdue-ratchet.toml");
    std::fs::write(
        &ratchet,
        format!("[\"{}\"]\nbuilt = [\"G-2\"]\n", path.display()),
    )
    .unwrap();
    let with_ratchet = [Path::new("--ratchet"), &ratchet, &path];
    for today in ["2027-01-18", "2999-01-01"] {
        assert_eq!(run(today, &with_ratchet).status.code(), Some(0), "{today}");
    }

    let args = [Path::new("--summary"), &summary, &path];
    let line = "計畫護欄 G-1（#1）的期限是 2027-01-18";

    let before = run("2027-01-18", &args);
    assert_eq!(before.status.code(), Some(0));
    assert!(!String::from_utf8(before.stdout).unwrap().contains(line));
    assert!(!summary.exists());

    std::fs::write(&summary, "前一步寫的\n").unwrap();
    let after = run("2999-01-01", &args);
    assert_eq!(after.status.code(), Some(0));
    assert!(String::from_utf8(after.stdout).unwrap().contains(line));
    let written = std::fs::read_to_string(&summary).unwrap();
    assert!(written.starts_with("前一步寫的\n"), "{written}");
    assert!(written.contains(line), "{written}");
}

#[test]
fn a_count_above_the_ratchet_exits_1_and_at_the_ratchet_exits_0() {
    let model = canary("files-at-missing.toml");
    let ratchet = temp("ratchet.toml");
    let args = [Path::new("--ratchet"), ratchet.as_path(), &model];
    for (limit, code) in [(0, 1), (1, 0)] {
        std::fs::write(
            &ratchet,
            format!(
                "[\"{}\"]\nbuilt = [\"G-1\"]\nfiles = {limit}\n",
                model.display()
            ),
        )
        .unwrap();
        assert_eq!(
            run("2026-12-21", &args).status.code(),
            Some(code),
            "記錄是 {limit}"
        );
    }
}

/// `schema` 寫進 ratchet 也不放行。
#[test]
fn a_malformed_model_is_red_whatever_the_ratchet_says() {
    let model = canary("schema-unknown-status.toml");
    let ratchet = temp("schema-ratchet.toml");
    std::fs::write(&ratchet, format!("[\"{}\"]\nschema = 9\n", model.display())).unwrap();
    let args = [Path::new("--ratchet"), ratchet.as_path(), &model];
    assert_eq!(run("2026-12-21", &args).status.code(), Some(1));
}

#[test]
fn bad_usage_exits_2() {
    let ok = canary("ok-minimal.toml");
    let missing = temp("no-such-folder").join("summary.md");
    let overdue = canary("overdue-dated.toml");
    let gone = temp("gone.toml");
    let broken = temp("broken.toml");
    std::fs::write(&broken, "[[").unwrap();
    let option = Path::new("--ratchet");
    let cases: [(&str, Vec<&Path>); 11] = [
        ("2026-12-21", vec![&ok, option]),
        ("2026-12-21", vec![&ok, Path::new("--summary")]),
        ("2026-12-21", vec![&gone]),
        ("2026-12-21", vec![&broken]),
        ("2026-12-21", vec![option, &gone, &ok]),
        ("2026-12-21", vec![option, &broken, &ok]),
        ("2026-12-21", vec![]),
        ("2026-12-21", vec![Path::new("--release"), &ok]),
        ("2026-12-21", vec![Path::new("--write-ratchet"), &ok]),
        ("2026/12/21", vec![&ok]),
        (
            "2026-12-21",
            vec![Path::new("--summary"), &missing, &overdue],
        ),
    ];
    for (today, args) in cases {
        assert_eq!(run(today, &args).status.code(), Some(2), "{today} {args:?}");
    }
    assert_eq!(run("2026-12-21", &[&ok]).status.code(), Some(0));
}

#[test]
fn write_ratchet_creates_and_lowers_but_never_raises() {
    let model = canary("files-at-missing.toml");
    let ratchet = temp("written-ratchet.toml");
    let args = [
        Path::new("--ratchet"),
        ratchet.as_path(),
        Path::new("--write-ratchet"),
        &model,
    ];
    // 寫回照做，但有退步（沒有記錄當成 0）仍以 1 結束。
    for (before, after, code) in [
        (None, "files = 1", 1),
        (Some(5), "files = 1", 0),
        (Some(0), "files = 0", 1),
    ] {
        if let Some(limit) = before {
            std::fs::write(
                &ratchet,
                format!("[\"{}\"]\nfiles = {limit}\n", model.display()),
            )
            .unwrap();
        }
        assert_eq!(
            run("2026-12-21", &args).status.code(),
            Some(code),
            "{before:?}"
        );
        let written = std::fs::read_to_string(&ratchet).unwrap();
        assert!(written.lines().any(|l| l == after), "{before:?}：{written}");
    }
}

#[test]
fn without_a_ratchet_any_finding_exits_1_and_every_model_counts() {
    let (ok, bad) = (canary("ok-minimal.toml"), canary("mece-same-goal.toml"));
    for (models, code) in [
        (vec![ok.as_path()], 0),
        (vec![bad.as_path()], 1),
        (vec![bad.as_path(), &ok], 1),
        (vec![ok.as_path(), &bad], 1),
    ] {
        assert_eq!(
            run("2026-12-21", &models).status.code(),
            Some(code),
            "{models:?}"
        );
    }
}

#[test]
fn a_newly_built_guardrail_must_be_recorded_and_a_recorded_one_must_stay() {
    let model = canary("overdue-dated.toml");
    let ratchet = temp("built-ratchet.toml");
    let args = [Path::new("--ratchet"), ratchet.as_path(), &model];
    for (built, code) in [
        ("[\"G-2\"]", 0),
        ("[]", 1),
        ("[\"G-2\", \"G-1\"]", 1),
        ("[\"G-2\", \"G-9\"]", 1),
    ] {
        std::fs::write(
            &ratchet,
            format!("[\"{}\"]\nbuilt = {built}\n", model.display()),
        )
        .unwrap();
        assert_eq!(
            run("2026-12-21", &args).status.code(),
            Some(code),
            "{built}"
        );
    }
}
