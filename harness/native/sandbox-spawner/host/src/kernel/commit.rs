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
//! - 設定與插件都沒變的列不動。例外有兩種：失敗或自我停用的，提交再要這一列，就建候選頂替它；直接或間接綁著這次換掉的提供者的
//!   （選配依賴也算），切換後本來就要重掛，所以同一次就建候選，用新的提供者試掛。
//!   提供者只是拿掉、沒有列頂替的，依賴它的列不建候選，切換後原地停在等待。
//! - 變了的列建一個候選 fiber，跟舊 fiber 並存，各自照平常的規則 apply。候選提供的服務先暫存：讀得到，但名字表仍指著舊提供者，
//!   同一次提交的其他候選看得到它。舊 fiber 在候選健康之前一個狀態都不動。
//!   正在換掉的舊提供者，在有同一個主體的候選宣告提供同一個名字（[`Spec::provides`]）時，綁得到它的其他候選等替代 ACTIVE 才解析這個名字（選配依賴先不帶它 apply）。
//!   這次要收掉的提供者，候選一律不綁；沒有在提交裡的 fiber 照舊綁到切換。
//! - 新的列建候選；樹上沒有了、或被停用的列，要到切換才收。
//! - group 持有的列逐層比，改到哪一列就只動那一列。
//!
//! 每次 `run` 結束時內核判一次（主體被封住的候選不算健康與否）：候選有失敗或自我停用就立刻失敗；候選都穩定了（沒有候選在 apply、也沒有別的 fiber 在 apply 而可能還會提供
//! 候選在等的服務；被這次提交要收掉的 fiber 不算）之後，每個候選的 [`Health`] 都是 `Active` 就切換，否則失敗。
//! 例外：候選缺的必要依賴，每一個都是因為提供它的列這次拿掉（或不再提供它）而沒有提供者，就讓它停在等待、照樣切換，之後有列提供就自己掛上。
//! 依賴它的候選跟著放行。必掛的列、還缺別的服務、版本不合、分不出要綁哪一個、替代的列自己沒起來，都不放行，照舊失敗；
//! 失敗的訊息不列被放行的。
//! 不另設計時器：apply 逾時由 [`Limits::apply`] 擋。
//!
//! - **切換**：候選的服務發佈到名字表，被取代與被拿掉的 fiber 才開始卸載（依賴舊服務的 fiber 先卸載完它們才收，所以讀得到舊服務到最後），
//!   停在等待的每一列記一行日誌、寫明缺哪個服務，送 [`KernelEvent::Committed`]。
//! - **失敗**：所有候選收掉，舊 fiber 與它們的服務都沒動，送 [`KernelEvent::CommitFailed`]。
//!
//! 候選在切換之前登記的 listener 與計時器照常運作，並存期間兩邊都會被叫到；事件的呼叫順序見 [`super::event`]。

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Arc;

use super::binding::Subject;
use super::fiber::{Entry, Fiber, Placement};
use super::service::Impl;
use super::{
    ConfigError, FiberId, FiberReport, Health, Kernel, KernelError, KernelEvent, Plugin, Reject,
    Rejected, Row, Spec, StuckReason,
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
    /// `replaces` 裡因為提供者換掉才跟著重建的。
    rebuilt: HashSet<FiberId>,
    kept_rows: Vec<Kept>,
    removes: Vec<FiberId>,
    groups: Vec<(FiberId, Vec<Row>)>,
    levels: Vec<(FiberId, Vec<Row>)>,
}

pub(crate) struct Commit {
    pub id: u64,
    roots: Vec<FiberId>,
    doomed: Vec<FiberId>,
    /// 換掉的列：舊 fiber 與頂替它的候選。
    successors: HashMap<FiberId, FiberId>,
    kept_rows: Vec<(FiberId, u32)>,
    groups: Vec<(FiberId, Vec<Row>)>,
    levels: Vec<(FiberId, Vec<Row>)>,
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
        self.plan_level(root, &tree.rows, "", &mut plan)?;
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
        self.commit = Some(Commit {
            id,
            roots,
            doomed,
            successors,
            kept_rows: plan.kept_rows.iter().map(|k| (k.id, k.row)).collect(),
            groups: plan.groups,
            levels: plan.levels,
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
    /// 必要依賴同時有被拿掉的列不算，它切換後是停在等待、不是重掛。
    fn rebuild_dependents(&self, plan: &mut Plan) {
        loop {
            let (replaced, gone) = self.outgoing_services(plan);
            let (more, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut plan.kept_rows)
                .into_iter()
                .partition(|kept| {
                    self.fiber(kept.id).is_some_and(|f| {
                        f.committed.iter().any(|(_, uid)| replaced.contains(uid))
                            && !f
                                .committed
                                .iter()
                                .any(|(name, uid)| gone.contains(uid) && !f.optional(name))
                    })
                });
            plan.kept_rows = rest;
            if more.is_empty() {
                return;
            }
            for Kept { id, row, fresh } in more {
                plan.rebuilt.insert(id);
                plan.replaces.extend(fresh.map(|fresh| (id, row, fresh)));
            }
        }
    }

    /// 這次要收掉的實體，分成「換掉」與「拿掉」。換掉：新掛的列在同一個主體宣告提供同名服務；提供它的那一列沒宣告過的
    /// （含那一列自己掛的子插件提供的），看那一列有沒有替代。
    fn outgoing_services(&self, plan: &Plan) -> (HashSet<u64>, HashSet<u64>) {
        let mut offered: HashSet<(&'static str, Subject)> = HashSet::new();
        for (parent, _, fresh) in &plan.adds {
            self.offered_by(*parent, fresh, &mut offered);
        }
        for (old, _, fresh) in &plan.replaces {
            if let Some(parent) = self.fiber(*old).and_then(|f| f.parent) {
                self.offered_by(parent, fresh, &mut offered);
            }
        }
        let (mut replaced, mut gone) = (HashSet::new(), HashSet::new());
        let roots = plan
            .replaces
            .iter()
            .map(|(old, _, _)| (*old, true))
            .chain(plan.removes.iter().map(|old| (*old, false)));
        for (root, has_successor) in roots {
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
                    if offered.contains(&(imp.name, imp.subject.clone()))
                        || (has_successor && undeclared)
                    {
                        replaced.insert(uid);
                    } else {
                        gone.insert(uid);
                    }
                }
            }
        }
        (replaced, gone)
    }

    /// `id` 自己是照設定列掛上的，或掛它的那一列。
    fn row_of(&self, id: FiberId) -> Option<&Fiber> {
        let mut at = self.fiber(id);
        while let Some(f) = at.filter(|f| f.key.is_none()) {
            at = f.parent.and_then(|parent| self.fiber(parent));
        }
        at
    }

    fn offered_by(
        &self,
        parent: FiberId,
        fresh: &Fresh,
        offered: &mut HashSet<(&'static str, Subject)>,
    ) {
        let subject = self
            .fiber(parent)
            .map_or_else(Subject::root, |f| f.subject.clone());
        match fresh {
            Fresh::Plugin { spec, .. } => {
                offered.extend(spec.provides.iter().map(|p| (p.name, subject.clone())))
            }
            Fresh::Group { owner, rows, .. } => {
                offered_in(rows, owner.as_ref().unwrap_or(&subject), offered)
            }
        }
    }

    /// 跟著重建的列設定沒變，明確接線也照舊；接線指的那一列換掉了，就接到頂替它的，拿掉了就不接。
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
        let Some(commit) = &self.commit else {
            return false;
        };
        if self.fiber(consumer).and_then(|f| f.candidate) != Some(commit.id) {
            return false;
        }
        let Some(old) = self.store.get(uid) else {
            return false;
        };
        self.under_doomed(old.owner)
            && self.candidates(commit.id).into_iter().any(|id| {
                id != consumer
                    && self.fiber(id).is_some_and(|f| {
                        f.subject == old.subject
                            && f.spec
                                .as_ref()
                                .is_some_and(|s| s.provides.iter().any(|p| p.name == name))
                    })
            })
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

    /// 只因為這次拿掉了提供者而在等依賴的候選，連同各自缺的服務。從拿掉的服務往外推：缺的服務由已經放行的候選宣告提供的，
    /// 也放行；互相在等的候選推不到，不放行。必掛的列不放行。要在提交不忙了之後才算。
    fn orphaned(&self, members: &[FiberId]) -> Vec<(FiberId, Vec<String>)> {
        let mut waiting: Vec<(FiberId, Vec<String>)> = Vec::new();
        let mut broken: HashSet<FiberId> = HashSet::new();
        for edge in self.stuck_edges() {
            if edge.reason != StuckReason::NoProvider {
                broken.insert(edge.consumer);
            }
            match waiting.iter_mut().find(|(id, _)| *id == edge.consumer) {
                Some((_, missing)) => missing.push(edge.service),
                None => waiting.push((edge.consumer, vec![edge.service])),
            }
        }
        waiting.retain(|(id, _)| {
            members.contains(id)
                && !broken.contains(id)
                && self.fiber(*id).is_some_and(|f| !f.required)
        });
        let mut released: Vec<(FiberId, Vec<String>)> = Vec::new();
        loop {
            let free: HashSet<FiberId> = released.iter().map(|(id, _)| *id).collect();
            let (more, rest): (Vec<_>, Vec<_>) = waiting.into_iter().partition(|(id, missing)| {
                missing
                    .iter()
                    .all(|service| self.withdrawn(*id, service, members, &free))
            });
            if more.is_empty() {
                return released;
            }
            released.extend(more);
            waiting = rest;
        }
    }

    /// `consumer` 缺的 `service` 是被這次提交拿走的：這次的候選裡還有別的列宣告提供它時，那些列全都已經放行；
    /// 沒有的話，要收掉的列裡有一個提供它。
    fn withdrawn(
        &self,
        consumer: FiberId,
        service: &str,
        members: &[FiberId],
        released: &HashSet<FiberId>,
    ) -> bool {
        let mut next = members
            .iter()
            .filter(|id| **id != consumer && self.offers(**id, service, consumer))
            .peekable();
        if next.peek().is_some() {
            return next.all(|id| released.contains(id));
        }
        self.ids()
            .into_iter()
            .any(|id| self.under_doomed(id) && self.offers(id, service, consumer))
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
            .all(|(range, _)| version.is_some_and(|v| range.satisfies(v)))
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
        let orphaned = self.orphaned(&members);
        let unhealthy: Vec<String> = members
            .iter()
            .filter(|m| !self.is_sealed(**m) && self.health(**m) != Health::Active)
            .filter(|m| !orphaned.iter().any(|(id, _)| id == *m))
            .map(|m| self.fiber_name(*m))
            .collect();
        if unhealthy.is_empty() {
            for (id, missing) in orphaned {
                let line = format!(
                    "{} 缺服務 {}：提供它的列這次拿掉了，等有列提供才掛上",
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
        for name in names {
            self.notify_name(name);
        }
        self.push_event(KernelEvent::Committed {
            commit: CommitId(commit.id),
        });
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

fn offered_in(rows: &[Row], subject: &Subject, offered: &mut HashSet<(&'static str, Subject)>) {
    for row in rows {
        match row {
            Row::Plugin {
                spec,
                disabled: false,
                ..
            } => offered.extend(spec.provides.iter().map(|p| (p.name, subject.clone()))),
            Row::Group {
                rows,
                owner,
                disabled: false,
                ..
            } => offered_in(rows, owner.as_ref().unwrap_or(subject), offered),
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
