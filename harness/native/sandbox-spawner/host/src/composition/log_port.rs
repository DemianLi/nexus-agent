//! 會話日誌的寫入端在組合行程裡的那一層：葉子經橋叫 `log_open`／`log_append`／`log_flush`／`log_close`，
//! 另一條執行緒握著 [`Writer`]、做 `write` 與 `fsync`，做完經自管道叫醒主迴圈回覆。主迴圈同時跑前台轉送與心跳，不能在那裡落盤。
//!
//! - `log_append` 的回覆就是落盤確認。窗口是 [`WINDOW`]：第一批進來開窗，到期一起寫；收尾事件一到就寫；上一次寫的期間
//!   到的不再等窗口，接著寫。
//! - 寫失敗：行留著、記一行、之後的 `log_append` 照收但直接回錯，不再自動寫；`log_flush`、`log_close`、葉子斷線與行程收尾時重試。
//! - 一批太長時葉子在碼點邊界分段送，不一定切在行尾；`more` 的那幾段只暫存、馬上回。
//! - 葉子斷線：留著的行先寫，再放掉全部寫入器（放租約）。舊連線的呼叫不回。
//! - 開了核准帳本時，[`super::approval_gate`] 不收的一批（核准或政策事件）整批丟掉、回 `approval_refused`；那個寫入器之後的 `log_append`、
//!   `log_flush`、`log_close` 也回錯，先前收下的行照寫。
//! - MCP 呼叫轉給宿主之前，[`LogPort::confirm`] 問那一次的 `tool/call` 落盤了沒有：還沒就馬上寫，不等窗口。只認經這個把手收下的行；
//!   同一個 `callId` 有好幾行時看最後一行，是 `tool/result` 就不算。
//! - 會話根是自己的 argv 給的：葉子送來的 `root` 要和它相同，其餘只送名字，每一個都要是單一路徑元件。

use std::collections::{HashMap, VecDeque};
use std::os::fd::RawFd;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::approval_gate::{Gate, Source};
use crate::host_protocol::{CallError, ErrorCode};
use crate::pair::{Pair, SendError};
use crate::session_log::{
    closes_turn_line, is_approval_audit_line, tool_event, Layout, ToolEvent, Writer, WriterError,
};
use crate::wake::{Wake, Waker};

pub const METHODS: [&str; 4] = ["log_open", "log_append", "log_flush", "log_close"];

/// 批次窗口，同 TS 那一側出廠的 `session-persistence.windowMs`。
const WINDOW: Duration = Duration::from_millis(10);

enum Op {
    Open {
        layout: Layout,
        id: String,
        start: Start,
        source: Option<Box<Source>>,
    },
    Append {
        log: u64,
        lines: String,
        more: bool,
    },
    Flush {
        log: u64,
    },
    Close {
        log: u64,
    },
}

enum Start {
    Create { header: String },
    Resume { events: u64 },
}

enum Job {
    Call {
        generation: u64,
        call: u64,
        arrived: Instant,
        op: Op,
    },
    Approved(Vec<u8>),
    Confirm {
        call: u64,
        log: u64,
        tool_call: String,
    },
    Reset,
    Stop,
}

struct Done {
    generation: u64,
    call: u64,
    outcome: Result<Value, CallError>,
}

/// 一個寫入把手收下、還沒有結果的工具呼叫。
#[derive(Default)]
struct Calls {
    /// 值是收下它的那一刻 `batches` 的值。
    open: HashMap<Vec<u8>, u64>,
    /// 寫成功過幾批：比它小的那些呼叫已經在磁碟上。
    batches: u64,
    /// 排給寫入執行緒、它還沒處理完的 `log_append`：不是零的話，上面兩格看不到最後幾行。
    queued: u64,
}

impl Calls {
    fn note(&mut self, lines: &[u8]) {
        for line in lines.split(|&byte| byte == b'\n') {
            match tool_event(line) {
                Some(ToolEvent::Call(call)) => {
                    self.open.insert(call, self.batches);
                }
                Some(ToolEvent::Result(call)) => {
                    self.open.remove(&call);
                }
                None => {}
            }
        }
    }

    fn durable(&self, call: &str) -> Option<bool> {
        self.open
            .get(call.as_bytes())
            .map(|&batch| batch < self.batches)
    }
}

/// 每個把手一格。寫入執行緒記、主迴圈查；寫磁碟時不握著鎖。
#[derive(Clone, Default)]
struct CallBook(Arc<Mutex<HashMap<u64, Calls>>>);

impl CallBook {
    fn lock(&self) -> MutexGuard<'_, HashMap<u64, Calls>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// 葉子那一次的本地代號（換葉子也不重複），與它的 `tool/call` 落盤了沒有。
type Confirmed = (u64, Result<(), String>);

pub struct LogPort {
    root: PathBuf,
    jobs: Sender<Job>,
    done: Receiver<Done>,
    audit: Receiver<(u64, Vec<u8>)>,
    confirmed: Receiver<Confirmed>,
    calls: CallBook,
    wake: Wake,
    generation: u64,
    unsent: VecDeque<Done>,
    thread: Option<JoinHandle<()>>,
}

impl LogPort {
    pub fn start(
        root: PathBuf,
        approval_ledger: bool,
        audit_wanted: bool,
    ) -> std::io::Result<LogPort> {
        let wake = Wake::new()?;
        let (jobs, inbox) = channel();
        let (outbox, done) = channel();
        let (audit_out, audit) = channel();
        let (confirmed_out, confirmed) = channel();
        let calls = CallBook::default();
        let confirm = audit_wanted.then(|| (calls.clone(), confirmed_out));
        let ledger = (approval_ledger || audit_wanted).then(|| Ledger {
            gate: approval_ledger.then(Gate::default),
            audit: audit_out,
        });
        let waker = wake.waker();
        let thread = std::thread::Builder::new()
            .name("session-log".into())
            .spawn(move || Worker::new(outbox, ledger, confirm, waker).run(&inbox))?;
        Ok(LogPort {
            root,
            jobs,
            done,
            audit,
            confirmed,
            calls,
            wake,
            generation: 0,
            unsent: VecDeque::new(),
            thread: Some(thread),
        })
    }

    pub fn fd(&self) -> RawFd {
        self.wake.fd()
    }

    pub fn call(&mut self, call: u64, method: &str, payload: &Value) {
        let generation = self.generation;
        match parse(&self.root, method, payload) {
            Ok(op) => {
                if let Op::Append { log, .. } = &op {
                    if let Some(calls) = self.calls.lock().get_mut(log) {
                        calls.queued += 1;
                    }
                }
                if self
                    .jobs
                    .send(Job::Call {
                        generation,
                        call,
                        arrived: Instant::now(),
                        op,
                    })
                    .is_err()
                {
                    self.unsent.push_back(Done {
                        generation,
                        call,
                        outcome: Err(service("會話日誌的寫入執行緒沒了")),
                    });
                }
            }
            Err(why) => self.unsent.push_back(Done {
                generation,
                call,
                outcome: Err(CallError {
                    code: ErrorCode::BadPayload,
                    message: why.to_string(),
                }),
            }),
        }
    }

    pub fn approved(&mut self, interrupt_id: &[u8]) {
        let _ = self.jobs.send(Job::Approved(interrupt_id.to_vec()));
    }

    /// 問 `log` 這個把手收下的 `tool_call` 落盤了沒有。沒有排著的行、而且已經在磁碟上的當場回；`None` 是交給寫入執行緒，答案由
    /// [`LogPort::confirmed`] 取，寫磁碟卡住時要等它放開。
    pub fn confirm(
        &mut self,
        call: u64,
        log: u64,
        tool_call: String,
    ) -> Option<Result<(), String>> {
        let known = self
            .calls
            .lock()
            .get(&log)
            .filter(|calls| calls.queued == 0)
            .and_then(|calls| calls.durable(&tool_call));
        if known == Some(true) {
            return Some(Ok(()));
        }
        self.jobs
            .send(Job::Confirm {
                call,
                log,
                tool_call,
            })
            .err()
            .map(|_| Err("會話日誌的寫入執行緒沒了".to_string()))
    }

    pub fn confirmed(&mut self) -> impl Iterator<Item = Confirmed> + '_ {
        self.confirmed.try_iter()
    }

    /// 把做完的回給葉子；橋暫停時留著，下一圈再送。
    pub fn pump(&mut self, pair: &mut Pair) {
        self.wake.drain();
        let generation = self.generation;
        self.unsent.extend(
            self.done
                .try_iter()
                .filter(|done| done.generation == generation),
        );
        while let Some(done) = self.unsent.front() {
            if pair.finish(done.call, done.outcome.clone()) == Err(SendError::Paused) {
                return;
            }
            self.unsent.pop_front();
        }
    }

    pub fn audit_lines(&mut self) -> impl Iterator<Item = Vec<u8>> + '_ {
        let current = self.generation;
        self.audit
            .try_iter()
            .filter_map(move |(generation, line)| (generation == current).then_some(line))
    }

    pub fn disconnected(&mut self) {
        self.generation += 1;
        self.unsent.clear();
        let _ = self.jobs.send(Job::Reset);
    }

    /// 寫完留著的行、放掉全部寫入器。
    pub fn stop(mut self) {
        let _ = self.jobs.send(Job::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn service(message: impl std::fmt::Display) -> CallError {
    CallError {
        code: ErrorCode::ServiceError,
        message: message.to_string(),
    }
}

/// 葉子靠訊息開頭的碼分得出兩種要照型別拋的錯。
fn writer_error(error: &WriterError) -> CallError {
    match error {
        WriterError::AlreadyExists => service(format_args!("already_exists: {error}")),
        WriterError::Locked => service(format_args!("locked: {error}")),
        _ => service(error),
    }
}

fn parse(root: &Path, method: &str, payload: &Value) -> Result<Op, &'static str> {
    let text = |key: &str| payload[key].as_str().ok_or("缺字串欄位");
    let number = |key: &str| payload[key].as_u64().ok_or("缺非負整數欄位");
    let name = |key: &str| {
        let name = text(key)?;
        let single = !matches!(name, "" | "." | "..") && !name.contains(['/', '\0']);
        single.then_some(name).ok_or("名字要是單一路徑元件")
    };
    Ok(match method {
        "log_open" => {
            if Path::new(text("root")?) != root {
                return Err("葉子解出的會話日誌根和組合行程的不是同一個");
            }
            let store_dir = root.join(name("project")?);
            let session_dir = store_dir.join(name("directory")?);
            let source = match payload["header"].as_str() {
                Some(header) if payload.get("sourceDirectory").is_some() => forked_from(header)
                    .map(|id| -> Result<Box<Source>, &'static str> {
                        let directory = store_dir.join(name("sourceDirectory")?);
                        Ok(Box::new(Source {
                            log: directory.join(name("log")?),
                            directory,
                            id,
                        }))
                    })
                    .transpose()?,
                _ => None,
            };
            Op::Open {
                source,
                layout: Layout {
                    log: session_dir.join(name("log")?),
                    tombstone: store_dir.join(name("tombstone")?),
                    session_dir,
                    store_dir,
                },
                id: text("id")?.to_owned(),
                start: match payload["header"].as_str() {
                    Some(header) => Start::Create {
                        header: header.to_owned(),
                    },
                    None => Start::Resume {
                        events: number("events")?,
                    },
                },
            }
        }
        "log_append" => Op::Append {
            log: number("log")?,
            lines: text("lines")?.to_owned(),
            more: payload["more"].as_bool().unwrap_or(false),
        },
        "log_flush" => Op::Flush {
            log: number("log")?,
        },
        "log_close" => Op::Close {
            log: number("log")?,
        },
        _ => return Err("不認得的 method"),
    })
}

fn forked_from(header: &str) -> Option<String> {
    let header: Value = serde_json::from_str(header).ok()?;
    if header["isSeeded"] != true {
        return None;
    }
    header["parentSession"].as_str().map(str::to_owned)
}

struct Session {
    writer: Writer,
    source: Option<Box<Source>>,
    log: PathBuf,
    /// 收了還沒落盤的整行。
    buffer: Vec<u8>,
    /// 分段送到一半的那一批（`more` 的段）。
    partial: Vec<u8>,
    /// 等這一批落盤的 `log_append`。
    waiting: Vec<(u64, u64)>,
    due: Option<Instant>,
    written: Option<Instant>,
    /// 上一次寫失敗的原因；有值時不自動寫，只在 flush、close 與放掉全部寫入器時重試。
    failed: Option<String>,
    refused: Option<String>,
}

impl Session {
    fn new(writer: Writer, log: PathBuf, source: Option<Box<Source>>) -> Session {
        Session {
            writer,
            source,
            log,
            buffer: Vec::new(),
            partial: Vec::new(),
            waiting: Vec::new(),
            due: None,
            written: None,
            failed: None,
            refused: None,
        }
    }

    fn size(&self) -> u64 {
        std::fs::metadata(&self.log).map_or(0, |found| found.len())
    }
}

fn wait_after(arrived: Instant, written: Option<Instant>) -> Duration {
    match written {
        Some(written) if arrived <= written => Duration::ZERO,
        _ => WINDOW,
    }
}

struct Ledger {
    gate: Option<Gate>,
    audit: Sender<(u64, Vec<u8>)>,
}

struct Worker {
    out: Sender<Done>,
    ledger: Option<Ledger>,
    /// 有值才記工具呼叫、才答 [`Job::Confirm`]。
    confirm: Option<(CallBook, Sender<Confirmed>)>,
    waker: Waker,
    sessions: HashMap<u64, Session>,
    next: u64,
}

impl Worker {
    fn new(
        out: Sender<Done>,
        ledger: Option<Ledger>,
        confirm: Option<(CallBook, Sender<Confirmed>)>,
        waker: Waker,
    ) -> Worker {
        Worker {
            out,
            ledger,
            confirm,
            waker,
            sessions: HashMap::new(),
            next: 1,
        }
    }

    fn run(mut self, inbox: &Receiver<Job>) {
        loop {
            let due = self
                .sessions
                .values()
                .filter_map(|session| session.due)
                .min();
            let job = match due {
                Some(at) => inbox.recv_timeout(at.saturating_duration_since(Instant::now())),
                None => inbox.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            let mut next = match job {
                Ok(job) => Some(job),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return self.release_all(),
            };
            // 到期寫之前先收完排著的：窗口可能在寫別批的時候就過了，一個一個寫會一行一次 `fsync`。
            while let Some(job) = next {
                match job {
                    Job::Call {
                        generation,
                        call,
                        arrived,
                        op,
                    } => {
                        let appended = match &op {
                            Op::Append { log, .. } => Some(*log),
                            _ => None,
                        };
                        self.handle(generation, call, arrived, op);
                        if let (Some(log), Some((calls, _))) = (appended, &self.confirm) {
                            if let Some(calls) = calls.lock().get_mut(&log) {
                                calls.queued = calls.queued.saturating_sub(1);
                            }
                        }
                    }
                    Job::Approved(interrupt_id) => {
                        if let Some(ledger) = self.ledger.as_mut() {
                            if let Some(gate) = ledger.gate.as_mut() {
                                gate.approved(&interrupt_id);
                            }
                        }
                    }
                    Job::Confirm {
                        call,
                        log,
                        tool_call,
                    } => self.confirm(call, log, &tool_call),
                    Job::Reset => {
                        self.release_all();
                        if let Some(ledger) = self.ledger.as_mut() {
                            if let Some(gate) = ledger.gate.as_mut() {
                                gate.disconnected();
                            }
                        }
                    }
                    Job::Stop => return self.release_all(),
                }
                next = inbox.try_recv().ok();
            }
            let now = Instant::now();
            let ready: Vec<u64> = self
                .sessions
                .iter()
                .filter(|(_, session)| session.due.is_some_and(|at| at <= now))
                .map(|(&log, _)| log)
                .collect();
            for log in ready {
                self.write_out(log);
            }
        }
    }

    fn reply(&self, generation: u64, call: u64, outcome: Result<Value, CallError>) {
        let _ = self.out.send(Done {
            generation,
            call,
            outcome,
        });
        self.waker.wake();
    }

    fn handle(&mut self, generation: u64, call: u64, arrived: Instant, op: Op) {
        let missing = || service("沒有這個寫入把手");
        match op {
            Op::Open {
                layout,
                id,
                start,
                source,
            } => {
                let outcome = self.open(layout, &id, &start, source);
                self.reply(generation, call, outcome);
            }
            Op::Append { log, lines, more } => {
                let Some(session) = self.sessions.get_mut(&log) else {
                    return self.reply(generation, call, Err(missing()));
                };
                if let Some(why) = session.refused.clone() {
                    return self.reply(generation, call, Err(service(why)));
                }
                if more {
                    session.partial.extend_from_slice(lines.as_bytes());
                    return self.reply(generation, call, Ok(Value::Null));
                }
                let from = session.buffer.len();
                session.buffer.append(&mut session.partial);
                session.buffer.extend_from_slice(lines.as_bytes());
                if let Some(ledger) = self.ledger.as_mut() {
                    let batch = &session.buffer[from..];
                    let admitted = match ledger.gate.as_mut() {
                        Some(gate) => gate.admit(batch, session.source.as_deref()),
                        None => Ok(()),
                    };
                    if let Err(why) = admitted {
                        say!("拒收一批日誌：{why}：{}", session.log.display());
                        session.buffer.truncate(from);
                        let why = format!("approval_refused: {why}");
                        session.refused = Some(why.clone());
                        return self.reply(generation, call, Err(service(why)));
                    }
                    session.source = None;
                    for line in session.buffer[from..].split(|&byte| byte == b'\n') {
                        if is_approval_audit_line(line) {
                            let _ = ledger.audit.send((generation, line.to_vec()));
                            self.waker.wake();
                        }
                    }
                }
                if let Some((calls, _)) = &self.confirm {
                    if let Some(calls) = calls.lock().get_mut(&log) {
                        calls.note(&session.buffer[from..]);
                    }
                }
                if let Some(why) = session.failed.clone() {
                    return self.reply(generation, call, Err(service(why)));
                }
                session.waiting.push((generation, call));
                let closes = session.buffer[from..]
                    .split(|&byte| byte == b'\n')
                    .any(closes_turn_line);
                if closes {
                    self.write_out(log);
                } else {
                    let wait = wait_after(arrived, session.written);
                    session.due.get_or_insert(arrived + wait);
                }
            }
            Op::Flush { log } => {
                let outcome = self.flush(log);
                self.reply(generation, call, outcome);
            }
            Op::Close { log } => {
                let outcome = match self.sessions.get(&log) {
                    Some(session)
                        if !session.buffer.is_empty()
                            || session.failed.is_some()
                            || session.refused.is_some() =>
                    {
                        self.flush(log)
                    }
                    Some(_) => Ok(Value::Null),
                    None => Err(missing()),
                };
                self.sessions.remove(&log);
                if let Some((calls, _)) = &self.confirm {
                    calls.lock().remove(&log);
                }
                self.reply(generation, call, outcome);
            }
        }
    }

    fn open(
        &mut self,
        layout: Layout,
        id: &str,
        start: &Start,
        source: Option<Box<Source>>,
    ) -> Result<Value, CallError> {
        let log = layout.log.clone();
        let writer = match start {
            Start::Create { header } => Writer::create(layout, id, header.as_bytes()),
            Start::Resume { events } => Writer::open(layout, id).and_then(|(writer, prefix)| {
                if prefix.events == *events {
                    Ok(writer)
                } else {
                    Err(WriterError::Rejected {
                        index: 0,
                        reason: "磁碟上的顆數和葉子讀到的不一樣",
                    })
                }
            }),
        }
        .map_err(|error| writer_error(&error))?;
        let handle = self.next;
        self.next += 1;
        self.sessions
            .insert(handle, Session::new(writer, log, source));
        if let Some((calls, _)) = &self.confirm {
            calls.lock().insert(handle, Calls::default());
        }
        Ok(json!({ "log": handle }))
    }

    fn write_out(&mut self, log: u64) {
        let Some(session) = self.sessions.get_mut(&log) else {
            return;
        };
        session.due = None;
        let outcome = if session.buffer.is_empty() {
            Ok(())
        } else {
            let outcome = session.writer.append(&session.buffer);
            session.written = Some(Instant::now());
            outcome
        };
        let reply = match outcome {
            Ok(()) => {
                session.buffer.clear();
                if let Some((calls, _)) = &self.confirm {
                    if let Some(calls) = calls.lock().get_mut(&log) {
                        calls.batches += 1;
                    }
                }
                session.failed = None;
                Ok(json!({ "bytes": session.size() }))
            }
            Err(error) => {
                if session.failed.is_none() {
                    say!(
                        "會話日誌寫入失敗，行留著、自動寫入暫停，下一次 flush 重試：{} {error}",
                        session.log.display()
                    );
                }
                session.failed = Some(writer_error(&error).message);
                Err(writer_error(&error))
            }
        };
        for (generation, call) in std::mem::take(&mut session.waiting) {
            self.reply(generation, call, reply.clone());
        }
    }

    fn confirm(&mut self, call: u64, log: u64, tool_call: &str) {
        let Some((calls, answers)) = self.confirm.clone() else {
            return;
        };
        let outcome = self.make_durable(&calls, log, tool_call);
        let _ = answers.send((call, outcome));
        self.waker.wake();
    }

    fn make_durable(&mut self, calls: &CallBook, log: u64, tool_call: &str) -> Result<(), String> {
        if !self.sessions.contains_key(&log) {
            return Err("沒有這份會話日誌的寫入把手".into());
        }
        let known = calls
            .lock()
            .get(&log)
            .and_then(|calls| calls.durable(tool_call));
        match known {
            None => return Err("這份會話日誌裡沒有這次呼叫的紀錄，或它已經有結果".into()),
            Some(true) => return Ok(()),
            Some(false) => self.write_out(log),
        }
        match self.sessions.get(&log).and_then(|s| s.failed.as_ref()) {
            Some(why) => Err(format!("這次呼叫的紀錄寫不進磁碟（{why}）")),
            None => Ok(()),
        }
    }

    fn flush(&mut self, log: u64) -> Result<Value, CallError> {
        self.write_out(log);
        let session = self
            .sessions
            .get_mut(&log)
            .ok_or_else(|| service("沒有這個寫入把手"))?;
        if let Some(why) = &session.failed {
            return Err(service(why));
        }
        session.writer.flush().map_err(|error| {
            session.failed = Some(writer_error(&error).message);
            writer_error(&error)
        })?;
        if let Some(why) = &session.refused {
            return Err(service(why));
        }
        Ok(json!({ "bytes": session.size() }))
    }

    fn release_all(&mut self) {
        let open: Vec<u64> = self.sessions.keys().copied().collect();
        for log in open {
            self.write_out(log);
        }
        self.sessions.clear();
        if let Some((calls, _)) = &self.confirm {
            calls.lock().clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn audit_lines_after_an_append(tag: &str, disconnect: bool) -> usize {
        let root = std::env::temp_dir().join(format!("nlp-{tag}-{}", std::process::id()));
        let mut port = LogPort::start(root.clone(), true, false).unwrap();
        let open = json!({
            "root": root, "id": "t", "project": "p", "directory": "t",
            "log": "session.v57.jsonl", "tombstone": "t.header.json",
            "header": "{\"type\":\"session\",\"version\":57,\"id\":\"t\",\"createdAt\":1}\n"
        });
        port.call(1, "log_open", &open);
        let log = port.done.recv().unwrap().outcome.unwrap()["log"].clone();
        let line = "{\"type\":\"approval/decided\",\"seq\":0,\"time\":1,\"data\":{\"id\":\"a\"}}\n";
        port.call(2, "log_append", &json!({ "log": log, "lines": line }));
        port.done.recv().unwrap().outcome.unwrap();
        if disconnect {
            port.disconnected();
        }
        let count = port.audit_lines().count();
        port.stop();
        std::fs::remove_dir_all(&root).unwrap();
        count
    }

    #[test]
    fn audit_lines_of_a_gone_leaf_are_not_handed_over() {
        assert_eq!(audit_lines_after_an_append("here", false), 1);
        assert_eq!(audit_lines_after_an_append("gone", true), 0);
    }

    #[test]
    fn lines_that_arrived_during_a_write_do_not_wait() {
        let written = Instant::now() + Duration::from_secs(1);
        let before = written - Duration::from_millis(1);
        assert_eq!(wait_after(before, Some(written)), Duration::ZERO);
        assert_eq!(
            wait_after(written + Duration::from_millis(1), Some(written)),
            WINDOW
        );
        assert_eq!(wait_after(before, None), WINDOW);
    }
}
