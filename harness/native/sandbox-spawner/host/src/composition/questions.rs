//! 「結果不明」的問題簿：問過哪幾題、每一題列了哪幾筆、第一份收下的回答是什麼。只做計算，不碰日誌、橋與時鐘，隨機值由呼叫端傳入。
//!
//! - 第一份收得下的回答就定案，之後的只會得到 [`UnknownOutcome::Repeated`]、[`UnknownOutcome::Answered`] 或 [`UnknownOutcome::Stale`]。
//! - 一份回答要剛好是那一題的清單，整份一起收或一起拒。
//! - 還沒答的題不作廢：它的中斷還掛著，作廢就永遠答不了。要清只有 [`Questions::clear`]（葉子斷線，中斷跟著沒了）。

use nexus_sandbox_spawner::supervisor_protocol::{Answered, Choice, Receipt, UnknownOutcome};

/// 最多留幾題。
pub const MAX_QUESTIONS: usize = 256;

/// 日誌裡的一次工具呼叫。`call_id` 照日誌原文，不一定是合法的 UTF-8。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Call {
    pub log: Vec<u8>,
    pub seq: u64,
    pub call_id: Vec<u8>,
    pub tool: Vec<u8>,
}

/// 清單上的一筆。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Item {
    /// 送出去了、沒有確定結果的呼叫。
    Call(Call),
    /// 這一份日誌讀不到，裡面可能有結果不明的呼叫。回答時 `seq` 填 0，不能選「再做一次」。
    Unreadable { log: Vec<u8> },
}

impl Item {
    /// 認這一筆的鍵：日誌與序號。
    fn key(&self) -> (&[u8], u64) {
        match self {
            Item::Call(call) => (&call.log, call.seq),
            Item::Unreadable { log } => (log, 0),
        }
    }

    /// 兩筆講到同一件事：鍵相同，或其中一筆是整份讀不到、另一筆在那一份裡。
    fn overlaps(&self, other: &Item) -> bool {
        let whole = |item: &Item| matches!(item, Item::Unreadable { .. });
        let ((log, seq), (other_log, other_seq)) = (self.key(), other.key());
        log == other_log && (seq == other_seq || whole(self) || whole(other))
    }
}

/// 收下的那一份。`answers` 照開題時的清單排，每一筆的 `call_id` 與工具名是開題時給的，不從回答來。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Recorded {
    pub question: String,
    /// 被這一題擋下的每一筆呼叫。
    pub currents: Vec<Call>,
    pub answers: Vec<(Item, Choice)>,
}

struct Question {
    id: String,
    items: Vec<Item>,
    currents: Vec<Call>,
    /// 收下的選擇，跟 `items` 同順序；還沒答是 `None`。
    choices: Option<Vec<Choice>>,
}

/// 照開題的順序放。
#[derive(Default)]
pub struct Questions(Vec<Question>);

impl Questions {
    /// 為 `current` 被 `items` 擋下開一題，回編號（`random` 的 32 個小寫十六進位字元）。
    ///
    /// 有一題還沒答、清單相同（不看順序）就回那一題，把 `current` 加進去。以下不開，回 `None`：清單跟還沒答的題只有部分重疊；
    /// 清單是空的，或有兩筆同鍵（分不出回答是哪一筆的）；[`MAX_QUESTIONS`] 題全都還沒答。滿了而有答過的，丟掉最早開的那一題答過的。
    pub fn open(&mut self, items: Vec<Item>, current: Call, random: [u8; 16]) -> Option<String> {
        let repeats =
            |(at, item): (usize, &Item)| items[..at].iter().any(|i| i.key() == item.key());
        if items.is_empty() || items.iter().enumerate().any(repeats) {
            return None;
        }
        let same = |question: &Question| {
            question.items.len() == items.len() && items.iter().all(|i| question.items.contains(i))
        };
        let mut waiting = self.0.iter_mut().filter(|q| q.choices.is_none());
        if let Some(question) = waiting.find(|question| same(question)) {
            if !question.currents.contains(&current) {
                question.currents.push(current);
            }
            return Some(question.id.clone());
        }
        let touches = |question: &Question| {
            let mut theirs = question.items.iter();
            theirs.any(|theirs| items.iter().any(|item| item.overlaps(theirs)))
        };
        if self.0.iter().any(|q| q.choices.is_none() && touches(q)) {
            return None;
        }
        if self.0.len() >= MAX_QUESTIONS {
            let oldest = self.0.iter().position(|q| q.choices.is_some())?;
            self.0.remove(oldest);
        }
        let id: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        self.0.push(Question {
            id: id.clone(),
            items,
            currents: vec![current],
            choices: None,
        });
        Some(id)
    }

    /// 收一份回答。`_interrupt_id` 不記、不比對：同一題可能掛在兩顆中斷上，從哪一顆答都是同一題。
    pub fn answer(
        &mut self,
        question: &[u8],
        _interrupt_id: &[u8],
        answers: &[Answered],
    ) -> Receipt {
        let found = self.0.iter_mut().find(|q| q.id.as_bytes() == question);
        Receipt::UnknownOutcome {
            question: question.to_vec(),
            result: found.map_or(UnknownOutcome::Stale, |question| question.settle(answers)),
        }
    }

    /// 這一題收下的那一份；沒有這一題或還沒答是 `None`。
    pub fn recorded(&self, question: &str) -> Option<Recorded> {
        let question = self.0.iter().find(|q| q.id == question)?;
        let choices = question.choices.as_ref()?;
        Some(Recorded {
            question: question.id.clone(),
            currents: question.currents.clone(),
            answers: question
                .items
                .iter()
                .cloned()
                .zip(choices.iter().copied())
                .collect(),
        })
    }

    /// 全部忘掉；之後拿舊編號來答是 [`UnknownOutcome::Stale`]。
    pub fn clear(&mut self) {
        self.0.clear();
    }
}

impl Question {
    fn settle(&mut self, answers: &[Answered]) -> UnknownOutcome {
        let Some(choices) = self.choices_from(answers) else {
            return UnknownOutcome::Stale;
        };
        match &self.choices {
            None => {
                self.choices = Some(choices);
                UnknownOutcome::Recorded
            }
            Some(first) if *first == choices => UnknownOutcome::Repeated,
            Some(first) => UnknownOutcome::Answered {
                choices: answers
                    .iter()
                    .filter_map(|answer| {
                        let at = self
                            .items
                            .iter()
                            .position(|item| item.key() == key(answer))?;
                        Some(first[at])
                    })
                    .collect(),
            },
        }
    }

    /// 把回答排成清單的順序。不是剛好這張清單，或對讀不到的日誌選了「再做一次」，就是 `None`。
    /// 清單上沒有兩筆同鍵，所以筆數相同、每一筆都找得到回答，就不會有多的或重複的。
    fn choices_from(&self, answers: &[Answered]) -> Option<Vec<Choice>> {
        if answers.len() != self.items.len() {
            return None;
        }
        let choice = |item: &Item| {
            let answer = answers.iter().find(|answer| key(answer) == item.key())?;
            let redo_unread =
                matches!(item, Item::Unreadable { .. }) && answer.choice == Choice::Redo;
            (!redo_unread).then_some(answer.choice)
        };
        self.items.iter().map(choice).collect()
    }
}

fn key(answer: &Answered) -> (&[u8], u64) {
    (&answer.log, answer.seq)
}

#[cfg(test)]
mod tests {
    use super::*;
    use Choice::{Done, Redo, Stop};

    fn call(log: &str, seq: u64, call_id: &str) -> Call {
        Call {
            log: log.into(),
            seq,
            call_id: call_id.into(),
            tool: b"mcp__docs__write".to_vec(),
        }
    }

    fn unknown(log: &str, seq: u64) -> Item {
        Item::Call(call(log, seq, "old"))
    }

    fn unreadable(log: &str) -> Item {
        Item::Unreadable { log: log.into() }
    }

    fn current(seq: u64) -> Call {
        call("now", seq, "new")
    }

    fn answers(list: &[(&str, u64, Choice)]) -> Vec<Answered> {
        list.iter()
            .map(|(log, seq, choice)| Answered {
                log: log.as_bytes().to_vec(),
                seq: *seq,
                choice: *choice,
            })
            .collect()
    }

    /// 答一份，只看結果；回條的問題編號要原樣帶回。
    fn answer(book: &mut Questions, id: &str, list: &[(&str, u64, Choice)]) -> UnknownOutcome {
        match book.answer(id.as_bytes(), b"i-1", &answers(list)) {
            Receipt::UnknownOutcome { question, result } => {
                assert_eq!(question, id.as_bytes());
                result
            }
            other => panic!("不是結果不明的回條：{other:?}"),
        }
    }

    /// 一題兩筆：`a` 的第 1 行與 `b` 的第 2 行。
    fn two() -> (Questions, String) {
        let mut book = Questions::default();
        let id = book
            .open(vec![unknown("a", 1), unknown("b", 2)], current(9), [1; 16])
            .unwrap();
        (book, id)
    }

    #[test]
    fn the_question_id_is_the_random_bytes_in_lowercase_hex() {
        let mut book = Questions::default();
        let random = [
            0, 1, 0x0a, 0xff, 4, 5, 6, 7, 8, 9, 0xab, 0xcd, 0xef, 0x10, 0x20, 0x30,
        ];
        let id = book.open(vec![unknown("a", 1)], current(9), random);
        assert_eq!(id.as_deref(), Some("00010aff040506070809abcdef102030"));
    }

    #[test]
    fn the_first_answer_is_kept_and_later_ones_are_told_what_it_was() {
        let (mut book, id) = two();
        let first = [("b", 2, Redo), ("a", 1, Done)];
        assert_eq!(answer(&mut book, &id, &first), UnknownOutcome::Recorded);
        assert_eq!(answer(&mut book, &id, &first), UnknownOutcome::Repeated);
        let reordered = [("a", 1, Done), ("b", 2, Redo)];
        assert_eq!(answer(&mut book, &id, &reordered), UnknownOutcome::Repeated);
        for (late, choices) in [
            ([("b", 2, Stop), ("a", 1, Done)], vec![Redo, Done]),
            ([("a", 1, Stop), ("b", 2, Redo)], vec![Done, Redo]),
        ] {
            assert_eq!(
                answer(&mut book, &id, &late),
                UnknownOutcome::Answered { choices }
            );
        }
        assert_eq!(answer(&mut book, &id, &first), UnknownOutcome::Repeated);
    }

    #[test]
    fn a_list_that_is_not_exactly_the_question_is_stale_and_changes_nothing() {
        let (mut book, id) = two();
        let other = book
            .open(vec![unknown("c", 1)], current(9), [2; 16])
            .unwrap();
        let wrong: [&[(&str, u64, Choice)]; 7] = [
            &[],
            &[("a", 1, Done)],
            &[("a", 1, Done), ("b", 2, Done), ("c", 1, Done)],
            &[("a", 1, Done), ("a", 1, Done)],
            &[("a", 1, Done), ("b", 2, Done), ("b", 2, Done)],
            &[("a", 1, Done), ("b", 3, Done)],
            &[("a", 1, Done), ("c", 2, Done)],
        ];
        for list in wrong {
            assert_eq!(
                answer(&mut book, &id, list),
                UnknownOutcome::Stale,
                "{list:?}"
            );
        }
        let right = [("a", 1, Done), ("b", 2, Done)];
        assert_eq!(answer(&mut book, &other, &right), UnknownOutcome::Stale);
        assert_eq!(answer(&mut book, "no-such", &right), UnknownOutcome::Stale);
        assert_eq!(book.recorded(&id), None);
        assert_eq!(answer(&mut book, &id, &right), UnknownOutcome::Recorded);
        // 答過之後對不上的照樣是 `stale`，不說出記下的選擇。
        for list in wrong {
            assert_eq!(
                answer(&mut book, &id, list),
                UnknownOutcome::Stale,
                "{list:?}"
            );
        }
    }

    #[test]
    fn the_same_answer_from_another_interrupt_is_a_repeat() {
        let (mut book, id) = two();
        let list = answers(&[("a", 1, Redo), ("b", 2, Stop)]);
        let mut from = |interrupt: &[u8]| match book.answer(id.as_bytes(), interrupt, &list) {
            Receipt::UnknownOutcome { result, .. } => result,
            other => panic!("{other:?}"),
        };
        assert_eq!(from(b"i-1"), UnknownOutcome::Recorded);
        assert_eq!(from(b"i-2"), UnknownOutcome::Repeated);
    }

    #[test]
    fn two_calls_stopped_by_the_same_list_share_one_question() {
        let (mut book, id) = two();
        let reordered = vec![unknown("b", 2), unknown("a", 1)];
        for (seq, random) in [(10, [2; 16]), (9, [3; 16]), (10, [4; 16])] {
            assert_eq!(
                book.open(reordered.clone(), current(seq), random),
                Some(id.clone())
            );
        }
        let first = [("a", 1, Redo), ("b", 2, Stop)];
        assert_eq!(answer(&mut book, &id, &first), UnknownOutcome::Recorded);
        assert!(matches!(
            answer(&mut book, &id, &[("a", 1, Done), ("b", 2, Stop)]),
            UnknownOutcome::Answered { .. }
        ));
        assert_eq!(
            book.recorded(&id),
            Some(Recorded {
                question: "01".repeat(16),
                currents: vec![current(9), current(10)],
                answers: vec![(unknown("a", 1), Redo), (unknown("b", 2), Stop)],
            })
        );
    }

    #[test]
    fn an_answered_question_is_not_reused_for_the_same_list() {
        let (mut book, id) = two();
        let list = [("a", 1, Stop), ("b", 2, Stop)];
        answer(&mut book, &id, &list);
        let items = vec![unknown("a", 1), unknown("b", 2)];
        let again = book.open(items, current(10), [2; 16]).unwrap();
        assert_ne!(again, id);
        assert_eq!(answer(&mut book, &again, &list), UnknownOutcome::Recorded);
        assert_eq!(book.recorded(&id).unwrap().currents, [current(9)]);
    }

    #[test]
    fn a_list_that_overlaps_a_waiting_question_does_not_open() {
        let (mut book, id) = two();
        for items in [
            vec![unknown("a", 1)],
            vec![unknown("a", 1), unknown("c", 3)],
            vec![unknown("a", 1), unknown("b", 2), unknown("c", 3)],
            // 鍵一樣而內容不同。
            vec![Item::Call(call("a", 1, "else")), unknown("b", 2)],
            // 整份讀不到，裡面可能就有問過的那一筆。
            vec![unreadable("a")],
        ] {
            assert_eq!(
                book.open(items.clone(), current(10), [2; 16]),
                None,
                "{items:?}"
            );
        }
        let unread = book.open(vec![unreadable("u")], current(9), [3; 16]);
        assert!(unread.is_some());
        assert_eq!(book.open(vec![unknown("u", 7)], current(10), [4; 16]), None);
        let apart = book.open(vec![unknown("a", 2)], current(10), [5; 16]);
        assert!(apart.is_some(), "同一份日誌的別筆不算重疊");

        let list = [("a", 1, Done), ("b", 2, Done)];
        assert_eq!(answer(&mut book, &id, &list), UnknownOutcome::Recorded);
        assert_eq!(book.recorded(&id).unwrap().currents, [current(9)]);
        let after = book.open(vec![unknown("a", 1)], current(10), [6; 16]);
        assert!(after.is_some(), "答過的題不擋新題");
    }

    #[test]
    fn an_empty_or_ambiguous_list_does_not_open() {
        let mut book = Questions::default();
        for items in [
            vec![],
            vec![unknown("a", 1), unknown("a", 1)],
            vec![unreadable("a"), unknown("a", 0)],
        ] {
            assert_eq!(book.open(items, current(9), [1; 16]), None);
        }
    }

    #[test]
    fn a_log_that_cannot_be_read_can_be_done_or_stopped_but_not_redone() {
        for choice in [Done, Stop] {
            let mut book = Questions::default();
            let items = vec![unknown("a", 1), unreadable("b")];
            let id = book.open(items, current(9), [1; 16]).unwrap();
            let redo = [("a", 1, Redo), ("b", 0, Redo)];
            assert_eq!(answer(&mut book, &id, &redo), UnknownOutcome::Stale);
            let list = [("a", 1, Redo), ("b", 0, choice)];
            assert_eq!(answer(&mut book, &id, &list), UnknownOutcome::Recorded);
            assert_eq!(answer(&mut book, &id, &redo), UnknownOutcome::Stale);
            assert_eq!(
                book.recorded(&id).unwrap().answers,
                [(unknown("a", 1), Redo), (unreadable("b"), choice)]
            );
        }
    }

    #[test]
    fn the_same_call_id_in_two_questions_is_told_apart() {
        let mut book = Questions::default();
        let one = book
            .open(vec![unknown("a", 1)], current(9), [1; 16])
            .unwrap();
        let two = book
            .open(vec![unknown("a", 5)], current(9), [2; 16])
            .unwrap();
        assert_eq!(
            answer(&mut book, &one, &[("a", 5, Done)]),
            UnknownOutcome::Stale
        );
        assert_eq!(
            answer(&mut book, &two, &[("a", 5, Done)]),
            UnknownOutcome::Recorded
        );
        assert_eq!(
            answer(&mut book, &one, &[("a", 1, Redo)]),
            UnknownOutcome::Recorded
        );
        assert_eq!(
            book.recorded(&two).unwrap().answers,
            [(unknown("a", 5), Done)]
        );
    }

    #[test]
    fn after_a_clear_the_old_id_is_stale_even_with_the_same_list_open_again() {
        let (mut book, id) = two();
        book.clear();
        let items = vec![unknown("a", 1), unknown("b", 2)];
        let fresh = book.open(items, current(9), [2; 16]).unwrap();
        let list = [("a", 1, Done), ("b", 2, Done)];
        assert_eq!(answer(&mut book, &id, &list), UnknownOutcome::Stale);
        assert_eq!(answer(&mut book, &fresh, &list), UnknownOutcome::Recorded);
    }

    /// 第 `n` 題只有一筆：日誌 `n` 的第 1 行。
    fn fill(book: &mut Questions, n: u8) -> Option<String> {
        let mut random = [0; 16];
        random[0] = n;
        book.open(vec![unknown(&n.to_string(), 1)], current(9), random)
    }

    #[test]
    fn a_full_book_drops_the_oldest_answered_question_and_never_a_waiting_one() {
        let mut book = Questions::default();
        let ids: Vec<String> = (0..=u8::MAX).map(|n| fill(&mut book, n).unwrap()).collect();
        assert_eq!(ids.len(), MAX_QUESTIONS);
        let extra = |book: &mut Questions, n: u8| {
            book.open(vec![unknown("extra", n.into())], current(9), [n; 16])
        };
        assert_eq!(extra(&mut book, 1), None);
        // 答的順序跟開的順序相反：丟的是先開的那一題。
        for n in [7, 3] {
            let log = n.to_string();
            let list = [(log.as_str(), 1, Stop)];
            assert_eq!(answer(&mut book, &ids[n], &list), UnknownOutcome::Recorded);
        }
        assert!(extra(&mut book, 2).is_some());
        assert_eq!(book.recorded(&ids[3]), None);
        assert!(book.recorded(&ids[7]).is_some());
        assert_eq!(
            answer(&mut book, &ids[3], &[("3", 1, Stop)]),
            UnknownOutcome::Stale
        );
        assert_eq!(
            answer(&mut book, &ids[0], &[("0", 1, Stop)]),
            UnknownOutcome::Recorded
        );
    }
}
