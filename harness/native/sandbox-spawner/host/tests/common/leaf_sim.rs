//! 葉子執行器協定的確定性模擬：`docs/design/a10-prototype/` 的同一套種子與故障注入，換成真的內核（[`nexus_host::kernel::Kernel`]）
//! 與真的協定（[`nexus_host::kernel::leaf`]）。傳輸有兩種：記憶體佇列（[`MemWire`]）與真的橋（[`BridgeWire`]：[`nexus_host::pair::Pair`] 加
//! [`nexus_host::composition::leaf_exec::LeafPort`]，葉子是測試行程自己連進來的 socket）。
//!
//! 單一種子決定整個執行；時間用傳進去的 `Instant` 推，不睡。
//!
//! 不變量（跟原型同一份；`check` 每一步查 I1、I2，葉子的處理查 I3、I4，`settle` 查 I5）：
//! I1 沒有 Active 的列指向舊世代；I2 葉子活著時每個 Active 的列都在葉子上；I3 葉子 apply 時依賴已在；
//! I4 葉子 dispose 時沒有依賴者還在；I5 靜止之後狀態收斂到期望（失敗的列扣掉）。

use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use nexus_host::composition::leaf_exec::{
    encode_report, LeafPort, LEAF_METHODS, METHOD_APPLY, METHOD_BEGIN, METHOD_DISPOSE,
    METHOD_REPORT,
};
use nexus_host::json::Value;
use nexus_host::kernel::leaf::{Command, Handshake, LeafLink, LeafRow, Outcome, Report, Verb};
use nexus_host::kernel::{
    Build, Cx, FiberId, Inject, Kernel, Limits, PluginError, Service, Spec, State,
};
use nexus_host::pair::Pair;
use nexus_host::pair_protocol::{
    decode, encode, CallRef, PairMessage, Side, MAX_FRAME, PAIR_PROTOCOL_VERSION,
};
use nexus_sandbox_spawner::protocol::{frame, take_frame_within};

pub const ROWS: usize = 8;

pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

macro_rules! row_services {
    ($($t:ident $name:literal $i:literal),*) => {
        $(struct $t; impl Service for $t { const NAME: &'static str = $name; })*
        fn provide(cx: &mut Cx<'_>, row: usize) -> Result<(), PluginError> {
            match row {
                $($i => cx.provide($t).map_err(PluginError::from),)*
                _ => unreachable!(),
            }
        }
    };
}
row_services!(R0 "row-0" 0, R1 "row-1" 1, R2 "row-2" 2, R3 "row-3" 3, R4 "row-4" 4, R5 "row-5" 5, R6 "row-6" 6, R7 "row-7" 7);

/// 葉子那一側的模型：記得自己 apply 了哪些列，照世代收指令；I3、I4 在這裡查。
pub struct LeafModel {
    pub alive: bool,
    pub era: u64,
    /// 葉子上有的列，用掛載的鍵（[`key`]）；鍵不重用。
    pub applied: Vec<u32>,
}

/// 一次掛載的鍵：低 3 位是邏輯列，其餘是第幾次掛載。內核裡一個 fiber 一個鍵，不重用。
pub fn key(mount: u32, row: usize) -> u32 {
    (mount << 3) | row as u32
}

fn logical(key: u32) -> usize {
    (key & 7) as usize
}

impl LeafModel {
    fn new() -> LeafModel {
        LeafModel {
            alive: false,
            era: 0,
            applied: Vec::new(),
        }
    }

    fn kill(&mut self) {
        self.alive = false;
        self.applied.clear();
    }

    fn restart(&mut self, era: u64) {
        self.alive = true;
        self.era = era;
        self.applied.clear();
    }

    fn handle(
        &mut self,
        cmd: Command,
        deps: &[Vec<usize>; ROWS],
        violations: &mut Vec<String>,
    ) -> Option<Report> {
        if !self.alive || cmd.era != self.era {
            return None;
        }
        let row = logical(cmd.row);
        let outcome = match cmd.verb {
            Verb::Apply => {
                if deps[row]
                    .iter()
                    .any(|d| !self.applied.iter().any(|k| logical(*k) == *d))
                {
                    violations.push(format!("I3：apply {row} 時它的依賴還沒在葉子上"));
                }
                self.applied.push(cmd.row);
                Outcome::Applied
            }
            Verb::Dispose => {
                if (0..ROWS).any(|d| {
                    deps[d].contains(&row) && self.applied.iter().any(|k| logical(*k) == d)
                }) {
                    violations.push(format!("I4：dispose {row} 時還有依賴者在葉子上"));
                }
                self.applied.retain(|k| *k != cmd.row);
                Outcome::Disposed
            }
        };
        Some(Report {
            row: cmd.row,
            era: cmd.era,
            seq: cmd.seq,
            outcome,
        })
    }
}

/// 內核與葉子之間的傳輸。
pub trait Wire {
    /// 把內核排著的指令送出去（傳輸有自己的步調，會順便處理收到的東西）。
    fn pump(&mut self);
    /// 葉子處理一道收到的指令（隨機挑一道），產生的回報留在葉子的送出佇列。
    fn leaf_step(&mut self, rng: &mut Rng, deps: &[Vec<usize>; ROWS], violations: &mut Vec<String>);
    /// 葉子送一則留著的回報給內核；`keep` 為真時送了不刪（之後會重送，亂序也一樣）。
    fn report_step(&mut self, rng: &mut Rng);
    /// 殺葉子。
    fn kill(&mut self);
    /// 新的葉子帶這個握手資料起來（呼叫之前內核已經撤除舊世代）。
    fn restart(&mut self, handshake: Handshake);
    fn leaf(&self) -> &LeafModel;
    /// 沒有故障：處理完所有指令、送完所有回報（照順序，不丟不重）。
    fn drain(&mut self, deps: &[Vec<usize>; ROWS], violations: &mut Vec<String>);
}

pub struct MemWire {
    link: LeafLink,
    model: LeafModel,
    inbox: Vec<Command>,
    outbox: Vec<Report>,
}

impl MemWire {
    pub fn new(link: &LeafLink) -> MemWire {
        let mut wire = MemWire {
            link: link.clone(),
            model: LeafModel::new(),
            inbox: Vec::new(),
            outbox: Vec::new(),
        };
        let first = link.pending_handshake().expect("第一世代的憑證");
        wire.restart(first);
        wire
    }
}

impl Wire for MemWire {
    fn pump(&mut self) {
        self.inbox.extend(self.link.take_commands());
    }

    fn leaf_step(
        &mut self,
        rng: &mut Rng,
        deps: &[Vec<usize>; ROWS],
        violations: &mut Vec<String>,
    ) {
        if self.inbox.is_empty() {
            return;
        }
        let at = rng.below(self.inbox.len());
        let cmd = self.inbox.remove(at);
        self.outbox.extend(self.model.handle(cmd, deps, violations));
    }

    fn report_step(&mut self, rng: &mut Rng) {
        if self.outbox.is_empty() {
            return;
        }
        let at = rng.below(self.outbox.len());
        let report = self.outbox[at].clone();
        if rng.below(4) != 0 {
            self.outbox.remove(at);
        }
        self.link.accept(report);
    }

    fn kill(&mut self) {
        self.model.kill();
        self.link.leaf_gone();
    }

    fn restart(&mut self, handshake: Handshake) {
        self.model.restart(handshake.era);
        self.link
            .handshake(handshake.era, &handshake.credential)
            .expect("新世代的握手");
    }

    fn leaf(&self) -> &LeafModel {
        &self.model
    }

    fn drain(&mut self, deps: &[Vec<usize>; ROWS], violations: &mut Vec<String>) {
        self.pump();
        for cmd in std::mem::take(&mut self.inbox) {
            self.outbox.extend(self.model.handle(cmd, deps, violations));
        }
        for report in std::mem::take(&mut self.outbox) {
            self.link.accept(report);
        }
    }
}

/// 真的橋：組合行程那一端是 [`Pair`] 加 [`LeafPort`]，葉子是測試行程自己連進來的 socket。
pub struct BridgeWire {
    link: LeafLink,
    pair: Pair,
    port: LeafPort,
    socket: PathBuf,
    tag: String,
    start: Instant,
    ticks: u32,
    stream: Option<UnixStream>,
    buf: Vec<u8>,
    model: LeafModel,
    inbox: Vec<Command>,
    outbox: Vec<Report>,
    next_call: u64,
    pub refused: Vec<String>,
}

fn me() -> u32 {
    std::process::id()
}

impl BridgeWire {
    pub fn new(link: &LeafLink, tag: &str) -> BridgeWire {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let tag = format!("{tag}-{}-{n}", me());
        let dir = std::env::temp_dir().join(format!("nleaf-{tag}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut socket = dir.join("pair.sock");
        if socket.as_os_str().len() >= 100 {
            std::env::set_current_dir(&dir).unwrap();
            socket = PathBuf::from("pair.sock");
        }
        let listener = UnixListener::bind(&socket).unwrap();
        let mut wire = BridgeWire {
            link: link.clone(),
            pair: Pair::new(listener, &LEAF_METHODS).unwrap(),
            port: LeafPort::new(link),
            socket,
            tag,
            start: Instant::now(),
            ticks: 0,
            stream: None,
            buf: Vec::new(),
            model: LeafModel::new(),
            inbox: Vec::new(),
            outbox: Vec::new(),
            next_call: 1,
            refused: Vec::new(),
        };
        let first = link.pending_handshake().expect("第一世代的憑證");
        wire.restart(first);
        wire
    }

    fn step_pair(&mut self) {
        self.ticks += 1;
        let now = self.start + Duration::from_millis(u64::from(self.ticks));
        for event in self.pair.step(now) {
            for out in self.port.on_event(&mut self.pair, event) {
                if let nexus_host::composition::leaf_exec::PortEvent::Refused { why } = out {
                    self.refused.push(why);
                }
            }
        }
    }

    fn write(&mut self, bytes: &[u8]) {
        let mut rest = bytes;
        let mut stuck = 0;
        while !rest.is_empty() {
            let Some(stream) = self.stream.as_mut() else {
                return;
            };
            match stream.write(rest) {
                Ok(n) => {
                    rest = &rest[n..];
                    stuck = 0;
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => {
                    stuck += 1;
                    assert!(stuck < 10_000, "組合行程那一端一直不讀");
                    self.step_pair();
                }
                Err(_) => return,
            }
        }
    }

    fn send(&mut self, message: &PairMessage) {
        self.write(&frame(&encode(message)));
    }

    /// 葉子讀完現在讀得到的框，逐個處理：`begin` 回原樣、指令先回「收到」再留著。
    fn read_leaf(&mut self) {
        let mut closed = false;
        if let Some(stream) = self.stream.as_mut() {
            let mut chunk = [0u8; 64 * 1024];
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => {
                        closed = true;
                        break;
                    }
                    Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                    Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                    Err(_) => {
                        closed = true;
                        break;
                    }
                }
            }
        }
        if closed {
            self.stream = None;
        }
        while let Some(payload) = take_frame_within(&mut self.buf, MAX_FRAME).unwrap() {
            match decode(&payload).unwrap() {
                PairMessage::Call {
                    call,
                    method,
                    payload,
                    ..
                } => self.on_call(call, &method, payload),
                PairMessage::Hello { .. } | PairMessage::Result { .. } => {}
                other => panic!("葉子收到不該收的框：{other:?}"),
            }
        }
    }

    fn on_call(&mut self, call: CallRef, method: &str, payload: Value) {
        let int = |key: &str| payload.get(key).and_then(Value::as_u64).unwrap();
        match method {
            METHOD_BEGIN => {
                self.model.restart(int("era"));
                self.send(&PairMessage::Result {
                    call,
                    outcome: Ok(payload),
                });
            }
            METHOD_APPLY | METHOD_DISPOSE => {
                let verb = if method == METHOD_APPLY {
                    Verb::Apply
                } else {
                    Verb::Dispose
                };
                self.inbox.push(Command {
                    verb,
                    row: u32::try_from(int("row")).unwrap(),
                    era: int("era"),
                    seq: int("seq"),
                });
                self.send(&PairMessage::Result {
                    call,
                    outcome: Ok(Value::Null),
                });
            }
            other => panic!("葉子收到不認得的 method {other}"),
        }
    }

    /// 組合行程寫、葉子讀，來回走幾輪，讓兩邊排著的都流過去。
    fn flow(&mut self) {
        for _ in 0..3 {
            self.port.pump(&mut self.pair);
            self.step_pair();
            self.read_leaf();
        }
    }
}

impl Wire for BridgeWire {
    fn pump(&mut self) {
        self.flow();
    }

    fn leaf_step(
        &mut self,
        rng: &mut Rng,
        deps: &[Vec<usize>; ROWS],
        violations: &mut Vec<String>,
    ) {
        if self.inbox.is_empty() {
            return;
        }
        let at = rng.below(self.inbox.len());
        let cmd = self.inbox.remove(at);
        self.outbox.extend(self.model.handle(cmd, deps, violations));
    }

    fn report_step(&mut self, rng: &mut Rng) {
        if self.outbox.is_empty() || self.stream.is_none() {
            return;
        }
        let at = rng.below(self.outbox.len());
        let report = self.outbox[at].clone();
        if rng.below(4) != 0 {
            self.outbox.remove(at);
        }
        let id = self.next_call;
        self.next_call += 1;
        self.send(&PairMessage::Call {
            call: CallRef {
                side: Side::Leaf,
                id,
            },
            parent: None,
            method: METHOD_REPORT.to_string(),
            payload: encode_report(&report),
        });
        self.step_pair();
        self.read_leaf();
    }

    fn kill(&mut self) {
        self.model.kill();
        self.stream = None;
        self.buf.clear();
        self.inbox.clear();
        self.step_pair();
        self.step_pair();
    }

    fn restart(&mut self, handshake: Handshake) {
        self.stream = None;
        self.step_pair();
        self.pair.set_leaf(me());
        let stream = UnixStream::connect(&self.socket).unwrap();
        stream.set_nonblocking(true).unwrap();
        self.stream = Some(stream);
        self.buf.clear();
        self.send(&PairMessage::Hello {
            version: PAIR_PROTOCOL_VERSION,
        });
        for _ in 0..200 {
            self.step_pair();
            self.read_leaf();
            if self.link.alive() {
                break;
            }
        }
        assert!(
            self.link.alive(),
            "握手沒成功（era {}）：{:?}",
            handshake.era,
            self.refused
        );
    }

    fn leaf(&self) -> &LeafModel {
        &self.model
    }

    fn drain(&mut self, deps: &[Vec<usize>; ROWS], violations: &mut Vec<String>) {
        for _ in 0..4 {
            self.flow();
            for cmd in std::mem::take(&mut self.inbox) {
                self.outbox.extend(self.model.handle(cmd, deps, violations));
            }
            for report in std::mem::take(&mut self.outbox) {
                let id = self.next_call;
                self.next_call += 1;
                self.send(&PairMessage::Call {
                    call: CallRef {
                        side: Side::Leaf,
                        id,
                    },
                    parent: None,
                    method: METHOD_REPORT.to_string(),
                    payload: encode_report(&report),
                });
                self.step_pair();
                self.read_leaf();
            }
        }
    }
}

impl Drop for BridgeWire {
    fn drop(&mut self) {
        let dir = std::env::temp_dir().join(format!("nleaf-{}", self.tag));
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[derive(Debug)]
pub struct Summary {
    pub seeds: u64,
    pub steps: u64,
    pub restarts: u64,
    pub stale_dropped: u64,
    pub kills_by_deadline: u64,
    pub seeds_with_violation: u64,
    pub seeds_not_converged: u64,
    pub first_violation: Option<String>,
}

pub struct World<W: Wire> {
    pub kernel: Kernel,
    pub link: LeafLink,
    pub wire: W,
    rng: Rng,
    deps: [Vec<usize>; ROWS],
    desired: [bool; ROWS],
    fibers: [Option<FiberId>; ROWS],
    keys: [u32; ROWS],
    retired: [Vec<FiberId>; ROWS],
    all_keys: Vec<u32>,
    mounts: u32,
    kernel_orders: bool,
    now: Instant,
    pub violations: Vec<String>,
    pub steps: u64,
    pub restarts: u64,
    pub kills_by_deadline: u64,
}

const TICK: Duration = Duration::from_millis(10);

fn limits() -> Limits {
    Limits {
        apply: Duration::from_millis(600),
        dispose: Duration::from_millis(600),
        ..Limits::default()
    }
}

impl<W: Wire> World<W> {
    /// `kernel_orders` 為假時，內核看不到列之間的依賴（突變：由葉子回報的順序決定誰先誰後）；葉子照真的依賴查 I3、I4。
    pub fn new(
        seed: u64,
        link: LeafLink,
        make_wire: impl FnOnce(&LeafLink) -> W,
        kernel_orders: bool,
    ) -> World<W> {
        let mut rng = Rng::new(seed);
        let mut deps: [Vec<usize>; ROWS] = Default::default();
        for (row, slot) in deps.iter_mut().enumerate().skip(1) {
            for _ in 0..2 {
                if rng.below(2) == 0 {
                    let dep = rng.below(row);
                    if !slot.contains(&dep) {
                        slot.push(dep);
                    }
                }
            }
        }
        let mut desired = [false; ROWS];
        for slot in desired.iter_mut() {
            *slot = rng.below(4) != 0;
        }
        let now = Instant::now();
        let wire = make_wire(&link);
        let mut world = World {
            kernel: Kernel::new(limits(), now),
            link,
            wire,
            rng,
            deps,
            desired,
            fibers: [None; ROWS],
            keys: [0; ROWS],
            retired: Default::default(),
            all_keys: Vec::new(),
            mounts: 0,
            kernel_orders,
            now,
            violations: Vec::new(),
            steps: 0,
            restarts: 0,
            kills_by_deadline: 0,
        };
        world.kernel.set_log(|_| {});
        for row in 0..ROWS {
            if world.desired[row] {
                world.mount(row);
            }
        }
        world.advance();
        world
    }

    fn mount(&mut self, row: usize) {
        self.mounts += 1;
        let key = key(self.mounts, row);
        let link = self.link.clone();
        let inject: Vec<Inject> = if self.kernel_orders {
            self.deps[row]
                .iter()
                .map(|d| Inject::owned(&format!("row-{d}"), None))
                .collect()
        } else {
            Vec::new()
        };
        let spec = Spec {
            name: format!("row-{row}").into(),
            inject: inject.into(),
            required: false,
            build: Build::Dyn(Arc::new(move |_| {
                Ok(Box::new(
                    LeafRow::new(&link, key).providing(move |cx| provide(cx, row)),
                ))
            })),
        };
        let root = self.kernel.root();
        let id = self.kernel.mount(root, &spec, Value::Null).expect("掛一列");
        self.fibers[row] = Some(id);
        self.keys[row] = key;
        self.all_keys.push(key);
    }

    fn live_fibers(&self) -> Vec<FiberId> {
        self.fibers.iter().flatten().copied().collect()
    }

    /// 傳指令、讓內核推進、執行內核要的「殺葉子」。
    fn advance(&mut self) {
        self.wire.pump();
        self.kernel.run(self.now);
        if self.link.take_kill().is_some() {
            self.kills_by_deadline += 1;
            self.wire.kill();
        }
        self.wire.pump();
    }

    fn restart(&mut self) {
        self.restarts += 1;
        let rows = self.live_fibers();
        let handshake = self.link.revoke(&mut self.kernel, &rows);
        self.wire.restart(handshake);
    }

    fn state(&self, row: usize) -> Option<State> {
        self.fibers[row].and_then(|id| self.kernel.state(id))
    }

    fn check(&mut self) {
        for key in self.all_keys.clone() {
            if let Some(era) = self.link.active_era(key) {
                if era != self.link.era() {
                    self.violations.push(format!(
                        "I1：鍵 {key} 還指向舊世代 {era}（現在 {}）",
                        self.link.era()
                    ));
                }
            }
        }
        for row in 0..ROWS {
            if self.state(row) == Some(State::Active) {
                let key = self.keys[row];
                if self.link.active_era(key).is_none() {
                    self.violations
                        .push(format!("I1：列 {row} 是 Active，協定那一側卻沒有它"));
                }
                if self.wire.leaf().alive && !self.wire.leaf().applied.contains(&key) {
                    self.violations
                        .push(format!("I2：列 {row} 是 Active，葉子上卻沒有它"));
                }
            }
        }
    }

    pub fn step(&mut self) {
        self.steps += 1;
        self.now += TICK;
        match self.rng.below(12) {
            0 => {
                let row = self.rng.below(ROWS);
                self.retired[row].retain(|id| self.kernel.state(*id).is_some());
                match (self.desired[row], self.fibers[row]) {
                    (false, None) if self.retired[row].is_empty() => {
                        self.desired[row] = true;
                        self.mount(row);
                    }
                    (true, Some(id)) => {
                        self.desired[row] = false;
                        self.kernel.dispose(id).ok();
                        self.fibers[row] = None;
                        self.retired[row].push(id);
                    }
                    _ => {}
                }
            }
            1 => self.wire.kill(),
            2 => {
                if !self.wire.leaf().alive {
                    self.restart();
                }
            }
            3 | 4 => {
                self.wire.pump();
                self.wire
                    .leaf_step(&mut self.rng, &self.deps, &mut self.violations);
            }
            5 | 6 => self.wire.report_step(&mut self.rng),
            _ => {}
        }
        self.advance();
        self.check();
    }

    fn wanted(&self, row: usize) -> bool {
        self.desired[row]
            && self.state(row) != Some(State::Failed)
            && self.deps[row].iter().all(|d| self.wanted(*d))
    }

    /// 停掉故障，讓它靜止，再查 I5。
    pub fn settle(&mut self) -> bool {
        for _ in 0..3000 {
            if !self.wire.leaf().alive {
                self.restart();
            }
            self.wire.drain(&self.deps, &mut self.violations);
            self.kernel.run(self.now);
            self.check();
            let done = self.kernel.is_settled()
                && self.link.queued() == 0
                && (0..ROWS).all(|row| match self.state(row) {
                    Some(State::Active) => self.wanted(row),
                    Some(State::Pending) | None => !self.wanted(row),
                    Some(State::Failed) => true,
                    _ => false,
                });
            if done {
                let mut live: Vec<u32> = (0..ROWS)
                    .filter(|r| self.state(*r) == Some(State::Active))
                    .map(|r| self.keys[r])
                    .collect();
                live.sort_unstable();
                let mut leaf = self.wire.leaf().applied.clone();
                leaf.sort_unstable();
                return live == leaf;
            }
        }
        false
    }
}

pub fn run_mem(
    seeds: u64,
    steps_per_seed: u64,
    kernel_orders: bool,
    prepare: impl Fn(&LeafLink),
) -> Summary {
    run(seeds, steps_per_seed, kernel_orders, prepare, |link, _| {
        MemWire::new(link)
    })
}

pub fn run_bridge(
    seeds: u64,
    steps_per_seed: u64,
    kernel_orders: bool,
    prepare: impl Fn(&LeafLink),
) -> Summary {
    run(
        seeds,
        steps_per_seed,
        kernel_orders,
        prepare,
        |link, seed| BridgeWire::new(link, &format!("s{seed}")),
    )
}

fn run<W: Wire>(
    seeds: u64,
    steps_per_seed: u64,
    kernel_orders: bool,
    prepare: impl Fn(&LeafLink),
    make: impl Fn(&LeafLink, u64) -> W,
) -> Summary {
    let mut s = Summary {
        seeds,
        steps: 0,
        restarts: 0,
        stale_dropped: 0,
        kills_by_deadline: 0,
        seeds_with_violation: 0,
        seeds_not_converged: 0,
        first_violation: None,
    };
    for seed in 1..=seeds {
        let link = LeafLink::new();
        prepare(&link);
        let mut world = World::new(seed, link, |link| make(link, seed), kernel_orders);
        for _ in 0..steps_per_seed {
            world.step();
        }
        let converged = world.settle();
        s.steps += world.steps;
        s.restarts += world.restarts;
        s.stale_dropped += world.link.stale_dropped();
        s.kills_by_deadline += world.kills_by_deadline;
        if !world.violations.is_empty() {
            s.seeds_with_violation += 1;
            if s.first_violation.is_none() {
                s.first_violation = Some(format!("seed {seed}: {}", world.violations[0]));
            }
        }
        if !converged {
            s.seeds_not_converged += 1;
        }
    }
    s
}
