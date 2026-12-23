//! 重試預算與失敗指紋。
//!
//! 每個 [`super::Kernel`] 帶一份 [`RetryBudget`]。內核自己花預算的地方有兩個：
//!
//! - [`super::Kernel::revoke`]（葉子重起）：這次呼叫裡有列要重新 apply 就花一次，不看列數（封住的列不算）。
//! - apply 一份欠帳的輸入（這個指紋失敗過，或葉子重起要不到預算時被停下，之後還沒成功過）：每個 fiber 花一次，它之後
//!   因為葉子重起或依賴換手再 apply 同一份不再為這件事花。
//!
//! 輸入沒欠帳的 apply 不花。
//! 要不到預算時，那一列不 apply，停在 FAILED，送一筆 [`super::KernelEvent::RetryExhausted`]；時間窗裡最舊的那次過期之後才要得到。
//! 內核不照 [`RetryBudget::request`] 回的時間延後 apply，等多久由真正重起東西的一方決定。
//!
//! 指紋是一列這次 apply 的輸入：插件的宣告（名稱、`inject`、必掛、`events`、`provides`）、設定，加上每個綁到的依賴的服務名、提供者是哪一列與它的設定（缺著的選配依賴不在裡面）。提供者用列的身分
//! 而不是實體 uid，所以同一份設定重起之後指紋不變；換了設定就是另一個指紋。程式版本不在指紋裡：[`super::Spec`] 沒有版本欄，它的 `build` 也不比。
//! 每次 apply 失敗送一筆 [`super::KernelEvent::FailureRecorded`]，帶指紋的編號與這個指紋在這一列累計的失敗次數。
//!
//! 列的身分是主體加上從根到它的列名；同一層同名又同主體的列共用紀錄。

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::{Cx, FiberId, Inject, Kernel, KernelEvent, Subject};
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
struct Declared {
    name: String,
    inject: Vec<Inject>,
    required: bool,
    events: Vec<super::EventKey>,
    provides: Vec<super::Provision>,
}

#[derive(PartialEq)]
struct Fingerprint {
    declared: Option<Declared>,
    config: Value,
    providers: Vec<(String, RowIdentity, Value)>,
}

struct Failure {
    row: RowIdentity,
    fingerprint: Fingerprint,
    count: u32,
    debt: Debt,
}

#[derive(Clone, Copy, PartialEq)]
enum Debt {
    Clear,
    Owed,
    PaidBy(FiberId),
}

#[derive(Default)]
pub(crate) struct Retries {
    budget: RetryBudget,
    failures: Vec<Failure>,
}

impl Kernel {
    pub fn retry_budget(&self) -> RetryBudget {
        self.retries.budget.clone()
    }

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
        let providers = uids
            .iter()
            .filter_map(|uid| {
                let imp = self.store.get(*uid)?;
                let config = self.fiber(imp.owner)?.config.clone();
                Some((imp.name.to_string(), self.row_identity(imp.owner)?, config))
            })
            .collect();
        let fingerprint = Fingerprint {
            declared: f.spec.as_ref().map(|spec| Declared {
                name: spec.name.to_string(),
                inject: spec.inject.to_vec(),
                required: spec.required,
                events: spec.events.to_vec(),
                provides: spec.provides.to_vec(),
            }),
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

    pub(crate) fn pay_or_give_up(&mut self, id: FiberId) -> bool {
        let uids = self.fiber(id).and_then(|f| f.target.clone());
        let Some(index) = uids
            .and_then(|uids| self.failure_of(id, &uids))
            .and_then(|(row, fingerprint)| self.failure_index(&row, &fingerprint))
            .filter(|i| match self.retries.failures[*i].debt {
                Debt::Clear => false,
                Debt::Owed => true,
                Debt::PaidBy(payer) => payer != id,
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
        self.retries.failures[index].debt = Debt::PaidBy(id);
        true
    }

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
                    debt: Debt::Clear,
                });
                self.retries.failures.len() - 1
            }
        };
        self.retries.failures[index].debt = Debt::Owed;
        Some(index)
    }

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

    pub(crate) fn record_success(&mut self, id: FiberId) {
        let uids = self.fiber(id).and_then(|f| f.loaded.clone());
        if let Some(index) = uids
            .and_then(|uids| self.failure_of(id, &uids))
            .and_then(|(row, fingerprint)| self.failure_index(&row, &fingerprint))
        {
            self.retries.failures[index].debt = Debt::Clear;
        }
    }

    pub(crate) fn admit_restart(&mut self, ids: &[FiberId]) {
        let reloading: Vec<FiberId> = ids
            .iter()
            .copied()
            .filter(|id| {
                !self.is_sealed(*id)
                    && self.fiber(*id).is_some_and(|f| {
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
