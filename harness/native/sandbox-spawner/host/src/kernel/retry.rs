//! 重試預算與失敗指紋。
//!
//! 一個 [`super::Kernel`] 帶一份 [`RetryBudget`]；每條對話一個組合行程、一個內核，所以預算按對話算。內核自己花預算的地方有兩個：
//!
//! - [`super::Kernel::revoke`]（葉子重起）：這次呼叫裡有列要重新 apply 就花一次，不看列數。
//! - apply 一個「同樣的輸入失敗過、之後還沒成功過」的列（提交換掉失敗的列、重掛）：每個 fiber 花一次，它之後因為葉子重起
//!   或依賴換手再 apply 不再為這件事花。
//!
//! 依賴換手造成的重載與沒失敗過的第一次 apply 不花。插件自己的重連用 [`super::Cx::retry_budget`] 拿同一份。
//! 要不到預算時，那一列不 apply，停在 FAILED，送一筆 [`super::KernelEvent::RetryExhausted`]；時間窗裡最舊的那次過期之後才要得到。
//! 內核不照 [`RetryBudget::request`] 回的時間延後 apply，等多久由真正重起東西的一方決定。
//!
//! 指紋是一列這次 apply 的輸入：設定，加上每個依賴的提供者是哪一列。提供者用列的身分而不是實體 uid，所以提供者重起之後
//! 指紋不變。程式版本不在指紋裡：[`super::Spec`] 沒有版本欄。每次 apply 失敗送一筆 [`super::KernelEvent::FailureRecorded`]，
//! 帶指紋的編號與這個指紋在這一列累計的失敗次數。
//!
//! 列的身分是主體加上從根到它的列名；同一層同名又同主體的列共用紀錄。

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::{Cx, FiberId, Kernel, KernelEvent, Subject};
use crate::json::Value;

const EXHAUSTED: &str = "重試預算用完";

/// [`RetryBudget`] 的數字。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryLimits {
    /// 第一次重試前的等待，之後每次加倍。
    pub initial_delay: Duration,
    /// 等待的上限。
    pub delay_cap: Duration,
    /// 跑滿這麼久才又壞掉的，等待從頭算。
    pub healthy_after: Duration,
    /// 數次數的時間窗。
    pub window: Duration,
    /// 一個時間窗裡最多給幾次。
    pub per_window: usize,
}

impl Default for RetryLimits {
    fn default() -> RetryLimits {
        RetryLimits {
            initial_delay: Duration::from_secs(1),
            delay_cap: Duration::from_secs(30),
            healthy_after: Duration::from_secs(60),
            window: Duration::from_secs(5 * 60),
            per_window: 5,
        }
    }
}

struct Ledger {
    limits: RetryLimits,
    granted: VecDeque<Instant>,
    next_delay: Duration,
}

/// 共用的重試預算。`clone` 出來的是同一份。
#[derive(Clone)]
pub struct RetryBudget(Arc<Mutex<Ledger>>);

impl Default for RetryBudget {
    fn default() -> RetryBudget {
        RetryBudget::new(RetryLimits::default())
    }
}

impl RetryBudget {
    pub fn new(limits: RetryLimits) -> RetryBudget {
        RetryBudget(Arc::new(Mutex::new(Ledger {
            limits,
            granted: VecDeque::new(),
            next_delay: limits.initial_delay,
        })))
    }

    /// 要一次重試。給的話回重試前該等多久；時間窗裡的次數用完回 `None`。`ran` 是要重試的東西上次起來之後跑了多久。
    pub fn request(&self, now: Instant, ran: Duration) -> Option<Duration> {
        let mut ledger = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let limits = ledger.limits;
        ledger
            .granted
            .retain(|at| now.saturating_duration_since(*at) < limits.window);
        if ledger.granted.len() >= limits.per_window {
            return None;
        }
        if ran >= limits.healthy_after {
            ledger.next_delay = limits.initial_delay;
        }
        let delay = ledger.next_delay.min(limits.delay_cap);
        ledger.next_delay = delay.saturating_mul(2);
        ledger.granted.push_back(now);
        Some(delay)
    }
}

#[derive(Clone, PartialEq)]
struct RowIdentity {
    subject: Subject,
    path: Vec<String>,
}

#[derive(PartialEq)]
struct Fingerprint {
    config: Value,
    providers: Vec<(String, RowIdentity)>,
}

struct Failure {
    row: RowIdentity,
    fingerprint: Fingerprint,
    count: u32,
    /// 用這份輸入出過事、之後還沒成功過：別的 fiber 要用它 apply 得花預算。
    owes_retry: bool,
    /// 已經為這筆欠帳花過預算的 fiber。
    paid_by: Option<FiberId>,
}

/// 內核的重試帳：預算，加上失敗過的指紋（編號是它在表裡的順位，從 1 起）。
#[derive(Default)]
pub(crate) struct Retries {
    budget: RetryBudget,
    failures: Vec<Failure>,
}

impl Kernel {
    /// 這個內核的重試預算。
    pub fn retry_budget(&self) -> RetryBudget {
        self.retries.budget.clone()
    }

    /// 換掉重試預算，用在內核要跟外面別的東西共用一份、或要別的數字時。
    pub fn set_retry_budget(&mut self, budget: RetryBudget) {
        self.retries.budget = budget;
    }

    fn row_identity(&self, id: FiberId) -> Option<RowIdentity> {
        let subject = self.fiber(id)?.subject.clone();
        let mut path = Vec::new();
        let mut at = Some(id);
        while let Some(f) = at.and_then(|id| self.fiber(id)) {
            path.push(f.key.clone().unwrap_or_else(|| f.name.clone()));
            at = f.parent;
        }
        path.reverse();
        Some(RowIdentity { subject, path })
    }

    fn failure_of(&self, id: FiberId, uids: &[u64]) -> Option<(RowIdentity, Fingerprint)> {
        let f = self.fiber(id)?;
        let providers = f
            .inject
            .iter()
            .zip(uids)
            .filter_map(|((name, _), uid)| {
                let owner = self.store.get(*uid)?.owner;
                Some((name.clone(), self.row_identity(owner)?))
            })
            .collect();
        let fingerprint = Fingerprint {
            config: f.config.clone(),
            providers,
        };
        Some((self.row_identity(id)?, fingerprint))
    }

    fn failure_index(&self, row: &RowIdentity, fingerprint: &Fingerprint) -> Option<usize> {
        self.retries
            .failures
            .iter()
            .position(|k| k.row == *row && k.fingerprint == *fingerprint)
    }

    /// `id` 準備用 `target` apply。欠一次重試又要不到預算的，把它停掉、回 `false`。
    pub(crate) fn admit_load(&mut self, id: FiberId) -> bool {
        let uids = self.fiber(id).and_then(|f| f.target.clone());
        let Some(index) = uids
            .and_then(|uids| self.failure_of(id, &uids))
            .and_then(|(row, fingerprint)| self.failure_index(&row, &fingerprint))
            .filter(|i| {
                let failure = &self.retries.failures[*i];
                failure.owes_retry && failure.paid_by != Some(id)
            })
        else {
            return true;
        };
        if self
            .retries
            .budget
            .request(self.now, Duration::ZERO)
            .is_none()
        {
            self.give_up(id);
            return false;
        }
        self.retries.failures[index].paid_by = Some(id);
        true
    }

    /// 記下 `id` 現在的輸入欠一次重試，回那筆紀錄的位置；`id` 沒載著回 `None`。
    fn owe_retry(&mut self, id: FiberId) -> Option<usize> {
        let uids = self.fiber(id).and_then(|f| f.loaded.clone())?;
        let (row, fingerprint) = self.failure_of(id, &uids)?;
        let index = match self.failure_index(&row, &fingerprint) {
            Some(index) => index,
            None => {
                self.retries.failures.push(Failure {
                    row,
                    fingerprint,
                    count: 0,
                    owes_retry: false,
                    paid_by: None,
                });
                self.retries.failures.len() - 1
            }
        };
        let failure = &mut self.retries.failures[index];
        failure.owes_retry = true;
        failure.paid_by = None;
        Some(index)
    }

    /// `id` 用現在的輸入 apply 失敗了一次。
    pub(crate) fn record_failure(&mut self, id: FiberId) {
        let Some(index) = self.owe_retry(id) else {
            return;
        };
        let failure = &mut self.retries.failures[index];
        failure.count = failure.count.saturating_add(1);
        let count = failure.count;
        let name = self.fiber_name(id);
        self.push_event(KernelEvent::FailureRecorded {
            fiber: id,
            name,
            fingerprint: index as u64 + 1,
            count,
        });
    }

    /// `id` 用現在的輸入起來了：這份輸入不再欠重試。
    pub(crate) fn record_success(&mut self, id: FiberId) {
        let uids = self.fiber(id).and_then(|f| f.loaded.clone());
        if let Some(index) = uids
            .and_then(|uids| self.failure_of(id, &uids))
            .and_then(|(row, fingerprint)| self.failure_index(&row, &fingerprint))
        {
            let failure = &mut self.retries.failures[index];
            failure.owes_retry = false;
            failure.paid_by = None;
        }
    }

    /// 葉子重起要重新 apply `ids` 裡現在載著的列：整批花一次預算，要不到就整批停掉。
    pub(crate) fn admit_restart(&mut self, ids: &[FiberId]) {
        let reloading: Vec<FiberId> = ids
            .iter()
            .copied()
            .filter(|id| {
                self.fiber(*id).is_some_and(|f| {
                    f.alive && f.error.is_none() && f.disabled.is_none() && f.loaded.is_some()
                })
            })
            .collect();
        if reloading.is_empty()
            || self
                .retries
                .budget
                .request(self.now, Duration::ZERO)
                .is_some()
        {
            return;
        }
        for id in reloading {
            self.owe_retry(id);
            self.give_up(id);
        }
    }

    fn give_up(&mut self, id: FiberId) {
        let name = self.fiber_name(id);
        if let Some(f) = self.fiber_mut(id) {
            f.error = Some(EXHAUSTED.to_string());
            f.target = None;
        }
        self.push_event(KernelEvent::RetryExhausted { fiber: id, name });
    }
}

impl Cx<'_> {
    /// 內核的重試預算，插件自己的重連跟內核的重載共用這一份。
    pub fn retry_budget(&self) -> RetryBudget {
        self.kernel.retry_budget()
    }
}
