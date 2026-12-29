//! 使用者的一句話在一份綁定上還能等多久重連。
//!
//! 同一句裡的呼叫共用一份額度：同時在等的只算一次，等完還沒連上就用光，之後的呼叫不再等。新的一句重新給。
//! 呼叫端（`harness/packages/nexus-plugin-mcp/src/host-pool.ts`）逐次帶這一句的編號與它那一側還剩的額度，宿主回用完之後剩的：
//! 宿主重起過，或等宿主就花掉一段，剩的額度以小的為準。

use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

/// 一次呼叫帶來的額度。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Wait {
    /// 使用者的第幾句；只比大小。
    pub turn: u64,
    /// 呼叫端算的，這一句還能等多久。
    pub left: Duration,
}

/// 這一句到目前為止用掉多少。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Spent {
    pub left: Duration,
    /// 等重連等了多久；一次都沒等是零。
    pub waited: Duration,
}

/// 一句話的帳。時間由呼叫端給，不碰時鐘。
#[derive(Debug)]
struct Turn {
    turn: u64,
    spent: Spent,
    /// 算到什麼時候了；還沒算過是 `None`。
    settled: Option<Instant>,
    waiting: usize,
}

impl Turn {
    /// 有人在等的話，把到 `now` 為止的時間算掉。
    fn settle(&mut self, now: Instant) {
        if self.waiting > 0 {
            let passed = self.settled.map_or(Duration::ZERO, |settled| {
                now.saturating_duration_since(settled)
            });
            self.spent.left = self.spent.left.saturating_sub(passed);
            self.spent.waited += passed;
            self.settled = Some(now);
        }
    }

    fn start(&mut self, now: Instant) -> Option<Instant> {
        if self.spent.left.is_zero() {
            return None;
        }
        self.settled = Some(now);
        self.waiting += 1;
        // 加不出來的（設定寫到極大）當作很久。
        Some(
            now.checked_add(self.spent.left)
                .unwrap_or_else(|| now + Duration::from_secs(86_400)),
        )
    }

    fn stop(&mut self, now: Instant) {
        self.settle(now);
        self.waiting -= 1;
    }

    fn charge(&mut self, since: Instant, now: Instant) {
        let from = self.settled.map_or(since, |settled| settled.max(since));
        let passed = now.saturating_duration_since(from);
        self.spent.left = self.spent.left.saturating_sub(passed);
        self.settled = Some(now);
    }
}

/// 這一句的帳，算到 `now`。編號比手上的舊（上一句還沒跑完的呼叫）就用手上這一句的。
fn turn_of(slot: &mut Option<Turn>, wait: Wait, now: Instant) -> &mut Turn {
    if slot.as_ref().is_some_and(|held| held.turn < wait.turn) {
        *slot = None;
    }
    let held = slot.get_or_insert_with(|| Turn {
        turn: wait.turn,
        spent: Spent {
            left: wait.left,
            waited: Duration::ZERO,
        },
        settled: None,
        waiting: 0,
    });
    held.settle(now);
    if held.turn == wait.turn {
        held.spent.left = held.spent.left.min(wait.left);
    }
    held
}

/// 一份綁定的額度。
#[derive(Debug, Default)]
pub struct Budget(Mutex<Option<Turn>>);

impl Budget {
    fn with<T>(&self, wait: Wait, act: impl FnOnce(&mut Turn, Instant) -> T) -> T {
        let now = Instant::now();
        let mut slot = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        act(turn_of(&mut slot, wait, now), now)
    }

    /// 這一句用掉多少。
    pub fn spent(&self, wait: Wait) -> Spent {
        self.with(wait, |held, _| held.spent)
    }

    /// 開始等：回最晚等到什麼時候，丟掉 [`Waiting`] 就算等完。額度用光了回 `None`。
    pub fn start(&self, wait: Wait) -> Option<(Instant, Waiting<'_>)> {
        let (until, turn) = self.with(wait, |held, now| {
            held.start(now).map(|until| (until, held.turn))
        })?;
        Some((until, Waiting { budget: self, turn }))
    }

    /// 從 `since` 到現在花在建立一條沒連成的連線上：扣額度，不算等過重連。別的呼叫同時在等的那一段不重複扣。
    pub fn charge(&self, wait: Wait, since: Instant) {
        self.with(wait, |held, now| held.charge(since, now));
    }
}

/// 正在等；丟掉就算等完。
pub struct Waiting<'a> {
    budget: &'a Budget,
    turn: u64,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        let mut slot = self.budget.0.lock().unwrap_or_else(PoisonError::into_inner);
        // 已經換到下一句的不動：那一句的帳是新的。
        if let Some(held) = slot.as_mut().filter(|held| held.turn == self.turn) {
            held.stop(Instant::now());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECOND: Duration = Duration::from_secs(1);

    fn wait(turn: u64, seconds: u32) -> Wait {
        Wait {
            turn,
            left: seconds * SECOND,
        }
    }

    #[test]
    fn 同時在等的只算一次_等完用光_新的一句重新給() {
        let (mut slot, t0) = (None, Instant::now());
        let first = turn_of(&mut slot, wait(1, 10), t0).start(t0);
        let t4 = t0 + 4 * SECOND;
        let second = turn_of(&mut slot, wait(1, 10), t4).start(t4);
        assert_eq!(first, Some(t0 + 10 * SECOND));
        assert_eq!(second, first, "晚來的等到同一個時候");
        let t10 = t0 + 10 * SECOND;
        let held = turn_of(&mut slot, wait(1, 10), t10);
        held.stop(t10);
        held.stop(t10);
        assert_eq!(
            (held.spent.left, held.spent.waited),
            (Duration::ZERO, 10 * SECOND)
        );
        assert_eq!(held.start(t10), None, "用光了不再等");
        assert!(
            turn_of(&mut slot, wait(2, 10), t10).start(t10).is_some(),
            "新的一句重新給"
        );
    }

    #[test]
    fn 沒在等的時間不算_剩的額度以小的為準() {
        let (mut slot, t0) = (None, Instant::now());
        let held = turn_of(&mut slot, wait(1, 10), t0);
        held.start(t0);
        held.stop(t0 + SECOND);
        let later = t0 + 30 * SECOND;
        assert_eq!(
            turn_of(&mut slot, wait(1, 10), later).spent.left,
            9 * SECOND
        );
        assert_eq!(turn_of(&mut slot, wait(1, 3), later).spent.left, 3 * SECOND);
        let held = turn_of(&mut slot, wait(1, 10), later);
        assert_eq!(held.spent.left, 3 * SECOND, "不會變回去");
    }

    #[test]
    fn 連不成的時間扣額度但不算等過_跟等的重疊那一段不重複扣() {
        let (mut slot, t0) = (None, Instant::now());
        let t2 = t0 + 2 * SECOND;
        let held = turn_of(&mut slot, wait(1, 10), t2);
        held.charge(t0, t2);
        assert_eq!(
            (held.spent.left, held.spent.waited),
            (8 * SECOND, Duration::ZERO)
        );
        held.start(t2);
        let t5 = t0 + 5 * SECOND;
        let held = turn_of(&mut slot, wait(1, 10), t5);
        held.charge(t2, t5);
        held.stop(t5);
        assert_eq!(held.spent.left, 5 * SECOND);
    }

    #[test]
    fn 舊的一句還沒跑完的呼叫_用現在這一句的帳() {
        let (mut slot, t0) = (None, Instant::now());
        turn_of(&mut slot, wait(1, 10), t0).start(t0);
        let t5 = t0 + 5 * SECOND;
        assert_eq!(turn_of(&mut slot, wait(2, 10), t5).spent.left, 10 * SECOND);
        let held = turn_of(&mut slot, wait(1, 1), t5);
        assert_eq!((held.turn, held.spent.left), (2, 10 * SECOND));
    }

    #[test]
    fn 換到下一句之後_上一句等完不動新的帳() {
        let budget = Budget::default();
        let (_, old) = budget.start(wait(1, 10)).expect("有額度");
        let (_, new) = budget.start(wait(2, 10)).expect("有額度");
        drop(old);
        let waiting = |budget: &Budget| budget.0.lock().expect("鎖").as_ref().map(|t| t.waiting);
        assert_eq!(waiting(&budget), Some(1));
        drop(new);
        assert_eq!(waiting(&budget), Some(0));
    }
}
