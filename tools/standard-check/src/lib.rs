//! 護欄規範的形式化檢查。
//!
//! 規範寫成 TOML（`model/`），內容是失效模式、護欄、對護欄的要求、原條文的去向，以及文件與程式碼各自斷言的規則。
//! 這裡做十項檢查：
//!
//! | 檢查 | 問題 |
//! | --- | --- |
//! | `schema` | 模型本身寫得對不對：編號重複、指向不存在的東西、一條條文有兩種去向 |
//! | `files` | **已建**的護欄，`at` 與 `canary` 寫的檔案存不存在 |
//! | `coverage` | 每個失效模式有沒有**已建**的護欄 |
//! | `views` | 後果不可撤銷、已經有護欄的失效模式，有沒有兩個不同視角的已建護欄 |
//! | `clauses` | 每條原條文有沒有去向：對應到護欄或要求、撤回（附理由）、範圍外（附理由）；還有幾條待決 |
//! | `mece` | 兩條護欄的目標相同，又沒有登記為刻意重疊 |
//! | `canary` | 擋不可撤銷後果的護欄有沒有壞樣本（`standards.md`「護欄要證明會紅」） |
//! | `oracle` | 每條護欄有沒有寫期望值從哪裡來，而且不是被測物（`standards.md`「期望值不取自被測物」） |
//! | `plan` | 計畫中的護欄有沒有 issue 與期限；擋不可撤銷後果的，期限必須是「發布前」，其餘是日期 |
//! | `consistency` | 全部規則能不能同時成立；不能時，列出每一組最小的衝突 |
//!
//! `canary` 與 `oracle` 是對每條護欄的屬性檢查：流程規則不是護欄，而是對護欄的要求。
//! `coverage` 與 `views` 分開計數：失去最後一條護欄時 `coverage` 變多，剩一個視角時 `views` 變多，兩者不會互相抵銷。
//! 期限過了不是發現，只列進 [`Report::overdue`]：還沒建好的護欄不擋合併，也不擋發版。
//! 覆蓋、條文去向、互斥、壞樣本用 `ascent`（Datalog），`consistency` 用 `rustsat` 加 BatSat 後端（SAT）。

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path};

use ascent::ascent;
use rustsat::instances::SatInstance;
use rustsat::solvers::{Solve, SolveIncremental, SolverResult};
use rustsat::types::{Clause, Lit, TernaryVal};
use rustsat_batsat::BasicSolver;
use serde::{Deserialize, Serialize};

/// 已建的護欄。
pub const BUILT: &str = "已建";
/// 計畫中的護欄。
pub const PLANNED: &str = "計畫";
/// 擋不可撤銷後果的計畫護欄的期限：優先做。是優先順序，不擋發版。
pub const BEFORE_RELEASE: &str = "發布前";

/// 整份規範模型。
#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Model {
    #[serde(default)]
    pub meta: Meta,
    #[serde(default)]
    pub failure_mode: Vec<FailureMode>,
    #[serde(default)]
    pub guardrail: Vec<Guardrail>,
    #[serde(default)]
    pub requirement: Vec<Requirement>,
    #[serde(default)]
    pub clause: Vec<SourceClause>,
    #[serde(default)]
    pub overlap: Vec<Overlap>,
    #[serde(default)]
    pub var: Vec<Var>,
    #[serde(default)]
    pub rule: Vec<Rule>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Meta {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub basis: String,
}

/// 失效模式：失誤從哪裡來（設計、實作、護欄、環境），後果能不能撤銷。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FailureMode {
    pub id: String,
    pub source: Source,
    pub reversible: bool,
    pub desc: String,
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Source {
    #[serde(rename = "設計")]
    Design,
    #[serde(rename = "實作")]
    Implementation,
    #[serde(rename = "護欄")]
    Guardrail,
    #[serde(rename = "環境")]
    Environment,
}

/// 護欄：擋哪些失效模式、目標、視角、壞樣本、期望值來源、狀態。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Guardrail {
    pub id: String,
    pub desc: String,
    /// 護欄在哪裡。每一項是相對於 repo 根目錄的檔案路徑，後面可以接「：說明」；計畫中的可以只寫說明。
    pub at: Vec<String>,
    /// 視角。同一個不可撤銷的失效模式，要有兩個視角不同的已建護欄。
    pub view: String,
    /// 目標。兩條護欄目標相同就算重複，除非登記為刻意重疊。
    pub goal: String,
    #[serde(default)]
    pub covers: Vec<String>,
    /// 壞樣本的位置，寫法同 `at`。空的是沒有。
    #[serde(default)]
    pub canary: Vec<String>,
    /// 期望值從哪裡來。不能是 `被測物`。
    #[serde(default)]
    pub oracle: String,
    /// `已建` 或 `計畫`。
    #[serde(default)]
    pub status: String,
    /// 計畫護欄的 issue。
    #[serde(default)]
    pub issue: String,
    /// 計畫護欄的期限：`發布前`（優先做），或 `YYYY-MM-DD`。
    #[serde(default)]
    pub due: String,
}

/// `at` 與 `canary` 一項裡的檔案路徑：第一個「：」之前。
fn location_path(entry: &str) -> &str {
    entry
        .split_once('：')
        .map_or(entry, |(path, _)| path)
        .trim()
}

impl Guardrail {
    pub fn is_built(&self) -> bool {
        self.status == BUILT
    }
}

/// 對護欄的要求：流程規則不是護欄，它規定護欄必須怎麼寫。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Requirement {
    pub id: String,
    pub desc: String,
    /// 由誰執行：某一項檢查，或審查。
    pub enforced_by: String,
}

/// 原條文與它的去向。`maps_to`、`withdrawn`、`out_of_scope`、`pending` 四選一。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceClause {
    pub id: String,
    pub desc: String,
    /// 對應到的護欄或要求。
    #[serde(default)]
    pub maps_to: Vec<String>,
    /// 撤回的理由。
    #[serde(default)]
    pub withdrawn: String,
    /// 不在範圍內的理由。
    #[serde(default)]
    pub out_of_scope: String,
    #[serde(default)]
    pub pending: bool,
}

/// 刻意的重疊：兩條護欄目標相同，但這是有意的。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Overlap {
    pub a: String,
    pub b: String,
    pub reason: String,
}

/// 命題變數。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Var {
    pub id: String,
    pub desc: String,
}

/// 一條規則寫成合取範式：`clauses` 每一項是一個子句，用 `|` 連接字面，`!` 是否定。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub id: String,
    pub desc: String,
    /// 出處。程式碼的事實以 `code:` 開頭。
    pub at: String,
    pub clauses: Vec<String>,
}

/// 檢查的種類。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Check {
    Schema,
    Files,
    Coverage,
    Views,
    Clauses,
    Mece,
    Canary,
    Oracle,
    Plan,
    Consistency,
}

impl Check {
    pub const ALL: [Check; 10] = [
        Check::Schema,
        Check::Files,
        Check::Coverage,
        Check::Views,
        Check::Clauses,
        Check::Mece,
        Check::Canary,
        Check::Oracle,
        Check::Plan,
        Check::Consistency,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Check::Schema => "schema",
            Check::Files => "files",
            Check::Coverage => "coverage",
            Check::Views => "views",
            Check::Clauses => "clauses",
            Check::Mece => "mece",
            Check::Canary => "canary",
            Check::Oracle => "oracle",
            Check::Plan => "plan",
            Check::Consistency => "consistency",
        }
    }
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// 日期（公曆）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Date {
    pub year: i32,
    pub month: u32,
    pub day: u32,
}

impl Date {
    /// 解析 `YYYY-MM-DD`。
    pub fn parse(text: &str) -> Option<Date> {
        let mut parts = text.trim().split('-');
        let year = parts.next()?.parse().ok()?;
        let month = parts.next()?.parse().ok()?;
        let day = parts.next()?.parse().ok()?;
        if parts.next().is_some()
            || !(1..=12).contains(&month)
            || day < 1
            || day > days_in_month(year, month)
        {
            return None;
        }
        Some(Date { year, month, day })
    }

    /// 從 1970-01-01 起算的天數換成日期（UTC）。
    pub fn from_unix_days(days: i64) -> Date {
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z.rem_euclid(146_097);
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
        let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
        let year = (yoe + era * 400 + i64::from(month <= 2)) as i32;
        Date { year, month, day }
    }

    /// 今天：環境變數 `STANDARD_CHECK_TODAY`（`YYYY-MM-DD`）優先，否則用系統時間（UTC）。變數寫錯就回錯誤，不改用系統時間。
    pub fn today() -> Result<Date, String> {
        if let Some(v) = std::env::var_os("STANDARD_CHECK_TODAY") {
            let v = v.to_string_lossy();
            return Date::parse(&v)
                .ok_or_else(|| format!("STANDARD_CHECK_TODAY 要寫成 YYYY-MM-DD，現在是「{v}」"));
        }
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        Ok(Date::from_unix_days(secs.div_euclid(86_400)))
    }
}

impl std::fmt::Display for Date {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }
}

/// 檢查的選項。
#[derive(Debug, Clone, Copy)]
pub struct Options<'a> {
    /// repo 根目錄，`at` 與 `canary` 的路徑從這裡算。
    pub root: &'a Path,
    pub today: Date,
}

/// 一項發現。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub check: Check,
    pub message: String,
}

/// 檢查的結果。
#[derive(Debug, Default)]
pub struct Report {
    pub findings: Vec<Finding>,
    /// 過了期限的計畫護欄。只提醒，不算發現。
    pub overdue: Vec<String>,
    /// 每個失效模式被幾條已建護欄覆蓋。
    pub built_counts: BTreeMap<String, usize>,
    /// 每個失效模式被幾條計畫護欄覆蓋。
    pub planned_counts: BTreeMap<String, usize>,
    /// 規則全部能同時成立時的一組解。
    pub model_example: Option<Vec<(String, bool)>>,
}

impl Report {
    pub fn failed(&self, check: Check) -> bool {
        self.findings.iter().any(|f| f.check == check)
    }

    pub fn ok(&self) -> bool {
        self.findings.is_empty()
    }

    /// 每一項檢查的發現數，給 ratchet 用。
    pub fn counts(&self) -> BTreeMap<String, usize> {
        Check::ALL
            .iter()
            .map(|c| {
                let n = self.findings.iter().filter(|f| f.check == *c).count();
                (c.name().to_owned(), n)
            })
            .collect()
    }

    fn push(&mut self, check: Check, message: String) {
        self.findings.push(Finding { check, message });
    }
}

pub fn parse(text: &str) -> Result<Model, String> {
    toml::from_str(text).map_err(|e| e.to_string())
}

ascent! {
    struct Facts;

    relation failure_mode(String);
    relation irreversible(String);
    relation guardrail(String);
    relation requirement(String);
    relation built(String);
    relation view(String, String);
    relation goal(String, String);
    relation covers(String, String);
    relation has_canary(String);
    relation clause(String);
    relation maps_to(String, String);
    relation withdrawn_with_reason(String);
    relation out_of_scope_with_reason(String);
    relation pending(String);
    relation declared_overlap(String, String);

    // 覆蓋只計算已建的護欄。
    relation built_covers(String, String);
    built_covers(g, f) <-- covers(g, f), built(g);
    relation covered(String);
    covered(f) <-- built_covers(_, f);
    relation uncovered(String);
    uncovered(f) <-- failure_mode(f), !covered(f);

    relation two_views(String);
    two_views(f) <-- built_covers(g1, f), built_covers(g2, f), view(g1, v1), view(g2, v2), if v1 != v2;
    relation single_view_irreversible(String);
    single_view_irreversible(f) <-- irreversible(f), covered(f), !two_views(f);

    relation unknown_target(String, String);
    unknown_target(g, f) <-- covers(g, f), !failure_mode(f);

    // 條文去向
    relation target(String);
    target(t) <-- guardrail(t);
    target(t) <-- requirement(t);
    relation accounted(String);
    accounted(c) <-- maps_to(c, _);
    accounted(c) <-- withdrawn_with_reason(c);
    accounted(c) <-- out_of_scope_with_reason(c);
    relation orphan(String);
    orphan(c) <-- clause(c), !accounted(c), !pending(c);
    relation still_pending(String);
    still_pending(c) <-- pending(c);
    relation dangling_map(String, String);
    dangling_map(c, t) <-- maps_to(c, t), !target(t);

    // 互斥：已建與計畫的護欄都算。
    relation allowed(String, String);
    allowed(a, b) <-- declared_overlap(a, b);
    allowed(b, a) <-- declared_overlap(a, b);
    relation mece_violation(String, String, String);
    mece_violation(a, b, g) <-- goal(a, g), goal(b, g), if a < b, !allowed(a, b);

    // 壞樣本：擋不可撤銷後果的護欄（已建或計畫）都要有。
    relation guards_irreversible(String);
    guards_irreversible(g) <-- covers(g, f), irreversible(f);
    relation missing_canary(String);
    missing_canary(g) <-- guards_irreversible(g), !has_canary(g);
}

/// 跑全部檢查。
pub fn check(model: &Model, options: Options<'_>) -> Report {
    let mut report = Report::default();
    schema(model, &mut report);

    let mut facts = Facts::default();
    for f in &model.failure_mode {
        facts.failure_mode.push((f.id.clone(),));
        if !f.reversible {
            facts.irreversible.push((f.id.clone(),));
        }
    }
    for g in &model.guardrail {
        facts.guardrail.push((g.id.clone(),));
        if g.is_built() {
            facts.built.push((g.id.clone(),));
        }
        facts.view.push((g.id.clone(), g.view.clone()));
        facts.goal.push((g.id.clone(), g.goal.clone()));
        for f in &g.covers {
            facts.covers.push((g.id.clone(), f.clone()));
        }
        if g.canary.iter().any(|c| !c.trim().is_empty()) {
            facts.has_canary.push((g.id.clone(),));
        }
    }
    for r in &model.requirement {
        facts.requirement.push((r.id.clone(),));
    }
    for c in &model.clause {
        facts.clause.push((c.id.clone(),));
        for t in &c.maps_to {
            facts.maps_to.push((c.id.clone(), t.clone()));
        }
        if !c.withdrawn.trim().is_empty() {
            facts.withdrawn_with_reason.push((c.id.clone(),));
        }
        if !c.out_of_scope.trim().is_empty() {
            facts.out_of_scope_with_reason.push((c.id.clone(),));
        }
        if c.pending {
            facts.pending.push((c.id.clone(),));
        }
    }
    for o in &model.overlap {
        facts.declared_overlap.push((o.a.clone(), o.b.clone()));
    }
    facts.run();

    for (f,) in sorted(&facts.uncovered) {
        report.push(Check::Coverage, format!("失效模式 {f} 沒有已建的護欄"));
    }
    for (f,) in sorted(&facts.single_view_irreversible) {
        report.push(
            Check::Views,
            format!("失效模式 {f} 的後果不可撤銷，但已建的護欄只有一個視角"),
        );
    }
    for (g, f) in sorted(&facts.unknown_target) {
        report.push(Check::Schema, format!("護欄 {g} 指向不存在的失效模式 {f}"));
    }
    for (c,) in sorted(&facts.orphan) {
        report.push(
            Check::Clauses,
            format!("條文 {c} 沒有去向，撤回或範圍外也沒有寫理由"),
        );
    }
    for (c,) in sorted(&facts.still_pending) {
        report.push(Check::Clauses, format!("條文 {c} 還在待決"));
    }
    for (c, t) in sorted(&facts.dangling_map) {
        report.push(
            Check::Schema,
            format!("條文 {c} 指向不存在的護欄或要求 {t}"),
        );
    }
    for (a, b, g) in sorted(&facts.mece_violation) {
        report.push(
            Check::Mece,
            format!("護欄 {a} 與 {b} 的目標都是「{g}」，而且沒有登記為刻意重疊"),
        );
    }
    for (g,) in sorted(&facts.missing_canary) {
        report.push(
            Check::Canary,
            format!("護欄 {g} 擋不可撤銷的後果，但沒有壞樣本"),
        );
    }

    let guards_irreversible: BTreeSet<String> = facts
        .guards_irreversible
        .iter()
        .map(|(g,)| g.clone())
        .collect();
    for g in &model.guardrail {
        let oracle = g.oracle.trim();
        if oracle.is_empty() {
            report.push(Check::Oracle, format!("護欄 {} 沒有寫期望值從哪裡來", g.id));
        } else if oracle == "被測物" {
            report.push(Check::Oracle, format!("護欄 {} 的期望值取自被測物", g.id));
        }
        files(g, options.root, &mut report);
        plan(
            g,
            guards_irreversible.contains(&g.id),
            options.today,
            &mut report,
        );
    }

    let mut built: BTreeMap<String, usize> = model
        .failure_mode
        .iter()
        .map(|f| (f.id.clone(), 0))
        .collect();
    let mut planned = built.clone();
    for g in &model.guardrail {
        let counts = if g.is_built() {
            &mut built
        } else {
            &mut planned
        };
        for f in &g.covers {
            if let Some(n) = counts.get_mut(f) {
                *n += 1;
            }
        }
    }
    report.built_counts = built;
    report.planned_counts = planned;

    consistency(model, &mut report);
    report
}

fn files(g: &Guardrail, root: &Path, report: &mut Report) {
    if !g.is_built() {
        return;
    }
    if g.at.is_empty() {
        report.push(
            Check::Files,
            format!("已建的護欄 {} 沒有寫 `at`：在哪個檔案", g.id),
        );
    }
    for (field, entries) in [("at", &g.at), ("canary", &g.canary)] {
        for entry in entries {
            let path = location_path(entry);
            let inside = Path::new(path)
                .components()
                .all(|c| matches!(c, Component::Normal(_)));
            if !inside || !root.join(path).is_file() {
                report.push(
                    Check::Files,
                    format!(
                        "已建的護欄 {} 的 `{field}` 指到不存在或不在 repo 裡的檔案「{path}」",
                        g.id
                    ),
                );
            }
        }
    }
}

fn plan(g: &Guardrail, irreversible: bool, today: Date, report: &mut Report) {
    match g.status.as_str() {
        BUILT => {}
        PLANNED => {
            if g.issue.trim().is_empty() {
                report.push(Check::Plan, format!("計畫護欄 {} 沒有 issue", g.id));
            }
            let due = g.due.trim();
            if irreversible {
                if due != BEFORE_RELEASE {
                    report.push(
                        Check::Plan,
                        format!(
                            "計畫護欄 {} 擋不可撤銷的後果，期限必須是「{BEFORE_RELEASE}」",
                            g.id
                        ),
                    );
                }
            } else {
                match Date::parse(due) {
                    None => report.push(
                        Check::Plan,
                        format!("計畫護欄 {} 的期限要寫成 YYYY-MM-DD", g.id),
                    ),
                    Some(d) if d < today => report
                        .overdue
                        .push(format!("計畫護欄 {}（{}）的期限是 {d}", g.id, g.issue)),
                    Some(_) => {}
                }
            }
        }
        other => report.push(
            Check::Schema,
            format!(
                "護欄 {} 的狀態「{other}」不是「{BUILT}」或「{PLANNED}」",
                g.id
            ),
        ),
    }
}

fn sorted<T: Ord + Clone>(rows: &[T]) -> Vec<T> {
    let set: BTreeSet<T> = rows.iter().cloned().collect();
    set.into_iter().collect()
}

fn schema(model: &Model, report: &mut Report) {
    let mut seen = BTreeSet::new();
    let ids = model
        .failure_mode
        .iter()
        .map(|f| &f.id)
        .chain(model.guardrail.iter().map(|g| &g.id))
        .chain(model.requirement.iter().map(|r| &r.id))
        .chain(model.clause.iter().map(|c| &c.id))
        .chain(model.var.iter().map(|v| &v.id))
        .chain(model.rule.iter().map(|r| &r.id));
    for id in ids {
        if !seen.insert(id.clone()) {
            report.push(Check::Schema, format!("編號 {id} 重複"));
        }
    }
    let guardrails: BTreeSet<&String> = model.guardrail.iter().map(|g| &g.id).collect();
    for o in &model.overlap {
        for side in [&o.a, &o.b] {
            if !guardrails.contains(side) {
                report.push(Check::Schema, format!("刻意重疊指向不存在的護欄 {side}"));
            }
        }
        if o.reason.trim().is_empty() {
            report.push(
                Check::Schema,
                format!("刻意重疊 {} / {} 沒有寫理由", o.a, o.b),
            );
        }
    }
    for c in &model.clause {
        let routes = usize::from(!c.maps_to.is_empty())
            + usize::from(!c.withdrawn.is_empty())
            + usize::from(!c.out_of_scope.is_empty())
            + usize::from(c.pending);
        if routes > 1 {
            report.push(
                Check::Schema,
                format!("條文 {} 同時有多種去向，只能選一種", c.id),
            );
        }
    }
    for r in &model.requirement {
        if r.enforced_by.trim().is_empty() {
            report.push(Check::Schema, format!("要求 {} 沒有寫由誰執行", r.id));
        }
    }
}

/// 把一個字面（`x` 或 `!x`）轉成 SAT 的字面。
fn literal(text: &str, vars: &BTreeMap<String, Lit>) -> Result<Lit, String> {
    let text = text.trim();
    let (negated, name) = match text.strip_prefix('!') {
        Some(rest) => (true, rest.trim()),
        None => (false, text),
    };
    let lit = *vars
        .get(name)
        .ok_or_else(|| format!("沒有宣告的變數 {name}"))?;
    Ok(if negated { !lit } else { lit })
}

/// 每條規則配一個開關變數，用假設求解。不能同時成立時，逐條刪除求出最小衝突組合；
/// 找到一組之後關掉它的規則再找下一組，直到其餘規則可以同時成立。
fn consistency(model: &Model, report: &mut Report) {
    if model.rule.is_empty() {
        return;
    }
    let mut instance: SatInstance = SatInstance::new();
    let mut vars = BTreeMap::new();
    for v in &model.var {
        vars.insert(v.id.clone(), instance.new_lit());
    }
    let mut selectors = Vec::new();
    for rule in &model.rule {
        let selector = instance.new_lit();
        for clause in &rule.clauses {
            let mut lits = Vec::new();
            for part in clause.split('|') {
                match literal(part, &vars) {
                    Ok(lit) => lits.push(lit),
                    Err(e) => {
                        report.push(Check::Schema, format!("規則 {}：{e}", rule.id));
                        return;
                    }
                }
            }
            lits.push(!selector);
            instance.add_clause(Clause::from_iter(lits));
        }
        selectors.push(selector);
    }
    let (cnf, _) = instance.into_cnf();
    let mut solver = BasicSolver::default();
    if let Err(e) = solver.add_cnf(cnf) {
        report.push(Check::Schema, format!("求解器拒收：{e}"));
        return;
    }
    let name_of = |lit: &Lit| -> String {
        selectors
            .iter()
            .position(|s| s.var() == lit.var())
            .map(|i| model.rule[i].id.clone())
            .unwrap_or_else(|| "?".into())
    };

    let mut active: Vec<Lit> = selectors.clone();
    loop {
        match solver.solve_assumps(&active) {
            Ok(SolverResult::Sat) => {
                if !report.failed(Check::Consistency) {
                    if let Ok(sol) = solver.full_solution() {
                        let example = model
                            .var
                            .iter()
                            .map(|v| (v.id.clone(), sol.lit_value(vars[&v.id]) == TernaryVal::True))
                            .collect();
                        report.model_example = Some(example);
                    }
                }
                return;
            }
            Ok(SolverResult::Unsat) => {
                let core = match solver.core() {
                    Ok(core) => core,
                    Err(e) => {
                        report.push(Check::Schema, format!("求解器沒有給出衝突：{e}"));
                        return;
                    }
                };
                // 核心給的是假設的否定，轉回開關本身。
                let mut mus: Vec<Lit> = core
                    .iter()
                    .map(|l| if selectors.contains(l) { *l } else { !*l })
                    .collect();
                let mut i = 0;
                while i < mus.len() {
                    let trial: Vec<Lit> = mus
                        .iter()
                        .enumerate()
                        .filter(|(j, _)| *j != i)
                        .map(|(_, l)| *l)
                        .collect();
                    match solver.solve_assumps(&trial) {
                        Ok(SolverResult::Unsat) => mus = trial,
                        _ => i += 1,
                    }
                }
                if mus.is_empty() {
                    return;
                }
                let mut names: Vec<String> = mus.iter().map(name_of).collect();
                names.sort();
                report.push(
                    Check::Consistency,
                    format!("這幾條規則不能同時成立：{}", names.join("、")),
                );
                active.retain(|l| !mus.contains(l));
            }
            Ok(other) => {
                report.push(Check::Schema, format!("求解器沒有結論：{other:?}"));
                return;
            }
            Err(e) => {
                report.push(Check::Schema, format!("求解器出錯：{e}"));
                return;
            }
        }
    }
}

/// 一份模型在 ratchet 裡的記錄。
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    /// 已建護欄的編號，只准增加。只看計數的話，同一個失效模式還有別條護欄，或同時建了另一條，就看不出少了哪一條。
    #[serde(default)]
    pub built: BTreeSet<String>,
    /// 每項檢查的發現數，只准下降。
    #[serde(flatten)]
    pub counts: BTreeMap<String, usize>,
}

impl Record {
    pub fn of(model: &Model, report: &Report) -> Record {
        Record {
            built: model
                .guardrail
                .iter()
                .filter(|g| g.is_built())
                .map(|g| g.id.clone())
                .collect(),
            counts: report.counts(),
        }
    }

    /// 寫回：計數只會下調或新增，編號只會增加。
    pub fn tighten(&mut self, current: &Record) {
        self.built.extend(current.built.iter().cloned());
        for (check, &n) in &current.counts {
            let slot = self.counts.entry(check.clone()).or_insert(n);
            *slot = n.min(*slot);
        }
    }
}

/// 模型路徑 → 記錄。
pub type Ratchet = BTreeMap<String, Record>;

/// 和記錄比較的結果。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Comparison {
    /// 退步的：計數超過記錄，或記錄裡已建的護欄現在不是已建。
    pub worse: Vec<String>,
    /// 新建好、還沒寫進記錄的護欄。不記下來，之後退回計畫就看不出來。
    pub unrecorded: Vec<String>,
    /// 可以下調的計數。
    pub lower: Vec<String>,
}

pub fn ratchet_compare(recorded: &Record, current: &Record) -> Comparison {
    let mut out = Comparison::default();
    for (check, &n) in &current.counts {
        let limit = recorded.counts.get(check).copied().unwrap_or(0);
        let line = format!("{check}：{n} 項，記錄是 {limit} 項");
        if n > limit {
            out.worse.push(line);
        } else if n < limit {
            out.lower.push(line);
        }
    }
    for id in recorded.built.difference(&current.built) {
        out.worse
            .push(format!("護欄 {id} 記錄是已建，現在不是已建"));
    }
    out.unrecorded = current.built.difference(&recorded.built).cloned().collect();
    out
}
