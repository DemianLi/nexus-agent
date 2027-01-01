//! 期望樹與單一提交入口 [`Kernel::commit`]。
//!
//! 執行期改樹只有這一個入口：換設定、加列、拿掉列、換掉失敗的列，都是提交一棵新的 [`Tree`]。
//! 樹掛好之後內核不提供別的改法；[`Kernel::mount`] 只掛一個不歸提交管的 fiber，[`super::Booting::load`] 只在啟動時第一次填樹。
//!
//! # 接受與拒絕
//!
//! `commit` 當場檢查整棵樹：設定解析過、必掛的列都還在。有一項不過就整棵拒絕，回 [`CommitError`]、送一筆
//! [`KernelEvent::CommitRejected`]，樹上什麼都沒動，連 fiber 都沒建。過了才回 [`CommitId`]，真正的工作在之後的 [`Kernel::run`]。
//! 同一時間只有一次提交在跑，之前那次還沒切換或失敗時，再提交回 [`CommitError::Busy`]。
//!
//! # 候選與舊版並存，健康才切
//!
//! 樹上同一層的列用名字加「第幾個同名的」對上：
//!
//! - 設定與插件都沒變的列不動。例外有三種：失敗或自我停用的，提交再要這一列，就建候選頂替它；直接或間接綁著這次換掉的提供者的
//!   （選配依賴也算），切換後本來就要重掛，所以同一次就建候選，用新的提供者試掛；要切的選配依賴（[`super::cuts`]）跟著這棵樹變了的，
//!   同樣建候選，等不到必要依賴就停在等待、不擋切換。
//!   切換後會停在等待的列不建候選、原地不動：必要依賴被拿掉（沒有列頂替），或替代宣告的版本不在它要的範圍；
//!   它提供的服務對下游也算拿掉，一層一層推到不再變。
//! - 變了的列建一個候選 fiber，跟舊 fiber 並存，各自照平常的規則 apply。候選提供的服務先暫存：讀得到，但名字表仍指著舊提供者，
//!   同一次提交的其他候選看得到它。舊 fiber 在候選健康之前一個狀態都不動。
//!   正在換掉的舊提供者，在有同一個主體的候選宣告提供同一個名字（[`Spec::provides`]）時，綁得到它的其他候選等替代 ACTIVE 才解析這個名字。
//!   選配依賴也等：這次有別的候選會提供它（頂替舊的或新加的），就等它起來才 apply。沒有別的事會再發生、它還是沒來
//!   （停在等待、起來了卻沒提供），才不帶它 apply，切換之前不再改。繞成一圈而切掉的選配依賴（[`super::cuts`]）一開始就不等。
//!   這次要收掉的提供者，候選一律不綁；沒有在提交裡的 fiber 照舊綁到切換。
//! - 新的列建候選；樹上沒有了、或被停用的列，要到切換才收。
//! - group 持有的列逐層比，改到哪一列就只動那一列。
//!
//! 每次 `run` 結束時內核判一次（主體被封住的候選不算健康與否）：候選有失敗或自我停用就立刻失敗；候選都穩定了（沒有候選在 apply、也沒有別的 fiber 在 apply 而可能還會提供
//! 候選在等的服務；被這次提交要收掉的 fiber 不算）之後，每個候選的 [`Health`] 都是 `Active` 就切換，否則失敗。
//! 例外：只是缺服務的候選停在等待、照樣切換，之後有列提供就自己掛上。只看提交之後的樹，不看提供者是不是這一次才拿掉，所以同一份列
//! 從空樹提交與從舊樹換過去，放行的一樣。缺的每一個必要服務都沒有別的列提供（只看宣告，不看版本），或提供它的每一列也都只是缺服務，
//! 才算；從沒有人提供的服務往外推到不再變。這次沒動、停在等待的列不擋提交，也照同一條推，不因為它在等就算數。
//! 提供者起著卻綁不上（版本不合、分不出要綁哪一個、沒有真的提供）、必要依賴繞成一圈、必掛的列，都不放行，整份失敗；
//! 候選現在起著、但靠一列切換後會停下來的，也照這條判。跟著提供者重建的列設定沒變，只是停在等待就不擋切換，等什麼都一樣。
//! 失敗的訊息不列被放行的。
//! 不另設計時器：apply 逾時由 [`Limits::apply`] 擋。
//!
//! - **切換**：候選的服務發佈到名字表，預計會停在等待的列先卸載，等待中的列等這一輪卸載都傳開才看依賴，被取代與被拿掉的 fiber 才開始卸載（依賴舊服務的 fiber 先卸載完它們才收，所以讀得到舊服務到最後），
//!   停在等待的每一列記一行日誌、寫明缺哪個服務，送 [`KernelEvent::Committed`]。
//! - **失敗**：所有候選收掉，舊 fiber 與它們的服務都沒動，送 [`KernelEvent::CommitFailed`]。
//!
//! 候選在切換之前登記的 listener 與計時器照常運作，並存期間兩邊都會被叫到；事件的呼叫順序見 [`super::event`]。

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Arc;

use super::binding::{may_bind, Subject};
use super::cuts::{cut_cycles, CutEdge};
use super::fiber::{Entry, Fiber, Placement};
use super::service::Impl;
use super::{
    ConfigError, FiberId, FiberReport, Health, Kernel, KernelError, KernelEvent, Plugin, Range,
    Reject, Rejected, Row, Spec, State, Version,
};
use crate::json::Value;

/// 期望的樹：一份列，同 [`super::Booting::load`] 的列。
#[derive(Clone)]
pub struct Tree {
    pub rows: Vec<Row>,
}

impl Tree {
    pub fn new(rows: Vec<Row>) -> Tree {
        Tree { rows }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CommitId(pub(crate) u64);

/// [`Kernel::commit`] 的拒絕。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitError {
    /// 上一次提交還沒切換或失敗。
    Busy,
    /// 根 fiber 已經收掉。
    Closed,
    /// 某一列的設定不合法。`row` 是從根起的列名路徑，用 `/` 隔開。
    Config { row: String, error: ConfigError },
    /// 現在樹上必掛的列，新樹裡沒有或被停用了。
    MissingRequired { name: String },
}

impl fmt::Display for CommitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CommitError::Busy => f.write_str("上一次提交還沒切換或失敗"),
            CommitError::Closed => f.write_str("樹已經收掉，不能再提交"),
            CommitError::Config { row, error } => write!(f, "列 {row} 的設定不合法：{error}"),
            CommitError::MissingRequired { name } => {
                write!(f, "必掛的列 {name} 在新樹裡沒有或被停用")
            }
        }
    }
}

enum Fresh {
    Plugin {
        spec: Arc<Spec>,
        config: Value,
        inject: Vec<super::fiber::InjectDecl>,
        plugin: Box<dyn Plugin>,
    },
    Group {
        name: &'static str,
        owner: Option<Subject>,
        rows: Vec<Row>,
    },
}

/// 設定與插件都沒變的列。
struct Kept {
    id: FiberId,
    row: u32,
    /// 要跟著重建時拿來建候選的；group 沒有，它底下的列各自比。
    fresh: Option<Fresh>,
}

#[derive(Default)]
struct Plan {
    adds: Vec<(FiberId, u32, Fresh)>,
    replaces: Vec<(FiberId, u32, Fresh)>,
    /// `replaces` 裡宣告與設定沒變的：提供者換掉才跟著重建的，與要切的選配依賴變了的。
    rebuilt: HashSet<FiberId>,
    /// 切換後會停在等待的列。
    waiting: HashSet<FiberId>,
    kept_rows: Vec<Kept>,
    removes: Vec<FiberId>,
    groups: Vec<(FiberId, Vec<Row>)>,
    levels: Vec<(FiberId, Vec<Row>)>,
}

/// 這次新掛的一個插件列；group 拆開到裡面的列。
struct Incoming {
    spec: Arc<Spec>,
    subject: Subject,
}

impl Incoming {
    /// 宣告在 `subject` 提供 `name` 的話，宣告的版本。
    fn offers(&self, name: &str, subject: &Subject) -> Option<Version> {
        let declared = self.spec.provides.iter().find(|p| p.name == name)?;
        (self.subject == *subject).then_some(declared.version)
    }
}

/// 沒變的列切換後會怎樣，照現在的綁定與新掛的列宣告的推（新掛的列自己缺必要依賴、只會等的，它宣告的不算數）：
///
/// - 必要依賴被拿掉，或替代宣告的版本不在它要的範圍：停在等待（`waiting`），原地不動、不建候選。它提供的服務對下游也算拿掉。
/// - 不是上面那種、而綁著的實體有替代（`moved`）：會重掛，建候選。
/// - 只有選配依賴被拿掉的，切換後才重掛，不建候選。
struct Forecast {
    waiting: HashSet<FiberId>,
    moved: HashSet<u64>,
}

pub(crate) struct Commit {
    pub id: u64,
    /// 跟著提供者重建的候選。
    rebuilt: HashSet<FiberId>,
    /// 切換後會停在等待的列。
    waiting: HashSet<FiberId>,
    /// 等不到而放行的選配依賴：切換或失敗之前都當成沒有。
    given_up: HashSet<(FiberId, String)>,
    roots: Vec<FiberId>,
    doomed: Vec<FiberId>,
    /// 換掉的列：舊 fiber 與頂替它的候選。
    successors: HashMap<FiberId, FiberId>,
    kept_rows: Vec<(FiberId, u32)>,
    groups: Vec<(FiberId, Vec<Row>)>,
    levels: Vec<(FiberId, Vec<Row>)>,
    cuts: Vec<CutEdge>,
    pub staged: HashMap<(&'static str, Subject), u64>,
}

fn row_key(row: &Row) -> (&str, bool) {
    match row {
        Row::Plugin { spec, disabled, .. } => (&spec.name, *disabled),
        Row::Group { name, disabled, .. } => (name, *disabled),
    }
}

impl Kernel {
    /// 提交一棵期望樹。接受回 [`CommitId`]，結果之後在 [`Kernel::drain_events`] 取：[`KernelEvent::Committed`] 或
    /// [`KernelEvent::CommitFailed`]；拒絕當場回錯，樹上什麼都沒動。細節見 [`self`](crate::kernel::commit) 模組文件。
    pub fn commit(&mut self, tree: &Tree) -> Result<CommitId, CommitError> {
        match self.begin_commit(tree) {
            Ok(id) => Ok(id),
            Err(error) => {
                (self.log)(&format!("提交被拒：{error}"));
                self.push_event(KernelEvent::CommitRejected {
                    error: error.to_string(),
                });
                Err(error)
            }
        }
    }

    /// 在跑的那次提交切換後要收掉的 fiber（換掉的與拿掉的）；沒有提交是空的。
    pub fn replaced_by_commit(&self) -> Vec<FiberId> {
        self.commit
            .as_ref()
            .map_or_else(Vec::new, |c| c.doomed.clone())
    }

    /// 根底下現在算數的列：提交管著、還要掛著、不是候選。
    pub fn formal_rows(&self) -> Vec<FiberReport> {
        let formal: HashSet<FiberId> = self.managed_children(self.root).into_iter().collect();
        self.report()
            .into_iter()
            .filter(|fiber| formal.contains(&fiber.id))
            .collect()
    }

    /// 還有記下來沒做的轉換。
    pub fn has_pending_steps(&self) -> bool {
        !self.dirty.is_empty()
    }

    fn begin_commit(&mut self, tree: &Tree) -> Result<CommitId, CommitError> {
        if self.commit.is_some() {
            return Err(CommitError::Busy);
        }
        let root = self.root;
        self.can_register(root).map_err(|_| CommitError::Closed)?;
        let mut plan = Plan::default();
        let (rows, cuts) = cut_cycles(&tree.rows, &Subject::root());
        self.plan_level(root, &rows, "", &mut plan)?;
        for old in &plan.removes {
            if let Some(name) = self.required_under(*old) {
                return Err(CommitError::MissingRequired {
                    name: name.to_string(),
                });
            }
        }
        self.rebuild_dependents(&mut plan);

        self.next_commit += 1;
        let id = self.next_commit;
        let mut roots = Vec::new();
        let mut doomed = Vec::new();
        let mut successors = HashMap::new();
        for (parent, row, fresh) in plan.adds {
            roots.push(self.mount_candidate(parent, row, fresh, id));
        }
        for (old, row, fresh) in plan.replaces {
            let parent = self.fiber(old).and_then(|f| f.parent).unwrap_or(root);
            let candidate = self.mount_candidate(parent, row, fresh, id);
            successors.insert(old, candidate);
            roots.push(candidate);
            doomed.push(old);
        }
        doomed.extend(plan.removes);
        self.carry_wires(&plan.rebuilt, &successors, &doomed);
        let rebuilt = plan
            .rebuilt
            .iter()
            .filter_map(|old| successors.get(old).copied())
            .collect();
        self.commit = Some(Commit {
            id,
            rebuilt,
            waiting: plan.waiting,
            given_up: HashSet::new(),
            roots,
            doomed,
            successors,
            kept_rows: plan.kept_rows.iter().map(|k| (k.id, k.row)).collect(),
            groups: plan.groups,
            levels: plan.levels,
            cuts,
            staged: HashMap::new(),
        });
        Ok(CommitId(id))
    }

    fn plan_level(
        &self,
        parent: FiberId,
        rows: &[Row],
        path: &str,
        plan: &mut Plan,
    ) -> Result<(), CommitError> {
        let existing = self.managed_children(parent);
        let mut used: HashSet<FiberId> = HashSet::new();
        let mut seen: HashMap<&str, usize> = HashMap::new();
        for (index, row) in (0u32..).zip(rows) {
            let (key, disabled) = row_key(row);
            if disabled {
                continue;
            }
            let nth = seen.entry(key).or_insert(0);
            let matched = existing
                .iter()
                .copied()
                .filter(|id| {
                    self.fiber(*id)
                        .is_some_and(|f| f.key.as_deref() == Some(key))
                })
                .nth(*nth);
            *nth += 1;
            let here = format!("{path}{key}");
            match row {
                Row::Plugin { spec, config, .. } => {
                    let spec: Arc<Spec> = Arc::clone(spec);
                    let (inject, plugin) =
                        self.prepare(&spec, config)
                            .map_err(|e| CommitError::Config {
                                row: here.clone(),
                                error: config_error(e),
                            })?;
                    let fresh = Fresh::Plugin {
                        spec: Arc::clone(&spec),
                        config: config.clone(),
                        inject,
                        plugin,
                    };
                    match matched {
                        Some(old) if self.unchanged(old, &spec, config) => {
                            used.insert(old);
                            plan.kept_rows.push(Kept {
                                id: old,
                                row: index,
                                fresh: Some(fresh),
                            });
                        }
                        Some(old) => {
                            used.insert(old);
                            if self.only_cuts_changed(old, &spec, config) {
                                plan.rebuilt.insert(old);
                            }
                            plan.replaces.push((old, index, fresh));
                        }
                        None => plan.adds.push((parent, index, fresh)),
                    }
                }
                Row::Group {
                    name, rows, owner, ..
                } => match matched {
                    Some(old)
                        if self
                            .fiber(old)
                            .is_some_and(|f| f.group_rows.is_some() && f.owner == *owner) =>
                    {
                        used.insert(old);
                        plan.kept_rows.push(Kept {
                            id: old,
                            row: index,
                            fresh: None,
                        });
                        self.plan_level(old, rows, &format!("{here}/"), plan)?;
                        plan.groups.push((old, rows.clone()));
                    }
                    Some(old) => {
                        self.validate(rows, &format!("{here}/"))?;
                        used.insert(old);
                        plan.replaces.push((
                            old,
                            index,
                            Fresh::Group {
                                name,
                                owner: owner.clone(),
                                rows: rows.clone(),
                            },
                        ));
                    }
                    None => {
                        self.validate(rows, &format!("{here}/"))?;
                        plan.adds.push((
                            parent,
                            index,
                            Fresh::Group {
                                name,
                                owner: owner.clone(),
                                rows: rows.clone(),
                            },
                        ));
                    }
                },
            }
        }
        plan.removes
            .extend(existing.into_iter().filter(|id| !used.contains(id)));
        plan.levels.push((parent, rows.to_vec()));
        Ok(())
    }

    /// 沒變的列裡，切換後會因為綁著的提供者換掉而重掛的，改成這次就建候選。照現在實際的綁定一層一層往外推；
    /// 切換後會停在等待的不算（見 [`Forecast`]）。
    fn rebuild_dependents(&self, plan: &mut Plan) {
        let Forecast { waiting, mut moved } = self.forecast(plan);
        loop {
            let (more, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut plan.kept_rows)
                .into_iter()
                .partition(|kept| {
                    !waiting.contains(&kept.id)
                        && self
                            .fiber(kept.id)
                            .is_some_and(|f| f.committed.iter().any(|(_, uid)| moved.contains(uid)))
                });
            plan.kept_rows = rest;
            if more.is_empty() {
                plan.waiting = waiting;
                return;
            }
            for Kept { id, row, fresh } in more {
                moved.extend(self.provided_under(id));
                plan.rebuilt.insert(id);
                plan.replaces.extend(fresh.map(|fresh| (id, row, fresh)));
            }
        }
    }

    /// 從這次換掉與拿掉的列推到不再變：會停在等待的列，它提供的也算拿掉，再看誰因此也停在等待。
    fn forecast(&self, plan: &Plan) -> Forecast {
        let mut incoming = self.incoming(plan);
        let outgoing: HashSet<FiberId> = plan
            .replaces
            .iter()
            .map(|(old, _, _)| *old)
            .chain(plan.removes.iter().copied())
            .flat_map(|old| self.subtree(old))
            .collect();
        let mut waiting: HashSet<FiberId> = HashSet::new();
        loop {
            let (moved, mut gone) = self.outgoing_services(plan, &incoming);
            gone.extend(waiting.iter().flat_map(|id| self.provided_under(*id)));
            let more: Vec<FiberId> = self
                .ids()
                .into_iter()
                .filter(|id| !outgoing.contains(id) && !waiting.contains(id))
                .filter(|id| self.loses_required(*id, &gone, &incoming))
                .collect();
            let stuck: Vec<bool> = incoming
                .iter()
                .map(|row| self.starts_waiting(row, &gone, &incoming))
                .collect();
            if more.is_empty() && !stuck.contains(&true) {
                return Forecast { waiting, moved };
            }
            waiting.extend(more);
            incoming = incoming
                .into_iter()
                .zip(stuck)
                .filter_map(|(row, stuck)| (!stuck).then_some(row))
                .collect();
        }
    }

    /// 綁著的必要依賴裡，有一個被拿掉，或替代宣告的版本不在它要的範圍。
    fn loses_required(&self, id: FiberId, gone: &HashSet<u64>, incoming: &[Incoming]) -> bool {
        self.fiber(id).is_some_and(|f| {
            f.committed.iter().any(|(name, uid)| {
                let range = f.inject.iter().find(|(n, _)| n == name);
                let range = range.and_then(|(_, range)| range.as_ref());
                !f.optional(name)
                    && (gone.contains(uid) || self.outranged(range, name, *uid, incoming))
            })
        })
    }

    /// `uid` 的替代宣告的版本都不在 `range` 裡；沒有替代回 `false`。
    fn outranged(
        &self,
        range: Option<&Range>,
        name: &str,
        uid: u64,
        incoming: &[Incoming],
    ) -> bool {
        let (Some(range), Some(old)) = (range, self.store.get(uid)) else {
            return false;
        };
        let mut next = incoming
            .iter()
            .filter_map(|row| row.offers(name, &old.subject))
            .peekable();
        next.peek().is_some() && !next.any(|version| range.satisfies(version))
    }

    /// 這次新掛的列起不來、只會等：有一項必要依賴，留下來的（換掉的看替代的版本）沒有人提供，這次新掛的沒有人宣告它要的版本。
    fn starts_waiting(&self, row: &Incoming, gone: &HashSet<u64>, incoming: &[Incoming]) -> bool {
        row.spec.inject.iter().filter(|i| !i.optional).any(|i| {
            let stays = self.store.published(&i.name).into_iter().any(|uid| {
                !gone.contains(&uid)
                    && !self.outranged(i.range.as_ref(), &i.name, uid, incoming)
                    && self
                        .store
                        .get(uid)
                        .is_some_and(|imp| may_bind(&row.subject, &imp.subject, imp.share.as_ref()))
            });
            let comes = incoming.iter().any(|next| {
                let takes = |v| i.range.as_ref().is_none_or(|range| range.satisfies(v));
                next.offers(&i.name, &row.subject).is_some_and(takes)
            });
            !stays && !comes
        })
    }

    /// 這次要收掉的實體，分成「換掉」與「拿掉」。換掉：新掛的列在同一個主體宣告提供同名服務；提供它的那一列沒宣告過的
    /// （含那一列自己掛的子插件提供的），看那一列有沒有替代；在換掉的 group 裡，看的是整個 group 有沒有替代。
    fn outgoing_services(
        &self,
        plan: &Plan,
        incoming: &[Incoming],
    ) -> (HashSet<u64>, HashSet<u64>) {
        let (mut moved, mut gone) = (HashSet::new(), HashSet::new());
        let replaces = plan.replaces.iter().map(|(old, _, _)| (*old, true));
        let removes = plan.removes.iter().map(|old| (*old, false));
        for (root, has_successor) in replaces.chain(removes) {
            for owner in self.subtree(root) {
                let Some(f) = self.fiber(owner) else { continue };
                let row = self.row_of(owner);
                for uid in f.provisions() {
                    let Some(imp) = self.store.get(uid) else {
                        continue;
                    };
                    let undeclared = !row
                        .and_then(|row| row.spec.as_ref())
                        .is_some_and(|s| s.provides.iter().any(|p| p.name == imp.name));
                    let offered = incoming
                        .iter()
                        .any(|row| row.offers(imp.name, &imp.subject).is_some());
                    if offered || (has_successor && undeclared) {
                        moved.insert(uid);
                    } else {
                        gone.insert(uid);
                    }
                }
            }
        }
        (moved, gone)
    }

    fn provided_under(&self, id: FiberId) -> Vec<u64> {
        let under = self.subtree(id).into_iter();
        under
            .filter_map(|id| self.fiber(id))
            .flat_map(Fiber::provisions)
            .collect()
    }

    /// `id` 自己是照設定列掛上的，或掛它的那一列。
    fn row_of(&self, id: FiberId) -> Option<&Fiber> {
        let mut at = self.fiber(id);
        while let Some(f) = at.filter(|f| f.key.is_none()) {
            at = f.parent.and_then(|parent| self.fiber(parent));
        }
        at
    }

    fn incoming(&self, plan: &Plan) -> Vec<Incoming> {
        let mut out = Vec::new();
        let adds = plan
            .adds
            .iter()
            .map(|(parent, _, fresh)| (Some(*parent), fresh));
        let replaces = plan.replaces.iter().map(|(old, _, fresh)| {
            let parent = self.fiber(*old).and_then(|f| f.parent);
            (parent, fresh)
        });
        for (parent, fresh) in adds.chain(replaces) {
            let subject = parent
                .and_then(|id| self.fiber(id))
                .map_or_else(Subject::root, |f| f.subject.clone());
            match fresh {
                Fresh::Plugin { spec, .. } => out.push(Incoming {
                    spec: Arc::clone(spec),
                    subject,
                }),
                Fresh::Group { owner, rows, .. } => {
                    incoming_in(rows, owner.as_ref().unwrap_or(&subject), &mut out)
                }
            }
        }
        out
    }

    /// 跟著重建的列設定沒變，明確接線也照舊；接線指的那一列有同名的替代就接過去，
    /// 拿掉或換了列名就不接。
    fn carry_wires(
        &mut self,
        rebuilt: &HashSet<FiberId>,
        successors: &HashMap<FiberId, FiberId>,
        doomed: &[FiberId],
    ) {
        for (consumer, service, provider) in self.wires() {
            let candidate = successors
                .get(&consumer)
                .filter(|_| rebuilt.contains(&consumer));
            let provider = successors
                .get(&provider)
                .copied()
                .or((!doomed.contains(&provider)).then_some(provider));
            if let (Some(&candidate), Some(provider)) = (candidate, provider) {
                let _ = self.wire(candidate, &service, provider);
            }
        }
    }

    fn validate(&self, rows: &[Row], path: &str) -> Result<(), CommitError> {
        for row in rows {
            match row {
                Row::Plugin {
                    spec,
                    config,
                    disabled: false,
                } => {
                    let spec: Arc<Spec> = Arc::clone(spec);
                    self.prepare(&spec, config)
                        .map_err(|e| CommitError::Config {
                            row: format!("{path}{}", spec.name),
                            error: config_error(e),
                        })?;
                }
                Row::Group {
                    name,
                    rows,
                    disabled: false,
                    ..
                } => self.validate(rows, &format!("{path}{name}/"))?,
                _ => {}
            }
        }
        Ok(())
    }

    fn managed_children(&self, parent: FiberId) -> Vec<FiberId> {
        let Some(p) = self.fiber(parent) else {
            return Vec::new();
        };
        p.entries
            .iter()
            .filter_map(|e| match e {
                Entry::Child(c) => Some(*c),
                _ => None,
            })
            .filter(|c| {
                self.fiber(*c)
                    .is_some_and(|f| f.key.is_some() && f.alive && f.candidate.is_none())
            })
            .collect()
    }

    fn unchanged(&self, id: FiberId, spec: &Spec, config: &Value) -> bool {
        self.fiber(id).is_some_and(|f| {
            f.spec.as_ref().is_some_and(|s| **s == *spec)
                && f.config == *config
                && f.error.is_none()
                && f.disabled.is_none()
        })
    }

    /// 只有要切的選配依賴變了，宣告與設定沒變。
    fn only_cuts_changed(&self, id: FiberId, spec: &Spec, config: &Value) -> bool {
        let current = self.fiber(id).and_then(|f| f.spec.as_ref());
        current.is_some_and(|current| {
            let mut same = spec.clone();
            for (new, old) in same.inject.to_mut().iter_mut().zip(current.inject.iter()) {
                new.cut = old.cut;
            }
            self.unchanged(id, &same, config)
        })
    }

    fn required_under(&self, root: FiberId) -> Option<String> {
        self.subtree(root)
            .into_iter()
            .filter_map(|id| self.fiber(id))
            .find(|f| f.required && f.alive)
            .map(|f| f.name.clone())
    }

    fn subtree(&self, root: FiberId) -> Vec<FiberId> {
        let mut out = vec![root];
        let mut at = 0;
        while at < out.len() {
            if let Some(f) = self.fiber(out[at]) {
                out.extend(f.entries.iter().filter_map(|e| match e {
                    Entry::Child(c) => Some(*c),
                    _ => None,
                }));
            }
            at += 1;
        }
        out
    }

    fn mount_candidate(&mut self, parent: FiberId, row: u32, fresh: Fresh, commit: u64) -> FiberId {
        let id = match fresh {
            Fresh::Plugin {
                spec,
                config,
                inject,
                plugin,
            } => {
                let key = spec.name.to_string();
                let id = self.mount_prepared(parent, spec, config, inject, plugin);
                if let Some(f) = self.fiber_mut(id) {
                    f.key = Some(key);
                }
                id
            }
            Fresh::Group { name, owner, rows } => self.mount_group(parent, name, rows, owner),
        };
        if let Some(f) = self.fiber_mut(id) {
            f.candidate = Some(commit);
            f.placement = Placement::Row(row);
        }
        id
    }

    pub(crate) fn stage(&mut self, owner: FiberId, imp: Impl) -> Result<u64, u64> {
        let name = imp.name;
        let key = (name, imp.subject.clone());
        let id = self.fiber(owner).and_then(|f| f.candidate);
        if let Some(c) = self.commit.as_ref().filter(|c| Some(c.id) == id) {
            if let Some(&uid) = c.staged.get(&key) {
                return Err(uid);
            }
        }
        if let Some(existing) = self.store.uid_of(name, &imp.subject) {
            let doomed = self
                .store
                .get(existing)
                .is_some_and(|i| self.under_doomed(i.owner));
            if !doomed {
                return Err(existing);
            }
        }
        let uid = self.store.insert_staged(imp);
        if let Some(c) = self.commit.as_mut().filter(|c| Some(c.id) == id) {
            c.staged.insert(key, uid);
        }
        Ok(uid)
    }

    pub(crate) fn awaits_replacement(&self, consumer: FiberId, name: &str, uid: u64) -> bool {
        self.commit.as_ref().is_some_and(|commit| {
            self.candidates(commit.id)
                .into_iter()
                .any(|id| self.replaces_for(consumer, name, uid, id))
        })
    }

    /// `consumer` 是候選，這次有別的候選會提供 `service`，而它還沒放棄等。
    pub(crate) fn awaits_candidate(&self, consumer: FiberId, service: &str) -> bool {
        let Some(commit) = &self.commit else {
            return false;
        };
        self.fiber(consumer).and_then(|f| f.candidate) == Some(commit.id)
            && !self.given_up(consumer, service)
            && self
                .candidates(commit.id)
                .into_iter()
                .any(|next| self.will_offer(next, service, consumer))
    }

    /// 候選 `next` 起來之後，候選 `consumer` 的 `service` 會綁上它：宣告提供給同一個主體，或頂替 `consumer` 綁得到的那一個。
    fn will_offer(&self, next: FiberId, service: &str, consumer: FiberId) -> bool {
        let replaces = |uid| {
            self.may_bind_uid(consumer, uid) && self.replaces_for(consumer, service, uid, next)
        };
        next != consumer
            && (self.offers(next, service, consumer)
                || self.store.published(service).into_iter().any(replaces))
    }

    /// `next` 是這次頂替 `uid` 的候選，而且 `consumer` 也是候選。
    fn replaces_for(&self, consumer: FiberId, name: &str, uid: u64, next: FiberId) -> bool {
        let Some(commit) = &self.commit else {
            return false;
        };
        let candidate = |id| self.fiber(id).filter(|f| f.candidate == Some(commit.id));
        let (Some(_), Some(f), Some(old)) =
            (candidate(consumer), candidate(next), self.store.get(uid))
        else {
            return false;
        };
        next != consumer
            && self.under_doomed(old.owner)
            && f.subject == old.subject
            && f.spec
                .as_ref()
                .is_some_and(|s| s.provides.iter().any(|p| p.name == name))
    }

    /// `consumer` 重新解析時不該綁上 `provider`：它或它上面的 fiber 正在收，或 `consumer` 是候選而它是這次要收掉的。
    pub(crate) fn leaving(&self, consumer: FiberId, provider: FiberId) -> bool {
        let candidate = self.commit.as_ref().is_some_and(|commit| {
            self.fiber(consumer).and_then(|f| f.candidate) == Some(commit.id)
        });
        if candidate && self.under_doomed(provider) {
            return true;
        }
        let mut at = Some(provider);
        while let Some(f) = at.and_then(|id| self.fiber(id)) {
            if !f.alive {
                return true;
            }
            at = f.parent;
        }
        false
    }

    /// 可以停在等待、不擋切換的候選，連同各自缺的服務：只是缺服務的（[`Self::lacking`]），與跟著提供者重建的。後者設定沒變，
    /// 等什麼都放行（必掛的也是）：不重建的話它也是停在等待。要在提交不忙了之後才算。
    fn orphaned(&self, down: &HashMap<FiberId, Vec<String>>) -> Vec<(FiberId, Vec<String>)> {
        let Some(commit) = &self.commit else {
            return Vec::new();
        };
        let lacking = self.lacking(down);
        self.candidates(commit.id)
            .into_iter()
            .filter(|id| commit.rebuilt.contains(id) || lacking.contains(id))
            .filter_map(|id| Some((id, down.get(&id)?.clone())))
            .collect()
    }

    /// 切換之後起不來、停在等待的列，連同各自會缺的必要依賴：現在就在等的、提供者被拿掉而要停下來的，與靠這些列的候選。主體被封住的不算，它們不會再掛。
    /// 缺的是空的，表示這次有人補上，切換之後就掛得上。
    fn down_after_switch(&self) -> HashMap<FiberId, Vec<String>> {
        let Some(commit) = &self.commit else {
            return HashMap::new();
        };
        let ids = self.ids();
        let mut down: HashSet<FiberId> = ids
            .iter()
            .copied()
            .filter(|id| !self.is_sealed(*id))
            .filter(|id| {
                commit.waiting.contains(id)
                    || self
                        .fiber(*id)
                        .is_some_and(|f| f.alive && f.state == State::Pending)
            })
            .collect();
        loop {
            let more: Vec<FiberId> = ids
                .iter()
                .copied()
                .filter(|id| !down.contains(id) && self.leans_on(*id, &down))
                .collect();
            if more.is_empty() {
                break;
            }
            down.extend(more);
        }
        let missing = |id: FiberId| {
            let inject = self.fiber(id).map_or(&[][..], |f| &f.inject);
            inject
                .iter()
                .map(|(name, _)| name)
                .filter(|name| self.fiber(id).is_some_and(|f| !f.optional(name)))
                .filter(|name| !self.served_after_switch(id, name, &down))
                .cloned()
                .collect()
        };
        down.iter().map(|id| (*id, missing(*id))).collect()
    }

    /// `id` 有一項必要依賴現在綁著 `down` 裡的列。
    fn leans_on(&self, id: FiberId, down: &HashSet<FiberId>) -> bool {
        self.fiber(id).is_some_and(|f| {
            f.committed.iter().any(|(name, uid)| {
                !f.optional(name)
                    && self
                        .store
                        .get(*uid)
                        .is_some_and(|i| down.contains(&i.owner))
            })
        })
    }

    /// 切換之後 `consumer` 的 `service` 綁得上一個起著的提供者。
    fn served_after_switch(
        &self,
        consumer: FiberId,
        service: &str,
        down: &HashSet<FiberId>,
    ) -> bool {
        let mut serving = self
            .ids()
            .into_iter()
            .filter(|id| !down.contains(id) && self.provides_to(*id, service, consumer));
        let (Some(provider), None) = (serving.next(), serving.next()) else {
            return false;
        };
        self.store.of_owner(service, provider).is_some() && self.offers(provider, service, consumer)
    }

    /// 只是缺服務的列：缺的每一個必要服務，都沒有別的列提供（只看宣告，不看版本），或提供它的每一列也都只是缺服務。
    /// 從沒有人提供的服務往外推到不再變，所以必要依賴繞成一圈的推不到。必掛的列不算。這次沒動、缺的都補上了的列也算：
    /// 它切換之後才掛，靠它的候選跟著它等。
    fn lacking(&self, down: &HashMap<FiberId, Vec<String>>) -> HashSet<FiberId> {
        let ids = self.ids();
        let mut lacking: HashSet<FiberId> = HashSet::new();
        loop {
            let more: Vec<FiberId> = down
                .iter()
                .filter(|(id, _)| !lacking.contains(*id))
                .filter(|(id, _)| self.fiber(**id).is_some_and(|f| !f.required))
                .filter(|(consumer, missing)| {
                    missing.iter().all(|service| {
                        ids.iter()
                            .filter(|id| self.provides_to(**id, service, **consumer))
                            .all(|id| lacking.contains(id))
                    })
                })
                .map(|(id, _)| *id)
                .collect();
            if more.is_empty() {
                return lacking;
            }
            lacking.extend(more);
        }
    }

    /// `provider` 留在這棵樹上、是別的列，而且提供 `service` 給 `consumer` 的主體：同主體宣告了，或登記著共享給它的實體。
    /// 不看版本與政策。明確接線只認它指的那一列。
    fn provides_to(&self, provider: FiberId, service: &str, consumer: FiberId) -> bool {
        let (Some(p), Some(c)) = (self.fiber(provider), self.fiber(consumer)) else {
            return false;
        };
        let wired = self
            .wires
            .iter()
            .find(|w| w.consumer == consumer && w.service == service);
        if provider == consumer
            || self.under_doomed(provider)
            || wired.is_some_and(|w| w.provider != provider)
        {
            return false;
        }
        let declared = p
            .spec
            .as_ref()
            .is_some_and(|s| s.provides.iter().any(|d| d.name == service));
        let registered = self
            .store
            .of_owner(service, provider)
            .and_then(|uid| self.store.get(uid));
        (declared && p.subject == c.subject)
            || registered.is_some_and(|imp| may_bind(&c.subject, &imp.subject, imp.share.as_ref()))
    }

    /// `provider` 在的話，`consumer` 的 `service` 綁不綁得上它。沒有登記著的實體（失敗了、還沒 apply）就看宣告；
    /// 宣告裡沒有共享給誰，只算同主體。
    fn offers(&self, provider: FiberId, service: &str, consumer: FiberId) -> bool {
        let (Some(p), Some(c)) = (self.fiber(provider), self.fiber(consumer)) else {
            return false;
        };
        let wired = self
            .wires
            .iter()
            .find(|w| w.consumer == consumer && w.service == service);
        if wired.is_some_and(|w| w.provider != provider) {
            return false;
        }
        let live = self
            .store
            .of_owner(service, provider)
            .and_then(|uid| Some((uid, self.store.get(uid)?.version)));
        let version = match live {
            Some((uid, version)) if self.may_bind_uid(consumer, uid) => version,
            Some(_) => return false,
            None => {
                let declared = p
                    .spec
                    .as_ref()
                    .and_then(|s| s.provides.iter().find(|d| d.name == service));
                match declared {
                    Some(d)
                        if p.subject == c.subject
                            && self.policy_allows_row(consumer, service, provider) =>
                    {
                        Some(d.version)
                    }
                    _ => return false,
                }
            }
        };
        c.inject
            .iter()
            .filter(|(name, _)| name == service)
            .filter_map(|(_, range)| range.as_ref())
            .all(|range| version.is_some_and(|v| range.satisfies(v)))
    }

    /// `consumer` 這次提交裡不再等 `service` 了。
    pub(crate) fn given_up(&self, consumer: FiberId, service: &str) -> bool {
        self.commit.as_ref().is_some_and(|c| {
            c.given_up
                .iter()
                .any(|(id, name)| *id == consumer && name == service)
        })
    }

    /// 沒有別的事會再發生、還有候選在等選配依賴時：宣告了會提供的沒有來，放行一個，讓它不帶那個依賴 apply。一次只放一個：
    /// 先放沿著「在等誰」走得到的等待者最少的那一個，它等的不會再因為別人被放行而起來；
    /// 其他等它的，就等得到它最後的樣子。
    fn give_up_waiting(&mut self, members: &[FiberId]) -> bool {
        let held: HashMap<FiberId, Vec<String>> = members
            .iter()
            .map(|id| (*id, self.awaited_optionals(*id)))
            .filter(|(_, names)| !names.is_empty())
            .collect();
        let first = members
            .iter()
            .filter(|id| held.contains_key(id))
            .min_by_key(|id| {
                let ahead = self.waits_behind(**id, members, &held);
                ahead.iter().filter(|id| held.contains_key(id)).count()
            });
        let Some(&first) = first else {
            return false;
        };
        if let Some(commit) = self.commit.as_mut() {
            let names = held.get(&first).into_iter().flatten();
            commit
                .given_up
                .extend(names.map(|name| (first, name.clone())));
        }
        self.dirty.push_back(first);
        true
    }

    /// `id` 與它直接、間接在等的候選。
    fn waits_behind(
        &self,
        id: FiberId,
        members: &[FiberId],
        held: &HashMap<FiberId, Vec<String>>,
    ) -> Vec<FiberId> {
        let mut out = vec![id];
        let mut at = 0;
        while let Some(&waiter) = out.get(at) {
            let required = match self.health(waiter) {
                Health::Waiting { missing } => missing,
                _ => Vec::new(),
            };
            for service in held.get(&waiter).into_iter().flatten().chain(&required) {
                for next in members {
                    if !out.contains(next) && self.will_offer(*next, service, waiter) {
                        out.push(*next);
                    }
                }
            }
            at += 1;
        }
        out
    }

    fn under_doomed(&self, id: FiberId) -> bool {
        let Some(commit) = &self.commit else {
            return false;
        };
        let mut at = Some(id);
        while let Some(f) = at {
            if commit.doomed.contains(&f) {
                return true;
            }
            at = self.fiber(f).and_then(|x| x.parent);
        }
        false
    }

    fn candidates(&self, commit: u64) -> Vec<FiberId> {
        self.ids()
            .into_iter()
            .filter(|id| self.fiber(*id).is_some_and(|f| f.candidate == Some(commit)))
            .collect()
    }

    pub(crate) fn resolve_commit(&mut self) -> bool {
        let Some(id) = self.commit.as_ref().map(|c| c.id) else {
            return false;
        };
        if !self.fiber(self.root).is_some_and(|f| f.alive) {
            self.fail_commit("樹已經收掉".to_string());
            return true;
        }
        let members = self.candidates(id);
        for member in &members {
            let Some(f) = self.fiber(*member) else {
                continue;
            };
            let reason = f.error.clone().or_else(|| f.disabled.clone());
            if let Some(reason) = reason {
                let error = format!("{}：{reason}", f.name);
                self.fail_commit(error);
                return true;
            }
        }
        if self.commit_busy() {
            return false;
        }
        if self.give_up_waiting(&members) {
            return true;
        }
        let down = self.down_after_switch();
        let orphaned = self.orphaned(&down);
        let unhealthy: Vec<String> = members
            .iter()
            .filter(|m| down.contains_key(m))
            .filter(|m| !orphaned.iter().any(|(id, _)| id == *m))
            .map(|m| self.fiber_name(*m))
            .collect();
        if unhealthy.is_empty() {
            for (id, missing) in orphaned {
                let line = format!(
                    "{} 缺服務 {}：這次提交之後沒有它綁得上的提供者，等有列提供才掛上",
                    self.fiber_name(id),
                    missing.join("、")
                );
                (self.log)(&line);
            }
            self.switch_commit(&members);
        } else {
            self.fail_commit(format!("沒有穩定成 ACTIVE：{}", unhealthy.join("、")));
        }
        true
    }

    pub(crate) fn commit_busy(&self) -> bool {
        let Some(commit) = &self.commit else {
            return false;
        };
        if !self.dirty.is_empty() {
            return true;
        }
        self.ids().into_iter().any(|id| {
            let Some(f) = self.fiber(id) else {
                return false;
            };
            let member = f.candidate == Some(commit.id);
            let loading = matches!(f.phase, super::fiber::Phase::Loading { .. });
            if member {
                !matches!(f.phase, super::fiber::Phase::Idle)
            } else {
                loading && !self.under_doomed(id)
            }
        })
    }

    fn switch_commit(&mut self, members: &[FiberId]) {
        let Some(commit) = self.commit.take() else {
            return;
        };
        for member in members {
            if let Some(f) = self.fiber_mut(*member) {
                f.candidate = None;
            }
        }
        let mut names = Vec::new();
        for ((name, _), uid) in &commit.staged {
            self.store.publish(*uid);
            names.push(*name);
        }
        for (consumer, service, provider) in self.wires() {
            if let Some(&successor) = commit.successors.get(&provider) {
                let _ = self.wire(consumer, &service, successor);
            }
        }
        let mut parked = commit.waiting;
        parked.extend(self.ids().into_iter().filter(|id| {
            self.fiber(*id)
                .is_some_and(|f| f.alive && f.state == State::Pending)
        }));
        for id in &parked {
            if let Some(f) = self.fiber_mut(*id) {
                f.parked = true;
                self.dirty.push_back(*id);
            }
        }
        for old in &commit.doomed {
            self.request_dispose(*old);
        }
        for (kept, row) in commit.kept_rows {
            if let Some(f) = self.fiber_mut(kept) {
                f.placement = Placement::Row(row);
            }
        }
        for (group, rows) in commit.groups {
            if let Some(f) = self.fiber_mut(group) {
                f.group_rows = Some(rows);
            }
        }
        for (parent, rows) in &commit.levels {
            self.refresh_rejected(*parent, rows);
        }
        if commit.cuts != self.cuts {
            self.log_cuts(&commit.cuts);
            self.cuts = commit.cuts;
        }
        for name in names {
            self.notify_name(name);
        }
        self.push_event(KernelEvent::Committed {
            commit: CommitId(commit.id),
        });
        // 等待中的列不能趕在上游卸載或重載之前 apply：那樣會綁上馬上要走的實體而掛失敗，之後改回也未必救得回來。
        self.settle();
        for id in parked {
            if let Some(f) = self.fiber_mut(id) {
                f.parked = false;
                self.dirty.push_back(id);
            }
        }
    }

    pub(crate) fn fail_commit(&mut self, error: String) {
        let Some(commit) = self.commit.take() else {
            return;
        };
        for root in &commit.roots {
            self.request_dispose(*root);
        }
        (self.log)(&format!("提交失敗：{error}"));
        self.push_event(KernelEvent::CommitFailed {
            commit: CommitId(commit.id),
            error,
        });
    }

    fn refresh_rejected(&mut self, parent: FiberId, rows: &[Row]) {
        self.rejected.retain(|r| r.parent != parent);
        for row in rows {
            match row {
                Row::Plugin {
                    spec,
                    disabled: true,
                    ..
                } => self.rejected.push(Rejected {
                    parent,
                    name: spec.name.to_string(),
                    required: spec.required,
                    reason: Reject::Off,
                }),
                Row::Group {
                    disabled: true,
                    rows,
                    ..
                } => self.reject_off(parent, rows),
                _ => {}
            }
        }
    }
}

fn incoming_in(rows: &[Row], subject: &Subject, out: &mut Vec<Incoming>) {
    for row in rows {
        match row {
            Row::Plugin {
                spec,
                disabled: false,
                ..
            } => out.push(Incoming {
                spec: Arc::clone(spec),
                subject: subject.clone(),
            }),
            Row::Group {
                rows,
                owner,
                disabled: false,
                ..
            } => incoming_in(rows, owner.as_ref().unwrap_or(subject), out),
            _ => {}
        }
    }
}

fn config_error(error: KernelError) -> ConfigError {
    match error {
        KernelError::Config(error) => error,
        other => ConfigError(other.to_string()),
    }
}
