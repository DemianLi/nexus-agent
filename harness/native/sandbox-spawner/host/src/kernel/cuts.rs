//! 依賴繞成一圈時，不接哪一條選配依賴。
//!
//! 綁定綁的是提供者的那一個實體，提供者一重載，綁著它的也要重載，所以圈上的依賴不可能同時都接上。[`cut_cycles`] 在根入口
//! （[`super::Booting::load`] 與 [`super::Kernel::commit`]）從宣告算出要切掉哪幾條，內核跑的圖裡就沒有靠選配依賴接成的圈：
//!
//! - 必要依賴的邊先全部放進圖。選配依賴照列的順序一條一條放（group 依序攤開），同一列照 `inject` 的順序；放進去會繞成圈的就切掉。
//!   同一棵樹永遠切同一條。圈上全是必要依賴的切不了，那幾列照樣等在那裡。
//! - 一條邊是「宣告上綁得上」：同一個主體、版本在範圍裡、兩列都沒停用。只看宣告，不看當下誰掛著；標了 `provider: host` 的，
//!   提供它的是樹上的列時也算。自己提供又自己選配的不算。看不出來的不在圖裡：沒宣告就提供的服務、`provide_shared` 的共享、
//!   明確接線、政策表，和插件自己掛的子 fiber。
//! - 切掉的那一項對那一列等同提供者不在：不等它，出現了也不重載去接，名字列在 [`super::Cx::unbound`]。
//!
//! 只有這裡決定切哪一條；標記跟著列的宣告走，熱換時標記變了的列要重建（見 [`super::commit`]）。

use std::collections::{HashSet, VecDeque};
use std::fmt;
use std::sync::Arc;

use super::{Inject, Row, Spec, Subject};

/// 切掉的一條選配依賴。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CutEdge {
    /// 沒接上的那一列，從根起的列名路徑，用 `/` 隔開。
    pub row: String,
    pub service: String,
    /// 圈上的列，從 `row` 起沿著「依賴誰」的方向排；最後一列依賴 `row`。
    pub cycle: Vec<String>,
}

impl fmt::Display for CutEdge {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} 的選配依賴 {} 不接：{} → {} 繞成一圈",
            self.row,
            self.service,
            self.cycle.join(" → "),
            self.row
        )
    }
}

struct Node {
    path: String,
    spec: Arc<Spec>,
    subject: Subject,
}

/// `subject` 是這批列掛上去的那一層的主體。回傳同一批列，被切的選配依賴標在宣告上；細節見模組文件。
pub(super) fn cut_cycles(rows: &[Row], subject: &Subject) -> (Vec<Row>, Vec<CutEdge>) {
    let mut nodes = Vec::new();
    flatten(rows, subject, "", &mut nodes);
    let mut edges: Vec<Vec<usize>> = vec![Vec::new(); nodes.len()];
    let mut optional = Vec::new();
    for (at, node) in nodes.iter().enumerate() {
        for (nth, inject) in node.spec.inject.iter().enumerate() {
            let providers = providers_of(&nodes, at, inject);
            if node.spec.optional(&inject.name) {
                optional.push((at, nth, providers));
            } else {
                edges[at].extend(providers);
            }
        }
    }
    let mut marks = HashSet::new();
    let mut cuts = Vec::new();
    for (at, nth, providers) in optional {
        match path_to(&edges, &providers, at) {
            Some(path) => {
                marks.insert((at, nth));
                cuts.push(CutEdge {
                    row: nodes[at].path.clone(),
                    service: nodes[at].spec.inject[nth].name.to_string(),
                    cycle: std::iter::once(at)
                        .chain(path)
                        .map(|i| nodes[i].path.clone())
                        .collect(),
                });
            }
            None => edges[at].extend(providers),
        }
    }
    let rows = if marks.is_empty() {
        rows.to_vec()
    } else {
        marked(rows, &marks, &mut 0)
    };
    (rows, cuts)
}

fn flatten(rows: &[Row], subject: &Subject, path: &str, out: &mut Vec<Node>) {
    for row in rows {
        match row {
            Row::Plugin {
                spec,
                disabled: false,
                ..
            } => out.push(Node {
                path: format!("{path}{}", spec.name),
                spec: Arc::clone(spec),
                subject: subject.clone(),
            }),
            Row::Group {
                name,
                rows,
                owner,
                disabled: false,
            } => flatten(
                rows,
                owner.as_ref().unwrap_or(subject),
                &format!("{path}{name}/"),
                out,
            ),
            _ => {}
        }
    }
}

fn providers_of(nodes: &[Node], consumer: usize, inject: &Inject) -> Vec<usize> {
    let binds = |node: &Node| {
        node.subject == nodes[consumer].subject
            && node.spec.provides.iter().any(|p| {
                p.name == inject.name
                    && inject
                        .range
                        .as_ref()
                        .is_none_or(|range| range.satisfies(p.version))
            })
    };
    (0..nodes.len())
        .filter(|at| *at != consumer && binds(&nodes[*at]))
        .collect()
}

/// 從 `starts` 的任何一個沿著依賴走到 `goal` 的最短路，不含 `goal`；走不到回 `None`。
fn path_to(edges: &[Vec<usize>], starts: &[usize], goal: usize) -> Option<Vec<usize>> {
    let mut came: Vec<Option<Option<usize>>> = vec![None; edges.len()];
    let mut queue = VecDeque::new();
    for start in starts {
        came[*start] = Some(None);
        queue.push_back(*start);
    }
    while let Some(at) = queue.pop_front() {
        if edges[at].contains(&goal) {
            let mut path = vec![at];
            while let Some(Some(before)) = path.last().map(|last| came[*last].flatten()) {
                path.push(before);
            }
            path.reverse();
            return Some(path);
        }
        for next in &edges[at] {
            if came[*next].is_none() {
                came[*next] = Some(Some(at));
                queue.push_back(*next);
            }
        }
    }
    None
}

/// `next` 是下一個插件列在 [`flatten`] 裡的編號。
fn marked(rows: &[Row], marks: &HashSet<(usize, usize)>, next: &mut usize) -> Vec<Row> {
    let mut rows = rows.to_vec();
    for row in &mut rows {
        match row {
            Row::Plugin {
                spec,
                disabled: false,
                ..
            } => {
                let at = *next;
                *next += 1;
                for nth in (0..spec.inject.len()).filter(|nth| marks.contains(&(at, *nth))) {
                    Arc::make_mut(spec).inject.to_mut()[nth].cut = true;
                }
            }
            Row::Group {
                rows,
                disabled: false,
                ..
            } => *rows = marked(rows, marks, next),
            _ => {}
        }
    }
    rows
}
