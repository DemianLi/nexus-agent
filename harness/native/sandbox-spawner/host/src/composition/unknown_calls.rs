//! 結果不明的 MCP 呼叫：從會話日誌算出送出去了、卻不知道做完沒有的那幾筆，只寫進 stderr，不擋任何呼叫。
//!
//! 一筆是同一份日誌裡同一個 `callId` 從第一行 `tool/call` 到它的結果，編號是日誌 id 加那一行的 `seq`；`callId` 會被供應商重用，不當編號。
//! 收到新的一批與重讀磁碟都走 [`Ledger::apply`]。判過就定案。
//!
//! - **沒有結果的什麼時候判**：這份日誌遇到 `session/end-seed` 或不是 `resume` 的 `turn/start`；子代理的日誌另外看自己的
//!   `turn/end`、`turn/failed`；前景子代理等主對話裡派它的那次呼叫收掉；沒有打開的子代理日誌在載入時讀到檔尾就判。
//! - **前景子代理的核准記在主對話那一份**，兩份日誌之間沒有先後可比，所以要看核准的都留到那一步派出的全收掉才判，逐行餵和整份重讀才會一樣。
//! - 錯誤碼怎麼算寫在 `session-log-outcome-codes.json`，漏列的碼 TS 那一側的測試會紅。
//! - 模型一步給了幾個一樣的 `callId` 時，屏障（`tool-barrier.ts`）攔不住，它們會一起跑。看那一則回覆（`assistant/message`）認出來，
//!   一行 `tool/call` 是另一支還是重進，照回覆裡這個 `callId` 與工具名要了幾次算，對不上任何一筆的另開一筆；
//!   結果收齊、或下一則回覆開始時一起判，分不清是哪一個就全列。
//! - 搶同一顆核准的還有：同一個前景子代理重用 `callId`、同時派出的前景子代理用同一個 `callId`、跟派出一起跑的主對話呼叫。分不清就算不明。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::OnceLock;

use serde_json::Value;

use crate::session_log::{read_log, trace_event, CallResult, Decision, Layout, Text, TraceEvent};

const CODES: &str = include_str!("../../../session-log-outcome-codes.json");
/// 載入時最多列幾筆，列最後面的。
const LISTED: usize = 20;
/// 印出來的每個字串最多幾個字元。
const SHOWN: usize = 160;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    Unknown,
    NoResult,
    NotSent,
    Done,
}

fn classify(result: &CallResult) -> Class {
    static CLASSES: OnceLock<HashMap<String, Class>> = OnceLock::new();
    let classes = CLASSES.get_or_init(|| {
        let table: BTreeMap<String, Vec<String>> =
            serde_json::from_str(CODES).expect("session-log-outcome-codes.json 的形狀");
        let class = |name: &str| match name {
            "noResult" => Class::NoResult,
            "notSent" => Class::NotSent,
            "done" => Class::Done,
            _ => Class::Unknown,
        };
        table
            .into_iter()
            .flat_map(|(name, codes)| codes.into_iter().map(move |code| (code, class(&name))))
            .collect()
    });
    match result {
        CallResult::Ok => Class::Done,
        CallResult::Error(None) => Class::NotSent,
        CallResult::Error(Some(code)) => std::str::from_utf8(code)
            .ok()
            .and_then(|code| classes.get(code))
            .copied()
            .unwrap_or(Class::Unknown),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unknown {
    pub log: String,
    pub seq: u64,
    pub call: Text,
    pub tool: Text,
    /// 結果的錯誤碼，沒帶碼是 `Some(None)`；沒有結果是 `None`。
    pub code: Option<Option<Text>>,
}

impl std::fmt::Display for Unknown {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "日誌 {} seq {} callId {} 工具 {}，",
            shown(self.log.as_bytes()),
            self.seq,
            shown(&self.call),
            shown(&self.tool)
        )?;
        match &self.code {
            None => write!(f, "沒有結果"),
            Some(None) => write!(f, "錯誤沒帶碼"),
            Some(Some(code)) => write!(f, "錯誤碼 {}", shown(code)),
        }
    }
}

fn shown(text: &[u8]) -> String {
    let text = String::from_utf8_lossy(text);
    let mut escaped = text.escape_debug();
    let mut out: String = escaped.by_ref().take(SHOWN).collect();
    if escaped.next().is_some() {
        out.push('…');
    }
    format!("\"{out}\"")
}

#[derive(Debug, Clone)]
struct Entry {
    seq: u64,
    tool: Text,
    /// `tool/call` 有幾行：接回一次多一行。
    lines: u64,
}

/// 同一步裡同一個 `callId` 的呼叫。通常只有一筆；模型一步給了幾個一樣的 `callId` 時，它們一起跑，
/// 日誌分不出哪個結果是誰的，所以結果收齊了一起判。
#[derive(Debug, Clone)]
struct Batch {
    call: Text,
    /// 那一則回覆裡要了幾個。
    wanted: usize,
    entries: Vec<Entry>,
    results: Vec<CallResult>,
}

impl Batch {
    /// 幾筆沒有結果。補的那一句不算結果。
    fn missing(&self) -> usize {
        let real = |result: &&CallResult| classify(result) != Class::NoResult;
        let results = self.results.iter().filter(real).count();
        self.entries.len().saturating_sub(results)
    }

    /// 分不清少了結果的是哪一筆，每個工具都記。
    fn tally(&self, tool: &Text) -> Tally {
        let mine = || self.entries.iter().filter(|entry| entry.tool == *tool);
        let entries = mine().count() as u64;
        Tally {
            entries,
            lines: mine().map(|entry| entry.lines).sum(),
            missing: if entries > 0 {
                self.missing() as u64
            } else {
                0
            },
        }
    }

    fn tools(&self) -> HashSet<&Text> {
        self.entries.iter().map(|entry| &entry.tool).collect()
    }
}

/// 已經有了下場、等著判的。
#[derive(Debug, Clone)]
struct Settled {
    batch: Batch,
    until: u64,
}

struct Ask {
    seq: u64,
    id: Text,
    call: Option<Text>,
    tool: Text,
    /// 怎麼答的、在哪一行。
    decision: Option<(Decision, u64)>,
    /// 擺到人面前的：同一個 `id` 先記了中斷。閘門自己記的那一對沒有，呼叫也不因此重進。
    person: bool,
    /// 還沒答就又停在這一顆的次數：同時停著的別顆先被回答，這一顆的呼叫也跟著重進一次。
    again: u64,
}

impl Ask {
    /// 人答了，呼叫會因此重進；收回的不會。
    fn answered_at(&self) -> Option<u64> {
        match self.decision {
            Some((Decision::Allowed | Decision::Refused, at)) if self.person => Some(at),
            _ => None,
        }
    }

    /// 因為這一顆而多出來的 `tool/call` 有幾行。收回的不重進。
    fn reentries(&self) -> u64 {
        let answered = self.answered_at().is_some();
        self.again + u64::from(answered)
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct Tally {
    entries: u64,
    /// `tool/call` 共幾行。
    lines: u64,
    /// 沒有結果的有幾筆。
    missing: u64,
}

impl Tally {
    fn add(&mut self, other: Tally) {
        self.entries += other.entries;
        self.lines += other.lines;
        self.missing += other.missing;
    }
}

/// 一顆中斷。同一次呼叫的核准與反問用同一個 `id`，所以看它落在核准答了之前還是之後。
struct Raise {
    seq: u64,
    approval: bool,
}

/// 主對話裡派出前景子代理的那次呼叫，從哪一行到哪一行。
#[derive(Debug, Clone)]
struct Dispatch {
    parent: String,
    call: Text,
    from: u64,
    to: Option<u64>,
}

impl Dispatch {
    fn overlaps(&self, from: u64, to: u64) -> bool {
        self.from < to && from < self.to.unwrap_or(u64::MAX)
    }
}

#[derive(Default)]
enum Scope {
    /// 主對話、背景子代理：只看自己這一份。
    #[default]
    Own,
    /// 子代理，還沒讀到主對話的 `subagent/catalog`。
    Unlinked,
    Foreground(Dispatch),
}

#[derive(Default)]
struct Log {
    subagent: bool,
    scope: Scope,
    /// 最近一則回覆裡不只要了一次的 `callId`，每一次要的是哪支工具。
    repeated: HashMap<Text, Vec<Text>>,
    open: Vec<Batch>,
    waiting: Vec<Settled>,
    /// 主對話才記：這一步裡已經有下場的。
    step: Vec<Settled>,
    asks: Vec<Ask>,
    /// 還沒答的那幾顆在 `asks` 的位置。
    undecided: Vec<usize>,
    raised: Vec<Raise>,
    /// 同一個 `id` 最後一顆中斷在 `raised` 的位置。
    last_raise: HashMap<Text, usize>,
    /// 子代理才記：同一個 `callId` 加工具名，到目前為止共有多少。
    tally: HashMap<(Text, Text), Tally>,
    /// 派出去的前景子代理。
    foreground: Vec<String>,
    /// 其中還沒判完的。
    unfinished: Vec<String>,
    /// 那一份的行沒有讀進來：磁碟上的算不出來，或分叉帶來的、不去讀。
    unreadable: bool,
}

impl Log {
    fn asks_about<'a>(
        &'a self,
        call: &'a Text,
        tool: &'a Text,
        from: u64,
        to: u64,
    ) -> impl Iterator<Item = &'a Ask> + 'a {
        let first = self.asks.partition_point(|ask| ask.seq <= from);
        self.asks[first..]
            .iter()
            .take_while(move |ask| ask.seq < to)
            .filter(move |ask| ask.call.as_ref() == Some(call) && ask.tool == *tool)
    }

    fn raised_for_something_else(&self, after: u64) -> bool {
        let first = self.raised.partition_point(|raise| raise.seq <= after);
        self.raised[first..].iter().any(|raise| !raise.approval)
    }

    fn undecided(&self, id: &Text) -> Option<usize> {
        self.undecided
            .iter()
            .position(|&at| self.asks[at].id == *id)
    }
}

#[derive(Default)]
pub struct Ledger {
    handles: HashMap<u64, String>,
    logs: HashMap<String, Log>,
    found: Vec<Unknown>,
}

impl Ledger {
    /// 一份日誌打開了。`header` 是新會話的 header 行；接著寫的是 `None`，從磁碟讀。
    pub fn opened(&mut self, handle: u64, layout: &Layout, id: &str, header: Option<&str>) {
        for line in self.open(handle, layout, id, header) {
            say!("{line}");
        }
    }

    fn open(
        &mut self,
        handle: u64,
        layout: &Layout,
        id: &str,
        header: Option<&str>,
    ) -> Vec<String> {
        self.handles.insert(handle, id.to_owned());
        if let Some(header) = header {
            let subagent = parent_of(header.as_bytes()).is_some();
            self.logs
                .entry(id.to_owned())
                .or_insert_with(|| Log::new(subagent))
                .unreadable = false;
            return Vec::new();
        }
        if self
            .logs
            .get(id)
            .is_some_and(|log| log.subagent && !log.unreadable)
        {
            return Vec::new();
        }
        self.load(layout, id)
    }

    pub fn append(&mut self, handle: u64, batch: &[u8]) {
        let Some(id) = self.handles.get(&handle).cloned() else {
            return;
        };
        for line in batch.split(|&byte| byte == b'\n') {
            if let Some((seq, event)) = trace_event(line) {
                self.apply(&id, seq, event);
            }
        }
        for line in self.report(&id, false) {
            say!("{line}");
        }
    }

    pub fn closed(&mut self, handle: u64) {
        self.handles.remove(&handle);
    }

    /// 讀一份接著寫的日誌；主對話的連它派出的子代理一起讀。回要印的行。
    fn load(&mut self, layout: &Layout, id: &str) -> Vec<String> {
        let Ok(bytes) = std::fs::read(&layout.log) else {
            self.logs.insert(id.to_owned(), Log::default());
            return vec![format!(
                "MCP 呼叫有沒有結果不明的，日誌 {} 這份算不出來：剛打開就讀不到",
                shown(id.as_bytes())
            )];
        };
        let mut lines = bytes.split(|&byte| byte == b'\n');
        let parent = lines.next().and_then(parent_of);
        let events: Vec<(u64, TraceEvent)> = lines.filter_map(trace_event).collect();
        if parent.is_some() {
            let scope = self.logs.remove(id).map(|log| log.scope);
            let mut log = Log::new(true);
            log.scope = scope.unwrap_or(Scope::Unlinked);
            self.logs.insert(id.to_owned(), log);
            self.feed(id, events);
            return Vec::new();
        }
        let mut said = self.load_conversation(layout, id, events);
        said.extend(self.report(id, true));
        said
    }

    /// 還沒印過的那幾筆。載入時，或一批多到列不完（分叉帶來的那一段），前面加一行總數。
    fn report(&mut self, id: &str, loading: bool) -> Vec<String> {
        let found = std::mem::take(&mut self.found);
        let skipped = found.len().saturating_sub(LISTED);
        let mut said = Vec::new();
        if skipped > 0 || (loading && !found.is_empty()) {
            let rest = match skipped {
                0 => String::new(),
                _ => format!("，列最後 {LISTED} 筆"),
            };
            said.push(format!(
                "MCP 呼叫結果不明：對話 {} 共 {} 筆{rest}",
                shown(id.as_bytes()),
                found.len()
            ));
        }
        let listed = found[skipped..].iter();
        said.extend(listed.map(|unknown| format!("MCP 呼叫結果不明：{unknown}")));
        said
    }

    fn load_conversation(
        &mut self,
        layout: &Layout,
        id: &str,
        events: Vec<(u64, TraceEvent)>,
    ) -> Vec<String> {
        let end = events.last().map_or(0, |(seq, _)| seq + 1);
        let mut said = Vec::new();
        let mut loaded = Vec::new();
        for child in children_of(&events) {
            if self.logs.contains_key(child) {
                continue;
            }
            let mut log = Log::new(true);
            match read_child(layout, child, id) {
                Ok(body) => {
                    self.logs.insert(child.to_owned(), log);
                    let events = body.split(|&byte| byte == b'\n').filter_map(trace_event);
                    self.feed(child, events);
                    loaded.push(child.to_owned());
                }
                Err(why) => {
                    log.unreadable = true;
                    self.logs.insert(child.to_owned(), log);
                    said.push(format!(
                        "MCP 呼叫有沒有結果不明的，子代理日誌 {} 這份算不出來：{}",
                        shown(child.as_bytes()),
                        shown(why.as_bytes())
                    ));
                }
            }
        }
        self.logs.insert(id.to_owned(), Log::default());
        self.feed(id, events);
        self.close_dispatches(id, end, None);
        for child in loaded {
            if matches!(self.logs[&child].scope, Scope::Own) {
                self.finish(&child);
            }
        }
        said
    }

    fn feed(&mut self, id: &str, events: impl IntoIterator<Item = (u64, TraceEvent)>) {
        for (seq, event) in events {
            self.apply(id, seq, event);
        }
    }

    fn apply(&mut self, id: &str, seq: u64, event: TraceEvent) {
        if let Some(Scope::Foreground(dispatch)) = self.logs.get(id).map(|log| &log.scope) {
            if dispatch.to.is_some() {
                let parent = dispatch.parent.clone();
                let unfinished = self.logs.get_mut(&parent).map(|log| &mut log.unfinished);
                if let Some(unfinished) = unfinished.filter(|all| !all.iter().any(|one| one == id))
                {
                    unfinished.push(id.to_owned());
                }
            }
        }
        let Some(log) = self.logs.get_mut(id) else {
            return;
        };
        match event {
            TraceEvent::Step { repeated } => {
                log.repeated = repeated;
                let old: Vec<Batch> = log.open.extract_if(.., |batch| batch.wanted > 1).collect();
                let calls: Vec<Text> = Vec::from_iter(old.iter().map(|batch| batch.call.clone()));
                self.settle_all(id, old, seq);
                for call in calls {
                    self.close_dispatches(id, seq, Some(&call));
                }
                self.forget_step(id);
            }
            TraceEvent::Call { call, tool } => {
                let named = log.repeated.get(&call);
                let wanted = named.map_or(1, Vec::len);
                let times = named.map_or(0, |all| all.iter().filter(|one| **one == tool).count());
                let found = log.open.iter().position(|batch| batch.call == call);
                let replaced = found.filter(|&at| {
                    let batch = &log.open[at];
                    batch.wanted == 1 && batch.entries[0].tool != tool
                });
                let replaced: Vec<Batch> =
                    replaced.map(|at| log.open.remove(at)).into_iter().collect();
                let at = found.filter(|_| replaced.is_empty()).unwrap_or_else(|| {
                    log.open.push(Batch {
                        call: call.clone(),
                        wanted,
                        entries: Vec::new(),
                        results: Vec::new(),
                    });
                    log.open.len() - 1
                });
                let batch = &mut log.open[at];
                let same = batch.entries.iter().filter(|e| e.tool == tool).count();
                // 對不上任何一筆的一律另開，不能略過；回覆裡沒有這個工具時，只看總數夠了沒有。
                let new = match times {
                    0 => same == 0 || batch.entries.len() < batch.wanted,
                    _ => same < times,
                };
                if log.subagent {
                    let tally = log.tally.entry((call, tool.clone())).or_default();
                    tally.entries += u64::from(new);
                    tally.lines += 1;
                }
                if new {
                    batch.entries.push(Entry {
                        seq,
                        tool,
                        lines: 1,
                    });
                } else if let Some(entry) = batch.entries.iter_mut().find(|e| e.tool == tool) {
                    entry.lines += 1;
                }
                self.settle_all(id, replaced, seq);
            }
            TraceEvent::Result { call, result } => {
                if let Some(at) = log.open.iter().position(|batch| batch.call == call) {
                    let batch = &mut log.open[at];
                    batch.results.push(result);
                    if batch.results.len() < batch.wanted {
                        return;
                    }
                    let batch = log.open.remove(at);
                    self.settle(id, batch, seq);
                }
                self.close_dispatches(id, seq, Some(&call));
            }
            TraceEvent::Asked { id, call, tool } => {
                let raise = log.last_raise.get(&id).map(|&at| &mut log.raised[at]);
                let person = raise.map(|raise| raise.approval = true).is_some();
                log.undecided.push(log.asks.len());
                log.asks.push(Ask {
                    seq,
                    id,
                    call,
                    tool,
                    decision: None,
                    person,
                    again: 0,
                });
            }
            TraceEvent::Decided { id, decision } => {
                if let Some(at) = log.undecided(&id) {
                    let at = log.undecided.remove(at);
                    log.asks[at].decision = Some((decision, seq));
                }
            }
            TraceEvent::Raised { id } => {
                let waiting = log.undecided(&id).map(|at| log.undecided[at]);
                let approval = waiting.map(|at| log.asks[at].again += 1).is_some();
                log.last_raise.insert(id, log.raised.len());
                log.raised.push(Raise { seq, approval });
            }
            TraceEvent::TurnStart { resume: true } => {}
            TraceEvent::TurnStart { resume: false } | TraceEvent::EndSeed { .. } => {
                self.settle_open(id, seq);
                self.close_dispatches(id, seq, None);
                self.forget_step(id);
            }
            TraceEvent::TurnClosed => {
                if log.subagent {
                    self.settle_open(id, seq);
                }
            }
            TraceEvent::Catalog {
                child,
                call,
                foreground,
            } => {
                let from = log
                    .open
                    .iter()
                    .find(|batch| batch.call == call)
                    .map_or(seq, |batch| batch.entries[0].seq);
                self.link(id, child, foreground.then_some((call, from)));
            }
        }
    }

    /// 主對話的 `subagent/catalog`：背景的沒有 `dispatch`。子代理的日誌還沒打開也沒讀過的，先當作讀不到。
    fn link(&mut self, parent: &str, child: String, dispatch: Option<(Text, u64)>) {
        let log = self.logs.entry(child.clone()).or_insert_with(|| Log {
            unreadable: true,
            ..Log::new(true)
        });
        if !matches!(log.scope, Scope::Unlinked) {
            return;
        }
        match dispatch {
            None => {
                log.scope = Scope::Own;
                self.judge_waiting(&child);
            }
            Some((call, from)) => {
                log.scope = Scope::Foreground(Dispatch {
                    parent: parent.to_owned(),
                    call,
                    from,
                    to: None,
                });
                if let Some(parent) = self.logs.get_mut(parent) {
                    parent.foreground.push(child.clone());
                    parent.unfinished.push(child);
                }
            }
        }
    }

    /// `call` 派出的前景子代理收掉了；`None` 是全部。同時派出的都收掉才一起判：先收的那一份還可能跟沒收的搶同一顆核准。
    /// 幾次呼叫用同一個 `callId` 時分不出結果是誰的，由呼叫端等到結果收齊才叫。
    fn close_dispatches(&mut self, parent: &str, seq: u64, call: Option<&Text>) {
        let Some(log) = self.logs.get(parent) else {
            return;
        };
        let matching: Vec<String> = log
            .unfinished
            .iter()
            .filter(|child| {
                self.dispatch(child).is_some_and(|dispatch| {
                    dispatch.to.is_none() && call.is_none_or(|call| dispatch.call == *call)
                })
            })
            .cloned()
            .collect();
        if call.is_some() && matching.is_empty() {
            return;
        }
        for child in &matching {
            if let Some(Scope::Foreground(dispatch)) =
                self.logs.get_mut(child).map(|log| &mut log.scope)
            {
                dispatch.to = Some(seq);
            }
        }
        let running = |child: &String| self.dispatch(child).is_some_and(|d| d.to.is_none());
        if self.logs[parent].unfinished.iter().any(running) {
            return;
        }
        let Some(log) = self.logs.get_mut(parent) else {
            return;
        };
        let children = std::mem::take(&mut log.unfinished);
        for child in &children {
            self.settle_open(child, u64::MAX);
        }
        for child in &children {
            self.judge_waiting(child);
        }
        self.judge_waiting(parent);
    }

    fn forget_step(&mut self, id: &str) {
        if let Some(log) = self
            .logs
            .get_mut(id)
            .filter(|log| log.unfinished.is_empty())
        {
            log.step.clear();
        }
    }

    fn dispatch(&self, child: &str) -> Option<&Dispatch> {
        match &self.logs.get(child)?.scope {
            Scope::Foreground(dispatch) => Some(dispatch),
            _ => None,
        }
    }

    /// 這份子代理日誌不會再有結果了。
    fn finish(&mut self, child: &str) {
        self.settle_open(child, u64::MAX);
        self.judge_waiting(child);
    }

    fn settle_open(&mut self, id: &str, seq: u64) {
        if let Some(log) = self.logs.get_mut(id) {
            let open = std::mem::take(&mut log.open);
            self.settle_all(id, open, seq);
        }
    }

    fn settle_all(&mut self, id: &str, batches: Vec<Batch>, seq: u64) {
        for batch in batches {
            self.settle(id, batch, seq);
        }
    }

    fn settle(&mut self, id: &str, batch: Batch, until: u64) {
        let Some(log) = self.logs.get_mut(id) else {
            return;
        };
        let done = batch.missing() == 0
            && batch
                .results
                .iter()
                .all(|result| classify(result) == Class::Done);
        let quiet = done || !batch.entries.iter().any(|entry| is_mcp(&entry.tool));
        let settled = Settled { batch, until };
        if log.subagent {
            let missing = settled.batch.missing() as u64;
            // 分不清少的是哪一筆，每個工具都記。
            for tool in settled.batch.tools() {
                let key = (settled.batch.call.clone(), tool.clone());
                log.tally.entry(key).or_default().missing += missing;
            }
        } else {
            log.step.push(settled.clone());
        }
        if quiet {
            return;
        }
        // 前景子代理還沒收掉時，主對話同時跑的那幾支也等：核准可能是子代理的。
        if !matches!(log.scope, Scope::Own) || !log.unfinished.is_empty() {
            log.waiting.push(settled);
        } else {
            self.judge(id, settled);
        }
    }

    fn judge_waiting(&mut self, id: &str) {
        let Some(log) = self.logs.get_mut(id) else {
            return;
        };
        for settled in std::mem::take(&mut log.waiting) {
            self.judge(id, settled);
        }
    }

    fn judge(&mut self, id: &str, settled: Settled) {
        let evidence = self.evidence(id, &settled);
        let batch = settled.batch;
        let missing = batch.missing();
        let mut code = None;
        for result in &batch.results {
            let class = classify(result);
            let unknown =
                class == Class::Unknown || (class == Class::NotSent && evidence.maybe_sent_before);
            if let (true, None, CallResult::Error(found)) = (unknown, &code, result) {
                code = Some(found.clone());
            }
        }
        if code.is_none() && !evidence.may_have_run(missing, batch.entries.len()) {
            return;
        }
        for entry in batch.entries {
            if is_mcp(&entry.tool) {
                self.found.push(Unknown {
                    log: id.to_owned(),
                    seq: entry.seq,
                    call: batch.call.clone(),
                    tool: entry.tool,
                    code: code.clone(),
                });
            }
        }
    }

    fn evidence(&self, id: &str, settled: &Settled) -> Evidence {
        let batch = &settled.batch;
        let Some(log) = self.logs.get(id) else {
            return Evidence::default();
        };
        let start = batch.entries[0].seq;
        let mine = batch.entries.len() as u64;
        let mut all = Tally::default();
        let mut asks: Vec<&Ask> = Vec::new();
        let mut last_raise = log.raised.last().map(|raise| raise.seq);
        let mut blind = false;
        // 問人的都記在主對話：那一段裡主對話自己的、與前景子代理的呼叫都可能是它問的。
        let shared = match &log.scope {
            Scope::Foreground(dispatch) => {
                let to = dispatch.to.unwrap_or(u64::MAX);
                self.logs
                    .get(&dispatch.parent)
                    .map(|parent| (parent, dispatch.from, to))
            }
            _ if log.subagent => None,
            _ => Some((log, start, settled.until)),
        };
        if let Some((root, from, to)) = shared {
            last_raise = root.raised.last().map(|raise| raise.seq);
            if log.subagent {
                for tool in batch.tools() {
                    asks.extend(root.asks_about(&batch.call, tool, from, to));
                }
            }
            let over = |one: &&Settled| one.batch.entries[0].seq < to && from < one.until;
            let settled = root.step.iter().filter(over).map(|one| &one.batch);
            let open = root.open.iter().filter(|one| one.entries[0].seq < to);
            for other in settled.chain(open).filter(|one| one.call == batch.call) {
                for tool in batch.tools() {
                    all.add(other.tally(tool));
                }
            }
            for child in &root.foreground {
                let Some(child) = self.logs.get(child) else {
                    continue;
                };
                let Scope::Foreground(theirs) = &child.scope else {
                    continue;
                };
                if theirs.overlaps(from, to) {
                    for tool in batch.tools() {
                        let key = (batch.call.clone(), tool.clone());
                        all.add(child.tally.get(&key).copied().unwrap_or_default());
                    }
                    blind |= child.unreadable;
                }
            }
        } else {
            for tool in batch.tools() {
                all.add(batch.tally(tool));
            }
        }
        for tool in batch.tools() {
            asks.extend(log.asks_about(&batch.call, tool, start, settled.until));
        }
        let reentries = match blind {
            true => 0,
            false => asks.iter().map(|ask| ask.reentries()).sum(),
        };
        // 答了、後面還沒有別的中斷：重進的那一行可能還沒寫就當掉了，只有少了結果的那幾筆會這樣。
        let unproven = asks
            .iter()
            .filter(|ask| ask.answered_at().is_some_and(|at| last_raise < Some(at)))
            .count() as u64;
        let unwritten = unproven.min(all.missing);
        let other = log.raised_for_something_else(start);
        let parked = |ask: &&&Ask| matches!(ask.decision, None | Some((Decision::Cancelled, _)));
        Evidence {
            last_ask: asks
                .last()
                .map(|ask| ask.decision.map(|(decision, _)| decision)),
            parked: asks.iter().filter(parked).count(),
            ambiguous: all.entries > mine || blind,
            sent_before: all.lines > reentries + all.entries || other,
            maybe_sent_before: all.lines + unwritten > reentries + all.entries || other,
        }
    }
}

/// 一筆呼叫送出過沒有的跡象。
#[derive(Default)]
struct Evidence {
    /// 最後一次核准；問了還沒答是 `Some(None)`。
    last_ask: Option<Option<Decision>>,
    /// 問了還沒答，或還沒答就收回的有幾顆。
    parked: usize,
    /// 核准可能是別筆的。
    ambiguous: bool,
    /// 停下來問過核准以外的事，或重進的次數比核准說得清的多：前面那一次已經送出去了。
    sent_before: bool,
    /// 同上，但核准說得清的行數往少算。
    maybe_sent_before: bool,
}

impl Evidence {
    /// 少了 `missing` 個結果，其中可能有執行了的。反問過之後才被閘門拒絕的也算：前面那一次已經送出去了。
    fn may_have_run(&self, missing: usize, entries: usize) -> bool {
        match self.last_ask {
            _ if missing == 0 => false,
            _ if self.ambiguous => true,
            _ if entries > 1 => self.parked < missing,
            None | Some(Some(Decision::Allowed)) => true,
            Some(None | Some(Decision::Cancelled)) => false,
            Some(Some(Decision::Refused)) => self.sent_before,
        }
    }
}

impl Log {
    fn new(subagent: bool) -> Log {
        Log {
            subagent,
            scope: if subagent {
                Scope::Unlinked
            } else {
                Scope::Own
            },
            ..Log::default()
        }
    }
}

fn is_mcp(tool: &[u8]) -> bool {
    tool.starts_with(b"mcp__")
}

/// header 說這是誰的子代理。分叉出去的對話也帶 `parentSession`，另外標了 `isSeeded`。
fn parent_of(header: &[u8]) -> Option<String> {
    let header: Value = serde_json::from_slice(header).ok()?;
    if header["isSeeded"] == true {
        return None;
    }
    header["parentSession"].as_str().map(str::to_owned)
}

/// 這條對話自己派出的子代理。分叉帶來的那一段是原對話派的，不讀；[`Ledger::link`] 把它們當作讀不到。
fn children_of(events: &[(u64, TraceEvent)]) -> Vec<&str> {
    let own = events
        .iter()
        .rposition(|(_, event)| *event == TraceEvent::EndSeed { inherited: true })
        .map_or(0, |at| at + 1);
    events[own..]
        .iter()
        .filter_map(|(_, event)| match event {
            TraceEvent::Catalog { child, .. } => Some(child.as_str()),
            _ => None,
        })
        .collect()
}

/// 唯讀讀一份子代理日誌的本文，header 要說它是 `parent` 派的。錯誤訊息不帶路徑。
fn read_child(layout: &Layout, child: &str, parent: &str) -> Result<Vec<u8>, String> {
    let name = layout.log.file_name().ok_or("主對話的日誌沒有檔名")?;
    let directory = layout.store_dir.join(directory_name(child));
    let path = directory.join(name);
    let kind = |path: &Path| std::fs::symlink_metadata(path).map(|found| found.file_type());
    if !kind(&directory)
        .map_err(|error| format!("讀不到目錄：{error}"))?
        .is_dir()
    {
        return Err("不是目錄".into());
    }
    match kind(&path) {
        Ok(kind) if kind.is_file() => {}
        Ok(_) => return Err("不是一般的檔".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && has_a_log(&directory) => {
            return Err("是別版的格式".into());
        }
        Err(error) => return Err(format!("讀不到：{error}")),
    }
    let (header, prefix) = read_log(&path, child).map_err(|error| error.to_string())?;
    let bytes = std::fs::read(&path).map_err(|error| format!("讀不到：{error}"))?;
    let (header, body) = bytes
        .split_at_checked(header as usize)
        .ok_or("讀的時候變短了")?;
    if parent_of(header).as_deref() != Some(parent) {
        return Err("header 說它不是這條對話派的".into());
    }
    let (body, tail) = body
        .split_at_checked(prefix.valid_bytes as usize)
        .ok_or("讀的時候變短了")?;
    if tail.contains(&b'\n') {
        return Err("中間有讀不懂的行".into());
    }
    Ok(body.to_vec())
}

fn has_a_log(directory: &Path) -> bool {
    std::fs::read_dir(directory).is_ok_and(|entries| {
        entries.flatten().any(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            name.starts_with("session.") && name.ends_with(".jsonl")
        })
    })
}

/// 會話目錄名，同 `session-filename.ts` 的 `sessionDirectoryName`，兩邊對 `session-directory-vectors.json`。
fn directory_name(id: &str) -> String {
    const LONGEST: usize = 120;
    const KEPT: usize = 96;
    const DIGEST: usize = 12;
    let encoded = match id {
        "" => return "~".into(),
        "." => "~002E".into(),
        ".." => "~002E~002E".into(),
        _ => id.encode_utf16().fold(String::new(), |mut out, unit| {
            match u8::try_from(unit).map(char::from) {
                Ok(plain) if plain.is_ascii_alphanumeric() || "._-".contains(plain) => {
                    out.push(plain);
                }
                _ => out.push_str(&format!("~{unit:04X}")),
            }
            out
        }),
    };
    if encoded.len() <= LONGEST {
        return encoded;
    }
    let digest = ring::digest::digest(&ring::digest::SHA256, id.as_bytes());
    let hex: String = digest.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}", &encoded[..KEPT], &hex[..DIGEST])
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    use serde_json::json;

    use super::*;
    use crate::session_log::format_version;

    const TOOL: &str = "mcp__crm__send";

    /// 一條對話的日誌，一步一行：`<日誌> <動作> <參數…>`。`R` 是主對話，其他字母是它的子代理。
    struct Script {
        lines: Vec<(String, String)>,
        counts: HashMap<String, u64>,
    }

    fn id_of(log: &str) -> String {
        match log {
            "R" => "thread".into(),
            child => format!("thread/tools:{child}"),
        }
    }

    impl Script {
        fn new(script: &str) -> Script {
            let mut made = Script {
                lines: Vec::new(),
                counts: HashMap::new(),
            };
            for step in script
                .lines()
                .map(str::trim)
                .filter(|step| !step.is_empty())
            {
                made.step(step);
            }
            made
        }

        fn step(&mut self, step: &str) {
            let words: Vec<&str> = step.split_whitespace().collect();
            let (log, action) = (words[0], words[1]);
            let word = |at: usize| words.get(at).copied().unwrap_or(TOOL);
            let asked = |id: &str| json!({ "id": id, "toolName": word(4), "callId": word(3) });
            let decided = |outcome: &str| {
                (
                    "approval/decided",
                    json!({ "id": word(2), "outcome": outcome }),
                )
            };
            let catalog = |mode: &str| {
                let child = id_of(word(2));
                (
                    "subagent/catalog",
                    json!({ "childId": child, "callId": word(3), "mode": mode }),
                )
            };
            let (kind, data) = match action {
                "call" => (
                    "tool/call",
                    json!({ "callId": word(2), "name": word(3), "arguments": "{\"x\":\"SECRET\"}" }),
                ),
                "step" => {
                    // `<callId>[:<工具>]`。
                    let calls = words[2..].iter().map(|asked| {
                        let (id, tool) = asked.split_once(':').unwrap_or((asked, TOOL));
                        json!({ "id": id, "name": tool })
                    });
                    let calls: Vec<Value> = calls.collect();
                    let message = json!({ "type": "ai", "data": { "content": "SECRET", "tool_calls": calls } });
                    ("assistant/message", json!({ "message": message }))
                }
                "ok" => (
                    "tool/result",
                    json!({ "callId": word(2), "isError": false }),
                ),
                "err" => {
                    let mut data = json!({
                        "callId": word(2), "isError": true, "message": { "data": "SECRET" }
                    });
                    if let Some(code) = words.get(3) {
                        data["error"] = json!({ "name": "SECRET", "code": code });
                    }
                    ("tool/result", data)
                }
                // 人那條路：同一個 id 先記中斷再記問題。
                "ask" => {
                    self.push(log, "interrupt/raised", &json!({ "interruptId": word(2) }));
                    ("approval/asked", asked(word(2)))
                }
                // 閘門自己記的那一對。
                "audit" => {
                    self.push(log, "approval/asked", &asked(word(2)));
                    decided("rejected")
                }
                "allow" => decided("allowed-once"),
                "reject" => decided("rejected"),
                "cancel" => decided("cancelled"),
                "raise" => ("interrupt/raised", json!({ "interruptId": word(2) })),
                "turn" => ("turn/start", json!({ "kind": "message", "text": "SECRET" })),
                "resume" => ("turn/start", json!({ "kind": "resume" })),
                "end" => ("turn/end", json!({})),
                "fail" => ("turn/failed", json!({ "message": "SECRET" })),
                "seed" => ("session/end-seed", json!({})),
                "fork" => ("session/end-seed", json!({ "inherited": true })),
                "fg" => catalog("one-shot"),
                "bg" => catalog("continuable"),
                other => panic!("不認得 {other}"),
            };
            self.push(log, kind, &data);
        }

        fn push(&mut self, log: &str, kind: &str, data: &Value) {
            let seq = self.counts.entry(log.into()).or_default();
            let line = json!({ "type": kind, "seq": *seq, "time": 1, "data": data });
            *seq += 1;
            self.lines.push((log.into(), format!("{line}\n")));
        }

        fn logs(&self) -> Vec<&str> {
            let mut logs: Vec<&str> = self.counts.keys().map(String::as_str).collect();
            logs.sort_unstable();
            logs
        }

        fn text(&self, log: &str) -> String {
            let mine = self.lines.iter().filter(|(owner, _)| owner == log);
            mine.map(|(_, line)| line.as_str()).collect()
        }
    }

    fn header(log: &str) -> String {
        let mut header = json!({
            "type": "session", "version": format_version(), "id": id_of(log), "createdAt": 1
        });
        if log != "R" {
            header["parentSession"] = json!("thread");
        }
        format!("{header}\n")
    }

    struct Disk(PathBuf);

    impl Drop for Disk {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    impl Disk {
        fn new() -> Disk {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let name = format!(
                "unknown-calls-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            Disk(std::env::temp_dir().join(name))
        }

        fn of(script: &Script) -> Disk {
            let disk = Disk::new();
            for log in script.logs() {
                disk.write(log, &(header(log) + &script.text(log)));
            }
            disk
        }

        fn layout(&self, log: &str) -> Layout {
            let session_dir = self.0.join(directory_name(&id_of(log)));
            Layout {
                store_dir: self.0.clone(),
                log: session_dir.join(format!("session.v{}.jsonl", format_version())),
                tombstone: self.0.join("tombstone"),
                session_dir,
            }
        }

        fn write(&self, log: &str, text: &str) {
            let layout = self.layout(log);
            std::fs::create_dir_all(&layout.session_dir).unwrap();
            std::fs::write(&layout.log, text).unwrap();
        }

        fn load(&self) -> (Ledger, Vec<String>) {
            let mut ledger = Ledger::default();
            let said = ledger.load(&self.layout("R"), "thread");
            (ledger, said)
        }
    }

    /// `<日誌> <seq>`，照名字排。
    fn names(found: &[Unknown]) -> Vec<String> {
        let mut names: Vec<String> = found
            .iter()
            .map(|unknown| {
                let log = unknown.log.strip_prefix("thread/tools:").unwrap_or("R");
                format!("{log} {}", unknown.seq)
            })
            .collect();
        names.sort_unstable();
        names
    }

    fn live(script: &Script) -> Vec<Unknown> {
        let mut ledger = Ledger::default();
        let layout = Disk::new().layout("R");
        for (handle, log) in script.logs().into_iter().enumerate() {
            ledger.opened(handle as u64, &layout, &id_of(log), Some(&header(log)));
        }
        feed(&mut ledger, &script.lines);
        std::mem::take(&mut ledger.found)
    }

    fn feed(ledger: &mut Ledger, lines: &[(String, String)]) {
        for (log, line) in lines {
            let (seq, event) = trace_event(line.trim_end().as_bytes()).unwrap();
            ledger.apply(&id_of(log), seq, event);
        }
    }

    fn reread(script: &Script) -> Vec<Unknown> {
        let disk = Disk::of(script);
        let mut ledger = Ledger::default();
        let events = |text: String| -> Vec<(u64, TraceEvent)> {
            text.lines()
                .filter_map(|line| trace_event(line.as_bytes()))
                .collect()
        };
        let said = ledger.load_conversation(&disk.layout("R"), "thread", events(script.text("R")));
        assert_eq!(said, Vec::<String>::new());
        std::mem::take(&mut ledger.found)
    }

    /// 從 `text` 的最後面分叉：只帶主對話的行。
    fn fork_of(text: &str) -> Script {
        let own: Vec<&str> = text.lines().filter(|line| line.starts_with("R ")).collect();
        Script::new(&(own.join("\n") + "\nR fork"))
    }

    /// 每一段都收乾淨的劇本：逐行餵、整份重讀、從中間任何一行接回，清單都一樣。
    #[test]
    fn feeding_line_by_line_and_rereading_agree() {
        let cases: &[(&str, &str, &[&str])] = &[
        ("成功的不算", "R turn\nR call c\nR ok c\nR turn", &[]),
        ("重啟時還沒有結果", "R turn\nR call c\nR seed", &["R 1"]),
        ("人說了下一句", "R turn\nR call c\nR turn", &["R 1"]),
        ("接回不收", "R turn\nR call c\nR end\nR resume\nR ok c\nR turn", &[]),
        ("主對話的收尾不收", "R turn\nR call c\nR end\nR resume\nR call c\nR ok c", &[]),
        ("別的工具不看", "R turn\nR call c write_file\nR seed", &[]),
        (
            "Node 補的那一句當作沒有結果",
            "R turn\nR call c\nR err c TOOL_OUTCOME_UNKNOWN\nR end\nR seed\nR turn",
            &["R 1"],
        ),
        (
            "補的那一句接在已經判過的後面，不算第二次",
            "R turn\nR call c\nR seed\nR err c TOOL_OUTCOME_UNKNOWN",
            &["R 1"],
        ),
        ("停在核准就重啟", "R turn\nR call c\nR ask i c\nR end\nR seed", &[]),
        (
            "停在核准按停止",
            "R turn\nR call c\nR ask i c\nR end\nR resume\nR cancel i\nR err c ABORTED_BEFORE_DISPATCH\nR end",
            &[],
        ),
        (
            "核准之後當掉",
            "R turn\nR call c\nR ask i c\nR end\nR resume\nR allow i\nR call c\nR seed",
            &["R 1"],
        ),
        (
            "人拒絕，結果還沒記就當掉",
            "R turn\nR call c\nR ask i c\nR end\nR resume\nR reject i\nR call c\nR seed",
            &[],
        ),
        (
            "人拒絕",
            "R turn\nR call c\nR ask i c\nR end\nR resume\nR reject i\nR call c\nR err c APPROVAL_REJECTED_BY_USER",
            &[],
        ),
        (
            "核准以後政策改成不問，沒有送出",
            "R turn\nR call c\nR ask i c\nR end\nR resume\nR allow i\nR call c\nR audit j c\nR err c APPROVAL_POLICY_NEVER",
            &[],
        ),
        (
            "反問到一半按停止",
            "R turn\nR call c\nR raise q\nR end\nR resume\nR err c ABORTED_BEFORE_DISPATCH",
            &["R 1"],
        ),
        (
            "反問到一半重啟",
            "R turn\nR call c\nR ask i c\nR end\nR resume\nR allow i\nR call c\nR raise q\nR end\nR seed",
            &["R 1"],
        ),
        (
            "回答反問之後連不上",
            "R turn\nR call c\nR raise q\nR end\nR resume\nR call c\nR err c MCP_UNREACHABLE",
            &["R 1"],
        ),
        (
            "回答反問之後被組合行程拒絕",
            "R turn\nR call c\nR raise q\nR end\nR resume\nR call c\nR err c",
            &["R 1"],
        ),
        (
            "反問過之後才被閘門拒絕，還沒記結果就當掉",
            "R turn\nR call c\nR ask i c\nR end\nR resume\nR allow i\nR call c\nR raise q\nR end\nR resume\nR call c\nR audit j c\nR seed",
            &["R 1"],
        ),
        (
            "前一次呼叫的反問不算在這一筆",
            "R turn\nR call b\nR raise q\nR end\nR resume\nR call b\nR ok b\nR call c\nR err c MCP_UNREACHABLE",
            &[],
        ),
        (
            "同一個 callId 重用：舊的還在，新的另外算",
            "R turn\nR call c\nR seed\nR turn\nR call c\nR ok c\nR turn\nR call c\nR err c MCP_TIMEOUT",
            &["R 1", "R 7"],
        ),
        (
            "重用的 callId 只看自己那一段的核准",
            "R turn\nR call c\nR ask i c\nR end\nR seed\nR turn\nR call c\nR seed",
            &["R 7"],
        ),
        (
            "收回的核准說明不了多出來的那一行",
            "R turn\nR call c\nR ask i c\nR end\nR resume\nR cancel i\nR call c\nR err c MCP_UNREACHABLE",
            &["R 1"],
        ),
        ("沒有問題可對的答覆不理", "R turn\nR call c\nR reject i\nR seed", &["R 1"]),
        (
            "核准對的是 callId 加工具名",
            "R turn\nR call c\nR ask i c mcp__crm__other\nR end\nR seed",
            &["R 1"],
        ),
        (
            "同一個 callId 換了工具，舊的那筆照判",
            "R turn\nR call c\nR call c write_file\nR ok c",
            &["R 1"],
        ),
        (
            "前景子代理停在核准就重啟",
            "R turn\nR call d task\nR fg A d\nA call c\nR ask i c\nR end\nR seed",
            &[],
        ),
        (
            "前景子代理核准之後當掉",
            "R turn\nR call d task\nR fg A d\nA call c\nR ask i c\nR end\nR resume\nR allow i\nA call c\nR err d TOOL_OUTCOME_UNKNOWN",
            &["A 0"],
        ),
        (
            "前景子代理核准過、做完",
            "R turn\nR call d task\nR fg A d\nA call c\nR ask i c\nR end\nR resume\nR allow i\nR call d task\nA call c\nA ok c\nR ok d",
            &[],
        ),
        (
            "前景子代理被人拒絕",
            "R turn\nR call d task\nR fg A d\nA call c\nR ask i c\nR end\nR resume\nR reject i\nA call c\nA err c APPROVAL_REJECTED_BY_USER\nR ok d",
            &[],
        ),
        (
            "前景子代理反問之後政策改成不問",
            "R turn\nR call d task\nR fg A d\nA call c\nR ask i c\nR end\nR resume\nR allow i\nA call c\nR raise q\nR end\nR resume\nA call c\nA audit j c\nA err c APPROVAL_POLICY_NEVER\nR ok d",
            &["A 0"],
        ),
        (
            "前景子代理自己的閘門拒絕",
            "R turn\nR call d task\nR fg A d\nA call c\nA audit j c\nR turn",
            &[],
        ),
        (
            "派出之前的核准不算給子代理",
            "R turn\nR call c\nR ask i c\nR end\nR resume\nR reject i\nR call c\nR err c APPROVAL_REJECTED_BY_USER\nR call d task\nR fg A d\nA call c\nR turn",
            &["A 0"],
        ),
        (
            "子代理收掉之後的核准不算給它",
            "R turn\nR call d task\nR fg A d\nA call c\nR ok d\nR call c\nR ask i c\nR end\nR seed",
            &["A 0"],
        ),
        (
            "兩個前景子代理同時用同一個 callId，分不清就算不明",
            "R turn\nR call d task\nR call e task\nR fg A d\nR fg B e\nA call c\nB call c\nR ask i c\nR ask j c\nR end\nR resume\nR allow i\nR reject j\nA call c\nR seed",
            &["A 0", "B 0"],
        ),
        (
            "先收掉的那一個等另一個收掉才判",
            "R turn\nR call d task\nR call e task\nR fg A d\nR fg B e\nA call c\nR ask i c\nR end\nR resume\nR reject i\nR err d\nB call c\nR turn",
            &["A 0", "B 0"],
        ),
        (
            "兩個前景子代理各被拒絕一次",
            "R turn\nR call d task\nR call e task\nR fg A d\nR fg B e\nA call c\nB call c\nR ask i c\nR ask j c\nR end\nR resume\nR reject i\nR reject j\nA call c\nB call c\nA err c APPROVAL_REJECTED_BY_USER\nB err c APPROVAL_REJECTED_BY_USER\nR ok d\nR ok e",
            &[],
        ),
        (
            "不同時候派的前景子代理互不影響",
            "R turn\nR call d task\nR fg A d\nA call c\nA ok c\nR ok d\nR call e task\nR fg B e\nB call c\nR ask i c\nR end\nR seed",
            &[],
        ),
        (
            "背景子代理還在跑，主對話有人說話",
            "R turn\nR call d subagent\nR bg A d\nR ok d\nA turn\nA call c\nR end\nR turn\nA ok c\nA end",
            &[],
        ),
        (
            "背景子代理那一輪失敗",
            "R turn\nR call d subagent\nR bg A d\nR ok d\nA turn\nA call c\nA fail",
            &["A 1"],
        ),
        (
            "背景子代理被自動拒絕",
            "R turn\nR call d subagent\nR bg A d\nA turn\nA call c\nA audit j c\nA err c APPROVAL_POLICY_NEVER\nA end",
            &[],
        ),
        (
            "目錄比子代理的行晚到",
            "R turn\nR call d subagent\nA turn\nA call c\nA fail\nR bg A d",
            &["A 1"],
        ),
        (
"核准與反問是同一個中斷 id，反問到一半按停止",
"R turn\nR call c\nR ask i c\nR end\nR resume\nR allow i\nR call c\nR raise i\nR end\nR resume\nR err c ABORTED_BEFORE_DISPATCH",
&["R 1"],
),
(
"同一批兩次派出帶同一個 callId，先拒絕一個、准了另一個就當掉",
"R turn\nR step d:task d:task\nR call d task\nR fg A d\nR call d task\nR fg B d\nA call a\nB call b\nR ask i a\nR ask j b\nR end\nR resume\nR reject i\nR call d task\nR call d task\nA call a\nA err a APPROVAL_REJECTED_BY_USER\nR ok d\nB call b\nR raise j\nR end\nR resume\nR allow j\nR call d task\nB call b\nR seed",
&["B 0"],
),
(
"兩個前景子代理逐一拒絕：還沒答的那個跟著重進，再停在同一顆核准",
"R turn\nR call d task\nR call e task\nR fg A d\nR fg B e\nA call a\nB call b\nR ask i a\nR ask j b\nR end\nR resume\nR reject i\nA call a\nB call b\nR raise j\nA err a APPROVAL_REJECTED_BY_USER\nR ok d\nR end\nR resume\nR reject j\nB call b\nB err b APPROVAL_REJECTED_BY_USER\nR ok e",
&[],
),
(
"還沒答的那個剛重進就重啟",
"R turn\nR call d task\nR call e task\nR fg A d\nR fg B e\nA call a\nB call b\nR ask i a\nR ask j b\nR end\nR resume\nR reject i\nA call a\nB call b\nR seed",
&[],
),
(
"還沒答的那個剛重進就按停止",
"R turn\nR call d task\nR call e task\nR fg A d\nR fg B e\nA call a\nB call b\nR ask i a\nR ask j b\nR end\nR resume\nR reject i\nA call a\nB call b\nR end\nR resume\nR cancel j\nR err d ABORTED\nR err e ABORTED",
&[],
),
(
"同一個前景子代理重用 callId：前一筆送出過，後一筆停在核准",
"R turn\nR call d task\nR fg A d\nA call c\nR ask i c\nR resume\nR allow i\nA call c\nR raise q\nR resume\nA call c\nA err c MCP_UNREACHABLE\nA call c\nR ask j c\nR end\nR resume\nR cancel j\nR err d ABORTED",
&["A 0", "A 4"],
),
(
"背景子代理反問過之後連不上，只看得出行數",
"R turn\nR call d subagent\nR bg A d\nA turn\nA call c\nA call c\nA err c MCP_UNREACHABLE\nA end",
&["A 1"],
),
(
"別的呼叫的核准不算給這一筆",
"R turn\nR call c\nR ask i x\nR end\nR seed",
&["R 1"],
),
(
"核准的 id 重用：答的是最後那一顆",
"R turn\nR call c\nR ask i c\nR cancel i\nR err c ABORTED_BEFORE_DISPATCH\nR turn\nR call e\nR ask i e\nR resume\nR allow i\nR call e\nR seed",
&["R 7"],
),
(
"同一份目錄記兩次，還是一個子代理",
"R turn\nR call d task\nR fg A d\nR fg A d\nA call c\nR ask i c\nR end\nR seed",
&[],
),
(
"目錄晚到時，只看自己那一段的核准",
"R turn\nR call d subagent\nA turn\nA call c\nA fail\nA turn\nA call c\nA audit j c\nA err c APPROVAL_POLICY_NEVER\nA end\nR bg A d",
&["A 1"],
),
(
"派出收掉才到的那一行，不看之後的核准",
"R turn\nR call d task\nR fg A d\nR ok d\nA call c\nR call c\nR ask i c\nR resume\nR reject i\nR call c\nR err c APPROVAL_REJECTED_BY_USER\nR turn",
&["A 0"],
),
(
                "派出還沒收掉，別的呼叫的結果不算它的",
                "R turn\nR call x read_file\nR call d task\nR fg A d\nA call c\nR ask i c\nR ok x\nR end\nR resume\nR allow i\nA call c\nR seed",
                &["A 0"],
            ),
            (
"同一步兩個一樣的 callId，做完一個就當掉",
"R turn\nR step c c\nR call c\nR call c\nR ok c\nR end\nR seed",
&["R 2", "R 3"],
),
(
"同一步兩個一樣的 callId、工具不同",
"R turn\nR step c:mcp__crm__read c\nR call c mcp__crm__read\nR call c\nR ok c\nR end\nR seed",
&["R 2", "R 3"],
),
(
"同一步兩個一樣的 callId，一個逾時",
"R turn\nR step c c\nR call c\nR call c\nR ok c\nR err c MCP_TIMEOUT\nR turn",
&["R 2", "R 3"],
),
(
"同一步兩個一樣的 callId，另一個不是 MCP",
"R turn\nR step c:read_file c\nR call c read_file\nR call c\nR ok c\nR seed",
&["R 3"],
),
(
"同一步兩個一樣的 callId 都做完",
"R turn\nR step c c\nR call c\nR call c\nR ok c\nR ok c\nR turn",
&[],
),
(
"同一步兩個一樣的 callId 都停在核准",
"R turn\nR step c c\nR call c\nR call c\nR ask i c\nR ask j c\nR end\nR seed",
&[],
),
(
"同一步兩個一樣的 callId，拒一個、另一個還停著",
"R turn\nR step c c\nR call c\nR call c\nR ask i c\nR ask j c\nR end\nR resume\nR reject i\nR call c\nR call c\nR raise j\nR err c APPROVAL_REJECTED_BY_USER\nR end\nR seed",
&[],
),
(
"同一步兩個一樣的 callId，准一個就當掉",
"R turn\nR step c c\nR call c\nR call c\nR ask i c\nR ask j c\nR end\nR resume\nR allow i\nR call c\nR call c\nR raise j\nR seed",
&["R 2", "R 3"],
),
(
"同一步兩個一樣的 callId，反問過之後連不上",
"R turn\nR step c c\nR call c\nR call c\nR raise q\nR ok c\nR end\nR resume\nR call c\nR err c MCP_UNREACHABLE",
&["R 2", "R 3"],
),
(
"下一則回覆開始時，前一步還少一個結果",
"R turn\nR step c c\nR call c\nR call c\nR ok c\nR step c\nR call c\nR ok c",
&["R 2", "R 3"],
),
(
"下一步不重複的 callId 照常一筆",
"R turn\nR step c c\nR call c\nR call c\nR ok c\nR ok c\nR step c\nR call c\nR ok c\nR step c\nR call c\nR seed",
&["R 10"],
),
(
"前景子代理同一步兩個一樣的 callId",
"R turn\nR call d task\nR fg A d\nA step c c\nA call c\nA call c\nA ok c\nR seed",
&["A 1", "A 2"],
),
(
"重複只算那一步：下一步被拒絕的照常不算",
"R turn\nR step c c\nR call c\nR call c\nR ok c\nR ok c\nR step c\nR call c\nR ask i c\nR end\nR resume\nR reject i\nR call c\nR err c APPROVAL_REJECTED_BY_USER\nR turn",
&[],
),
(
"沒有重複的，別則回覆不收掉它",
"R turn\nR step c\nR call c\nR step\nR ok c\nR turn",
&[],
),
(
"同一步兩個一樣的 callId，第一個做完第二個才記開頭",
"R turn\nR step c c\nR call c\nR ok c\nR call c\nR seed",
&["R 2", "R 4"],
),
(
"核准的 id 重用：後一次被拒絕",
"R turn\nR call c\nR ask i c\nR cancel i\nR err c ABORTED_BEFORE_DISPATCH\nR turn\nR call e\nR ask i e\nR end\nR resume\nR reject i\nR call e\nR err e APPROVAL_REJECTED_BY_USER",
&[],
),
("同一步兩個一樣的 callId 都停在核准，按停止只記一個結果",
"R turn\nR step c c\nR call c\nR call c\nR ask i c\nR ask j c\nR end\nR resume\nR cancel i\nR cancel j\nR err c ABORTED_BEFORE_DISPATCH\nR end\nR seed",
&[],
),
(
"一步三個一樣的 callId，做完兩個就當掉",
"R turn\nR step c c c\nR call c\nR call c\nR call c\nR ok c\nR ok c\nR end\nR seed",
&["R 2", "R 3", "R 4"],
),
(
"一步三個一樣的 callId 都做完",
"R turn\nR step c c c\nR call c\nR call c\nR call c\nR ok c\nR ok c\nR ok c\nR turn",
&[],
),
(
"同一步兩個一樣的 callId，第二支先做完、第一支當掉",
"R turn\nR step c c:mcp__crm__read\nR call c\nR call c mcp__crm__read\nR ok c\nR end\nR seed",
&["R 2", "R 3"],
),
(
"准了之後重進的那一行不是另一筆",
"R turn\nR step c\nR call c\nR ask i c\nR end\nR resume\nR allow i\nR call c\nR seed",
&["R 2"],
),
(
"同一步兩個一樣的 callId，准了之後重進的也不是另一筆",
"R turn\nR step c c\nR call c\nR call c\nR ask i c\nR ask j c\nR end\nR resume\nR allow i\nR allow j\nR call c\nR call c\nR seed",
&["R 2", "R 3"],
),
(
"前景子代理一步兩個一樣的 callId、一個不是 MCP，旁邊的也用它停在核准",
"R turn\nR step d:task e:task\nR call d task\nR call e task\nR fg A d\nR fg B e\nA step c:read_file c\nB step c\nA call c read_file\nA call c\nA ok c\nB call c\nR ask i c\nR ask j c\nR end\nR resume\nR allow i\nR call d task\nR call e task\nA call c\nB call c\nR seed",
&["A 2", "B 1"],
),
(
"前景子代理一步兩個一樣的 callId，要核准的另一個不是 MCP",
"R turn\nR step d:task\nR call d task\nR fg A d\nA step c:write_file c\nA call c write_file\nA call c\nR ask i c write_file\nR ask j c\nR end\nR resume\nR allow i\nR call d task\nA call c write_file\nA call c\nA ok c\nR raise j\nR end\nR resume\nR allow j\nR call d task\nA call c\nR raise j\nR end\nR resume\nR call d task\nA call c\nA err c MCP_UNREACHABLE\nR ok d\nR turn",
&["A 2"],
),
(
"一步兩次派出帶同一個 callId，一個沒派成",
"R turn\nR step d:task d:task e:task\nR call d task\nR call d task\nR fg A d\nA step c\nA call c\nR err d INVALID_ARGS\nR call e task\nR fg C e\nC step c\nC call c\nR ask k c\nR ask i c\nR end\nR resume\nR allow k\nR call d task\nA call c\nR call e task\nC call c\nR seed",
&["A 1", "C 1"],
),
(
"另一個剛准了、重進那一行還沒寫就當掉，不能抵掉這一個的",
"R turn\nR step d:task e:task\nR call d task\nR call e task\nR fg A d\nR fg B e\nA step c\nB step c\nA call c\nB call c\nR ask i c\nR ask j c\nR end\nR resume\nR allow i\nR call d task\nR call e task\nA call c\nB call c\nR raise i\nR raise j\nR end\nR resume\nR call d task\nR call e task\nA call c\nB call c\nA err c MCP_UNREACHABLE\nR ok d\nR raise j\nR end\nR resume\nR allow j\nR seed",
&["A 1", "B 1"],
),
(
"沒派成的那個結果先到，派成的還在跑",
"R turn\nR step d:task d:task\nR call d task\nR call d task\nR fg A d\nA turn\nA step c\nA call c\nR err d INVALID_ARGS\nA ok c\nR ok d\nR turn",
&[],
),
(
"派出與 MCP 呼叫帶同一個 callId",
"R turn\nR step d:task d\nR call d task\nR call d\nR fg A d\nA step c\nA call c\nR ok d\nA ok c\nR ok d\nR turn",
&[],
),
(
"派出的那一步少一個結果，下一則回覆就收掉",
"R turn\nR step d:task d:task\nR call d task\nR call d task\nR fg A d\nA step c\nA call c\nR ok d\nR step",
&["A 1"],
),
(
"同一步隔著一支別的",
"R turn\nR step c x c\nR call c\nR call c\nR ok c\nR call x\nR seed",
&["R 2", "R 3", "R 5"],
),
(
"同一步隔著一支別的，做完的是別的",
"R turn\nR step c x c\nR call c\nR call c\nR ok c\nR call x\nR ok x\nR seed",
&["R 2", "R 3"],
),
(
"一樣的 callId，答的是後面那一顆核准",
"R turn\nR step c c\nR call c\nR call c\nR ask i c\nR ask j c\nR end\nR resume\nR allow j\nR call c\nR call c\nR err c MCP_BUSY\nR raise i\nR end\nR resume\nR cancel i\nR end\nR turn",
&[],
),
(
"一樣的 callId，反問的不是停在核准的那一支",
"R turn\nR step c:mcp__crm__free c:write_file\nR call c mcp__crm__free\nR call c write_file\nR ask j c write_file\nR raise i\nR end\nR resume\nR cancel j\nR err c ABORTED_BEFORE_DISPATCH\nR err c ABORTED_BEFORE_DISPATCH\nR end",
&["R 2"],
),
(
"一步要了三個、只開始兩個，都有結果",
"R turn\nR step c c c\nR call c\nR call c\nR err c MCP_BUSY\nR ok c\nR seed",
&[],
),
(
"一步要了三個、只開始兩個，按停止記三個結果",
"R turn\nR step c c c\nR call c\nR call c\nR ask i c\nR ask j c\nR end\nR resume\nR cancel i\nR cancel j\nR err c ABORTED_BEFORE_DISPATCH\nR err c ABORTED_BEFORE_DISPATCH\nR err c ABORTED_BEFORE_DISPATCH\nR end",
&[],
),
(
"一樣的 callId，兩行中間有反問",
"R turn\nR step c c\nR call c\nR raise q\nR call c\nR err c MCP_UNREACHABLE\nR ok c\nR turn",
&["R 2", "R 4"],
),
(
"一樣的 callId，被拒絕的是另一支",
"R turn\nR step c:mcp__crm__free c:write_file\nR call c mcp__crm__free\nR call c write_file\nR ok c\nR ask i c write_file\nR end\nR resume\nR reject i\nR call c write_file\nR seed",
&["R 2"],
),
(
"一樣的 callId，收回的是另一支",
"R turn\nR step c:mcp__crm__free c:write_file\nR call c mcp__crm__free\nR ok c\nR call c write_file\nR ask i c write_file\nR end\nR resume\nR cancel i\nR end\nR turn",
&[],
),
(
"兩個前景子代理同一個 callId：一個被拒絕，另一個又停在核准就當掉",
"R turn\nR call d task\nR call e task\nR fg A d\nR fg B e\nA call c\nB call c\nR ask i c\nR ask j c\nR end\nR resume\nR reject i\nA call c\nB call c\nA err c APPROVAL_REJECTED_BY_USER\nR raise j\nR end\nR seed",
&["B 0"],
),
(
"前景子代理反問過之後才被自己的閘門拒絕，還沒記結果就當掉",
"R turn\nR call d task\nR fg A d\nA call c\nR ask i c\nR end\nR resume\nR allow i\nA call c\nR raise q\nR end\nR resume\nA call c\nA audit j c\nR seed",
&["A 0"],
),
(
"反問過、沒重進就被拒絕，還沒記結果就當掉",
"R turn\nR call c\nR raise q\nR audit j c\nR seed",
&["R 1"],
),
(
"派出與要核准的 MCP 同一個 callId：MCP 先做完，子代理准了、送出後當掉",
"R turn\nR step d:task d\nR call d task\nR call d\nR fg A d\nA step c\nA call c\nR ask i c\nR ask j d\nR end\nR resume\nR allow j\nR call d\nR ok d\nR raise i\nR end\nR resume\nR allow i\nA call c\nR end\nR seed",
&["A 1", "R 3"],
),
(
"派出與免核准的 MCP 同一個 callId：MCP 做完，子代理停在核准、沒人准就當掉",
"R turn\nR step d:task d:mcp__crm__free\nR call d task\nR call d mcp__crm__free\nR fg A d\nA step c\nA call c\nR ok d\nR ask i c\nR end\nR seed",
&["R 3"],
),
("派出還在跑時，主對話的別支也等它收掉才判",
"R turn\nR step d:task x d:read_file\nR call d task\nR fg A d\nA step x\nA call x\nR call d read_file\nR ok d\nR call x\nR err x MCP_UNREACHABLE\nA call x\nA call x\nA ok x\nR ok d\nR turn",
&["R 6"],
),
("主對話那支剛准了、重進那一行還沒寫就當掉，不能抵掉子代理的",
"R turn\nR step d:task d\nR call d task\nR call d\nR fg A d\nA step d\nA call d\nR ask i d\nR raise q\nR end\nR resume\nR call d task\nR call d\nA call d\nA err d MCP_UNREACHABLE\nR raise i\nR end\nR resume\nR allow i\nR seed",
&["A 1", "R 3"],
),
(
"名字只是像 MCP 的不看",
"R turn\nR call c mcp_other\nR seed",
&[],
),
(
"一步要了 [task a, task c, MCP c]：task 接回時多記的那一行不是第二支",
"R turn\nR step a:task c:task c\nR call a task\nR call c task\nR fg A a\nR fg B c\nA step k\nA call k\nB step m\nB call m\nR ask i k\nR ask j m\nR end\nR resume\nR allow i\nR call a task\nR call c task\nA call k\nA ok k\nR ok a\nB call m\nR raise j\nR end\nR resume\nR allow j\nR call c task\nR call c\nB call m\nB ok m\nR ok c\nR end\nR seed",
&["R 21"],
),
(
"一步要了 [task a, task c, MCP c]，MCP 逾時",
"R turn\nR step a:task c:task c\nR call a task\nR call c task\nR fg A a\nR fg B c\nA step k\nB step m\nB call m\nR ask j m\nR end\nR resume\nR reject j\nR call a task\nR call c task\nB call m\nB err m APPROVAL_REJECTED_BY_USER\nR ok a\nR call c\nR err c MCP_TIMEOUT\nR ok c\nR turn",
&["R 14"],
),
(
"一步要了 [task a, task c, MCP c, MCP c]：兩支 MCP 都晚起跑，做完一支就當掉",
"R turn\nR step a:task c:task c c\nR call a task\nR call c task\nR fg A a\nR fg B c\nA step k\nA call k\nB step m\nB call m\nR ask i k\nR ask j m\nR end\nR resume\nR allow i\nR call a task\nR call c task\nA call k\nA ok k\nR ok a\nR call c\nR call c\nR ok c\nB call m\nB ok m\nR ok c\nR end\nR seed",
&["R 16", "R 17"],
),
(
"一步要了 [task a, task c, MCP c, MCP c]，都做完",
"R turn\nR step a:task c:task c c\nR call a task\nR call c task\nR fg A a\nR fg B c\nA step k\nA call k\nB step m\nB call m\nR ask i k\nR ask j m\nR end\nR resume\nR allow i\nR call a task\nR call c task\nA call k\nA ok k\nR ok a\nR call c\nR call c\nR ok c\nR ok c\nB call m\nB ok m\nR ok c\nR turn",
&[],
),
(
"同一步兩支一樣的 callId，第一支重進之後第二支才起跑",
"R turn\nR step c c:mcp__crm__read\nR call c\nR ask i c\nR end\nR resume\nR allow i\nR call c\nR call c mcp__crm__read\nR ok c\nR seed",
&["R 2", "R 9"],
),
(
"回覆裡找不到那個工具名，還是另開一筆",
"R turn\nR step c:task c:task\nR call c task\nR call c task\nR call c\nR ok c\nR ok c\nR turn",
&["R 4"],
),
(
"回覆裡找不到那個工具名，總數夠了就是重進",
"R turn\nR step c:x c:x\nR call c\nR call c\nR ask i c\nR ask j c\nR end\nR resume\nR reject i\nR reject j\nR call c\nR call c\nR err c APPROVAL_REJECTED_BY_USER\nR err c APPROVAL_REJECTED_BY_USER\nR turn",
&[],
),
(
"子代理的呼叫還沒有結果時，主對話的行號不拿來切子代理的日誌",
"R turn\nR call d task\nR fg A d\nA step a\nA audit a3 a\nA call e\nA audit a5 e\nR err d TOOL_OUTCOME_UNKNOWN",
&[],
),
(
"准了之後政策拒絕，還沒記結果就當掉：看最後一次核准",
"R turn\nR call c\nR ask i c\nR end\nR resume\nR allow i\nR call c\nR audit j c\nR err c TOOL_OUTCOME_UNKNOWN",
&[],
),
(
"派出跟它子代理裡的呼叫同一個 callId、不同工具：分得清，被拒絕的不算",
"R turn\nR step c:task\nR call c task\nR fg A c\nA step c\nA call c\nR ask i c\nR end\nR resume\nR reject i\nA call c\nA err c APPROVAL_REJECTED_BY_USER\nR seed",
&[],
),
(
"先收掉的前景子代理，不看它收掉之後的核准",
"R turn\nR step c:task e:task\nR call c task\nR fg A c\nR call e task\nR fg B e\nB call d\nA call d\nB err d APPROVAL_POLICY_NEVER\nR ok e\nR ask i d\nR end\nR resume\nR allow i\nA call d\nA err d MCP_INTERRUPTED\nR ok c",
&["A 0", "B 0"],
),
(
"子代理收掉之後，主對話同 callId 的那一支不跟它搶",
"R turn\nR step c:task d e d:task\nR call c task\nR fg A c\nR call d task\nR fg B d\nB step\nA call e\nR ask i e\nR err c ABORTED\nR err d ABORTED_BEFORE_DISPATCH\nR call e\nR err e ABORTED_BEFORE_DISPATCH\nR err d ABORTED",
&[],
),
(
"先收掉的子代理，不跟它收掉之後才開始、還沒有結果的主對話呼叫搶",
"R turn\nR step d:task e:task c\nR call d task\nR call e task\nR fg A d\nR fg B e\nB step k\nA step c\nA call c\nR ask i c\nR end\nR resume\nR reject i\nR call d task\nR call e task\nA call c\nA err c APPROVAL_REJECTED_BY_USER\nR ok d\nR call c\nR ok e\nR ok c\nR turn",
&[],
),
(
"派出之前就有下場的呼叫，不跟子代理搶",
"R turn\nR step c d:task\nR call c\nR call c\nR err c MCP_UNREACHABLE\nR call d task\nR fg A d\nA call c\nR ask i c\nR end\nR resume\nR allow i\nA call c\nA err c MCP_BUSY\nR err d TOOL_OUTCOME_UNKNOWN",
&["R 2"],
),
(
"主對話那支有了結果之後的核准是子代理的",
"R turn\nR fg A u\nA call c\nR call c\nR err c APPROVAL_POLICY_NEVER\nR ask h c write_file\nR ask i c\nR allow i\nA call c\nR raise h\nR err u ABORTED",
&["A 0", "R 2"],
),
(
"派出從它自己的 tool/call 算起，不從目錄那一行",
"R turn\nR call c task\nR fg A c\nA call c\nR ask h c\nR fg B c\nB call c\nB call c\nR ask i c\nR ask j c\nR reject i\nB call c\nB err c APPROVAL_REJECTED_BY_USER\nR raise j\nA call c\nR raise h\nR seed",
&["A 0"],
),
(
"派出的起點是它那一批的，不是別批的",
"R turn\nR call u task\nR fg A u\nA call c\nR ask i c\nR fg B d\nB call c\nR ask j c\nR allow j\nA call c\nR raise i\nB call c\nB ok c\nB call c\nB err c MCP_BUSY\nR ask k c\nA call c\nR raise k\nR err u TOOL_OUTCOME_UNKNOWN\nR err d TOOL_OUTCOME_UNKNOWN",
&["A 0", "B 3"],
),
(
"沒有回覆可看時，同一個 callId 換工具又換回來，各是一筆",
"R turn\nR call c mcp__crm__free\nR call c\nR call c mcp__crm__free\nR seed",
&["R 1", "R 2", "R 3"],
),
(
            "分叉帶來的那一段只帶主對話的",
            "R turn\nR call c\nR call d task\nR fg A d\nR fork",
            &["R 1"],
        ),
    ];
        for (name, text, expected) in cases {
            let script = Script::new(text);
            assert_eq!(names(&live(&script)), *expected, "{name}：逐行餵");
            assert_eq!(names(&reread(&script)), *expected, "{name}：整份重讀");
            if script.logs() == ["R"] {
                for cut in 0..script.lines.len() {
                    let mut head = Script::new("");
                    head.lines = script.lines[..cut].to_vec();
                    head.counts = HashMap::from([("R".to_owned(), cut as u64)]);
                    let disk = Disk::of(&head);
                    let mut ledger = Ledger::default();
                    let events = head.lines.iter();
                    let events =
                        events.filter_map(|(_, line)| trace_event(line.trim_end().as_bytes()));
                    ledger.load_conversation(&disk.layout("R"), "thread", events.collect());
                    feed(&mut ledger, &script.lines[cut..]);
                    assert_eq!(names(&ledger.found), *expected, "{name}：第 {cut} 行接回");
                }
            }
        }
    }

    #[test]
    fn every_code_is_judged_by_the_table_and_an_unlisted_one_is_unknown() {
        let after = |question: &str, code: &str| {
            let script = Script::new(&format!("R turn\nR call c\n{question}\nR err c {code}"));
            !live(&script).is_empty()
        };
        let sent = "R raise q";
        for code in [
            "MCP_INTERRUPTED",
            "MCP_TIMEOUT",
            "ABORTED",
            "TOOL_TIMEOUT",
            "NEW_CODE",
        ] {
            assert!(after("", code), "{code}");
        }
        for code in [
            "ABORTED_BEFORE_DISPATCH",
            "MCP_UNREACHABLE",
            "MCP_BUSY",
            "MCP_TOOL_GONE",
            "MCP_DISABLED",
            "INVALID_ARGS",
            "UNKNOWN_TOOL",
            "APPROVAL_REJECTED_BY_USER",
            "APPROVAL_POLICY_NEVER",
            "APPROVAL_NO_CHANNEL",
            "APPROVAL_INVALID_REPLY",
            "TOOL_DENIED_BY_LISTENER",
            "",
        ] {
            assert!(!after("", code), "{code}");
            assert!(after(sent, code), "反問過 {code}");
        }
        for code in ["MCP_RESULT_UNUSABLE", "INVALID_TOOL_OUTPUT"] {
            assert!(!after("", code), "{code}");
            assert!(!after(sent, code), "反問過 {code}");
        }
        for code in ["TOOL_OUTCOME_UNKNOWN", "TOOL_NOT_STARTED"] {
            assert!(after("", code), "{code}");
            assert!(!after("R ask i c", code), "停在核准 {code}");
        }
        let not_utf8 = CallResult::Error(Some(vec![0xff]));
        assert_eq!(classify(&not_utf8), Class::Unknown);
    }

    #[test]
    fn a_result_that_cannot_be_read_is_unknown() {
        for data in [
            json!({ "callId": "c" }),
            json!({ "callId": "c", "isError": "no" }),
            json!({ "callId": "c", "isError": true, "error": {} }),
            json!({ "callId": "c", "isError": true, "error": { "code": 1 } }),
        ] {
            let mut script = Script::new("R turn\nR call c");
            script.push("R", "tool/result", &data);
            assert_eq!(names(&live(&script)), ["R 1"], "{data}");
        }
    }

    /// 收尾都還沒寫就當掉：子代理的日誌讀到檔尾就判，主對話的等接回時補的那幾行。
    #[test]
    fn a_subagent_log_nobody_opens_is_judged_at_its_end() {
        let said = |text: &str| Disk::of(&Script::new(text)).load().1;
        let background = "R turn\nR call d subagent\nR bg A d\nR ok d\nA turn\nA call c";
        assert_eq!(said(background).len(), 2);
        assert!(said(background)[0].contains("共 1 筆"));
        assert!(said(background)[1].contains("tools:A\" seq 1 "));

        let foreground = "R turn\nR call d task\nR fg A d\nA call c\nR ask i c";
        assert_eq!(said(foreground), Vec::<String>::new());
        assert_eq!(said(&format!("{foreground}\nR resume\nR allow i")).len(), 2);

        assert_eq!(said("R turn\nR call c"), Vec::<String>::new());
    }

    #[test]
    fn a_subagent_log_that_cannot_be_read_is_said_so() {
        let script = Script::new("R turn\nR call d subagent\nR bg A d\nR ok d\nA turn\nA call c");
        let why = |ruin: &dyn Fn(&Disk, &Path)| {
            let disk = Disk::of(&script);
            ruin(&disk, &disk.layout("A").log);
            let (_, said) = disk.load();
            assert_eq!(said.len(), 1, "{said:?}");
            assert!(
                said[0].contains("tools:A") && said[0].contains("這份算不出來"),
                "{said:?}"
            );
            assert!(!said[0].contains("SECRET"));
            said[0].clone()
        };
        why(&|disk, _| std::fs::remove_dir_all(disk.layout("A").session_dir).unwrap());
        why(&|_, log| std::fs::remove_file(log).unwrap());
        let old =
            why(&|_, log| std::fs::rename(log, log.with_file_name("session.v1.jsonl")).unwrap());
        assert!(old.contains("別版的格式"));
        why(&|disk, log| {
            std::fs::rename(log, disk.0.join("elsewhere")).unwrap();
            std::os::unix::fs::symlink(disk.0.join("elsewhere"), log).unwrap();
        });
        why(&|disk, _| {
            let directory = disk.layout("A").session_dir;
            std::fs::rename(&directory, disk.0.join("elsewhere")).unwrap();
            std::os::unix::fs::symlink(disk.0.join("elsewhere"), directory).unwrap();
        });
        let text = header("A") + &script.text("A");
        why(&|disk, _| disk.write("A", &text.replace("\"thread\"", "\"other\"")));
        why(&|disk, _| disk.write("A", &text.replace("tools:A", "tools:B")));
        why(&|disk, _| disk.write("A", &format!("{}SECRET\n{}", header("A"), script.text("A"))));
    }

    /// 算不出來的那一份可能也用了同一個 `callId`：同時派出的那一個不能靠核准說自己沒執行。
    #[test]
    fn an_unreadable_sibling_makes_the_approval_ambiguous() {
        let script = Script::new(
        "R turn\nR call d task\nR call e task\nR fg A d\nR fg B e\nA call c\nB call c\nR ask i c\nR seed",
    );
        let disk = Disk::of(&script);
        std::fs::remove_file(disk.layout("B").log).unwrap();
        let (_, said) = disk.load();
        assert!(said[0].contains("tools:B"));
        assert!(said[2].contains("tools:A"), "{said:?}");
    }

    #[test]
    fn a_subagent_opened_again_goes_on_from_where_it_was_read() {
        let disk = Disk::of(&Script::new(
            "R turn\nR call d subagent\nR bg A d\nR ok d\nA turn\nA call c",
        ));
        let (mut ledger, _) = disk.load();
        ledger.opened(7, &disk.layout("A"), &id_of("A"), None);
        let rest =
            Script::new("A turn\nA call c\nA err c TOOL_OUTCOME_UNKNOWN\nA turn\nA call c\nA fail");
        feed(&mut ledger, &rest.lines[2..]);
        assert_eq!(names(&ledger.found), ["A 4"]);
    }

    #[test]
    fn a_subagent_whose_log_became_readable_is_read_when_it_is_opened() {
        let script = Script::new("R turn\nR call d subagent\nR bg A d\nR ok d\nA turn\nA call c");
        let disk = Disk::of(&script);
        std::fs::remove_file(disk.layout("A").log).unwrap();
        let (mut ledger, _) = disk.load();
        disk.write("A", &(header("A") + &script.text("A")));
        ledger.opened(7, &disk.layout("A"), &id_of("A"), None);
        let rest = Script::new("A turn\nA call c\nA fail");
        feed(&mut ledger, &rest.lines[2..]);
        assert_eq!(names(&ledger.found), ["A 1"]);
    }

    #[test]
    fn the_subagents_of_the_conversation_it_was_forked_from_are_not_read() {
        let fork = "R turn\nR call d subagent\nR bg A d\nR ok d\nR end\nR fork";
        assert_eq!(Disk::of(&Script::new(fork)).load().1, Vec::<String>::new());
        let own = format!("{fork}\nR turn\nR call e subagent\nR bg B e");
        let (_, said) = Disk::of(&Script::new(&own)).load();
        assert_eq!(said.len(), 1);
        assert!(said[0].contains("tools:B"));
    }

    /// 分叉打開時是一批新寫的行，接回時從磁碟讀；兩條路都沒讀原對話的子代理日誌。
    #[test]
    fn a_fork_lists_what_the_conversation_itself_sent() {
        let text = "R turn\nR step d:task d\nR call d task\nR call d\nR fg A d\nA step d d\nA call d\nA call d\nR ask i d\nR ask j d\nR ask k d\nR end\nR resume\nR allow k\nR call d\nA call d\nA call d\nR err d TOOL_OUTCOME_UNKNOWN\nR end\nR seed";
        let origin = Script::new(text);
        assert_eq!(names(&reread(&origin)), ["A 1", "A 2", "R 3"]);
        let fork = fork_of(text);
        assert_eq!(names(&live(&fork)), ["R 3"]);
        assert_eq!(names(&reread(&fork)), ["R 3"]);
        let parked = fork_of("R turn\nR call c\nR ask i c\nR end\nR seed");
        assert_eq!(names(&live(&parked)), Vec::<String>::new());
    }

    /// 主對話先記目錄、子代理的日誌才打開：從頭寫的那一份沒有少讀。
    #[test]
    fn a_subagent_opened_after_its_catalog_is_not_a_missing_log() {
        let script = Script::new("R turn\nR call d task\nR fg A d\nA call c\nR ask i c\nR turn");
        let mut ledger = Ledger::default();
        let layout = Disk::new().layout("R");
        ledger.opened(0, &layout, "thread", Some(&header("R")));
        feed(&mut ledger, &script.lines[..3]);
        ledger.opened(1, &layout, &id_of("A"), Some(&header("A")));
        feed(&mut ledger, &script.lines[3..]);
        assert_eq!(names(&ledger.found), Vec::<String>::new());
    }

    #[test]
    fn a_fork_is_not_somebodys_subagent() {
        let mut header = json!({ "parentSession": "a" });
        assert_eq!(parent_of(header.to_string().as_bytes()), Some("a".into()));
        header["isSeeded"] = json!(true);
        assert_eq!(parent_of(header.to_string().as_bytes()), None);
    }

    #[test]
    fn loading_says_the_total_and_lists_the_last_twenty() {
        let steps = |n: usize| "R turn\nR call c\nR err c MCP_TIMEOUT\n".repeat(n);
        let (_, said) = Disk::of(&Script::new(&steps(20))).load();
        assert_eq!(said.len(), 21);
        assert!(said[0].ends_with("共 20 筆"));
        let (ledger, said) = Disk::of(&Script::new(&steps(21))).load();
        assert_eq!(said.len(), 21);
        assert!(said[0].ends_with("共 21 筆，列最後 20 筆"));
        assert!(said[1].contains(" seq 4 ") && said[20].contains(" seq 61 "));
        assert!(ledger.found.is_empty());
    }

    #[test]
    fn what_is_printed_is_escaped_and_short_and_has_no_arguments() {
        let long = "x".repeat(SHOWN + 1);
        let script = Script::new(&format!(
            "R turn\nR call c mcp__{long}\nR err c A\u{1b}[2J\u{202e}"
        ));
        let line = live(&script)[0].to_string();
        assert!(!line.contains("SECRET"));
        assert!(!line.contains('\u{1b}') && !line.contains('\u{202e}'));
        assert!(!line.contains(&long) && line.contains('…'));
        let script = Script::new("R turn\nR call c\nR seed");
        assert_eq!(
            live(&script)[0].to_string(),
            "日誌 \"thread\" seq 1 callId \"c\" 工具 \"mcp__crm__send\"，沒有結果"
        );
    }

    #[test]
    fn directory_names_are_the_ones_node_uses() {
        let vectors: Vec<Value> =
            serde_json::from_str(include_str!("../../../session-directory-vectors.json")).unwrap();
        assert!(vectors.len() > 5);
        for vector in vectors {
            let id = vector["id"].as_str().unwrap();
            assert_eq!(directory_name(id), vector["directory"], "{id}");
        }
    }

    #[test]
    fn an_unreadable_sibling_cannot_vouch_for_the_reentries() {
        let script = Script::new(
            "R turn\nR call d task\nR call e task\nR fg A d\nR fg B e\nA call c\nB call c\nB ok c\nR ask i c\nR resume\nR reject i\nA call c\nA err c APPROVAL_REJECTED_BY_USER\nR turn",
        );
        assert_eq!(names(&live(&script)), Vec::<String>::new());
        let disk = Disk::of(&script);
        std::fs::remove_file(disk.layout("B").log).unwrap();
        let (_, said) = disk.load();
        assert!(said[2].contains("APPROVAL_REJECTED_BY_USER"), "{said:?}");
    }

    /// 主對話還沒讀到，子代理就已經打開：它正在跑，不能讀到檔尾就判。
    #[test]
    fn a_subagent_already_open_is_not_judged_at_the_end_of_its_file() {
        let disk = Disk::of(&Script::new(
            "R turn\nR call d subagent\nR bg A d\nR ok d\nA turn\nA call c",
        ));
        let mut ledger = Ledger::default();
        let opened = ledger.open(1, &disk.layout("A"), &id_of("A"), None);
        assert_eq!(opened, Vec::<String>::new());
        let opened = ledger.open(2, &disk.layout("R"), "thread", None);
        assert_eq!(opened, Vec::<String>::new());
        let rest = Script::new("A turn\nA call c\nA ok c\nA call e\nA fail");
        feed(&mut ledger, &rest.lines[2..]);
        assert_eq!(names(&ledger.found), ["A 3"]);
    }

    #[test]
    fn a_conversation_opened_again_is_read_again() {
        let disk = Disk::of(&Script::new("R turn\nR call c"));
        let (mut ledger, _) = disk.load();
        disk.write(
            "R",
            &(header("R") + &Script::new("R turn\nR call c\nR seed").text("R")),
        );
        assert_eq!(ledger.open(1, &disk.layout("R"), "thread", None).len(), 2);
        std::fs::remove_file(disk.layout("R").log).unwrap();
        let said = ledger.open(2, &disk.layout("R"), "thread", None);
        assert!(
            said.len() == 1 && said[0].contains("這份算不出來"),
            "{said:?}"
        );
        let rest = Script::new("R turn\nR call c\nR seed");
        feed(&mut ledger, &rest.lines);
        assert_eq!(names(&ledger.found), ["R 1"]);
    }

    #[test]
    fn a_torn_last_line_is_not_a_broken_log() {
        let script = Script::new("R turn\nR call d subagent\nR bg A d\nR ok d\nA turn\nA call c");
        let disk = Disk::of(&script);
        disk.write("A", &(header("A") + &script.text("A") + "{\"type\":\"too"));
        let (_, said) = disk.load();
        assert!(said.len() == 2 && said[1].contains("tools:A"), "{said:?}");
    }

    #[test]
    fn only_a_log_of_another_version_is_called_another_version() {
        let script = Script::new("R turn\nR call d subagent\nR bg A d");
        for (name, other) in [
            ("session.jsonl", true),
            ("session.v1.jsonl", true),
            ("session.lock", false),
            ("notes.jsonl", false),
        ] {
            let disk = Disk::of(&script);
            let log = disk.layout("A").log;
            std::fs::create_dir_all(log.parent().unwrap()).unwrap();
            std::fs::write(log.with_file_name(name), "").unwrap();
            let (_, said) = disk.load();
            assert_eq!(said[0].contains("別版的格式"), other, "{name}：{said:?}");
        }
    }

    #[test]
    fn a_fork_of_a_fork_owns_only_what_comes_after_the_last_mark() {
        let script = "R turn\nR call d subagent\nR bg A d\nR fork\nR turn\nR call e subagent\nR bg B e\nR fork\nR turn\nR call f subagent\nR bg C f";
        let (_, said) = Disk::of(&Script::new(script)).load();
        assert!(said.len() == 1 && said[0].contains("tools:C"), "{said:?}");
    }

    #[test]
    fn what_was_printed_is_not_printed_again_and_a_long_batch_is_cut() {
        let mut ledger = Ledger::default();
        let layout = Disk::new().layout("R");
        ledger.open(1, &layout, "thread", Some(&header("R")));
        let steps = "R turn\nR call c\nR err c MCP_TIMEOUT\n".repeat(21);
        let script = Script::new(&steps);
        feed(&mut ledger, &script.lines[..3]);
        assert_eq!(ledger.report("thread", false).len(), 1);
        assert_eq!(ledger.report("thread", false), Vec::<String>::new());
        ledger.open(1, &layout, "thread", Some(&header("R")));
        feed(&mut ledger, &script.lines);
        let said = ledger.report("thread", false);
        assert!(said.len() == 21 && said[0].contains("共 21 筆，列最後 20 筆"));
    }

    #[test]
    fn the_reason_is_the_code_or_that_there_is_no_result() {
        let why = |end: &str| {
            let script = Script::new(&format!("R turn\nR call c\nR raise q\nR err c {end}"));
            live(&script)[0].to_string()
        };
        assert!(why("MCP_TIMEOUT").ends_with("，錯誤碼 \"MCP_TIMEOUT\""));
        assert!(why("MCP_UNREACHABLE").ends_with("，錯誤碼 \"MCP_UNREACHABLE\""));
        assert!(why("TOOL_OUTCOME_UNKNOWN").ends_with("，沒有結果"));
        assert!(why("").ends_with("，錯誤沒帶碼"));
        let two = "R turn\nR step c c\nR call c\nR call c\nR err c MCP_TIMEOUT\nR err c ABORTED";
        let found = live(&Script::new(two));
        assert!(found
            .iter()
            .all(|one| one.to_string().contains("MCP_TIMEOUT")));
    }

    /// 照 Node 寫日誌的順序隨機排一條對話，並記著哪幾筆真的送出去了。
    struct Conversation {
        random: u64,
        /// 接回時停著的呼叫的那一層 `task` 也重記一行（`langgraph`）。
        reenters_tasks: bool,
        mix: Mix,
        nodes: Vec<Node>,
        timeline: Vec<Moment>,
        script: Vec<String>,
        /// 第一次當掉在 `script` 的哪裡。
        crash: Option<usize>,
        /// 每一輪收尾之後（當掉的是接回補完之後）：`script` 到哪裡，那時主對話真的不明的有哪些。可以從那裡分叉。
        forks: Vec<(usize, BTreeSet<String>)>,
        /// 真的送出過、沒有確定下場的。
        unclear: BTreeSet<String>,
        /// 沒送出過，但列出來也對的：還沒問、不用問或准了，還沒送出就當掉，日誌看不出差別；或搶同一個 `callId` 分不清。
        tolerated: BTreeSet<String>,
    }

    /// 一步要哪幾支。隨便挑很少碰到最難分的那兩種，所以各佔四分之一。
    #[derive(Clone, Copy, PartialEq)]
    enum Mix {
        Any,
        /// 都是同一個 `callId`，多半是 `task` 與要核准的那一支。
        Crowded,
        /// 主對話是 `[task d, task c, MCP c…]`：同 `callId` 的 MCP 等 `task d` 收掉才起跑。
        Late,
    }

    #[derive(Clone)]
    enum Moment {
        Line(String),
        Started(usize, String),
        Sent(usize),
        Asked(usize),
        Allowed(usize),
        Settled(usize, bool),
    }

    #[derive(Clone, Copy, PartialEq)]
    enum State {
        New,
        Body,
        Parked,
        Reenter { answered: bool },
        Done,
    }

    struct Node {
        log: String,
        call: &'static str,
        tool: &'static str,
        gated: bool,
        state: State,
        asking: bool,
        asked: bool,
        approved: bool,
        questions: u64,
        children: Vec<Vec<usize>>,
        spawned: bool,
        /// 哪幾支的核准可能混在一起，號碼一樣：一起跑的一批；那一步有重複的 `callId` 時是整步，派出要等它的結果收齊才收掉。
        /// 子代理裡的跟派它的那一支一樣。
        batch: usize,
        /// 這幾個 `callId` 各有一支收掉了才起跑；它們停著的話，這一支還沒有記開頭。
        after: Vec<&'static str>,
        contested: bool,
    }

    const TASK: &str = "task";

    impl Conversation {
        fn new(seed: u64) -> Conversation {
            let mut made = Conversation {
                random: seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1,
                reenters_tasks: seed.is_multiple_of(2),
                mix: match seed % 4 {
                    0 => Mix::Late,
                    1 => Mix::Crowded,
                    _ => Mix::Any,
                },
                nodes: Vec::new(),
                timeline: Vec::new(),
                script: Vec::new(),
                crash: None,
                forks: Vec::new(),
                unclear: BTreeSet::new(),
                tolerated: BTreeSet::new(),
            };
            for _ in 0..1 + made.roll(3) {
                made.turn();
            }
            made.script.push("R turn".into());
            made
        }

        fn roll(&mut self, sides: u64) -> u64 {
            self.random ^= self.random << 13;
            self.random ^= self.random >> 7;
            self.random ^= self.random << 17;
            (self.random >> 11) % sides
        }

        fn line(&mut self, line: String) {
            self.timeline.push(Moment::Line(line));
        }

        fn step(&mut self, log: &str, parent: Option<usize>) -> Vec<Vec<usize>> {
            let mut groups: Vec<Vec<usize>> = Vec::new();
            let mut asked = format!("{log} step");
            let late = self.mix == Mix::Late && parent.is_none();
            let crowded = self.mix == Mix::Crowded;
            let size = if late {
                3 + self.roll(2)
            } else {
                1 + self.roll(4)
            };
            let first = self.nodes.len();
            for at in 0..size {
                let mut call = ["c", "c", "d", "e"][self.roll(4) as usize];
                if crowded {
                    call = "c";
                }
                let (mut tool, mut gated) = match self.roll(if parent.is_none() { 8 } else { 5 }) {
                    0 | 1 => (TOOL, true),
                    2..=4 if crowded => (TOOL, true),
                    2 => ("mcp__crm__free", false),
                    3 => ("read_file", false),
                    4 => ("write_file", true),
                    _ => (TASK, false),
                };
                if late {
                    call = if at == 0 { "d" } else { "c" };
                    (tool, gated) = match (at, gated) {
                        (0 | 1, _) => (TASK, false),
                        (_, true) => (TOOL, true),
                        _ => ("mcp__crm__free", false),
                    };
                }
                asked += &format!(" {call}:{tool}");
                self.nodes.push(Node {
                    log: log.to_owned(),
                    call,
                    tool,
                    gated,
                    state: State::New,
                    asking: false,
                    asked: false,
                    approved: false,
                    questions: 0,
                    children: Vec::new(),
                    spawned: false,
                    batch: 0,
                    after: Vec::new(),
                    contested: false,
                });
                let node = self.nodes.len() - 1;
                let parallel =
                    |this: &Self, node: usize| matches!(this.nodes[node].tool, TASK | "read_file");
                let same = |this: &Self, group: &[usize]| {
                    group.iter().any(|&other| this.nodes[other].call == call)
                };
                // 屏障：一樣的 `callId` 一起跑，可以重疊的相鄰幾支一起跑，其他照順序。
                if let Some(at) = groups.iter().position(|group| same(self, group)) {
                    // 不能重疊的那一支要等排在這個 `callId` 前面的，同 `callId` 的另一支可能早就起跑了。
                    if !parallel(self, node) {
                        let calls = groups[at].iter().map(|&other| self.nodes[other].call);
                        self.nodes[node].after = calls.take_while(|other| *other != call).collect();
                    }
                    groups[at].push(node);
                } else if parallel(self, node)
                    && groups
                        .last()
                        .is_some_and(|group| group.iter().all(|&other| parallel(self, other)))
                {
                    groups.last_mut().unwrap().push(node);
                } else {
                    groups.push(vec![node]);
                }
            }
            let calls: BTreeSet<&str> = self.nodes[first..].iter().map(|one| one.call).collect();
            let repeats = calls.len() < size as usize;
            for group in &groups {
                for &node in group {
                    self.nodes[node].batch = match parent {
                        Some(parent) => self.nodes[parent].batch,
                        None if repeats => first,
                        None => group[0],
                    };
                }
            }
            self.line(asked);
            groups
        }

        fn turn(&mut self) {
            let (from, first) = (self.timeline.len(), self.nodes.len());
            self.line("R turn".into());
            let mut going = true;
            for _ in 0..1 + self.roll(3) {
                if going {
                    let groups = self.step("R", None);
                    going = self.run(groups);
                }
            }
            if going {
                self.line("R step".into());
            }
            self.line("R end".into());
            self.contest(first);
            let mut lines = self.timeline.split_off(from);
            let crashed = self.roll(5) < if self.mix == Mix::Crowded { 4 } else { 2 };
            if crashed {
                lines.truncate(1 + self.roll(lines.len() as u64) as usize);
                // 記號排在它那一行前面，那一行沒寫就不算發生；送出去沒有那一行。
                while !matches!(lines.last(), Some(Moment::Line(_) | Moment::Sent(_))) {
                    lines.pop();
                }
            }
            self.settle(&lines);
            for moment in &lines {
                if let Moment::Line(line) = moment {
                    self.script.push(line.clone());
                }
            }
            if crashed {
                self.crash.get_or_insert(self.script.len());
                self.close(&lines);
            }
            let own = self.unclear.iter().filter(|one| one.starts_with("R "));
            let own = own.cloned().collect();
            self.forks.push((self.script.len(), own));
        }

        /// 續接時 Node 補的那幾行，照 `interrupted-turn.ts`：只看最後一次 `turn/start` 之後的。
        fn close(&mut self, lines: &[Moment]) {
            let root = lines.iter().filter_map(|moment| match moment {
                Moment::Line(line) => line.strip_prefix("R "),
                _ => None,
            });
            let (mut open, mut wanted, mut started) = (false, Vec::new(), Vec::new());
            for line in root {
                let words: Vec<String> = line.split_whitespace().map(str::to_owned).collect();
                match &*words[0] {
                    "turn" | "resume" => (open, wanted, started) = (true, Vec::new(), Vec::new()),
                    "end" => open = false,
                    // `<callId>:<工具>`
                    "step" => wanted.extend(words[1..].iter().map(|asked| {
                        let (call, _) = asked.split_once(':').unwrap();
                        call.to_owned()
                    })),
                    "call" => {
                        started.push(words[1].clone());
                        wanted.push(words[1].clone());
                    }
                    "ok" | "err" => wanted.retain(|call| *call != words[1]),
                    _ => {}
                }
            }
            if open {
                wanted.sort();
                wanted.dedup();
                for call in wanted {
                    let code = match started.contains(&call) {
                        true => "TOOL_OUTCOME_UNKNOWN",
                        false => "TOOL_NOT_STARTED",
                    };
                    self.script.push(format!("R err {call} {code}"));
                }
                self.script.push("R end".into());
            }
            self.script.push("R seed".into());
        }

        /// 誰的 `callId` 跟別人一樣，日誌分不出是誰的：同一批裡的，含那一批派出的子代理不管哪一步的呼叫。
        fn contest(&mut self, first: usize) {
            for at in first..self.nodes.len() {
                let mine = &self.nodes[at];
                // 不同份日誌的，工具也要一樣才會搶同一顆核准。
                let same = |theirs: &Node| {
                    theirs.batch == mine.batch
                        && theirs.call == mine.call
                        && (theirs.log == mine.log || theirs.tool == mine.tool)
                };
                let count = self.nodes[first..].iter().filter(|one| same(one)).count();
                self.nodes[at].contested = count > 1;
            }
        }

        fn settle(&mut self, lines: &[Moment]) {
            struct Seen {
                name: String,
                sent: bool,
                waiting: bool,
                clear: bool,
            }
            let mut state: HashMap<usize, Seen> = HashMap::new();
            for moment in lines {
                match moment {
                    Moment::Line(_) => {}
                    Moment::Started(node, name) => {
                        state.entry(*node).or_insert(Seen {
                            name: name.clone(),
                            sent: false,
                            waiting: false,
                            clear: false,
                        });
                    }
                    Moment::Sent(node) => state.get_mut(node).unwrap().sent = true,
                    Moment::Asked(node) => state.get_mut(node).unwrap().waiting = true,
                    Moment::Allowed(node) => state.get_mut(node).unwrap().waiting = false,
                    Moment::Settled(node, clear) => state.get_mut(node).unwrap().clear = *clear,
                }
            }
            for (node, seen) in state {
                if !is_mcp(self.nodes[node].tool.as_bytes()) {
                    continue;
                }
                if seen.sent && !seen.clear {
                    self.unclear.insert(seen.name);
                } else if self.nodes[node].contested || !(seen.clear || seen.waiting) {
                    self.tolerated.insert(seen.name);
                }
            }
        }

        fn write_call(&mut self, node: usize) {
            let Node {
                log, call, tool, ..
            } = &self.nodes[node];
            let (log, line) = (log.clone(), format!("{log} call {call} {tool}"));
            // 每一份日誌的 `seq` 從時間線數回來：前面的輪可能被截短。
            let named = self.seq_of(&log);
            self.timeline.push(Moment::Started(node, named));
            self.line(line);
        }

        fn seq_of(&self, log: &str) -> String {
            let pending = self.timeline.iter().filter_map(|moment| match moment {
                Moment::Line(line) => Some(line),
                _ => None,
            });
            let lines = self.script.iter().chain(pending);
            let seq: u64 = lines
                .filter(|line| line.split(' ').next() == Some(log))
                .map(|line| if line.contains(" ask ") { 2 } else { 1 })
                .sum();
            format!("{log} {seq}")
        }

        fn end(&mut self, node: usize, result: &str, clear: bool) {
            let Node { log, call, .. } = &self.nodes[node];
            let line = match result {
                "ok" => format!("{log} ok {call}"),
                code => format!("{log} err {call} {code}"),
            };
            self.timeline.push(Moment::Settled(node, clear));
            self.line(line.trim_end().into());
            self.nodes[node].state = State::Done;
        }

        /// 這一支往前走一小步。
        fn advance(&mut self, node: usize, stopping: bool) {
            let mcp = is_mcp(self.nodes[node].tool.as_bytes());
            match self.nodes[node].state {
                State::New => {
                    self.write_call(node);
                    if stopping {
                        return self.end(node, "ABORTED_BEFORE_DISPATCH", true);
                    }
                    if self.nodes[node].tool == TASK {
                        if self.roll(6) == 0 {
                            return self.end(node, "INVALID_ARGS", true);
                        }
                        let child = format!("T{node}");
                        let call = self.nodes[node].call;
                        self.line(format!("R fg {child} {call}"));
                        self.nodes[node].spawned = true;
                        let mut steps = self.step(&child, Some(node));
                        if self.roll(3) == 0 {
                            steps.push(Vec::new());
                        }
                        self.nodes[node].children = steps;
                        self.nodes[node].state = State::Body;
                        return;
                    }
                    self.nodes[node].asking = self.nodes[node].gated;
                    self.nodes[node].state = match self.nodes[node].gated {
                        true => State::Parked,
                        false => State::Body,
                    };
                }
                State::Reenter { answered } => {
                    self.write_call(node);
                    self.nodes[node].state = match (answered, self.nodes[node].asking) {
                        (false, _) => State::Parked,
                        (true, true) if !self.nodes[node].approved => {
                            return self.end(node, "APPROVAL_REJECTED_BY_USER", true);
                        }
                        (true, _) => State::Body,
                    };
                    if answered {
                        self.nodes[node].asking = false;
                    }
                }
                State::Body if self.nodes[node].tool == TASK => self.advance_task(node, stopping),
                State::Body if !mcp => {
                    let result = ["ok", "TOOL_TIMEOUT"][usize::from(self.roll(5) == 0)];
                    self.end(node, result, true);
                }
                State::Body => {
                    let asked_before = self.nodes[node].questions > 0;
                    if self.roll(6) == 0 {
                        // 沒送出去就失敗；之前反問過的話，那一次已經送出去了。
                        let code = ["MCP_UNREACHABLE", "MCP_BUSY", ""][self.roll(3) as usize];
                        return self.end(node, code, !asked_before);
                    }
                    self.timeline.push(Moment::Sent(node));
                    if stopping {
                        return self.end(node, "ABORTED", false);
                    }
                    match self.roll(8) {
                        0 | 1 if self.nodes[node].questions < 2 => {
                            self.nodes[node].questions += 1;
                            self.nodes[node].state = State::Parked;
                        }
                        2 => self.end(node, "MCP_TIMEOUT", false),
                        3 => self.end(node, "MCP_INTERRUPTED", false),
                        _ => self.end(node, "ok", true),
                    }
                }
                State::Parked | State::Done => {}
            }
        }

        fn advance_task(&mut self, node: usize, stopping: bool) {
            let child = format!("T{node}");
            while let Some(group) = self.nodes[node].children.first().cloned() {
                if group.is_empty() {
                    // 子代理的下一步，會重用 `callId`。
                    self.nodes[node].children = self.step(&child, Some(node));
                    return;
                }
                if !group
                    .iter()
                    .all(|&one| self.nodes[one].state == State::Done)
                {
                    let group = self.ready(&group);
                    let at = self.roll(group.len() as u64) as usize;
                    return self.advance(group[at], stopping);
                }
                self.nodes[node].children.remove(0);
            }
            match stopping {
                true => self.end(node, "ABORTED", true),
                false => self.end(node, "ok", true),
            }
        }

        /// 這一批裡現在走得動的。
        fn ready(&self, group: &[usize]) -> Vec<usize> {
            let done = |one: &usize| self.nodes[*one].state == State::Done;
            let waits = |node: &Node| {
                let settled = |call: &&str| {
                    let mut finished = group.iter().filter(|one| done(one));
                    finished.any(|&one| self.nodes[one].call == *call)
                };
                node.state == State::New && !node.after.iter().all(settled)
            };
            let ready = group.iter().copied().filter(|&one| {
                let node = &self.nodes[one];
                match node.state {
                    State::Done | State::Parked => false,
                    State::Body if node.tool == TASK => node.children.first().is_none_or(|group| {
                        group.iter().all(done) || !self.ready(group).is_empty()
                    }),
                    _ => !waits(node),
                }
            });
            ready.collect()
        }

        /// 停著的那幾支，連子代理裡的。
        fn parked(&self, group: &[usize]) -> Vec<usize> {
            let mut found = Vec::new();
            for &node in group {
                if self.nodes[node].state == State::Parked {
                    found.push(node);
                }
                if let Some(group) = self.nodes[node].children.first() {
                    found.extend(self.parked(group));
                }
            }
            found
        }

        /// 回 `false`：停下來了，這一輪到此為止。
        fn run(&mut self, groups: Vec<Vec<usize>>) -> bool {
            let all: Vec<usize> = groups.iter().flatten().copied().collect();
            for group in groups {
                loop {
                    let mut stopping = false;
                    loop {
                        let ready = self.ready(&group);
                        if ready.is_empty() {
                            break;
                        }
                        stopping |= self.roll(60) == 0;
                        let at = self.roll(ready.len() as u64) as usize;
                        self.advance(ready[at], stopping);
                    }
                    let parked = self.parked(&group);
                    if parked.is_empty() {
                        if stopping {
                            self.withdraw(&all, &parked);
                            return false;
                        }
                        break;
                    }
                    for &node in &parked {
                        let Node { call, tool, .. } = self.nodes[node];
                        let first = self.nodes[node].asking && !self.nodes[node].asked;
                        if first {
                            self.timeline.push(Moment::Asked(node));
                        }
                        match first {
                            true => self.line(format!("R ask i{node} {call} {tool}")),
                            false => self.line(format!("R raise i{node}")),
                        }
                        self.nodes[node].asked |= first;
                    }
                    self.line("R end".into());
                    self.line("R resume".into());
                    if stopping || self.roll(5) == 0 {
                        self.withdraw(&all, &parked);
                        return false;
                    }
                    self.answer(&group, &parked);
                }
            }
            true
        }

        fn answer(&mut self, group: &[usize], parked: &[usize]) {
            let chosen = parked[self.roll(parked.len() as u64) as usize];
            if self.nodes[chosen].asking {
                let approved = self.roll(3) > 0;
                self.nodes[chosen].approved = approved;
                let verdict = ["reject", "allow"][usize::from(approved)];
                if approved {
                    self.timeline.push(Moment::Allowed(chosen));
                }
                self.line(format!("R {verdict} i{chosen}"));
            }
            if self.reenters_tasks {
                for &node in group {
                    if self.nodes[node].spawned && self.nodes[node].state != State::Done {
                        self.write_call(node);
                    }
                }
            }
            for &node in parked {
                let answered = node == chosen;
                self.nodes[node].state = State::Reenter { answered };
            }
        }

        /// 停著時按停止：問題收回，主對話還沒有結果的那幾支由 pump 寫；子代理那一份不寫。
        fn withdraw(&mut self, all: &[usize], parked: &[usize]) {
            for &node in parked {
                if self.nodes[node].asking {
                    self.line(format!("R cancel i{node}"));
                }
            }
            let (mut answered, mut logged) = (Vec::new(), Vec::new());
            for &node in all {
                let Node { call, state, .. } = self.nodes[node];
                if state == State::Done {
                    answered.push(call);
                }
                if state != State::New {
                    logged.push(call);
                }
            }
            for &node in all {
                let Node { call, state, .. } = self.nodes[node];
                if state == State::Done || answered.contains(&call) {
                    continue;
                }
                if state == State::New && !logged.contains(&call) {
                    self.write_call(node);
                }
                let spawned = self.nodes[node].spawned;
                let code = ["ABORTED_BEFORE_DISPATCH", "ABORTED"][usize::from(spawned)];
                if state == State::New && logged.contains(&call) {
                    self.line(format!("R err {call} {code}"));
                    self.nodes[node].state = State::Done;
                } else {
                    let clear = self.nodes[node].questions == 0;
                    self.end(node, code, clear);
                }
            }
        }
    }

    /// 多列的與漏的；三條路不一樣時直接紅。
    fn check_conversation(seed: u64) -> Result<(), String> {
        let made = Conversation::new(seed);
        let text = made.script.join("\n");
        let script = with_subagent_files(&text);
        let fed: BTreeSet<String> = renamed(&live(&script));
        let read = renamed(&reread(&script));
        let fail = |what: &str| {
            Err(format!(
                "種子 {seed}：{what}\n真的不明 {:?}\n逐行 {fed:?}\n重讀 {read:?}\n{text}",
                made.unclear
            ))
        };
        if fed != read {
            return fail("逐行餵與整份重讀不同");
        }
        if let Some(cut) = made.crash {
            let head = with_subagent_files(&made.script[..cut].join("\n"));
            let disk = Disk::of(&head);
            let mut ledger = Ledger::default();
            let root = head.text("R");
            let events = root.lines().filter_map(|line| trace_event(line.as_bytes()));
            ledger.load_conversation(&disk.layout("R"), "thread", events.collect());
            for log in script.logs() {
                let new = || Log::new(log != "R");
                ledger.logs.entry(id_of(log)).or_insert_with(new);
            }
            feed(&mut ledger, &script.lines[head.lines.len()..]);
            let resumed = renamed(&ledger.found);
            if resumed != fed {
                return fail(&format!("當掉處接回不同：{resumed:?}"));
            }
        }
        if let Some(missed) = made.unclear.iter().find(|one| !fed.contains(*one)) {
            return fail(&format!("漏了 {missed}"));
        }
        for (cut, sent) in &made.forks {
            let fork = fork_of(&made.script[..*cut].join("\n"));
            let (fed, read) = (renamed(&live(&fork)), renamed(&reread(&fork)));
            let text = fork.text("R");
            if fed != read {
                return fail(&format!("分叉，逐行 {fed:?}、重讀 {read:?} 不同：{text}"));
            }
            if let Some(missed) = sent.iter().find(|one| !fed.contains(*one)) {
                return fail(&format!("分叉漏了 {missed}：{fed:?}"));
            }
            let fine = |one: &&String| sent.contains(*one) || made.tolerated.contains(*one);
            if let Some(extra) = fed.iter().find(|one| !fine(one)) {
                return fail(&format!("分叉多列了 {extra}：第 {cut} 行"));
            }
        }
        let fine = |one: &&String| made.unclear.contains(*one) || made.tolerated.contains(*one);
        match fed.iter().find(|one| !fine(one)) {
            Some(extra) => fail(&format!("多列了 {extra}")),
            None => Ok(()),
        }
    }

    /// 派出的子代理都有檔，只有 header 也算。
    fn with_subagent_files(text: &str) -> Script {
        let mut script = Script::new(text);
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("R fg ") {
                let child = rest.split(' ').next().unwrap();
                script.counts.entry(child.into()).or_default();
            }
        }
        script
    }

    fn renamed(found: &[Unknown]) -> BTreeSet<String> {
        names(found).into_iter().collect()
    }

    /// `UNKNOWN_CALLS_SEEDS` 可以加量，印出每一種的第一條。
    #[test]
    fn random_conversations_lose_nothing_and_read_the_same_every_way() {
        let wanted = std::env::var("UNKNOWN_CALLS_SEEDS").ok();
        let seeds: u64 = wanted.and_then(|seeds| seeds.parse().ok()).unwrap_or(1_500);
        let failed: Vec<String> = (1..=seeds)
            .filter_map(|s| check_conversation(s).err())
            .collect();
        let shortest = failed.iter().min_by_key(|why| why.len());
        assert!(
            failed.is_empty(),
            "{} 條：{}",
            failed.len(),
            shortest.unwrap()
        );
    }
}
