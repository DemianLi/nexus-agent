//! 全機的**模型請求並行閘**（`--model-requests`）：per-thread 下每條對話一個行程，行程內各數各的就不是全機了，所以計數與隊伍放在監督行程。
//! 語意照 `harness/apps/harness/src/request-gate.ts`（single 用的那一份）：
//!
//! - **FIFO**，名額空出來直接交給隊首，不經過「先減再搶」的空窗。
//! - 排隊超過 `--model-request-wait-ms` 的離開隊伍、回 `timed-out`，沒拿到名額；判逾時在這裡，對話行程收到才拋 `LOCAL_CAPACITY`。
//! - 對話行程那一側等待中被中止就送 `cancel`；`release` 與 `cancel` 對不認得的號都不理，所以兩邊交錯（`granted` 還在路上就 `cancel`、
//!   `timed-out` 還在路上就 `cancel`）不會多放出或少收名額：已經拿到的 `cancel` 當成 `release`。
//! - 持有名額或排隊的行程（葉子或組合行程，D278）結束時，收屍那一刻（SIGCHLD 的處理）把它的全部收回，名額交給隊首。
//! - 收不到框的行程（開始收了：stdin 已關或寫端已關）不交名額：交了也送不到，名額會卡到它被收屍。輪到它的那一筆直接丟掉，換下一個。
//!
//! 這裡只管帳，送框與「誰還收得到」由 [`super::Supervisor`] 決定（[`super::Supervisor::on_gate_report`]）。

use super::composition::Composition;
use super::{Conversation, Proc, Supervisor};
use crate::supervisor_protocol::{
    encode_conversation_command, ConversationCommand, ConversationReport,
};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// 一筆名額或排隊的主人：哪個行程（pid）的哪個號。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Ticket {
    pub pid: libc::pid_t,
    pub request: u32,
}

/// 要送給某個行程的回答。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Answer {
    Granted(Ticket),
    TimedOut {
        ticket: Ticket,
        waited: Duration,
        active: u32,
        waiting: u32,
        limit: u32,
    },
}

struct Waiter {
    ticket: Ticket,
    since: Instant,
}

pub(super) struct Gate {
    limit: u32,
    wait: Duration,
    held: Vec<Ticket>,
    queue: VecDeque<Waiter>,
}

impl Gate {
    pub fn new(limit: u32, wait: Duration) -> Gate {
        Gate {
            limit,
            wait,
            held: Vec::new(),
            queue: VecDeque::new(),
        }
    }

    pub fn limit(&self) -> u32 {
        self.limit
    }

    /// 現在有幾個名額在用。
    #[cfg(test)]
    pub fn active(&self) -> usize {
        self.held.len()
    }

    /// 現在有幾個在排隊。
    #[cfg(test)]
    pub fn waiting(&self) -> usize {
        self.queue.len()
    }

    fn known(&self, ticket: Ticket) -> bool {
        self.held.contains(&ticket) || self.queue.iter().any(|w| w.ticket == ticket)
    }

    /// 要一個名額：有空就當場給，沒空就排隊（回 `None`）。同一個號已經拿到或在排的，不理。
    pub fn acquire(&mut self, ticket: Ticket, now: Instant) -> Option<Answer> {
        if self.known(ticket) {
            return None;
        }
        if self.held.len() < self.limit as usize {
            self.held.push(ticket);
            return Some(Answer::Granted(ticket));
        }
        self.queue.push_back(Waiter { ticket, since: now });
        None
    }

    /// `release` 與 `cancel`：在排的離開隊伍，拿到的還回去、交給隊首。不認得的不理。
    pub fn drop_ticket(
        &mut self,
        ticket: Ticket,
        reachable: impl Fn(libc::pid_t) -> bool,
    ) -> Vec<Answer> {
        if let Some(at) = self.queue.iter().position(|w| w.ticket == ticket) {
            self.queue.remove(at);
            return Vec::new();
        }
        let Some(at) = self.held.iter().position(|&t| t == ticket) else {
            return Vec::new();
        };
        self.held.swap_remove(at);
        self.hand_off(reachable)
    }

    /// 這個行程結束了：它排的全部離開隊伍，它拿著的全部收回、交給隊首。
    pub fn forget(
        &mut self,
        pid: libc::pid_t,
        reachable: impl Fn(libc::pid_t) -> bool,
    ) -> Vec<Answer> {
        self.queue.retain(|w| w.ticket.pid != pid);
        let before = self.held.len();
        self.held.retain(|t| t.pid != pid);
        if self.held.len() == before {
            return Vec::new();
        }
        self.hand_off(reachable)
    }

    /// 排到 `now` 已經超過等待上限的，離開隊伍、回逾時。數字照 `request-gate.ts` 的訊息：排隊數把自己算進去。
    pub fn expire(&mut self, now: Instant) -> Vec<Answer> {
        let mut answers = Vec::new();
        while let Some(at) = self.queue.iter().position(|w| w.since + self.wait <= now) {
            let waiting = self.queue.len() as u32;
            let Some(waiter) = self.queue.remove(at) else {
                break;
            };
            answers.push(Answer::TimedOut {
                ticket: waiter.ticket,
                waited: now.saturating_duration_since(waiter.since),
                active: self.held.len() as u32,
                waiting,
                limit: self.limit,
            });
        }
        answers
    }

    /// 最早的逾時時間點：隊伍照排進來的順序，隊首最早。
    pub fn deadline(&self) -> Option<Instant> {
        self.queue.front().map(|w| w.since + self.wait)
    }

    /// 空出來的名額交給隊首；收不到框的（`reachable` 回假）丟掉、換下一個。
    fn hand_off(&mut self, reachable: impl Fn(libc::pid_t) -> bool) -> Vec<Answer> {
        let mut answers = Vec::new();
        while self.held.len() < self.limit as usize {
            let Some(waiter) = self.queue.pop_front() else {
                break;
            };
            if !reachable(waiter.ticket.pid) {
                continue;
            }
            self.held.push(waiter.ticket);
            answers.push(Answer::Granted(waiter.ticket));
        }
        answers
    }
}

/// 這則回報歸閘管（`acquire`、`release`、`cancel`）。
pub(super) fn is_gate_report(report: &ConversationReport) -> bool {
    matches!(
        report,
        ConversationReport::Acquire { .. }
            | ConversationReport::Release { .. }
            | ConversationReport::Cancel { .. }
    )
}

/// 這個 pid 是活著、還收得到框的葉子或組合行程：沒在收（`stop` 是 `None`，`begin_stop` 關了 stdin、`kill_now` 關了寫端）。
fn hears(conversations: &[Conversation], compositions: &[Composition], pid: libc::pid_t) -> bool {
    let open = |proc: &Proc| proc.pid == pid && proc.stop.is_none() && !proc.chan.write_closed();
    conversations.iter().any(|c| open(&c.proc)) || compositions.iter().any(|p| open(&p.proc))
}

impl Supervisor {
    /// 葉子或組合行程送來的 `acquire`、`release`、`cancel`。沒開閘（`hello` 帶 0，照理不會送）的 `acquire` 當場給、不記帳。
    /// 收不到框的行程送來的 `acquire` 不理：它在收了，給了也送不到。
    pub(super) fn on_gate_report(&mut self, pid: libc::pid_t, report: &ConversationReport) {
        let (conversations, compositions) = (&self.conversations, &self.compositions);
        let reachable = |p| hears(conversations, compositions, p);
        let answers = match (self.gate.as_mut(), report) {
            (None, ConversationReport::Acquire { request }) => vec![Answer::Granted(Ticket {
                pid,
                request: *request,
            })],
            (Some(gate), ConversationReport::Acquire { request }) if reachable(pid) => gate
                .acquire(
                    Ticket {
                        pid,
                        request: *request,
                    },
                    Instant::now(),
                )
                .into_iter()
                .collect(),
            (
                Some(gate),
                ConversationReport::Release { request } | ConversationReport::Cancel { request },
            ) => gate.drop_ticket(
                Ticket {
                    pid,
                    request: *request,
                },
                reachable,
            ),
            _ => Vec::new(),
        };
        self.answer(answers);
    }

    /// 排過頭的回 `timed-out`。
    pub(super) fn expire_model_requests(&mut self, now: Instant) {
        let answers = self
            .gate
            .as_mut()
            .map(|gate| gate.expire(now))
            .unwrap_or_default();
        self.answer(answers);
    }

    /// 收屍：這個 pid 拿著的名額全部收回、交給隊首，排的離開隊伍。
    pub(super) fn reclaim_model_requests(&mut self, pid: libc::pid_t) {
        let (conversations, compositions) = (&self.conversations, &self.compositions);
        let answers = self
            .gate
            .as_mut()
            .map(|gate| gate.forget(pid, |p| p != pid && hears(conversations, compositions, p)))
            .unwrap_or_default();
        self.answer(answers);
    }

    fn answer(&mut self, answers: Vec<Answer>) {
        for answer in answers {
            let (pid, command) = match answer {
                Answer::Granted(ticket) => (
                    ticket.pid,
                    ConversationCommand::Granted {
                        request: ticket.request,
                    },
                ),
                Answer::TimedOut {
                    ticket,
                    waited,
                    active,
                    waiting,
                    limit,
                } => (
                    ticket.pid,
                    ConversationCommand::TimedOut {
                        request: ticket.request,
                        waited_ms: waited.as_millis().min(u128::from(u32::MAX)) as u32,
                        active,
                        waiting,
                        limit,
                    },
                ),
            };
            let chan = self
                .conversations
                .iter_mut()
                .map(|c| &mut c.proc)
                .chain(self.compositions.iter_mut().map(|p| &mut p.proc))
                .find(|proc| proc.pid == pid)
                .map(|proc| &mut proc.chan);
            if let Some(chan) = chan {
                chan.send(&encode_conversation_command(&command));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WAIT: Duration = Duration::from_secs(60);

    fn t(pid: libc::pid_t, request: u32) -> Ticket {
        Ticket { pid, request }
    }

    fn all(_: libc::pid_t) -> bool {
        true
    }

    /// 兩個行程同時要：加總不超過上限，第三個排隊；還一個就交給隊首，不先減再搶。
    #[test]
    fn the_sum_over_processes_stays_within_the_limit_and_the_third_waits() {
        let now = Instant::now();
        let mut gate = Gate::new(2, WAIT);
        assert_eq!(gate.acquire(t(1, 1), now), Some(Answer::Granted(t(1, 1))));
        assert_eq!(gate.acquire(t(2, 1), now), Some(Answer::Granted(t(2, 1))));
        assert_eq!(gate.acquire(t(1, 2), now), None);
        assert_eq!(gate.acquire(t(2, 2), now), None);
        assert_eq!((gate.active(), gate.waiting()), (2, 2));
        assert_eq!(
            gate.drop_ticket(t(2, 1), all),
            vec![Answer::Granted(t(1, 2))]
        );
        assert_eq!((gate.active(), gate.waiting()), (2, 1));
        // 同一個號再要一次不理，不會佔第二個位置。
        assert_eq!(gate.acquire(t(1, 2), now), None);
        assert_eq!((gate.active(), gate.waiting()), (2, 1));
    }

    /// 行程結束：它拿著的全部收回、交給隊首，它排的離開隊伍。
    #[test]
    fn a_dead_process_gives_back_every_slot_to_the_head_of_the_queue() {
        let now = Instant::now();
        let mut gate = Gate::new(2, WAIT);
        gate.acquire(t(1, 1), now);
        gate.acquire(t(1, 2), now);
        gate.acquire(t(2, 1), now);
        gate.acquire(t(1, 3), now);
        gate.acquire(t(3, 1), now);
        assert_eq!(
            gate.forget(1, all),
            vec![Answer::Granted(t(2, 1)), Answer::Granted(t(3, 1))]
        );
        assert_eq!((gate.active(), gate.waiting()), (2, 0));
        assert_eq!(gate.forget(1, all), Vec::new());
    }

    /// 交錯：還過的、逾時的、不認得的號不理；已經拿到的 `cancel` 當成還。
    #[test]
    fn crossing_frames_never_free_or_lose_a_slot() {
        let now = Instant::now();
        let mut gate = Gate::new(1, WAIT);
        gate.acquire(t(1, 1), now);
        assert_eq!(gate.drop_ticket(t(1, 9), all), Vec::new());
        assert_eq!(gate.active(), 1);
        gate.acquire(t(2, 1), now);
        // `cancel` 已經拿到的（`granted` 還在路上）：當成還，交給隊首。
        assert_eq!(
            gate.drop_ticket(t(1, 1), all),
            vec![Answer::Granted(t(2, 1))]
        );
        // 再還一次同一個號：不理。
        assert_eq!(gate.drop_ticket(t(1, 1), all), Vec::new());
        assert_eq!(gate.active(), 1);
        // 在排的 `cancel`：離開隊伍，不動名額。
        gate.acquire(t(3, 1), now);
        assert_eq!(gate.drop_ticket(t(3, 1), all), Vec::new());
        assert_eq!((gate.active(), gate.waiting()), (1, 0));
    }

    /// 等超過上限的離開隊伍、回逾時，數字含它自己；沒到的不動。期限是隊首的。
    #[test]
    fn waiting_past_the_limit_times_out_without_a_slot() {
        let start = Instant::now();
        let mut gate = Gate::new(1, WAIT);
        gate.acquire(t(1, 1), start);
        gate.acquire(t(2, 1), start);
        gate.acquire(t(3, 1), start + Duration::from_secs(10));
        assert_eq!(gate.deadline(), Some(start + WAIT));
        assert_eq!(
            gate.expire(start + WAIT - Duration::from_millis(1)),
            Vec::new()
        );
        assert_eq!(
            gate.expire(start + WAIT),
            vec![Answer::TimedOut {
                ticket: t(2, 1),
                waited: WAIT,
                active: 1,
                waiting: 2,
                limit: 1,
            }]
        );
        assert_eq!(
            gate.deadline(),
            Some(start + Duration::from_secs(10) + WAIT)
        );
        // 逾時之後才到的 `cancel`：不認得，不理。
        assert_eq!(gate.drop_ticket(t(2, 1), all), Vec::new());
        assert_eq!((gate.active(), gate.waiting()), (1, 1));
    }

    /// 收不到框的行程輪到時直接丟掉，名額給下一個。
    #[test]
    fn a_waiter_that_can_no_longer_hear_is_skipped() {
        let now = Instant::now();
        let mut gate = Gate::new(1, WAIT);
        gate.acquire(t(1, 1), now);
        gate.acquire(t(2, 1), now);
        gate.acquire(t(3, 1), now);
        assert_eq!(
            gate.drop_ticket(t(1, 1), |pid| pid != 2),
            vec![Answer::Granted(t(3, 1))]
        );
        assert_eq!((gate.active(), gate.waiting()), (1, 0));
    }
}
