//! 寫入日誌之前的那一道：`approval/decided` 的結局是 `allowed-once` 時，那個 `id` 要收過人的核准，否則整批不收。
//! 在日誌的寫入執行緒上判（[`super::log_port`]），只有開了核准帳本才有。
//!
//! - 收一批的條件：以換行結尾，而且每一行 `approval/decided` 都解得開；`allowed-once` 的那幾行，`id` 是字串，而且
//!   收過人的核准，或來源日誌裡有同一個 `seq`、`id` 的 `allowed-once`。
//! - 收下的一批裡，每個 `decided` 的 `id` 收過的核准都用掉，不論結局。不收的一批什麼都不用掉。
//! - 核准最多留 256 筆，滿了丟最舊的；葉子斷線全丟。
//! - 來源日誌只有分叉出來的新日誌有（[`Source`]）。

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};

use super::approval_port::{keep, parse_line};
use crate::session_log::{is_approval_decided_line, read_log};

/// 分叉的來源日誌：`<會話根>/<project>/<來源的會話目錄>/<世代檔>`，header 的 `id` 要是 `id`。
#[derive(Debug, Clone)]
pub struct Source {
    pub directory: PathBuf,
    pub log: PathBuf,
    pub id: String,
}

impl Source {
    /// 來源裡每一顆 `allowed-once` 的 `(seq, id)`。目錄或檔是符號連結、讀不出來、`id` 不符都回錯。
    fn allowed(&self) -> Result<HashSet<(u64, String)>, String> {
        let kind = |path: &Path| {
            std::fs::symlink_metadata(path)
                .map(|found| found.file_type())
                .map_err(|error| format!("來源日誌讀不到：{error}"))
        };
        if !kind(&self.directory)?.is_dir() {
            return Err("來源的會話目錄不是目錄".to_string());
        }
        if !kind(&self.log)?.is_file() {
            return Err("來源日誌不是一般的檔".to_string());
        }
        let (header, prefix) = read_log(&self.log, &self.id)
            .map_err(|error| format!("來源日誌讀不出來：{error:?}"))?;
        let bytes = std::fs::read(&self.log).map_err(|error| format!("來源日誌讀不到：{error}"))?;
        let body = bytes
            .get(header as usize..(header + prefix.valid_bytes) as usize)
            .ok_or("來源日誌在讀的時候變短了")?;
        Ok(body
            .split(|&byte| byte == b'\n')
            .filter(|line| is_approval_decided_line(line))
            .filter_map(|line| parse_line(line).ok())
            .filter(|event| event["data"]["outcome"] == "allowed-once")
            .filter_map(|event| {
                let id = event["data"]["id"].as_str()?.to_owned();
                Some((event["seq"].as_u64()?, id))
            })
            .collect())
    }
}

#[derive(Default)]
pub struct Gate {
    approved: VecDeque<String>,
}

impl Gate {
    /// 監督行程轉來的：前台收到人核准了 `interrupt_id`。
    pub fn approved(&mut self, interrupt_id: &[u8]) {
        let id = String::from_utf8_lossy(interrupt_id).into_owned();
        keep(&mut self.approved, id);
    }

    pub fn disconnected(&mut self) {
        self.approved.clear();
    }

    /// 這一批收不收。不收回原因。
    pub fn admit(&mut self, batch: &[u8], source: Option<&Source>) -> Result<(), String> {
        if !batch.is_empty() && !batch.ends_with(b"\n") {
            return Err("這一批不是以換行結尾".to_string());
        }
        let mut used: HashSet<String> = HashSet::new();
        let mut inherited = None;
        for line in batch.split(|&byte| byte == b'\n') {
            if !is_approval_decided_line(line) {
                continue;
            }
            let event = parse_line(line).map_err(|_| "approval/decided 那一行解不開")?;
            let id = event["data"]["id"].as_str();
            if event["data"]["outcome"] != "allowed-once" {
                used.extend(id.map(str::to_owned));
                continue;
            }
            let id = id.ok_or("allowed-once 沒有字串的 id")?.to_owned();
            if self.approved.contains(&id) && !used.contains(&id) {
                used.insert(id);
                continue;
            }
            let refused = || format!("{id} 是 allowed-once，但沒收過人的核准");
            let Some(source) = source else {
                return Err(refused());
            };
            if inherited.is_none() {
                inherited = Some(source.allowed()?);
            }
            let seq = event["seq"].as_u64().ok_or_else(refused)?;
            if !inherited
                .as_ref()
                .is_some_and(|found| found.contains(&(seq, id.clone())))
            {
                return Err(refused());
            }
        }
        self.approved.retain(|approved| !used.contains(approved));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decided_line(seq: u64, id: &str, outcome: &str) -> String {
        let line = serde_json::json!({
            "type": "approval/decided", "seq": seq, "time": 1,
            "data": { "id": id, "outcome": outcome }
        });
        format!("{line}\n")
    }

    fn allowed(seq: u64, id: &str) -> String {
        decided_line(seq, id, "allowed-once")
    }

    fn admit(gate: &mut Gate, batch: &str) -> Result<(), String> {
        gate.admit(batch.as_bytes(), None)
    }

    fn approving(ids: &[&str]) -> Gate {
        let mut gate = Gate::default();
        for id in ids {
            gate.approved(id.as_bytes());
        }
        gate
    }

    #[test]
    fn only_an_approved_id_may_be_decided_allowed_once() {
        let mut gate = approving(&["a"]);
        assert!(admit(&mut gate, &allowed(0, "b")).is_err());
        assert_eq!(admit(&mut gate, &decided_line(0, "b", "rejected")), Ok(()));
        assert_eq!(admit(&mut gate, &allowed(0, "a")), Ok(()));
        assert!(admit(&mut gate, &allowed(1, "a")).is_err());
    }

    #[test]
    fn any_outcome_uses_the_approval_up() {
        let mut gate = approving(&["a", "b"]);
        assert_eq!(admit(&mut gate, &decided_line(0, "a", "cancelled")), Ok(()));
        assert!(admit(&mut gate, &allowed(1, "a")).is_err());
        let same_batch = decided_line(1, "b", "rejected") + &allowed(2, "b");
        assert!(admit(&mut gate, &same_batch).is_err());
        assert!(admit(&mut gate, &(allowed(1, "b") + &allowed(2, "b"))).is_err());
        assert_eq!(admit(&mut gate, &allowed(1, "b")), Ok(()));
    }

    #[test]
    fn a_batch_that_is_refused_uses_nothing_up() {
        let mut gate = approving(&["a"]);
        assert!(admit(&mut gate, &(allowed(0, "a") + &allowed(1, "b"))).is_err());
        assert_eq!(admit(&mut gate, &allowed(0, "a")), Ok(()));
    }

    #[test]
    fn a_batch_has_to_end_on_a_line() {
        let mut gate = approving(&["a"]);
        assert_eq!(admit(&mut gate, ""), Ok(()));
        let line = allowed(0, "a");
        assert!(admit(&mut gate, line.trim_end()).is_err());
        assert!(admit(&mut gate, "{\"type\":\"turn/start\"}").is_err());
        assert_eq!(admit(&mut gate, "{\"type\":\"turn/start\"}\n"), Ok(()));
    }

    #[test]
    fn only_decisions_are_looked_at() {
        let other = r#"{"type":"turn/start","data":{"id":"a","outcome":"allowed-once"}}"#;
        assert_eq!(admit(&mut Gate::default(), &format!("{other}\n")), Ok(()));
    }

    #[test]
    fn another_spelling_of_a_decision_is_still_a_decision() {
        let spellings = [
            r#"{"type":"approval/decided","data":{"id":"a","outcome":"allowed-once"}}"#,
            r#"{"type":"approval\/decided","data":{"id":"a","outcome":"allowed-once"}}"#,
            r#"{"type":"x","type":"approval/decided","data":{"id":"a","outcome":"allowed-once"}}"#,
            r#"{"type":"approval/decided","data":{"id":"a","outcome":"rejected","outcome":"allowed-once"}}"#,
            r#"{"type":"approval/decided","data":{},"data":{"id":"a","outcome":"allowed-once"}}"#,
        ];
        for line in spellings {
            let outcome = admit(&mut Gate::default(), &format!("{line}\n"));
            assert!(outcome.is_err(), "{line}");
        }
        let overwritten = r#"{"type":"approval/decided","data":{"id":"a","outcome":"allowed-once","outcome":"rejected","note":"\ud800"}}"#;
        assert_eq!(
            admit(&mut Gate::default(), &format!("{overwritten}\n")),
            Ok(())
        );
    }

    #[test]
    fn a_decision_that_cannot_be_read_is_refused() {
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        let line = format!(
            r#"{{"type":"approval/decided","data":{{"id":"a","outcome":"rejected","x":{deep}}}}}"#
        );
        assert!(is_approval_decided_line(line.as_bytes()));
        let why = admit(&mut approving(&["a"]), &format!("{line}\n"));
        assert_eq!(why, Err("approval/decided 那一行解不開".to_string()));
    }

    #[test]
    fn an_allowed_once_needs_a_string_id() {
        let line = r#"{"type":"approval/decided","data":{"id":1,"outcome":"allowed-once"}}"#;
        let why = admit(&mut approving(&["1"]), &format!("{line}\n"));
        assert_eq!(why, Err("allowed-once 沒有字串的 id".to_string()));
    }

    #[test]
    fn the_oldest_approval_is_forgotten_and_a_disconnect_forgets_all() {
        let ids: Vec<String> = (0..=256).map(|n| n.to_string()).collect();
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        let mut gate = approving(&ids);
        assert!(admit(&mut gate, &allowed(0, "0")).is_err());
        assert_eq!(admit(&mut gate, &allowed(0, "1")), Ok(()));
        assert_eq!(admit(&mut gate, &allowed(0, "256")), Ok(()));
        gate.disconnected();
        assert!(admit(&mut gate, &allowed(0, "2")).is_err());
    }

    struct Forked {
        root: PathBuf,
        source: Source,
    }

    impl Drop for Forked {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// 來源日誌裡：`seq` 0 是 `a` 的 `allowed-once`，1 是 `b` 的 `rejected`，2 是別種事件、帶 `c` 的
    /// `allowed-once`，3 的 `id` 是數字，4 的 `e` 深到解不開，5 的 `seq` 寫成 `5.0`，最後是 `d` 的、沒有換行。
    fn forked(tag: &str) -> Forked {
        let root = std::env::temp_dir().join(format!("ngate-{tag}-{}", std::process::id()));
        let directory = root.join("parent");
        std::fs::create_dir_all(&directory).unwrap();
        let log = directory.join("session.v56.jsonl");
        let header = "{\"type\":\"session\",\"version\":56,\"id\":\"p\",\"createdAt\":1}\n";
        let other = serde_json::json!({
            "type": "turn/start", "seq": 2, "time": 1,
            "data": { "id": "c", "outcome": "allowed-once" }
        });
        let numbered = serde_json::json!({
            "type": "approval/decided", "seq": 3, "time": 1,
            "data": { "id": 9, "outcome": "allowed-once" }
        });
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        let unreadable = format!(
            r#"{{"type":"approval/decided","seq":4,"time":1,"data":{{"id":"e","outcome":"allowed-once","x":{deep}}}}}"#
        );
        let fractional = r#"{"type":"approval/decided","seq":5.0,"time":1,"data":{"id":"f","outcome":"allowed-once"}}"#;
        let torn = allowed(6, "d");
        let body = format!(
            "{}{}{other}\n{numbered}\n{unreadable}\n{fractional}\n{}",
            allowed(0, "a"),
            decided_line(1, "b", "rejected"),
            torn.trim_end()
        );
        std::fs::write(&log, format!("{header}{body}")).unwrap();
        let source = Source {
            directory,
            log,
            id: "p".to_string(),
        };
        Forked { root, source }
    }

    fn inherit(source: &Source, batch: &str) -> Result<(), String> {
        Gate::default().admit(batch.as_bytes(), Some(source))
    }

    #[test]
    fn a_fork_may_repeat_what_its_source_allowed() {
        let forked = forked("repeat");
        let source = &forked.source;
        assert_eq!(inherit(source, &allowed(0, "a")), Ok(()));
        for (seq, id) in [
            (1, "a"),
            (0, "x"),
            (1, "b"),
            (2, "c"),
            (4, "e"),
            (5, "f"),
            (6, "d"),
        ] {
            assert!(inherit(source, &allowed(seq, id)).is_err(), "{seq} {id}");
        }
        let unnumbered =
            r#"{"type":"approval/decided","data":{"id":"a","outcome":"allowed-once"}}"#;
        assert!(inherit(source, &format!("{unnumbered}\n")).is_err());
        assert_eq!(
            inherit(source, &allowed(0, "a")),
            Ok(()),
            "解不開的那一行只是不算"
        );
    }

    #[test]
    fn a_source_that_cannot_be_trusted_allows_nothing() {
        let forked = forked("untrusted");
        let source = &forked.source;
        let batch = allowed(0, "a");
        let refused = |source: Source, want: &str| {
            let why = inherit(&source, &batch).unwrap_err();
            assert!(why.contains(want), "{why}");
        };
        let with = |change: &dyn Fn(&mut Source)| {
            let mut changed = source.clone();
            change(&mut changed);
            changed
        };

        refused(with(&|s| s.id = "other".into()), "讀不出來");
        refused(with(&|s| s.log = s.directory.join("no-such")), "讀不到");
        refused(with(&|s| s.directory = s.log.join("no-such")), "讀不到");
        refused(with(&|s| s.log = s.directory.clone()), "不是一般的檔");
        refused(with(&|s| s.directory = s.log.clone()), "不是目錄");

        let linked_directory = forked.root.join("linked");
        std::os::unix::fs::symlink(&source.directory, &linked_directory).unwrap();
        refused(
            with(&|s| {
                s.directory = linked_directory.clone();
                s.log = linked_directory.join("session.v56.jsonl");
            }),
            "不是目錄",
        );
        let linked_log = source.directory.join("linked.jsonl");
        std::os::unix::fs::symlink(&source.log, &linked_log).unwrap();
        refused(with(&|s| s.log = linked_log.clone()), "不是一般的檔");

        assert_eq!(inherit(source, &batch), Ok(()));
    }

    #[test]
    fn a_source_is_read_only_when_it_is_needed() {
        let missing = Source {
            directory: PathBuf::from("/no/such"),
            log: PathBuf::from("/no/such/log"),
            id: "p".to_string(),
        };
        let mut gate = approving(&["a"]);
        let batch = allowed(0, "a") + &decided_line(1, "b", "rejected");
        assert_eq!(gate.admit(batch.as_bytes(), Some(&missing)), Ok(()));
    }
}
