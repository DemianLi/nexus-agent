//! 命令列：
//!
//! ```text
//! standard-check [--ratchet <檔> [--write-ratchet]] [--summary <檔>] <模型.toml>…
//! ```
//!
//! - 沒有 `--ratchet`：任何一份模型有發現就以 1 結束。
//! - 有 `--ratchet`：計數超過記錄、記錄裡已建的護欄退回計畫或消失、新建好的還沒記下來，就以 1 結束；
//!   `schema` 一律不准有發現。
//!   `--write-ratchet` 把較低的計數與新建好的護欄寫回檔案，不會調高計數，也不會拿掉護欄。
//! - 過了期限的計畫護欄只印出來，不影響結束碼。`--summary` 把它們接在那個檔後面（Markdown），沒有過期的就不寫。
//!
//! 以 2 結束代表用法錯誤，或有檔案讀不到、寫不進去。

use std::io::Write;
use std::path::Path;
use std::process::ExitCode;

use standard_check::{check, parse, ratchet_compare, Check, Date, Options, Ratchet, Record};

const USAGE: &str =
    "用法：standard-check [--ratchet <檔> [--write-ratchet]] [--summary <檔>] <模型.toml>…";

/// 模型裡的路徑從 repo 根目錄算，跟從哪裡執行無關。
const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");

struct Args {
    summary: Option<String>,
    ratchet: Option<String>,
    write_ratchet: bool,
    models: Vec<String>,
}

fn args() -> Result<Args, String> {
    let mut out = Args {
        summary: None,
        ratchet: None,
        write_ratchet: false,
        models: Vec::new(),
    };
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--summary" => out.summary = Some(it.next().ok_or("--summary 後面要接檔名")?),
            "--write-ratchet" => out.write_ratchet = true,
            "--ratchet" => out.ratchet = Some(it.next().ok_or("--ratchet 後面要接檔名")?),
            s if s.starts_with("--") => return Err(format!("不認得的選項 {s}")),
            _ => out.models.push(a),
        }
    }
    if out.models.is_empty() {
        return Err(USAGE.into());
    }
    if out.write_ratchet && out.ratchet.is_none() {
        return Err("--write-ratchet 要和 --ratchet 一起用".into());
    }
    Ok(out)
}

fn main() -> ExitCode {
    let args = match args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let today = match Date::today() {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let options = Options {
        root: Path::new(ROOT),
        today,
    };
    let mut recorded: Ratchet = match &args.ratchet {
        None => Ratchet::new(),
        Some(path) => match std::fs::read_to_string(path) {
            Ok(text) => match toml::from_str(&text) {
                Ok(r) => r,
                Err(e) => {
                    eprintln!("{path}：格式不對：{e}");
                    return ExitCode::from(2);
                }
            },
            Err(_) if args.write_ratchet => Ratchet::new(),
            Err(e) => {
                eprintln!("{path}：讀不到：{e}");
                return ExitCode::from(2);
            }
        },
    };

    let mut failed = false;
    let mut overdue = Vec::new();
    for path in &args.models {
        let text = match std::fs::read_to_string(path) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("{path}：讀不到：{e}");
                return ExitCode::from(2);
            }
        };
        let model = match parse(&text) {
            Ok(m) => m,
            Err(e) => {
                eprintln!("{path}：格式不對：{e}");
                return ExitCode::from(2);
            }
        };
        let report = check(&model, options);
        print_report(path, &model, &report, today);
        overdue.extend(report.overdue.iter().cloned());

        if args.ratchet.is_some() {
            let current = Record::of(&model, &report);
            let entry = recorded.entry(path.clone()).or_default();
            let compared = ratchet_compare(entry, &current);
            for line in &compared.worse {
                println!("!! 比 ratchet 退步：{line}");
            }
            for line in &compared.lower {
                println!("-- ratchet 可以下調：{line}");
            }
            if args.write_ratchet {
                entry.tighten(&current);
            } else {
                for id in &compared.unrecorded {
                    println!("!! 護欄 {id} 建好了，ratchet 還沒記：加上 --write-ratchet 再跑一次");
                }
                failed |= !compared.unrecorded.is_empty();
            }
            failed |= !compared.worse.is_empty() || report.failed(Check::Schema);
        } else {
            failed |= !report.ok();
        }
    }

    if args.write_ratchet {
        if let Some(path) = &args.ratchet {
            let text = match toml::to_string_pretty(&recorded) {
                Ok(t) => t,
                Err(e) => {
                    eprintln!("寫不出 ratchet：{e}");
                    return ExitCode::from(2);
                }
            };
            let header = "# standard-check 的 ratchet：每份模型已建的護欄只准增加，每項檢查的發現數只准下降。\n# 用 --write-ratchet 更新；反方向要手改，會出現在 diff 中。\n\n";
            if let Err(e) = std::fs::write(path, format!("{header}{text}")) {
                eprintln!("{path}：寫不進去：{e}");
                return ExitCode::from(2);
            }
            println!("-- 已寫回 {path}");
        }
    }

    if let Some(path) = &args.summary {
        if let Err(e) = append_overdue(path, today, &overdue) {
            eprintln!("{path}：寫不進去：{e}");
            return ExitCode::from(2);
        }
    }

    if failed {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}

fn append_overdue(path: &str, today: Date, overdue: &[String]) -> std::io::Result<()> {
    if overdue.is_empty() {
        return Ok(());
    }
    let mut text = format!("### 過期的計畫護欄（今天 {today}，只提醒，不擋合併與發版）\n\n");
    for line in overdue {
        text.push_str(&format!("- {line}\n"));
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(text.as_bytes())
}

fn print_report(
    path: &str,
    model: &standard_check::Model,
    report: &standard_check::Report,
    today: Date,
) {
    println!("== {path}");
    if !model.meta.title.is_empty() {
        println!("   {}（{}）", model.meta.title, model.meta.basis);
    }
    let built = model.guardrail.iter().filter(|g| g.is_built()).count();
    println!(
        "   今天 {today}；失效模式 {}、護欄 {}（已建 {built}、計畫 {}）、要求 {}、條文 {}、規則 {}",
        model.failure_mode.len(),
        model.guardrail.len(),
        model.guardrail.len() - built,
        model.requirement.len(),
        model.clause.len(),
        model.rule.len()
    );
    for check in Check::ALL {
        let items: Vec<_> = report
            .findings
            .iter()
            .filter(|f| f.check == check)
            .collect();
        let mark = if items.is_empty() { "通過" } else { "紅" };
        println!("-- {}：{mark}（{} 項）", check.name(), items.len());
        for f in items {
            println!("   - {}", f.message);
        }
    }
    if !report.overdue.is_empty() {
        println!(
            "!! 過期的計畫護欄（{} 條，只提醒，不影響結束碼）",
            report.overdue.len()
        );
        for line in &report.overdue {
            println!("   - {line}");
        }
    }
    if !report.built_counts.is_empty() {
        println!("-- 每個失效模式的護欄數（已建＋計畫）");
        for (f, n) in &report.built_counts {
            let p = report.planned_counts.get(f).copied().unwrap_or(0);
            println!("   {f}: {n} + {p}");
        }
    }
    if let Some(example) = &report.model_example {
        let shown: Vec<String> = example
            .iter()
            .map(|(v, b)| format!("{v}={}", if *b { "真" } else { "假" }))
            .collect();
        println!("-- 規則可以同時成立，例如：{}", shown.join("、"));
    }
}
