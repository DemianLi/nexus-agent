//! 葉子執行器協定。
//!
//! 整棵樹的收斂迴圈在 Rust，葉子只是帶版號的執行器：內核對葉子下指令（[`Command`]：apply、dispose），葉子回報（[`Report`]：
//! Applied、Disposed、Failed）。指令與回報都帶兩個號：
//!
//! - **世代號 `era`**：葉子每重起一次加一。跟 [`super::FiberId`] 的槽位編號沒有關係。
//! - **序號 `seq`**：內核每發一道指令配一個，所有列共用一個計數，單調遞增、不重用，換世代也不歸零。
//!
//! 內核每一列只記一個期望（[`Slot`]）。回報的 `era`、`seq`、種類跟期望不符就是過時，[`LeafLink::accept`] 丟棄它：不改任何狀態、
//! 不寫圖紀錄、不送事件，只把 [`LeafLink::stale_dropped`] 加一。
//!
//! 葉子重起是一個操作 [`LeafLink::revoke`]：一次做完 `era` 加一、作廢排著還沒取走的指令、把所有列的期望清掉、發新的一次性憑證，
//! 並在內核裡把葉子擁有的 fiber 一次卸掉（[`super::Kernel::revoke`]）；這件事在新葉子被接受（[`LeafLink::handshake`]）之前完成，
//! 新葉子拿不到任何指向舊世代的東西。
//!
//! 一次性憑證：每個世代一把，握手時葉子要原樣帶回；用過一次、或是舊世代的都不收（[`HandshakeError`]）。
//!
//! 時限：apply 逾時由內核的 [`super::Limits::apply`] 判（[`Plugin::timed_out`]），effect 收尾逾時由 [`super::Limits::dispose`] 判
//! （[`Effect::cancel`]），兩者在這裡都變成「殺葉子」的請求（[`LeafLink::take_kill`]），由擁有橋的一方執行。被取代（期望樹換了）不算逾時：
//! 在途的 apply 等它的回報，再收。

use std::any::TypeId;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use super::service::Impl;
use super::{
    Applied, Cx, Effect, FiberId, Kernel, KernelError, Plugin, PluginError, Provision, ServiceKey,
    State, Step,
};

/// 葉子上的一列（由擁有者編號）。
pub type RowKey = u32;

struct LeafProvided {
    row: RowKey,
}

impl Cx<'_> {
    /// 替葉子的第 `row` 列提供一個它 manifest 宣告的服務。規則同 [`Cx::provide_versioned`]。
    pub fn provide_leaf(&mut self, provision: &Provision, row: RowKey) -> Result<(), KernelError> {
        let version = provision.version;
        let subject = self.own_subject();
        self.provide_impl(Impl {
            name: provision.name,
            type_id: TypeId::of::<LeafProvided>(),
            key: ServiceKey::new(provision.name, &version.to_string(), ""),
            value: Box::new(LeafProvided { row }),
            owner: self.fiber,
            subject,
            share: None,
            version: Some(version),
            dependents: Vec::new(),
            remote: None,
        })
    }

    fn leaf_bindings(&self) -> Vec<(String, RowKey)> {
        let Some(f) = self.kernel.fiber(self.fiber) else {
            return Vec::new();
        };
        f.committed
            .iter()
            .filter_map(|(name, uid)| {
                let imp = self.kernel.store.get(*uid)?;
                let provided = imp.value.downcast_ref::<LeafProvided>()?;
                Some((name.clone(), provided.row))
            })
            .collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verb {
    Apply,
    Dispose,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Command {
    pub verb: Verb,
    pub row: RowKey,
    pub era: u64,
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Applied,
    Disposed,
    Failed(String),
}

/// 葉子給內核的回報：帶它回應的那道指令的 `era` 與 `seq`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    pub row: RowKey,
    pub era: u64,
    pub seq: u64,
    pub outcome: Outcome,
}

/// 一列在葉子那一側走到哪。
#[derive(Debug, Clone, Copy)]
pub struct LeafHold {
    /// 葉子回報 `apply` 成功、還沒回報收完：它的登記可能在樹上，或之後接得上。
    pub applied: bool,
    /// 最近一次 `apply` 指令的 `seq`。
    pub apply_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Slot {
    Idle,
    /// 已發 apply，等 `seq` 的回報。
    Applying(u64),
    /// 葉子回報 `era` 世代的 apply 成功。
    Active {
        era: u64,
    },
    Disposing(u64),
    /// 葉子回報失敗；下一個讀到它的人拿走這則訊息，回到 `Idle`。
    Failed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Taken,
    Stale,
}

/// 新世代的握手資料：葉子要原樣帶回。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handshake {
    pub era: u64,
    pub credential: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandshakeError {
    WrongEra,
    /// 憑證不對，或這個世代的憑證已經用過。
    BadCredential,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Kill {
    pub era: u64,
    pub why: String,
}

/// 只給測試的突變：拿掉協定裡的一條，讓不變量測試證明它會紅。出貨的建置沒有（`test-hooks`）。
#[cfg(feature = "test-hooks")]
#[derive(Debug, Clone, Copy)]
pub struct Mutation {
    /// `false`：過時的回報照收。
    pub drop_stale: bool,
    /// `false`：換世代時只換世代號與憑證：不清排著的指令、不重設各列的期望與殺葉子的請求，也不在內核裡卸掉葉子擁有的 fiber。
    pub atomic_revoke: bool,
}

#[cfg(feature = "test-hooks")]
impl Default for Mutation {
    fn default() -> Mutation {
        Mutation {
            drop_stale: true,
            atomic_revoke: true,
        }
    }
}

struct Exec {
    era: u64,
    /// 當前世代的葉子握過手了。
    alive: bool,
    credential: Option<String>,
    next_seq: u64,
    rows: HashMap<RowKey, Slot>,
    /// 每一列最近一次 `apply` 指令的 `seq`。
    applies: HashMap<RowKey, u64>,
    /// 每一列最近一次 apply 時沒綁到的選配依賴（[`Cx::unbound`]）。
    unbound: HashMap<RowKey, Vec<String>>,
    bound: HashMap<RowKey, Vec<(String, RowKey)>>,
    outbox: VecDeque<Command>,
    stale_dropped: u64,
    kill: Option<Kill>,
    #[cfg(feature = "test-hooks")]
    mutation: Mutation,
}

/// 一次性憑證：向作業系統要隨機位元組。讀不到就 panic：沒有憑證就沒有可以信的握手，不退回可猜的值。
fn fresh_credential() -> String {
    use std::io::Read;
    let mut bytes = [0u8; 16];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .expect("讀不到 /dev/urandom，發不出一次性憑證");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 內核與葉子之間的協定狀態，單執行緒用；多個列的插件與擁有橋的一方各拿一份。
#[derive(Clone)]
pub struct LeafLink(Arc<Mutex<Exec>>);

impl Default for LeafLink {
    fn default() -> LeafLink {
        LeafLink::new()
    }
}

impl LeafLink {
    /// 第 1 世代，還沒有葉子握過手；憑證用 [`LeafLink::pending_handshake`] 取。
    pub fn new() -> LeafLink {
        LeafLink(Arc::new(Mutex::new(Exec {
            era: 1,
            alive: false,
            credential: Some(fresh_credential()),
            next_seq: 1,
            rows: HashMap::new(),
            applies: HashMap::new(),
            unbound: HashMap::new(),
            bound: HashMap::new(),
            outbox: VecDeque::new(),
            stale_dropped: 0,
            kill: None,
            #[cfg(feature = "test-hooks")]
            mutation: Mutation::default(),
        })))
    }

    fn lock(&self) -> MutexGuard<'_, Exec> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[cfg(feature = "test-hooks")]
    pub fn set_mutation(&self, mutation: Mutation) {
        self.lock().mutation = mutation;
    }

    pub fn era(&self) -> u64 {
        self.lock().era
    }

    pub fn alive(&self) -> bool {
        self.lock().alive
    }

    /// 還沒被用掉的當前世代的握手資料；用掉之後回 `None`。
    pub fn pending_handshake(&self) -> Option<Handshake> {
        let x = self.lock();
        x.credential.clone().map(|credential| Handshake {
            era: x.era,
            credential,
        })
    }

    /// 葉子握手：世代與憑證都要對，而且只能成功一次。成功之後這個世代的指令才送得出去。
    pub fn handshake(&self, era: u64, credential: &str) -> Result<(), HandshakeError> {
        let mut x = self.lock();
        if era != x.era {
            return Err(HandshakeError::WrongEra);
        }
        if x.credential.as_deref() != Some(credential) {
            return Err(HandshakeError::BadCredential);
        }
        x.credential = None;
        x.alive = true;
        Ok(())
    }

    /// 當前世代的葉子沒了（死了、橋斷了）。指令不再送，等 [`LeafLink::revoke`]。
    pub fn leaf_gone(&self) {
        self.lock().alive = false;
    }

    /// 取走要送給葉子的指令，照發出的順序。葉子還沒握手時不給，指令留著。
    pub fn take_commands(&self) -> Vec<Command> {
        let mut x = self.lock();
        if !x.alive {
            return Vec::new();
        }
        x.outbox.drain(..).collect()
    }

    pub fn queued(&self) -> usize {
        self.lock().outbox.len()
    }

    pub fn stale_dropped(&self) -> u64 {
        self.lock().stale_dropped
    }

    pub fn take_kill(&self) -> Option<Kill> {
        self.lock().kill.take()
    }

    /// 這一列現在 Active 的世代；不是 Active 回 `None`。
    pub fn active_era(&self, row: RowKey) -> Option<u64> {
        match self.lock().rows.get(&row) {
            Some(Slot::Active { era }) => Some(*era),
            _ => None,
        }
    }

    /// 收一則葉子的回報。對不上當前期望的（世代、序號或種類不符）一律丟棄：什麼都不改，只計數。
    pub fn accept(&self, report: Report) -> Verdict {
        let mut x = self.lock();
        #[cfg(feature = "test-hooks")]
        let strict = x.mutation.drop_stale;
        #[cfg(not(feature = "test-hooks"))]
        let strict = true;
        let slot = x.rows.get(&report.row).cloned().unwrap_or(Slot::Idle);
        let expected = match (&report.outcome, &slot) {
            (Outcome::Applied | Outcome::Failed(_), Slot::Applying(seq)) => *seq == report.seq,
            (Outcome::Disposed | Outcome::Failed(_), Slot::Disposing(seq)) => *seq == report.seq,
            _ => false,
        };
        if strict && (report.era != x.era || !expected) {
            x.stale_dropped += 1;
            return Verdict::Stale;
        }
        let next = match report.outcome {
            Outcome::Applied => Slot::Active { era: report.era },
            Outcome::Disposed => Slot::Idle,
            Outcome::Failed(message) => Slot::Failed(message),
        };
        x.rows.insert(report.row, next);
        Verdict::Taken
    }

    /// 換世代：一次做完，之後沒有東西指向舊世代。回新世代的握手資料；`kernel` 給的 `rows` 是葉子擁有的 fiber，一併在內核裡卸掉重來。
    ///
    /// 順序固定：先作廢指令與各列的期望（卸載時它們的 effect 看到的是「沒事可收」，不會對死掉的葉子發指令），再讓內核卸掉這些 fiber，
    /// 呼叫回來時同步能做完的都做完了。
    pub fn revoke(&self, kernel: &mut Kernel, rows: &[FiberId]) -> Handshake {
        #[cfg(feature = "test-hooks")]
        let atomic = self.lock().mutation.atomic_revoke;
        #[cfg(not(feature = "test-hooks"))]
        let atomic = true;
        let handshake = {
            let mut x = self.lock();
            x.era += 1;
            x.alive = false;
            let credential = fresh_credential();
            x.credential = Some(credential.clone());
            if atomic {
                x.outbox.clear();
                x.rows.clear();
                x.kill = None;
            }
            Handshake {
                era: x.era,
                credential,
            }
        };
        if atomic {
            kernel.revoke(rows);
        }
        handshake
    }

    /// 換世代之後還指向舊世代的東西，每個一句；空的就是沒有。`rows` 是葉子擁有的 fiber。只在 [`LeafLink::revoke`] 回來之後、新葉子回報之前問。
    pub fn stale_pointers(&self, kernel: &Kernel, rows: &[FiberId]) -> Vec<String> {
        let names: HashMap<FiberId, String> = kernel
            .report()
            .into_iter()
            .map(|f| (f.id, f.name))
            .collect();
        let name = |id: &FiberId| names.get(id).map_or("?", String::as_str);
        let mut found: Vec<String> = rows
            .iter()
            .filter(|id| kernel.state(**id) == Some(State::Active))
            .map(|id| format!("列 {} 仍是 Active", name(id)))
            .collect();
        found.extend(
            kernel
                .bindings()
                .iter()
                .filter(|b| rows.contains(&b.provider))
                .map(|b| {
                    format!(
                        "{} 的 {} 還綁著 {}",
                        name(&b.consumer),
                        b.service,
                        name(&b.provider)
                    )
                }),
        );
        let x = self.lock();
        let mut slots: Vec<(RowKey, u64)> = x
            .rows
            .iter()
            .filter_map(|(row, slot)| match slot {
                Slot::Active { era } if *era != x.era => Some((*row, *era)),
                _ => None,
            })
            .collect();
        slots.sort_unstable();
        found.extend(
            slots
                .into_iter()
                .map(|(row, era)| format!("協定鍵 {row} 停在世代 {era}")),
        );
        found.extend(
            x.outbox
                .iter()
                .filter(|c| c.era != x.era)
                .map(|c| format!("協定鍵 {} 排著世代 {} 的指令", c.row, c.era)),
        );
        found
    }

    /// 這一列最近一次 apply 時沒綁到的服務名：送 `apply` 指令的一方照它不把那些 handle 交給葉子。
    pub fn unbound(&self, row: RowKey) -> Vec<String> {
        self.lock().unbound.get(&row).cloned().unwrap_or_default()
    }

    /// 這一列最近一次 apply 時綁到的、別的葉子列提供的服務：`(服務名, 提供者那一列)`。葉子照它取物件，不自己挑。
    pub fn bound(&self, row: RowKey) -> Vec<(String, RowKey)> {
        self.lock().bound.get(&row).cloned().unwrap_or_default()
    }

    /// 下一個指令的 `seq`：現在記下它，之後就分得出哪些 `apply` 是這之後才發的。
    pub fn next_seq(&self) -> u64 {
        self.lock().next_seq
    }

    fn hold(&self, row: RowKey) -> LeafHold {
        let x = self.lock();
        LeafHold {
            applied: matches!(
                x.rows.get(&row),
                Some(Slot::Active { .. } | Slot::Disposing(_))
            ),
            apply_seq: x.applies.get(&row).copied().unwrap_or(0),
        }
    }

    fn request_apply(&self, row: RowKey) {
        let mut x = self.lock();
        if matches!(x.rows.get(&row), None | Some(Slot::Idle)) {
            let seq = x.next_seq;
            x.next_seq += 1;
            let era = x.era;
            x.rows.insert(row, Slot::Applying(seq));
            x.applies.insert(row, seq);
            x.outbox.push_back(Command {
                verb: Verb::Apply,
                row,
                era,
                seq,
            });
        }
    }

    fn slot(&self, row: RowKey) -> Slot {
        self.lock().rows.get(&row).cloned().unwrap_or(Slot::Idle)
    }

    fn take_failure(&self, row: RowKey) -> Option<String> {
        let mut x = self.lock();
        match x.rows.get(&row) {
            Some(Slot::Failed(_)) => match x.rows.insert(row, Slot::Idle) {
                Some(Slot::Failed(message)) => Some(message),
                _ => None,
            },
            _ => None,
        }
    }

    fn request_dispose(&self, row: RowKey) {
        let mut x = self.lock();
        if matches!(x.rows.get(&row), Some(Slot::Active { .. })) {
            let seq = x.next_seq;
            x.next_seq += 1;
            let era = x.era;
            x.rows.insert(row, Slot::Disposing(seq));
            x.outbox.push_back(Command {
                verb: Verb::Dispose,
                row,
                era,
                seq,
            });
        }
    }

    pub fn ask_kill(&self, why: &str) {
        let mut x = self.lock();
        let era = x.era;
        x.kill.get_or_insert(Kill {
            era,
            why: why.to_string(),
        });
    }
}

type Provide = Box<dyn FnMut(&mut Cx<'_>) -> Result<(), PluginError>>;

/// 葉子上一列的內核側插件：apply 發指令、等回報，成功了才算 ACTIVE。卸載時由 [`RowEffect`] 發 dispose。
pub struct LeafRow {
    link: LeafLink,
    row: RowKey,
    provide: Option<Provide>,
}

impl LeafRow {
    pub fn new(link: &LeafLink, row: RowKey) -> LeafRow {
        LeafRow {
            link: link.clone(),
            row,
            provide: None,
        }
    }

    /// 這一列 apply 成功的那一刻，在內核裡提供它的服務（讓別的列依賴它）。
    pub fn providing(
        mut self,
        provide: impl FnMut(&mut Cx<'_>) -> Result<(), PluginError> + 'static,
    ) -> LeafRow {
        self.provide = Some(Box::new(provide));
        self
    }
}

impl Plugin for LeafRow {
    fn apply(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        cx.effect(
            "leaf-row",
            RowEffect {
                link: self.link.clone(),
                row: self.row,
            },
        )?;
        let (unbound, bound) = (cx.unbound(), cx.leaf_bindings());
        {
            let mut x = self.link.lock();
            x.unbound.insert(self.row, unbound);
            x.bound.insert(self.row, bound);
        }
        self.link.request_apply(self.row);
        self.poll(cx)
    }

    fn poll(&mut self, cx: &mut Cx<'_>) -> Result<Applied, PluginError> {
        if let Some(message) = self.link.take_failure(self.row) {
            return Err(PluginError(message));
        }
        match self.link.slot(self.row) {
            Slot::Active { .. } => {
                if let Some(provide) = self.provide.as_mut() {
                    provide(cx)?;
                }
                Ok(Applied::Done)
            }
            _ => Ok(Applied::Pending),
        }
    }

    fn timed_out(&mut self) {
        self.link.ask_kill("apply 逾時");
    }

    fn leaf_hold(&self) -> Option<LeafHold> {
        Some(self.link.hold(self.row))
    }
}

/// 收一列：Active 就發 dispose 等回報；apply 還在途就先等它的回報再收（葉子對同一列的指令可能亂序到，等回報才不會讓 dispose 跑在 apply 前面）；
/// 沒事可收（葉子換世代時各列的期望已經清掉）當場完成。
struct RowEffect {
    link: LeafLink,
    row: RowKey,
}

impl RowEffect {
    fn step(&mut self) -> Result<Step, PluginError> {
        if let Some(message) = self.link.take_failure(self.row) {
            return Err(PluginError(message));
        }
        match self.link.slot(self.row) {
            Slot::Active { .. } => {
                self.link.request_dispose(self.row);
                Ok(Step::Pending)
            }
            Slot::Applying(_) | Slot::Disposing(_) => Ok(Step::Pending),
            Slot::Idle | Slot::Failed(_) => Ok(Step::Done),
        }
    }
}

impl Effect for RowEffect {
    fn dispose(&mut self, _cx: &mut Cx<'_>) -> Result<Step, PluginError> {
        self.step()
    }

    fn poll(&mut self, _cx: &mut Cx<'_>) -> Result<Step, PluginError> {
        self.step()
    }

    fn cancel(&mut self) {
        self.link.ask_kill("收尾逾時");
    }
}
