//! 一對：組合行程 [`Composition`] 與它的葉子（[`Conversation`]，`pair` 指回組合行程）。這裡是只有成對時才走得到的部分：
//! 起一對、補葉子、送 `bind`、葉子與組合行程各自收完屍之後整對怎麼辦。成對與不成對共用的（`ensure`、名額、停機）留在上一層。

use super::*;

/// 一對裡的組合行程。葉子是 [`Conversation`]，`pair` 指回這裡；一對佔一個名額，從這個行程起到兩個行程都收完
/// （這個行程先收完時由葉子佔著，見 [`Supervisor::live`]）。
pub(super) struct Composition {
    pub(super) proc: Proc,
    /// 這一對的序號：三個 socket 的檔名與稽核的 `pair`。
    pub(super) serial: u64,
    pub(super) thread: Option<Vec<u8>>,
    /// 葉子還沒起時先記著開啟方式，起葉子時交給它。
    pub(super) read_only: bool,
    pub(super) socket: PathBuf,
    /// 走到哪只經 [`Supervisor::enter`] 換：葉子的 `phase` 在那裡跟著走。[`Self::restart_start`] 只改等 `ready` 的起算時間，不換狀態。
    state: PairState,
    /// 葉子那一側已經算過這一對的死因（有 thread 的也回過 `down`）。補葉子（[`Supervisor::refill`]）時清掉。
    pub(super) told: bool,
    /// 起這個組合行程的時間：預熱的一對收屍時算它活了多久（[`Supervisor::warm_failed`]）。不隨補葉子、被停住過而變。
    pub(super) started_at: Instant,
    /// 葉子不在了才收它的（葉子收完連帶收，或留著等葉子時因 `--idle-ms`、名額滿被收）：稽核記 `peer`，不回 `down`、不進死因累計。
    pub(super) peer: bool,
    pub(super) cause: Option<DeathCause>,
    /// 等 `ready` 等過了 `--start-timeout-ms` 被殺的（[`Supervisor::check_starts`]）：稽核那一行的 `error` 照這個寫。
    pub(super) timed_out: bool,
    pub(super) rss_now_kb: u64,
    pub(super) rss_kb: u64,
    /// 同 [`Conversation::heard_at`]：第一次送 `bind` 起算，換葉子不重來（它的心跳從第一則 `bind` 起沒停過）。
    pub(super) heard_at: Option<Instant>,
    pub(super) max_silence: Duration,
    /// 連宿主用的身分 token（同 [`Conversation::token`]）：監督行程在 `hello` 交給它，宿主身分表上也是這一份。
    pub(super) token: Vec<u8>,
    /// 宿主回報它違反協定、隔離到它結束（同 [`Conversation::quarantined`]）。
    pub(super) quarantined: bool,
    /// 每 spawn 一個行程發的序號（同 [`Conversation::generation`]）。
    pub(super) generation: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct McpProbeRequest {
    /// 前台編的號，回前台時帶回去。前台每次重起都從頭編，所以不拿來配組合行程的回答。
    pub(super) request: u32,
    /// 監督行程自己編的號，送給組合行程、配它的回答：整個監督行程裡不重複，舊前台交出去、還在組合行程手上的試連回來時配不上新前台的。
    pub(super) id: u32,
    pub(super) name: Vec<u8>,
    pub(super) handed_to: Option<i32>,
}

/// 一對走到哪。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PairState {
    /// 還沒採用組合行程的 `ready`（葉子在收時讀到的不理，也停在這裡）：葉子還沒起，或起了還沒在橋上登記完；葉子在這之前死了或起不來、整對正在收的也在這裡（之後讀到的 `ready` 不理）。
    /// `since` 是起組合行程的時間（監督行程被停住過就是判定的那一刻），`--start-timeout-ms` 從它起算。
    Starting { since: Instant },
    /// 讀到過 `ready`，沒有在等回答的 `bind`：預熱好的；送過 `bind` 或補了葉子之後葉子死了、或補葉子起不來，整對正在收的也在這裡。
    Ready,
    /// 送了 `bind`，還沒回 `bound`；組合行程在收之後才讀到的 `bound` 不理，也停在這裡。
    Binding,
    /// 組合行程替現在這個葉子回過 `bound`。
    Bound,
    /// 葉子死了、組合行程留著等下一個 `ensure`；因 `--idle-ms` 或名額滿被收的也停在這裡。
    Leafless { since: Instant },
    /// 補了葉子，等組合行程替它送 `ready`：收到才送 `bind`。組合行程對每個葉子各送一則 `ready`。
    /// `since` 是補葉子的時間（監督行程被停住過就是判定的那一刻），`--start-timeout-ms` 從它起算。
    Refilling { since: Instant },
}

#[cfg(test)]
impl Composition {
    /// 測試用：序號 1、走到 `state` 的組合行程。
    pub(super) fn staged(proc: Proc, thread: Option<Vec<u8>>, state: PairState) -> Self {
        Self {
            proc,
            serial: 1,
            thread,
            read_only: false,
            socket: PathBuf::new(),
            state,
            told: false,
            started_at: Instant::now(),
            peer: false,
            cause: None,
            timed_out: false,
            rss_now_kb: 0,
            rss_kb: 0,
            heard_at: None,
            max_silence: Duration::ZERO,
            token: Vec::new(),
            quarantined: false,
            generation: 0,
        }
    }

    pub(super) fn state(&self) -> PairState {
        self.state
    }
}

impl Composition {
    pub(super) fn hear(&mut self, now: Instant) {
        if let Some(at) = self.heard_at {
            self.max_silence = self.max_silence.max(now.saturating_duration_since(at));
            self.heard_at = Some(now);
        }
    }

    pub(super) fn stalled(&self, now: Instant, stall: Duration) -> bool {
        self.proc.stop.is_none()
            && self
                .heard_at
                .is_some_and(|at| now.saturating_duration_since(at) >= stall)
    }

    /// 預熱池裡的（還沒指派 thread、沒在收）。
    pub(super) fn warm(&self) -> bool {
        self.thread.is_none() && self.proc.stop.is_none()
    }

    /// 葉子死了、留著等下一個 `ensure`：從什麼時候起。
    pub(super) fn leafless_since(&self) -> Option<Instant> {
        match self.state {
            PairState::Leafless { since } => Some(since),
            _ => None,
        }
    }

    /// 還在等 `ready`（剛起的或補了葉子的）、沒在收：從什麼時候起。
    pub(super) fn starting_since(&self) -> Option<Instant> {
        match self.state {
            PairState::Starting { since } | PairState::Refilling { since }
                if self.proc.stop.is_none() =>
            {
                Some(since)
            }
            _ => None,
        }
    }

    /// 監督行程自己被停住過（[`Supervisor::check_resumed`]）：等 `ready` 的時間從 `now` 重新起算。只改起算的時間，一對走到哪不變，
    /// 所以不經 [`Supervisor::enter`]。
    pub(super) fn restart_start(&mut self, now: Instant) {
        if let PairState::Starting { since } | PairState::Refilling { since } = &mut self.state {
            *since = now;
        }
    }

    /// 連帶收掉：葉子已經不在了。
    pub(super) fn collect(&mut self, now: Instant, eof_grace: Duration) {
        if self.proc.stop.is_none() {
            self.peer = true;
            self.proc.begin_stop(now, eof_grace);
        }
    }
}

impl Supervisor {
    /// 成對的葉子，組合行程正在收：它收完時整對一起收，不再回 `up`。
    pub(super) fn composition_stopping(&self, conversation: &Conversation) -> bool {
        conversation.pair.is_some_and(|serial| {
            self.compositions
                .iter()
                .any(|p| p.serial == serial && p.proc.stop.is_some())
        })
    }

    /// 這條可以送 `drain` 逐出嗎：葉子自己閒置、`up`、沒在收也沒在等回答，而且成對時組合行程沒在收。
    /// 組合行程在收時整對一起收（死因是組合行程的），再送 `drain` 或把回來的 `drained` 記成 `evicted` 都是錯的。
    pub(super) fn can_evict(&self, conversation: &Conversation) -> bool {
        conversation.evictable() && !self.composition_stopping(conversation)
    }

    /// 每一對的組合行程跟葉子兩邊對不上就 panic，訊息帶兩邊的狀態。
    #[cfg(any(test, debug_assertions))]
    pub(super) fn check_pairs(&self) {
        for composition in &self.compositions {
            let serial = composition.serial;
            let state = composition.state;
            let leaf = self.conversations.iter().find(|c| c.pair == Some(serial));
            let broken = |what: &str| -> ! {
                panic!(
                    "第 {serial} 對兩邊對不上（{what}）：{state:?} told={} peer={} 在收={} thread={}，葉子={:?}",
                    composition.told,
                    composition.peer,
                    composition.proc.stop.is_some(),
                    composition.thread.is_some(),
                    leaf.map(|c| (c.phase, c.proc.stop.is_some(), c.peer, c.thread.is_some())),
                )
            };
            if composition.told && leaf.is_some() {
                broken("葉子那一側算過了卻還有葉子");
            }
            if matches!(state, PairState::Leafless { .. }) && !composition.told {
                broken("沒有葉子、留著的，葉子那一側一定算過");
            }
            if composition.proc.stop.is_some() {
                continue;
            }
            let Some(leaf) = leaf else {
                if !matches!(
                    state,
                    PairState::Starting { .. } | PairState::Leafless { .. }
                ) {
                    broken("這個狀態該有葉子");
                }
                continue;
            };
            if leaf.thread != composition.thread {
                broken("兩邊的 thread 不同");
            }
            if !matches!(state, PairState::Starting { .. } | PairState::Ready)
                && leaf.thread.is_none()
            {
                broken("送過 bind 卻沒有 thread");
            }
            if leaf.proc.stop.is_some() {
                continue;
            }
            let phase = match state {
                PairState::Starting { .. } | PairState::Refilling { .. } => Phase::Starting,
                PairState::Ready if composition.thread.is_none() => Phase::Warm,
                PairState::Ready => broken("有 thread、送過 ready 卻沒送 bind"),
                PairState::Binding => Phase::Binding,
                PairState::Bound => Phase::Up,
                PairState::Leafless { .. } => broken("Leafless 卻有葉子"),
            };
            if leaf.phase != phase {
                broken("葉子的 phase 跟一對的狀態不同");
            }
        }
    }

    pub(super) fn has_leaf(&self, serial: u64) -> bool {
        self.conversations.iter().any(|c| c.pair == Some(serial))
    }

    /// 這一對走到 `state`。成對的葉子起了之後，`phase` 只在這裡寫，跟著一對的狀態走。
    fn enter(&mut self, index: usize, state: PairState) {
        let composition = &mut self.compositions[index];
        composition.state = state;
        let phase = match state {
            PairState::Starting { .. } | PairState::Refilling { .. } => Phase::Starting,
            PairState::Ready => Phase::Warm,
            PairState::Binding => Phase::Binding,
            PairState::Bound => Phase::Up,
            PairState::Leafless { .. } => return,
        };
        let serial = composition.serial;
        if let Some(leaf) = self
            .conversations
            .iter_mut()
            .find(|c| c.pair == Some(serial))
        {
            leaf.phase = phase;
        }
    }

    /// 一對的三個 socket：前台連的、橋、葉子自己收連線的。
    pub(super) fn pair_sockets(&self, serial: u64) -> [PathBuf; 3] {
        ["sock", "p.sock", "l.sock"]
            .map(|suffix| self.args.run_dir.join(format!("c{serial}.{suffix}")))
    }

    /// 起一對：先起組合行程，等它的 `hello` 才起葉子（[`Self::start_leaf`]）；它送 `ready`（葉子在橋上登記完）才算預熱好。
    pub(super) fn start_pair(&mut self, thread: Option<Vec<u8>>, open: OpenMode) {
        let Some(program) = self.args.composition.clone() else {
            return;
        };
        self.next_socket += 1;
        let serial = self.next_socket;
        let [front, bridge, leaf] = self.pair_sockets(serial);
        for socket in [&front, &bridge, &leaf] {
            let _ = std::fs::remove_file(socket);
        }
        let mut args = self.args.composition_args.clone();
        args.push("--socket".into());
        args.push(front.clone().into_os_string());
        args.push("--pair-socket".into());
        args.push(bridge.into_os_string());
        args.push("--leaf-socket".into());
        args.push(leaf.into_os_string());
        if self.args.host.is_some() {
            args.push("--host-socket".into());
            args.push(self.host_socket().into_os_string());
        }
        match new_token().and_then(|token| Ok((process::spawn(&program, &args, false)?, token))) {
            Ok(((pid, chan, _), token)) => {
                let proc = Proc::new(pid, chan);
                let generation = self.next_generation();
                self.compositions.push(Composition {
                    proc,
                    serial,
                    thread,
                    read_only: open == OpenMode::ReadOnly,
                    socket: front,
                    state: PairState::Starting {
                        since: Instant::now(),
                    },
                    told: false,
                    started_at: Instant::now(),
                    peer: false,
                    cause: None,
                    timed_out: false,
                    rss_now_kb: 0,
                    rss_kb: 0,
                    heard_at: None,
                    max_silence: Duration::ZERO,
                    token: token.clone(),
                    quarantined: false,
                    generation,
                });
                // 先登記、再交 token：同 `start_conversation`，組合行程拿到 token 連進來時宿主的表上已經有它那一筆。
                self.regrant(pid);
                if let Some(composition) = self.compositions.last_mut() {
                    let hello = ConversationCommand::Hello {
                        version: PROTOCOL_VERSION,
                        token,
                        model_requests: self.gate.as_ref().map_or(0, super::gate::Gate::limit),
                    };
                    composition
                        .proc
                        .chan
                        .send(&encode_conversation_command(&hello));
                }
            }
            Err(err) => {
                say!("組合行程起不來：{err}");
                let error = err.to_string();
                self.audit.record(&Record::Conversation {
                    pair: Some(audit::Pair {
                        serial,
                        composition: true,
                        peer: false,
                    }),
                    thread: thread.as_deref().unwrap_or_default(),
                    pid: 0,
                    cause: DeathCause::Crash,
                    exit: Exit::NOT_STARTED,
                    turns: 0,
                    rss_kb: 0,
                    max_silence_ms: 0,
                    error: Some(&error),
                });
                self.count_death(DeathCause::Crash);
                match thread {
                    Some(thread) => self.thread_down(thread, DeathCause::Crash),
                    None => self.warm_failed(Instant::now(), false),
                }
            }
        }
    }

    /// 替這一對起葉子：第一個（組合行程剛 `hello`）或補起的。起不來就連帶收掉組合行程。
    pub(super) fn start_leaf(&mut self, index: usize) -> bool {
        let composition = &self.compositions[index];
        let serial = composition.serial;
        let thread = composition.thread.clone();
        let open = if composition.read_only {
            OpenMode::ReadOnly
        } else {
            OpenMode::Run
        };
        let [front, bridge, leaf] = self.pair_sockets(serial);
        if self
            .spawn_conversation(thread.clone(), open, leaf, Some((serial, bridge, front)))
            .is_some()
        {
            return true;
        }
        let composition = &mut self.compositions[index];
        composition.told = true;
        composition.collect(Instant::now(), self.args.eof_grace);
        false
    }

    /// 這一對的組合行程還在、葉子死了：補一個葉子，等組合行程替它送 `ready` 再重送 `bind`。上一則 `bind` 回過 `bound` 才會留著
    /// 沒有葉子的組合行程（[`Self::on_leaf_gone`]），所以它那邊沒有還留著的 `bind`，重送不會撞上。
    pub(super) fn refill(&mut self, index: usize, open: OpenMode) {
        self.enter(index, PairState::Ready);
        let composition = &mut self.compositions[index];
        composition.told = false;
        composition.read_only = open == OpenMode::ReadOnly;
        if self.start_leaf(index) {
            self.enter(
                index,
                PairState::Refilling {
                    since: Instant::now(),
                },
            );
        }
    }

    /// 成對時 `bind` 送給組合行程，由它經橋轉給葉子。葉子的沉默每次從這裡重新起算；組合行程的只從第一次 `bind` 起算。
    pub(super) fn bind_pair(&mut self, index: usize) {
        let Some(thread) = self.compositions[index].thread.clone() else {
            return;
        };
        let now = Instant::now();
        self.enter(index, PairState::Binding);
        let composition = &mut self.compositions[index];
        composition.heard_at.get_or_insert(now);
        let bind = ConversationCommand::Bind { thread_id: thread };
        composition
            .proc
            .chan
            .send(&encode_conversation_command(&bind));
        let serial = composition.serial;
        if let Some(leaf) = self
            .conversations
            .iter_mut()
            .find(|c| c.pair == Some(serial))
        {
            leaf.heard_at = Some(now);
        }
    }

    /// 把預熱池裡的一對指派給 `thread`，先挑已經 `ready` 的；葉子正在收的不挑。還沒 `ready` 的等它 `ready` 再送 `bind`。
    pub(super) fn take_warm_pair(&mut self, thread: &[u8], open: OpenMode) -> bool {
        let free = |p: &Composition| {
            p.warm()
                && !self
                    .conversations
                    .iter()
                    .any(|c| c.pair == Some(p.serial) && c.proc.stop.is_some())
        };
        let Some(index) = self
            .compositions
            .iter()
            .position(|p| free(p) && !matches!(p.state, PairState::Starting { .. }))
            .or_else(|| self.compositions.iter().position(free))
        else {
            return false;
        };
        let composition = &mut self.compositions[index];
        composition.thread = Some(thread.to_vec());
        composition.read_only = open == OpenMode::ReadOnly;
        let (serial, ready) = (
            composition.serial,
            !matches!(composition.state, PairState::Starting { .. }),
        );
        let leaf = self
            .conversations
            .iter_mut()
            .find(|c| c.pair == Some(serial));
        let pid = leaf.map(|leaf| {
            leaf.thread = Some(thread.to_vec());
            leaf.read_only = open == OpenMode::ReadOnly;
            leaf.used_at = Instant::now();
            leaf.proc.pid
        });
        if ready {
            self.bind_pair(index);
        }
        let composition_pid = self.compositions[index].proc.pid;
        self.regrant(composition_pid);
        if let Some(pid) = pid {
            self.regrant(pid);
        }
        true
    }

    pub(super) fn approve(&mut self, request: u32, thread: &[u8], interrupt_id: Vec<u8>) {
        let recorder = self.compositions.iter_mut().find(|composition| {
            composition.thread.as_deref() == Some(thread)
                && composition.proc.hello
                && composition.proc.stop.is_none()
        });
        match recorder {
            Some(composition) => {
                let approve = ConversationCommand::Approve {
                    request,
                    interrupt_id,
                };
                composition
                    .proc
                    .chan
                    .send(&encode_conversation_command(&approve));
            }
            None => self.tell_front(&FrontEvent::Approved {
                request,
                recorded: false,
            }),
        }
    }

    pub(super) fn mcp_probe(&mut self, request: u32, name: Vec<u8>) {
        if self.args.composition.is_none() {
            self.tell_front(&FrontEvent::McpProbed {
                request,
                outcome: McpProbeOutcome::Failed {
                    code: b"service_error".to_vec(),
                    message: "監督行程沒帶 --composition，沒有組合行程可代開"
                        .as_bytes()
                        .to_vec(),
                },
            });
            return;
        }
        self.next_mcp_probe = self.next_mcp_probe.wrapping_add(1);
        self.mcp_probes.push(McpProbeRequest {
            request,
            id: self.next_mcp_probe,
            name,
            handed_to: None,
        });
        self.dispatch_mcp_probes();
    }

    /// 還沒交出去的試連交給一個送過 `hello`、沒在收、沒被隔離的組合行程（第一個找到的）。一個都沒有就留著，等下一個組合行程送 `hello`。
    /// 隔離的不交：宿主斷了它的連線、撤了身分，它連不回宿主，交給它的試連等到它結束才會改交。
    pub(super) fn dispatch_mcp_probes(&mut self) {
        let Some(composition) = self.compositions.iter_mut().find(|composition| {
            composition.proc.hello && composition.proc.stop.is_none() && !composition.quarantined
        }) else {
            return;
        };
        for probe in self
            .mcp_probes
            .iter_mut()
            .filter(|probe| probe.handed_to.is_none())
        {
            composition.proc.chan.send(&encode_conversation_command(
                &ConversationCommand::McpProbe {
                    request: probe.id,
                    name: probe.name.clone(),
                },
            ));
            probe.handed_to = Some(composition.proc.pid);
        }
    }

    pub(super) fn requeue_mcp_probes(&mut self, pid: i32) {
        for probe in &mut self.mcp_probes {
            if probe.handed_to == Some(pid) {
                probe.handed_to = None;
            }
        }
        self.dispatch_mcp_probes();
    }

    pub(super) fn on_composition_readable(&mut self, index: usize) {
        let composition = &mut self.compositions[index];
        let frames = match composition.proc.chan.receive() {
            Ok(frames) => frames,
            Err(err) => {
                say!(
                    "組合行程 {} 送來解不開的框（{}），殺掉",
                    composition.proc.pid,
                    err.0
                );
                composition.cause.get_or_insert(DeathCause::Crash);
                composition.proc.kill_now();
                return;
            }
        };
        if !frames.is_empty() {
            composition.hear(Instant::now());
        }
        for payload in frames {
            let composition = &mut self.compositions[index];
            let report = match decode_conversation_report(&payload) {
                Ok(report) => report,
                Err(err) => {
                    say!(
                        "組合行程 {} 送來解不開的訊息（{}），殺掉",
                        composition.proc.pid,
                        err.0
                    );
                    composition.cause.get_or_insert(DeathCause::Crash);
                    composition.proc.kill_now();
                    return;
                }
            };
            if !composition.proc.hello {
                // 一對裡只有 loop 所在的那個宣告：loop 在葉子，所以組合行程的 `hello` 不能宣告。
                // TODO(#2573)：loop 搬進組合行程時對調。
                if report
                    == (ConversationReport::Hello {
                        version: PROTOCOL_VERSION,
                        runs_loop: false,
                    })
                {
                    composition.proc.hello = true;
                    if composition.proc.stop.is_none() && !self.shutting_down {
                        self.start_leaf(index);
                    }
                    self.dispatch_mcp_probes();
                    continue;
                }
                say!(
                    "組合行程 {} 的第一框不是版本 {PROTOCOL_VERSION}、不宣告 loop 的 hello（{}），殺掉",
                    composition.proc.pid,
                    match report {
                        ConversationReport::Hello {
                            version: PROTOCOL_VERSION,
                            ..
                        } => "宣告了 loop".to_string(),
                        ConversationReport::Hello { version, .. } => format!("版本 {version}"),
                        _ => "別的訊息".to_string(),
                    }
                );
                composition.cause.get_or_insert(DeathCause::Protocol);
                composition.proc.kill_now();
                return;
            }
            if super::gate::is_gate_report(&report) {
                let pid = composition.proc.pid;
                self.on_gate_report(pid, &report);
                continue;
            }
            let serial = composition.serial;
            let collecting = composition.proc.stop.is_some();
            // 沒有可綁的葉子（在收，或不在）：`ready` 不理、不送 `bind`。
            let leaf_serving = self
                .conversations
                .iter()
                .any(|c| c.pair == Some(serial) && c.proc.stop.is_none());
            match report {
                // 組合行程在收的一對不會再綁：晚到的 `ready`、`bound` 不理，狀態與沉默的起算都不動（下面三支都是）。
                ConversationReport::Ready
                    if matches!(composition.state, PairState::Refilling { .. })
                        && !collecting
                        && leaf_serving =>
                {
                    self.bind_pair(index);
                }
                ConversationReport::Ready
                    if matches!(composition.state, PairState::Starting { .. })
                        && !collecting
                        && leaf_serving =>
                {
                    self.enter(index, PairState::Ready);
                    if self.compositions[index].thread.is_some() {
                        self.bind_pair(index);
                    }
                }
                // 只看組合行程：葉子在收時照樣進 `Bound`，它收完屍時 [`Self::on_leaf_gone`] 照「回過 `bound`」決定留不留組合行程。
                ConversationReport::Bound { thread_id }
                    if composition.state == PairState::Binding && !collecting =>
                {
                    if Some(&thread_id) != composition.thread.as_ref() {
                        say!("組合行程 {} 綁錯 thread，殺掉", composition.proc.pid);
                        composition.cause.get_or_insert(DeathCause::Crash);
                        composition.proc.kill_now();
                        return;
                    }
                    let socket = composition.socket.as_os_str().as_bytes().to_vec();
                    self.enter(index, PairState::Bound);
                    let Some(leaf) = self.conversations.iter().find(|c| c.pair == Some(serial))
                    else {
                        continue;
                    };
                    if leaf.proc.stop.is_none() {
                        self.tell_front(&FrontEvent::Up { thread_id, socket });
                    }
                }
                ConversationReport::Approved { request } => {
                    self.tell_front(&FrontEvent::Approved {
                        request,
                        recorded: true,
                    });
                }
                ConversationReport::McpProbed {
                    request: id,
                    outcome,
                } => {
                    let pid = composition.proc.pid;
                    if let Some(at) = self
                        .mcp_probes
                        .iter()
                        .position(|probe| probe.id == id && probe.handed_to == Some(pid))
                    {
                        let probe = self.mcp_probes.remove(at);
                        self.tell_front(&FrontEvent::McpProbed {
                            request: probe.request,
                            outcome,
                        });
                    }
                }
                _ => {}
            }
        }
    }

    /// 沒有葉子的組合行程留了 `--idle-ms` 還沒人要：連帶收掉。
    pub(super) fn check_leafless(&mut self, now: Instant) {
        let Some(idle) = self.args.idle else { return };
        for composition in &mut self.compositions {
            if composition
                .leafless_since()
                .is_some_and(|at| at + idle <= now)
                && composition.proc.stop.is_none()
            {
                say!(
                    "組合行程 {} 沒有葉子已經 {} ms，收掉",
                    composition.proc.pid,
                    idle.as_millis()
                );
                composition.collect(now, self.args.eof_grace);
            }
        }
    }

    /// 等 `ready` 等過了 `--start-timeout-ms` 的一對：當場殺掉組合行程的群組，死因 `stalled`；葉子等它收完屍連帶收
    /// （[`Self::on_composition_exit`]），`down` 也在那裡回。組合行程沒 `hello`、葉子沒在橋上登記、組合行程沒替它送 `ready`，從外面分不出來，
    /// 都是這一條。跟 [`Self::check_stalls`] 一樣不走拆除梯度，判之前先讀一次它的控制通道。停機中不判：停機有自己的梯度。
    /// 不成對的對話行程（含預熱池裡的）同一個期限，殺的是它自己的群組、死因 `stalled`，沒有組合行程也沒有葉子。
    pub(super) fn check_starts(&mut self, now: Instant) {
        let Some(limit) = self.args.start_timeout else {
            return;
        };
        if self.shutting_down {
            return;
        }
        let overdue =
            |p: &Composition| p.starting_since().is_some_and(|since| since + limit <= now);
        for index in 0..self.compositions.len() {
            if !overdue(&self.compositions[index]) {
                continue;
            }
            self.on_composition_readable(index);
            let composition = &mut self.compositions[index];
            if overdue(composition) {
                say!(
                    "組合行程 {} 那一對起了 {} ms 還沒 ready，殺掉",
                    composition.proc.pid,
                    limit.as_millis()
                );
                composition.cause.get_or_insert(DeathCause::Stalled);
                composition.timed_out = true;
                composition.proc.kill_now();
            }
        }
        // 不成對的對話行程（含預熱池裡的）同一條：一對的葉子有 `pair`，由上面那一圈殺組合行程，這裡不會選到。
        for index in 0..self.conversations.len() {
            if !self.conversation_overdue(index, limit, now) {
                continue;
            }
            self.on_conversation_readable(index);
            if self.conversation_overdue(index, limit, now) {
                let conversation = &mut self.conversations[index];
                say!(
                    "對話行程 {} 起了 {} ms 還沒 ready，殺掉",
                    conversation.proc.pid,
                    limit.as_millis()
                );
                conversation.cause.get_or_insert(DeathCause::Stalled);
                conversation.timed_out = true;
                conversation.proc.kill_now();
            }
        }
    }

    fn conversation_overdue(&self, index: usize, limit: Duration, now: Instant) -> bool {
        self.conversations
            .get(index)
            .and_then(Conversation::starting_since)
            .is_some_and(|since| since + limit <= now)
    }

    /// 一對的葉子收完屍、判完死因之後。上一則 `bind` 回過 `bound`、葉子是自己壞掉的（不是逐出、停機、協定錯）：組合行程留著，等下一個
    /// `ensure` 補葉子。其餘的連帶收掉組合行程：`bind` 還沒回 `bound` 時，從外面分不出組合行程是把它留著等葉子登記（再送一次它會以協定錯誤結束）、
    /// 還是已經轉給葉子而作廢（不再送就永遠不會 `bound`），所以整對收掉，下一個 `ensure` 起新的一對。
    /// 補起的葉子還沒等到 `ready` 就死（[`PairState::Refilling`]）也整對收：留著的話，它登記完才死時晚到的那則 `ready` 會被當成下一個葉子的，
    /// `bind` 提早送、新葉子的沉默提早起算。
    pub(super) fn on_leaf_gone(&mut self, serial: u64, cause: DeathCause) {
        let Some(index) = self.compositions.iter().position(|p| p.serial == serial) else {
            return;
        };
        let composition = &mut self.compositions[index];
        composition.told = true;
        let keep = composition.state == PairState::Bound
            && composition.proc.stop.is_none()
            && !self.shutting_down
            && matches!(
                cause,
                DeathCause::Crash
                    | DeathCause::Heap
                    | DeathCause::Memory
                    | DeathCause::HostOom
                    | DeathCause::Stalled
            );
        let now = Instant::now();
        if keep {
            self.enter(index, PairState::Leafless { since: now });
            // 有排著的就讓出名額：沒有葉子的組合行程，最早留下的先收。
            self.make_room();
        } else {
            // 沒有還沒回答的 `bind` 了：晚到的 `bound` 與補起的葉子的 `ready` 不再理。`Starting` 不動：沒送過 `bind`，沒有要作廢的；之後才到的 `ready` 因為已經在收，也不理。
            if matches!(
                composition.state,
                PairState::Binding | PairState::Bound | PairState::Refilling { .. }
            ) {
                self.enter(index, PairState::Ready);
            }
            self.compositions[index].collect(now, self.args.eof_grace);
        }
    }

    /// 組合行程結束：整對收。先判完它的死因（以 SIGKILL 結束的在 [`memory::classify`] 裡領走它那一次 `oom_kill`），才對葉子送 SIGKILL：
    /// 反過來的話葉子可能先被收屍，把那一次領走。`down` 一對只送一次：葉子那一側送過（`told`）、或葉子已經在收（它收完會送）的，這裡不送。
    pub(super) fn on_composition_exit(&mut self, index: usize, exit: Exit) {
        let composition = self.compositions.remove(index);
        let oom = &mut self.oom;
        let cause = memory::classify(composition.cause, exit.signal, false, || oom.claim());
        self.audit.record(&Record::Conversation {
            pair: Some(audit::Pair {
                serial: composition.serial,
                composition: true,
                peer: composition.peer,
            }),
            thread: composition.thread.as_deref().unwrap_or_default(),
            pid: composition.proc.pid,
            cause,
            exit,
            turns: 0,
            rss_kb: composition.rss_kb,
            max_silence_ms: composition
                .max_silence
                .as_millis()
                .min(u128::from(u64::MAX)) as u64,
            error: composition.timed_out.then_some("ready 之前逾時"),
        });
        for socket in self.pair_sockets(composition.serial) {
            let _ = std::fs::remove_file(socket);
        }
        // 葉子那一側算過的（`told`）不再算。葉子已經在收：這一對的 `down` 與死因累計留給葉子收屍時做。
        let mut counted = !composition.peer && !composition.told;
        if let Some(leaf) = self
            .conversations
            .iter_mut()
            .find(|c| c.pair == Some(composition.serial))
        {
            if leaf.proc.stop.is_none() {
                leaf.peer = true;
            } else {
                counted = false;
            }
            leaf.proc.kill_now();
        }
        self.requeue_mcp_probes(composition.proc.pid);
        if counted {
            self.count_death(cause);
            match composition.thread {
                Some(thread) => self.thread_down(thread, cause),
                None if cause != DeathCause::Shutdown => {
                    let now = Instant::now();
                    let settled = composition.state == PairState::Ready
                        && now.duration_since(composition.started_at) >= args::WARM_STABLE;
                    self.warm_failed(now, settled);
                }
                _ => {}
            }
        }
        self.serve_pending();
    }
}
