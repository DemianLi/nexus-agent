use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::approval_port::{keep, parse_line};
use crate::session_log::{
    format_version, gated_event, is_approval_policy, is_sandbox_mode, latest_older_log,
    read_log_of, GatedEvent,
};

#[derive(Debug, Clone)]
pub struct Source {
    pub directory: PathBuf,
    pub log: PathBuf,
    pub id: String,
}

type Key = (u64, String);

fn key(event: &Value) -> Option<Key> {
    Some((
        event["seq"].as_u64()?,
        event["data"]["id"].as_str()?.to_owned(),
    ))
}

type Question = (Option<Value>, Option<Value>);

fn question(event: &Value) -> Question {
    let data = &event["data"];
    (data.get("toolName").cloned(), data.get("callId").cloned())
}

struct Inherited {
    allowed: HashSet<Key>,
    asked: HashMap<Key, Question>,
}

impl Source {
    /// 來源日誌裡已接受的事件行。還沒接回過的來源只有舊版的檔（冷的來源不轉檔），這一版的檔不在就讀目錄裡最新的舊版。
    pub fn body(&self) -> Result<Vec<u8>, String> {
        let unreadable = |error: std::io::Error| format!("來源日誌讀不到：{error}");
        let kind = |path: &Path| std::fs::symlink_metadata(path).map(|found| found.file_type());
        if !kind(&self.directory).map_err(unreadable)?.is_dir() {
            return Err("來源的會話目錄不是目錄".to_string());
        }
        let (log, version, file) = match kind(&self.log) {
            Ok(file) => (self.log.clone(), format_version(), file),
            Err(error) => {
                let older = match error.kind() {
                    std::io::ErrorKind::NotFound => latest_older_log(&self.directory),
                    _ => Ok(None),
                };
                let (log, version) = older
                    .map_err(unreadable)?
                    .ok_or_else(|| unreadable(error))?;
                let file = kind(&log).map_err(unreadable)?;
                (log, version, file)
            }
        };
        if !file.is_file() {
            return Err("來源日誌不是一般的檔".to_string());
        }
        let (header, prefix) = read_log_of(&log, &self.id, version)
            .map_err(|error| format!("來源日誌讀不出來：{error:?}"))?;
        let bytes = std::fs::read(&log).map_err(unreadable)?;
        bytes
            .get(header as usize..(header + prefix.valid_bytes) as usize)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| "來源日誌在讀的時候變短了".to_string())
    }

    fn read(&self) -> Result<Inherited, String> {
        let body = self.body()?;
        let mut found = Inherited {
            allowed: HashSet::new(),
            asked: HashMap::new(),
        };
        for line in body.split(|&byte| byte == b'\n') {
            let kind = gated_event(line);
            if !matches!(kind, Some(GatedEvent::Asked | GatedEvent::Decided)) {
                continue;
            }
            let Ok(event) = parse_line(line) else {
                continue;
            };
            let Some(key) = key(&event) else {
                continue;
            };
            if kind == Some(GatedEvent::Asked) {
                found.asked.insert(key, question(&event));
            } else if event["data"]["outcome"] == "allowed-once" {
                found.allowed.insert(key);
            }
        }
        Ok(found)
    }
}

fn delegated(data: &Value) -> Result<bool, &'static str> {
    match data.get("source") {
        None => Ok(false),
        Some(source) if source == "delegation" => Ok(true),
        Some(_) => Err("source 不認得"),
    }
}

fn check_value(kind: GatedEvent, data: &Value) -> Result<(), &'static str> {
    match kind {
        GatedEvent::ApprovalPolicy => {
            let delegation = delegated(data)?;
            let policy = data["policy"]
                .as_str()
                .filter(|policy| is_approval_policy(policy))
                .ok_or("policy 不在值域裡")?;
            if delegation && policy != "never" {
                return Err("委派的 policy 只能是 never");
            }
        }
        GatedEvent::SandboxMode => {
            delegated(data)?;
            data["mode"]
                .as_str()
                .filter(|mode| is_sandbox_mode(mode))
                .ok_or("mode 不在值域裡")?;
        }
        GatedEvent::PermissionPreset => {
            data["preset"]
                .as_str()
                .filter(|preset| !preset.is_empty())
                .ok_or("preset 要是非空字串")?;
        }
        GatedEvent::Asked | GatedEvent::Decided => {}
    }
    Ok(())
}

#[derive(Default)]
pub struct Gate {
    approved: VecDeque<String>,
}

impl Gate {
    pub fn approved(&mut self, interrupt_id: &[u8]) {
        let id = String::from_utf8_lossy(interrupt_id).into_owned();
        keep(&mut self.approved, id);
    }

    pub fn disconnected(&mut self) {
        self.approved.clear();
    }

    pub fn admit(&mut self, batch: &[u8], source: Option<&Source>) -> Result<(), String> {
        if !batch.is_empty() && !batch.ends_with(b"\n") {
            return Err("這一批不是以換行結尾".to_string());
        }
        let mut used: HashSet<String> = HashSet::new();
        let mut inherited = None;
        let mut copied: HashSet<String> = HashSet::new();
        let mut asked: Vec<&[u8]> = Vec::new();
        for line in batch.split(|&byte| byte == b'\n') {
            match gated_event(line) {
                None => continue,
                Some(GatedEvent::Asked) => {
                    asked.push(line);
                    continue;
                }
                Some(GatedEvent::Decided) => {}
                Some(kind) => {
                    let event = parse_line(line).map_err(|_| "政策事件那一行解不開")?;
                    check_value(kind, &event["data"])
                        .map_err(|why| format!("{kind:?} 事件不合法：{why}"))?;
                    continue;
                }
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
                inherited = Some(source.read()?);
            }
            let key = key(&event).ok_or_else(refused)?;
            if !inherited
                .as_ref()
                .is_some_and(|found| found.allowed.contains(&key))
            {
                return Err(refused());
            }
            copied.insert(id);
        }
        if let Some(found) = &inherited {
            for line in asked {
                let event = parse_line(line).map_err(|_| "approval/asked 那一行解不開")?;
                let Some(id) = event["data"]["id"]
                    .as_str()
                    .filter(|id| copied.contains(*id))
                else {
                    continue;
                };
                let recorded = key(&event).and_then(|key| found.asked.get(&key));
                if recorded != Some(&question(&event)) {
                    return Err(format!("{id} 的 approval/asked 和來源記的不一樣"));
                }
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
        assert_eq!(gated_event(line.as_bytes()), Some(GatedEvent::Decided));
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

    fn forked(tag: &str) -> Forked {
        let root = std::env::temp_dir().join(format!("ngate-{tag}-{}", std::process::id()));
        let directory = root.join("parent");
        std::fs::create_dir_all(&directory).unwrap();
        let log = directory.join("session.v58.jsonl");
        let header = "{\"type\":\"session\",\"version\":58,\"id\":\"p\",\"createdAt\":1}\n";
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
            (3, "9"),
            (3, "x"),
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
                s.log = linked_directory.join("session.v58.jsonl");
            }),
            "不是目錄",
        );
        let linked_log = source.directory.join("linked.jsonl");
        std::os::unix::fs::symlink(&source.log, &linked_log).unwrap();
        refused(with(&|s| s.log = linked_log.clone()), "不是一般的檔");

        assert_eq!(inherit(source, &batch), Ok(()));
    }

    #[test]
    fn a_source_that_was_never_resumed_is_read_from_its_latest_older_log() {
        let forked = forked("older");
        let source = &forked.source;
        let current = std::fs::read_to_string(&source.log).unwrap();
        let put = |name: u64, header: u64, id: &str| {
            let text = format!(
                "{{\"type\":\"session\",\"version\":{header},\"id\":\"p\",\"createdAt\":1}}\n{}",
                allowed(0, id)
            );
            let log = source.directory.join(format!("session.v{name}.jsonl"));
            std::fs::write(log, text).unwrap();
        };
        put(57, 57, "new");
        assert!(inherit(source, &allowed(0, "new")).is_err(), "先讀這一版的");
        assert_eq!(inherit(source, &allowed(0, "a")), Ok(()));
        std::fs::write(&source.log, "壞檔\n").unwrap();
        let why = inherit(source, &allowed(0, "new")).unwrap_err();
        assert!(why.contains("讀不出來"), "{why}");

        std::fs::remove_file(&source.log).unwrap();
        put(52, 52, "oldest");
        put(51, 51, "too-old");
        put(59, 59, "newer");
        std::fs::write(source.directory.join("session.v057.jsonl"), current).unwrap();
        assert_eq!(inherit(source, &allowed(0, "new")), Ok(()));
        for id in ["oldest", "a", "newer"] {
            assert!(inherit(source, &allowed(0, id)).is_err(), "{id}");
        }
        for header in [56, 58] {
            put(57, header, "new");
            let why = inherit(source, &allowed(0, "new")).unwrap_err();
            assert!(why.contains("讀不出來"), "{why}");
        }
        let older = source.directory.join("session.v57.jsonl");
        std::fs::remove_file(&older).unwrap();
        put(57, 57, "new");
        std::fs::rename(&older, source.directory.join("elsewhere")).unwrap();
        std::os::unix::fs::symlink(source.directory.join("elsewhere"), &older).unwrap();
        let why = inherit(source, &allowed(0, "new")).unwrap_err();
        assert!(why.contains("不是一般的檔"), "{why}");
        std::fs::remove_file(&older).unwrap();
        assert_eq!(inherit(source, &allowed(0, "oldest")), Ok(()));
        std::fs::remove_file(source.directory.join("session.v52.jsonl")).unwrap();
        let why = inherit(source, &allowed(0, "too-old")).unwrap_err();
        assert!(why.contains("讀不到"), "{why}");
    }

    #[test]
    fn a_source_is_read_only_when_it_is_needed() {
        let missing = Source {
            directory: PathBuf::from("/no/such"),
            log: PathBuf::from("/no/such/log"),
            id: "p".to_string(),
        };
        let mut gate = approving(&["a"]);
        let batch = asked(0, "a", "w", None) + &allowed(1, "a") + &decided_line(2, "b", "rejected");
        assert_eq!(gate.admit(batch.as_bytes(), Some(&missing)), Ok(()));
    }

    fn event(kind: &str, data: Value) -> String {
        let line = serde_json::json!({ "type": kind, "seq": 0, "time": 1, "data": data });
        format!("{line}\n")
    }

    fn values(kind: &str, data: Value) -> Result<(), String> {
        admit(&mut Gate::default(), &event(kind, data))
    }

    #[test]
    fn a_policy_event_has_to_stay_inside_its_values() {
        use serde_json::json;
        let policy = |data| values("approval/policy", data);
        let sandbox = |data| values("sandbox/mode", data);
        let preset = |data| values("permission/preset", data);
        for data in [
            json!({ "policy": "ask" }),
            json!({ "policy": "never" }),
            json!({ "policy": "never", "source": "delegation" }),
        ] {
            assert_eq!(policy(data.clone()), Ok(()), "{data}");
        }
        for mode in ["read-only", "workspace-write", "danger-full-access"] {
            assert_eq!(sandbox(json!({ "mode": mode })), Ok(()), "{mode}");
            let delegated = json!({ "mode": mode, "source": "delegation" });
            assert_eq!(sandbox(delegated), Ok(()), "{mode}");
        }
        for name in ["workspace-write", "自訂的組", " "] {
            assert_eq!(preset(json!({ "preset": name })), Ok(()), "{name}");
        }
        assert_eq!(preset(json!({ "preset": "x", "source": "other" })), Ok(()));

        let refused = |outcome: Result<(), String>, want: &str| {
            let why = outcome.unwrap_err();
            assert!(why.ends_with(want), "{why}");
        };
        for data in [
            json!({ "policy": "always" }),
            json!({ "policy": "Ask" }),
            json!({ "policy": "ask " }),
            json!({ "policy": 1 }),
            json!({}),
            json!(null),
            json!("ask"),
        ] {
            refused(policy(data), "policy 不在值域裡");
        }
        refused(
            policy(json!({ "policy": "ask", "source": "delegation" })),
            "委派的 policy 只能是 never",
        );
        for data in [
            json!({ "mode": "full-access" }),
            json!({ "mode": "ask" }),
            json!({ "mode": 1 }),
            json!({}),
        ] {
            refused(sandbox(data), "mode 不在值域裡");
        }
        for source in [json!("preset"), json!(""), json!(null), json!(true)] {
            let data = json!({ "policy": "never", "source": source });
            refused(policy(data), "source 不認得");
            let data = json!({ "mode": "read-only", "source": source });
            refused(sandbox(data), "source 不認得");
        }
        for data in [
            json!({ "preset": "" }),
            json!({ "preset": 1 }),
            json!({ "preset": null }),
            json!({}),
        ] {
            refused(preset(data), "preset 要是非空字串");
        }
        assert_eq!(values("plan/mode", json!({ "policy": "always" })), Ok(()));
    }

    #[test]
    fn another_spelling_of_a_policy_event_is_still_checked() {
        let spellings = [
            r#"{"type":"approval\/policy","data":{"policy":"always"}}"#,
            r#"{"type":"x","type":"approval/policy","data":{"policy":"always"}}"#,
            r#"{"type":"approval/policy","data":{"policy":"ask"},"data":{"policy":"always"}}"#,
            r#"{"type":"approval/policy","data":{"policy":"ask","policy":"always"}}"#,
            r#"{"type":"sandbox\/mode","data":{"mode":"always"}}"#,
            r#"{"type":"permission\/preset","data":{"preset":""}}"#,
        ];
        for line in spellings {
            let outcome = admit(&mut Gate::default(), &format!("{line}\n"));
            assert!(
                outcome.is_err_and(|why| why.contains("事件不合法")),
                "{line}"
            );
        }
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        let line = format!(r#"{{"type":"sandbox/mode","data":{{"mode":"read-only","x":{deep}}}}}"#);
        let why = admit(&mut Gate::default(), &format!("{line}\n"));
        assert_eq!(why, Err("政策事件那一行解不開".to_string()));
        let surrogate = r#"{"type":"permission/preset","data":{"preset":"\ud800"}}"#;
        let outcome = admit(&mut Gate::default(), &format!("{surrogate}\n"));
        assert_eq!(outcome, Ok(()));
    }

    #[test]
    fn a_batch_with_a_bad_policy_event_uses_nothing_up() {
        let mut gate = approving(&["a"]);
        let bad = event("sandbox/mode", serde_json::json!({ "mode": "x" }));
        assert!(admit(&mut gate, &(allowed(0, "a") + &bad)).is_err());
        assert_eq!(admit(&mut gate, &allowed(0, "a")), Ok(()));
    }

    fn asked(seq: u64, id: &str, tool: &str, call: Option<&str>) -> String {
        let mut data = serde_json::json!({ "id": id, "toolName": tool });
        if let Some(call) = call {
            data["callId"] = call.into();
        }
        asked_line(seq, data)
    }

    fn asked_line(seq: u64, data: Value) -> String {
        let line = serde_json::json!({
            "type": "approval/asked", "seq": seq, "time": 1, "data": data
        });
        format!("{line}\n")
    }

    fn asking(tag: &str) -> Forked {
        let forked = forked(tag);
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        let unreadable = format!(
            r#"{{"type":"approval/asked","seq":4,"time":1,"data":{{"id":"u","toolName":"w","x":{deep}}}}}"#
        );
        let body = asked(0, "a", "w", Some("c"))
            + &allowed(1, "a")
            + &asked(2, "n", "w", None)
            + &allowed(3, "n")
            + &format!("{unreadable}\n")
            + &allowed(5, "u")
            + &allowed(6, "m");
        let header = "{\"type\":\"session\",\"version\":58,\"id\":\"p\",\"createdAt\":1}\n";
        std::fs::write(&forked.source.log, format!("{header}{body}")).unwrap();
        forked
    }

    #[test]
    fn a_fork_may_repeat_the_questions_its_source_asked() {
        let forked = asking("asked-same");
        let a = asked(0, "a", "w", Some("c")) + &allowed(1, "a");
        let n = asked(2, "n", "w", None) + &allowed(3, "n");
        assert_eq!(inherit(&forked.source, &(a.clone() + &n)), Ok(()));
        assert_eq!(
            inherit(&forked.source, &allowed(6, "m")),
            Ok(()),
            "沒有 asked 可比"
        );
        let question_only = inherit(&forked.source, &allowed(0, "a"));
        assert!(question_only.is_err(), "來源的 asked 那一顆不是核准");
        let unrelated = asked(9, "z", "other", None);
        assert_eq!(inherit(&forked.source, &(a.clone() + &unrelated)), Ok(()));
        let numbered = asked_line(9, serde_json::json!({ "id": 1, "toolName": "other" }));
        assert_eq!(inherit(&forked.source, &(a.clone() + &numbered)), Ok(()));
        let rejected = asked(9, "a", "other", None) + &decided_line(1, "a", "rejected");
        assert_eq!(inherit(&forked.source, &rejected), Ok(()), "沒有照抄就不比");
        let mut gate = approving(&["a"]);
        let live = asked(9, "a", "other", None) + &allowed(10, "a");
        let outcome = gate.admit(live.as_bytes(), Some(&forked.source));
        assert_eq!(outcome, Ok(()), "這條連線上人核准的不是照抄的");
    }

    #[test]
    fn a_copied_approval_cannot_move_to_another_question() {
        let forked = asking("asked-moved");
        let a = allowed(1, "a");
        let n = allowed(3, "n");
        let refused = |batch: String, id: &str| {
            let why = inherit(&forked.source, &batch);
            let want = format!("{id} 的 approval/asked 和來源記的不一樣");
            assert_eq!(why, Err(want), "{batch}");
        };
        refused(asked(0, "a", "other", Some("c")) + &a, "a");
        refused(asked(0, "a", "w", Some("d")) + &a, "a");
        refused(asked(0, "a", "w", None) + &a, "a");
        refused(asked(2, "n", "w", Some("c")) + &n, "n");
        let null = serde_json::json!({ "id": "n", "toolName": "w", "callId": null });
        refused(asked_line(2, null) + &n, "n");
        let nameless = serde_json::json!({ "id": "a", "callId": "c" });
        refused(asked_line(0, nameless) + &a, "a");
        refused(asked(9, "a", "w", Some("c")) + &a, "a");
        refused(asked(2, "a", "w", None) + &a + &n, "a");
        let unnumbered =
            r#"{"type":"approval/asked","data":{"id":"a","toolName":"w","callId":"c"}}"#;
        refused(format!("{unnumbered}\n") + &a, "a");
        refused(a.clone() + &asked(0, "a", "other", Some("c")), "a");
        let true_one = asked(0, "a", "w", Some("c"));
        let false_one = asked(7, "a", "other", None);
        refused(true_one.clone() + &false_one + &a, "a");
        refused(false_one + &true_one + &a, "a");
        refused(asked(4, "u", "w", None) + &allowed(5, "u"), "u");
        refused(asked(7, "m", "w", None) + &allowed(6, "m"), "m");

        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        let unreadable = format!(
            r#"{{"type":"approval/asked","seq":0,"time":1,"data":{{"id":"a","x":{deep}}}}}"#
        );
        let why = inherit(&forked.source, &(format!("{unreadable}\n") + &a));
        assert_eq!(why, Err("approval/asked 那一行解不開".to_string()));
        let fresh = format!("{unreadable}\n") + &decided_line(1, "b", "rejected");
        assert_eq!(inherit(&forked.source, &fresh), Ok(()));
    }

    #[test]
    fn a_batch_with_a_moved_approval_uses_nothing_up() {
        let forked = asking("asked-unused");
        let mut gate = approving(&["z"]);
        let moved = asked(0, "a", "other", Some("c")) + &allowed(1, "a") + &allowed(7, "z");
        assert!(gate.admit(moved.as_bytes(), Some(&forked.source)).is_err());
        assert_eq!(admit(&mut gate, &allowed(0, "z")), Ok(()));
    }
}
