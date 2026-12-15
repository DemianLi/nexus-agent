//! 綁定圖的只增事件紀錄與診斷快照。
//!
//! - **紀錄**：綁定、明確接線、訂閱每次變動都在變動當下追加一筆 [`GraphEntry`]，編號從 1 連號。紀錄只有追加一個入口（crate 內），
//!   對外只給唯讀的切片，舊的筆改不到、刪不掉。由紀錄 [`replay`] 得到的 [`Graph`] 等於當下的 [`super::Kernel::graph`]。
//! - **訂閱是邊**：[`Subscription`] 是登記者 fiber 到事件名的一條邊，登記時進圖，註銷（登記者卸載、apply 回滾、一次性訂閱觸發）時刪邊，各記一筆。
//! - **診斷快照**：[`Snapshot`] 是當下的圖加上卡住的邊（[`StuckEdge`]）：消費者還停在 PENDING，有一項依賴解析不到。
//! - **卡住的列**：[`StuckFiber`] 是一個沒收斂的 fiber 當下在做什麼：健康狀態、還在的 effect 標籤、卡住的邊，加上擁有者給的登記位置。
//!   整棵樹過了 [`super::Limits::tree`] 還沒收斂時，組合行程把它們放進 [`super::KernelEvent::TreeStuck`]。

use super::fiber::{Entry, PendingDispose, Phase};
use super::{Binding, FiberId, Health, Kernel};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GraphChange {
    Bound {
        consumer: FiberId,
        service: String,
        provider: FiberId,
        uid: u64,
    },
    Unbound {
        consumer: FiberId,
        service: String,
    },
    Wired {
        consumer: FiberId,
        service: String,
        provider: FiberId,
    },
    Unwired {
        consumer: FiberId,
        service: String,
    },
    Subscribed {
        owner: FiberId,
        id: u64,
        event: &'static str,
    },
    Unsubscribed {
        id: u64,
    },
}

/// 紀錄的一筆：`seq` 從 1 起連號，不重用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphEntry {
    pub seq: u64,
    pub change: GraphChange,
}

#[derive(Debug, Default)]
pub(crate) struct GraphLog {
    entries: Vec<GraphEntry>,
}

impl GraphLog {
    pub(crate) fn append(&mut self, change: GraphChange) {
        let seq = self.entries.len() as u64 + 1;
        self.entries.push(GraphEntry { seq, change });
    }

    pub(crate) fn entries(&self) -> &[GraphEntry] {
        &self.entries
    }
}

/// 訂閱邊：`owner` 登記了名為 `event` 的事件的 listener `id`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Subscription {
    pub owner: FiberId,
    pub id: u64,
    pub event: &'static str,
}

/// 當下的圖：綁定、明確接線、訂閱，各自照固定順序排好，可以直接比相等。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Graph {
    pub bindings: Vec<Binding>,
    pub wires: Vec<(FiberId, String, FiberId)>,
    pub subscriptions: Vec<Subscription>,
}

fn key(id: FiberId) -> (u32, u32) {
    (id.index, id.generation)
}

impl Graph {
    pub(crate) fn sorted(mut self) -> Graph {
        self.bindings
            .sort_by(|a, b| (key(a.consumer), &a.service).cmp(&(key(b.consumer), &b.service)));
        self.wires
            .sort_by(|a, b| (key(a.0), &a.1).cmp(&(key(b.0), &b.1)));
        self.subscriptions.sort_by_key(|s| s.id);
        self
    }
}

pub fn replay(entries: &[GraphEntry]) -> Graph {
    let mut graph = Graph::default();
    for entry in entries {
        match &entry.change {
            GraphChange::Bound {
                consumer,
                service,
                provider,
                uid,
            } => graph.bindings.push(Binding {
                consumer: *consumer,
                service: service.clone(),
                provider: *provider,
                uid: *uid,
            }),
            GraphChange::Unbound { consumer, service } => graph
                .bindings
                .retain(|b| !(b.consumer == *consumer && b.service == *service)),
            GraphChange::Wired {
                consumer,
                service,
                provider,
            } => {
                graph
                    .wires
                    .retain(|w| !(w.0 == *consumer && w.1 == *service));
                graph.wires.push((*consumer, service.clone(), *provider));
            }
            GraphChange::Unwired { consumer, service } => graph
                .wires
                .retain(|w| !(w.0 == *consumer && w.1 == *service)),
            GraphChange::Subscribed { owner, id, event } => {
                graph.subscriptions.push(Subscription {
                    owner: *owner,
                    id: *id,
                    event,
                })
            }
            GraphChange::Unsubscribed { id } => graph.subscriptions.retain(|s| s.id != *id),
        }
    }
    graph.sorted()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StuckReason {
    /// 沒有現在綁得上的提供者（沒人提供、提供者不是 ACTIVE、接線指的那一列沒提供）。
    NoProvider,
    /// 現在綁得上的提供者不只一個，又沒有明確接線。
    Ambiguous { providers: Vec<FiberId> },
    /// 明確接線指的提供者，消費者的主體綁不到。
    Denied { provider: FiberId },
    /// 提供者的版本不在宣告的範圍。
    VersionMismatch { provider: FiberId },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StuckEdge {
    pub consumer: FiberId,
    pub service: String,
    pub reason: StuckReason,
}

/// 一個沒收斂的 fiber。`effects` 是它還掛著、或正在收的 effect 標籤；`sites` 是擁有者給的登記位置（葉子回報的 TS 呼叫位置），
/// 內核只原樣帶著，不解讀。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StuckFiber {
    pub fiber: FiberId,
    pub name: String,
    pub health: Health,
    pub effects: Vec<String>,
    pub stuck: Vec<StuckEdge>,
    pub sites: Vec<String>,
}

impl Kernel {
    /// `id` 現在的樣子，給整棵樹逾時的診斷用；收掉了回 `None`。`sites` 由擁有者填。
    pub fn stuck_fiber(&self, id: FiberId) -> Option<StuckFiber> {
        let f = self.fiber(id)?;
        let mut effects: Vec<String> = f
            .entries
            .iter()
            .filter_map(|entry| match entry {
                Entry::Effect { label, .. } => Some(label.clone()),
                _ => None,
            })
            .collect();
        if let Phase::Disposing { pending } = &f.phase {
            effects.extend(pending.iter().filter_map(|pending| match pending {
                PendingDispose::Effect { label, .. } => Some(label.clone()),
                PendingDispose::Child(_) => None,
            }));
        }
        Some(StuckFiber {
            fiber: id,
            name: f.name.clone(),
            health: self.health(id),
            effects,
            stuck: self
                .stuck_edges()
                .into_iter()
                .filter(|edge| edge.consumer == id)
                .collect(),
            sites: Vec::new(),
        })
    }

    /// 送一筆 [`super::KernelEvent::TreeStuck`]。
    pub fn tree_stuck(&mut self, elapsed: std::time::Duration, fibers: Vec<StuckFiber>) {
        self.push_event(super::KernelEvent::TreeStuck { elapsed, fibers });
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub graph: Graph,
    pub stuck: Vec<StuckEdge>,
}
