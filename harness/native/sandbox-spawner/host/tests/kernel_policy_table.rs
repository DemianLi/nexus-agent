//! 政策表：小範圍內的每一張表都開一次機，內核的答案要跟這裡手寫的模型一樣。
//!
//! 模型不用內核的比對：每種消費者蓋得到誰是手寫清單，選列是從最後一列往前套、後套的蓋掉先套的。
//! 名字刻意一個是另一個的開頭（`c`／`c2`、`s`／`s2`、`p`／`p2`），把「相等」寫成「以它開頭」才看得出來。
//! 同一批答案另外拿五個故意寫錯的模型來比，每一個都要對不上，證明這個範圍分得出那些錯。

#[path = "common/kernel_support.rs"]
#[allow(dead_code)]
mod support;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Instant;

use nexus_host::json::Value;
use nexus_host::kernel::{
    Applied, Booting, Build, Consumer, Cx, Event, FiberId, Inject, Kernel, KernelError, Limits,
    Plugin, PluginError, Policy, Row, Rule, Scope, Service, Spec, Subject,
};

use support::{find, owned, settle};

struct S;
impl Service for S {
    const NAME: &'static str = "s";
}

struct S2;
impl Service for S2 {
    const NAME: &'static str = "s2";
}

/// 叫收到的那一列把 `s` 整個委派給這個子 fiber。
struct HandOver(FiberId);
impl Event for HandOver {
    const NAME: &'static str = "hand-over";
}

enum Node {
    ProvideS,
    ProvideS2,
    Consume,
    /// 自己掛一個 `c`，再掛兩層 group，`c` 在最裡面；`providers` 是提供者也由它的 group 掛。
    Maker {
        providers: bool,
    },
    /// 掛一個主體是 `gov/b` 的 group，收到 [`HandOver`] 就委派。
    Delegator,
}

impl Plugin for Node {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        match self {
            Node::ProvideS => cx.provide_shared(S, &Subject::root())?,
            Node::ProvideS2 => cx.provide_shared(S2, &Subject::root())?,
            Node::Consume => {}
            Node::Maker { providers } => {
                cx.plugin(&consumer("c"), Value::Null)?;
                cx.load(&[group(
                    "inner",
                    vec![group("deep", vec![plug(consumer("c"))])],
                )])?;
                if *providers {
                    cx.load(&[provider_rows()])?;
                }
            }
            Node::Delegator => {
                cx.load(&[owned("child", "gov/b", Vec::new())])?;
                cx.on(|cx, HandOver(to): &HandOver| Ok(cx.delegate(*to, "s", Scope::all())?))?;
            }
        }
        Ok(Applied::Done)
    }
}

fn spec(name: &'static str, inject: &[&'static str], build: Build) -> Spec {
    let inject: Vec<Inject> = inject.iter().map(|s| Inject::new(s).optional()).collect();
    Spec {
        name: name.into(),
        inject: inject.into(),
        required: false,
        events: Vec::new().into(),
        provides: Default::default(),
        build,
    }
}

/// 兩個依賴都是選配：缺一個不會讓整列停在等待，另一個照樣問得到。
fn consumer(name: &'static str) -> Spec {
    spec(
        name,
        &["s", "s2"],
        Build::Fn(|_| Ok(Box::new(Node::Consume))),
    )
}

fn plug(spec: Spec) -> Row {
    Row::Plugin {
        spec: Arc::new(spec),
        config: Value::Null,
        disabled: false,
    }
}

fn group(name: &'static str, rows: Vec<Row>) -> Row {
    Row::Group {
        name,
        disabled: false,
        owner: None,
        rows,
    }
}

fn provider_rows() -> Row {
    group(
        "providers",
        vec![
            plug(spec("p", &[], Build::Fn(|_| Ok(Box::new(Node::ProvideS))))),
            plug(spec(
                "p2",
                &[],
                Build::Fn(|_| Ok(Box::new(Node::ProvideS2))),
            )),
        ],
    )
}

fn boot(policy: Option<Policy>, rows: &[Row]) -> Kernel {
    let t0 = Instant::now();
    let mut k = Booting::new(Limits::default(), t0);
    k.set_log(|_| {});
    if let Some(policy) = policy {
        k.set_policy(policy).unwrap();
    }
    support::boot(&mut k, t0, rows);
    let mut k = k.start();
    settle(&mut k, t0);
    k
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Asker {
    Host,
    CRoot,
    CGov,
    CGovA,
    CGova,
    C2GovA,
    /// 插件直接掛的 `c`，主體是空的。
    CByPlugin,
    /// 插件掛的 group 再包一層 group，裡面的 `c`，主體是空的。
    CInPluginGroup,
}
use Asker::*;

/// 每個問的人在樹上的路徑；好幾列都叫 `c`，只用名字分不出來。
const ROWS: [(Asker, &str); 7] = [
    (CRoot, "/c"),
    (CGov, "/gov/c"),
    (CGovA, "/gov-a/c"),
    (CGova, "/gova/c"),
    (C2GovA, "/gov-a/c2"),
    (CByPlugin, "/maker/c"),
    (CInPluginGroup, "/maker/inner/deep/c"),
];
const SERVICES: [&str; 2] = ["s", "s2"];
/// `s` 由 `p` 提供，`s2` 由 `p2` 提供。
const PROVIDERS: [&str; 2] = ["p", "p2"];
const METHODS: [&str; 2] = ["a", "b"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Who {
    Host,
    Plugin(&'static str, &'static str),
}

const WHO: [Who; 7] = [
    Who::Host,
    Who::Plugin("c", ""),
    Who::Plugin("c", "gov"),
    Who::Plugin("c", "gov/a"),
    Who::Plugin("c2", ""),
    Who::Plugin("c2", "gov"),
    Who::Plugin("c2", "gov/a"),
];

/// 表上的一列；准哪個方法看它排第幾，第一列只准 `a`、第二列只准 `b`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct Line {
    who: Who,
    service: &'static str,
    provider: Option<&'static str>,
}

/// `None` 是沒裝表。
type Table = Option<Vec<Line>>;

fn tables() -> Vec<Table> {
    let mut lines = Vec::new();
    for who in WHO {
        for service in SERVICES {
            for provider in [None, Some("p"), Some("p2")] {
                lines.push(Line {
                    who,
                    service,
                    provider,
                });
            }
        }
    }
    let mut out = vec![None, Some(Vec::new())];
    out.extend(lines.iter().map(|a| Some(vec![*a])));
    for a in &lines {
        out.extend(lines.iter().map(|b| Some(vec![*a, *b])));
    }
    out
}

fn policy(lines: &[Line]) -> Policy {
    let rules = lines.iter().zip(METHODS).map(|(line, method)| Rule {
        consumer: match line.who {
            Who::Host => Consumer::Host,
            Who::Plugin(name, prefix) => Consumer::Plugin {
                name: name.to_string(),
                subject: Subject::parse(prefix).unwrap(),
            },
        },
        service: line.service.to_string(),
        provider: line.provider.map(str::to_string),
        scope: Scope::all().methods(&[method]),
    });
    Policy {
        rules: rules.collect(),
    }
}

fn boot_with(table: &Table, by_plugin: bool) -> Kernel {
    let mut rows = Vec::new();
    if !by_plugin {
        rows.push(provider_rows());
    }
    let maker: Build = if by_plugin {
        Build::Fn(|_| Ok(Box::new(Node::Maker { providers: true })))
    } else {
        Build::Fn(|_| Ok(Box::new(Node::Maker { providers: false })))
    };
    let c = || plug(consumer("c"));
    rows.extend([
        plug(spec("maker", &[], maker)),
        c(),
        owned("gov", "gov", vec![c()]),
        owned("gov-a", "gov/a", vec![c(), plug(consumer("c2"))]),
        owned("gova", "gova", vec![c()]),
    ]);
    boot(table.as_deref().map(policy), &rows)
}

/// 每一列從根往下的路徑（不含根）。
fn paths(k: &Kernel) -> HashMap<String, FiberId> {
    let report = k.report();
    let by_id: HashMap<FiberId, _> = report.iter().map(|r| (r.id, r)).collect();
    let path = |mut at: FiberId| {
        let mut out = String::new();
        while let Some(parent) = by_id[&at].parent {
            out = format!("/{}{out}", by_id[&at].name);
            at = parent;
        }
        out
    };
    report.iter().map(|r| (path(r.id), r.id)).collect()
}

/// 一題。`method` 是 `None`：宿主讀整個服務，沒有方法。
#[derive(Debug, Clone, Copy)]
struct Question {
    asker: Asker,
    service: usize,
    method: Option<usize>,
}

fn ask(k: &mut Kernel) -> Vec<(Question, bool)> {
    let mut out = Vec::new();
    for (service, allowed) in [k.service::<S>().is_ok(), k.service::<S2>().is_ok()]
        .into_iter()
        .enumerate()
    {
        let question = Question {
            asker: Host,
            service,
            method: None,
        };
        out.push((question, allowed));
    }
    let paths = paths(k);
    for (asker, path) in ROWS {
        let id = *paths.get(path).unwrap_or_else(|| panic!("樹上沒有 {path}"));
        for (service, name) in SERVICES.iter().enumerate() {
            for (method, m) in METHODS.iter().enumerate() {
                let question = Question {
                    asker,
                    service,
                    method: Some(method),
                };
                out.push((question, k.authorize(id, name, m).is_ok()));
            }
        }
    }
    out
}

/// 期望值的來源。欄位分開，寫錯的模型只改其中一格。
#[derive(Clone)]
struct Model {
    /// 每一種消費者蓋得到誰。
    covers: [(Who, Vec<Asker>); 7],
    /// 插件掛的 group 裡的列，算不算宿主組出來的。
    plugin_group_is_host: bool,
    /// 有好幾列符合時，取前綴最長的，不取第一列。
    longest_prefix: bool,
}

fn right_model() -> Model {
    Model {
        covers: [
            (Who::Host, vec![Host]),
            (Who::Plugin("c", ""), vec![CRoot, CGov, CGovA, CGova]),
            (Who::Plugin("c", "gov"), vec![CGov, CGovA]),
            (Who::Plugin("c", "gov/a"), vec![CGovA]),
            (Who::Plugin("c2", ""), vec![C2GovA]),
            (Who::Plugin("c2", "gov"), vec![C2GovA]),
            (Who::Plugin("c2", "gov/a"), vec![C2GovA]),
        ],
        plugin_group_is_host: false,
        longest_prefix: false,
    }
}

/// 五個故意寫錯的模型。
fn wrong_models() -> [(&'static str, Model); 5] {
    let mut host_row_for_plugins = right_model();
    host_row_for_plugins.covers[0].1 = vec![Host, CRoot, CGov, CGovA, CGova, C2GovA];

    let mut plugin_row_for_host = right_model();
    for (_, askers) in &mut plugin_row_for_host.covers[1..] {
        askers.push(Host);
    }

    let mut prefix_both_ways = right_model();
    prefix_both_ways.covers[2].1 = vec![CRoot, CGov, CGovA];
    prefix_both_ways.covers[3].1 = vec![CRoot, CGov, CGovA];

    let mut only_direct_parent = right_model();
    only_direct_parent.covers[1].1.push(CInPluginGroup);
    only_direct_parent.plugin_group_is_host = true;

    let mut longest_prefix = right_model();
    longest_prefix.longest_prefix = true;

    [
        ("宿主那一列也套用到插件", host_row_for_plugins),
        ("插件那一列也套用到宿主", plugin_row_for_host),
        ("主體前綴反過來比也算符合", prefix_both_ways),
        ("宿主組出來的列只看直接上一層", only_direct_parent),
        ("取前綴較長的那一列", longest_prefix),
    ]
}

impl Model {
    fn allows(&self, table: &Table, by_plugin: bool, q: Question) -> bool {
        let Some(lines) = table else {
            return match q.asker {
                CByPlugin => false,
                CInPluginGroup => self.plugin_group_is_host,
                _ => true,
            };
        };
        let mut order: Vec<usize> = (0..lines.len()).rev().collect();
        if self.longest_prefix {
            order.sort_by_key(|i| match lines[*i].who {
                Who::Host => 0,
                Who::Plugin(_, prefix) => prefix.len(),
            });
        }
        let mut chosen = None;
        for i in order {
            let line = lines[i];
            let (_, covered) = self.covers.iter().find(|(w, _)| *w == line.who).unwrap();
            let provider_fits = match line.provider {
                None => true,
                Some(name) => {
                    name == PROVIDERS[q.service] && (!by_plugin || self.plugin_group_is_host)
                }
            };
            if covered.contains(&q.asker) && line.service == SERVICES[q.service] && provider_fits {
                chosen = Some(i);
            }
        }
        match q.method {
            None => chosen.is_some(),
            Some(method) => chosen == Some(method),
        }
    }
}

struct Answer {
    table: usize,
    by_plugin: bool,
    question: Question,
    allowed: bool,
}

fn describe(tables: &[Table], a: &Answer) -> String {
    let table = match &tables[a.table] {
        None => "沒裝表".to_string(),
        Some(lines) if lines.is_empty() => "空表".to_string(),
        Some(lines) => lines
            .iter()
            .zip(METHODS)
            .map(|(l, m)| {
                format!(
                    "{:?} 服務 {} 提供者 {:?} 只准 {m}",
                    l.who, l.service, l.provider
                )
            })
            .collect::<Vec<_>>()
            .join("；"),
    };
    let word = |allowed| if allowed { "准" } else { "拒" };
    format!(
        "表［{table}］，提供者由{}掛；消費者 {:?}、服務 {}、方法 {}：期望{}，實際{}",
        if a.by_plugin {
            "插件的 group "
        } else {
            "宿主"
        },
        a.question.asker,
        SERVICES[a.question.service],
        a.question.method.map_or("（讀整個服務）", |m| METHODS[m]),
        word(!a.allowed),
        word(a.allowed),
    )
}

#[test]
fn every_small_policy_table_answers_like_the_model() {
    let tables = tables();
    let distinct: HashSet<&Table> = tables.iter().collect();
    assert_eq!((tables.len(), distinct.len()), (1808, 1808));

    let mut boots = 0;
    let mut answers = Vec::new();
    for (table, lines) in tables.iter().enumerate() {
        for by_plugin in [false, true] {
            let mut k = boot_with(lines, by_plugin);
            boots += 1;
            answers.extend(ask(&mut k).into_iter().map(|(question, allowed)| Answer {
                table,
                by_plugin,
                question,
                allowed,
            }));
        }
    }
    assert_eq!(boots, 3616);
    assert_eq!(
        answers.len(),
        3616 * 30,
        "每次開機 7 列各 4 題，加宿主 2 題"
    );

    let misses = |model: &Model| -> Vec<&Answer> {
        answers
            .iter()
            .filter(|a| model.allows(&tables[a.table], a.by_plugin, a.question) != a.allowed)
            .collect()
    };
    let wrong = misses(&right_model());
    let shown: Vec<String> = wrong
        .iter()
        .take(10)
        .map(|a| describe(&tables, a))
        .collect();
    assert!(
        wrong.is_empty(),
        "{} 題跟模型不同，前 {} 題：\n{}",
        wrong.len(),
        shown.len(),
        shown.join("\n")
    );

    let allowed = answers.iter().filter(|a| a.allowed).count();
    let refused = answers.len() - allowed;
    assert!(
        allowed > 5000 && refused > 100_000,
        "准 {allowed}、拒 {refused}"
    );
    println!("准 {allowed}、拒 {refused}");

    for (what, model) in wrong_models() {
        let n = misses(&model).len();
        println!("{what}：{n} 題對不上");
        assert!(n > 0, "分不出「{what}」");
    }
}

#[test]
fn sealing_only_the_delegator_expires_the_childs_grant_before_the_next_run() {
    let provider = spec("p", &[], Build::Fn(|_| Ok(Box::new(Node::ProvideS))));
    let parent = spec(
        "parent",
        &["s"],
        Build::Fn(|_| Ok(Box::new(Node::Delegator))),
    );
    let mut k = boot(
        None,
        &[plug(provider), owned("a", "gov/a", vec![plug(parent)])],
    );
    let child = find(&k, "child");
    k.emit(&HandOver(child)).unwrap();
    assert!(k.authorize(child, "s", "a").is_ok(), "封住之前是准的");

    k.seal(&Subject::parse("gov/a").unwrap());

    assert!(!k.is_sealed(child), "子的主體在封住的前綴外面");
    assert!(k.service::<S>().is_ok(), "提供者沒有被封住");
    assert_eq!(k.authorize(child, "s", "a"), Err(KernelError::Expired));
}
