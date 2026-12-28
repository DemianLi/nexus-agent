//! MCP 連線池：**一份設定一份連線**，同一個池共用。規則照 `harness/packages/nexus-mcp-pool/src/pool.ts`：
//!
//! - 鍵是整份設定加實際的 elicitation 旗標（[`Server::pool_key`]）。
//! - 舊的一份留到池關：不數使用者、不回收。
//! - 建立那一份（與讓放棄的那一份重起）的取用等第一次連線落定，建池給了 `first_acquire_wait` 時最多等那麼久，寫了 `failOnStartupError` 的列也一樣；
//!   其餘的取用最多等 [`FIRST_CONNECT_WAIT`]，放棄後重起的那一輪只等到重起後這麼久。到期或第一次失敗時，寫了 `failOnStartupError` 就回錯，否則錯誤放在 [`Acquired::error`]、照樣回。
//!   在期限內就失敗、又寫了 `failOnStartupError` 的那一份池裡不留；到期的那一份留著，連線在背景繼續。
//! - 斷線空窗裡 [`Shared::current`] 是 `None`，[`Shared::listed`] 回最近一代的清單。
//! - 放棄重連之後，下一次取用在**同一份**上重起監督者、重新起算預算，握著它的綁定跟著恢復。
//! - 每一份可以查狀態、手動重連、停用、啟用（[`Shared::status`]、[`Shared::reconnect`]、[`Shared::disable`]、[`Shared::enable`]）。停用只記在記憶體裡。
//! - 一份同時最多一個監督者：全部由那一份自己的任務（[`control_loop`]）依序跑，上一個結束、收線確認了才起下一個。
//!   收線確認不了的那一份拒絕重連與啟用；之後的取用另建一份（停用中的除外）。
//!
//! 查池關了沒、找表、建立與放進表都在同一段鎖裡，同時來的取用不會各建一份，關池之後也不會再建。
//!
//! 一代怎麼連由 [`Connector`] 決定，池只管上面這些規則。

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::{oneshot, watch, Notify};
use tokio::task::JoinHandle;

use super::config::{Connection, Server};
use super::redact::Redactor;
use super::supervisor::{self, Exit, Hooks, State, GENERATION_CLOSE_TIMEOUT};

/// 不是建立那一份的取用，最多等第一次連線多久，同 `FIRST_CONNECT_WAIT_MS`。
pub const FIRST_CONNECT_WAIT: Duration = Duration::from_secs(5);

/// 關池、停一份最多等多久。監督者自己對每一代套 [`GENERATION_CLOSE_TIMEOUT`]，這是它外面的一層，
/// 防的是監督者在收線以外的地方卡住；各份同時收，最壞是最慢那一份，不是加總。
pub const POOL_CLOSE_TIMEOUT: Duration =
    Duration::from_millis(GENERATION_CLOSE_TIMEOUT.as_millis() as u64 + 1000);

// 外層一定要比裡層長，否則裡層的逾時與它記的錯誤永遠輪不到。
const _: () = assert!(POOL_CLOSE_TIMEOUT.as_millis() > GENERATION_CLOSE_TIMEOUT.as_millis());

/// 替池連一代。
pub trait Connector: Send + Sync + 'static {
    type Generation: Generation;

    /// 照 `server` 連一代。錯誤字串裡出現的 `secrets` 要先換掉。
    /// 回錯之前要自己把開出來的東西真的關掉，池不替失敗的嘗試叫 [`Generation::close`]；
    /// 停掉監督者時這個 future 可能在任何 await 點被丟掉，開出來的東西要靠 drop 收。
    /// 只該進伺服器日誌、不該隨錯誤字串傳出去的（stdio server 的 stderr 尾段）寫進 `log`。
    fn connect(
        &self,
        server: &Server,
        secrets: &[String],
        log: &Log,
    ) -> impl Future<Output = Result<Self::Generation, String>> + Send;
}

/// 連上的一代。
pub trait Generation: Send + Sync + 'static {
    /// 呼叫這一代用的東西，交給 [`Live::peer`]。
    type Peer: Clone + Send + Sync + 'static;
    /// 這一代列出的東西；斷線空窗裡池照留最近一代的。
    type Listed: Send + Sync + 'static;

    fn peer(&self) -> Self::Peer;
    fn listed(&self) -> Self::Listed;
    /// 呼叫端判斷線時叫醒的訊號；[`Generation::down`] 要跟著回來。
    fn lost_signal(&self) -> Arc<Notify>;
    /// 等到這一代掉線。
    fn down(&self) -> impl Future<Output = ()> + Send;
    /// 收掉這一代，回來時它已經真的關了。
    fn close(self) -> impl Future<Output = ()> + Send;
}

/// 活著的那一代：呼叫用它。
pub struct Live<G: Generation> {
    pub generation: u64,
    pub peer: G::Peer,
    pub listed: Arc<G::Listed>,
    lost: Arc<Notify>,
    probing: AtomicBool,
}

impl<G: Generation> Live<G> {
    /// 呼叫判斷這一代斷線了。
    pub fn lost(&self) {
        self.lost.notify_one();
    }

    /// 佔下這一代的探活；已經有一次在跑就回 `false`。同一代一次只探一個：卡死時不往讀不動的 stdin 再塞。
    pub fn begin_probe(&self) -> bool {
        !self.probing.swap(true, Ordering::AcqRel)
    }

    /// 探活落定，放掉 [`Live::begin_probe`] 佔的。
    pub fn end_probe(&self) {
        self.probing.store(false, Ordering::Release);
    }
}

/// 寫日誌的地方：一般與錯誤級。
#[derive(Clone)]
pub struct Log {
    pub info: Arc<dyn Fn(&str) + Send + Sync>,
    pub error: Arc<dyn Fn(&str) + Send + Sync>,
}

type Ready = Option<Result<(), String>>;

type Slot<T> = Arc<Mutex<Option<Arc<T>>>>;

fn put<T>(slot: &Slot<T>, value: Option<Arc<T>>) {
    if let Ok(mut current) = slot.lock() {
        *current = value;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    /// 還沒有一代連上；`attempt` 是這一次中斷已經排定的第幾次重試，`0` 是還在第一次嘗試。
    Connecting {
        attempt: u64,
    },
    Connected,
    /// 連上過、掉線了；`attempt` 同上。
    Reconnecting {
        attempt: u64,
    },
    /// 監督者停了：放棄、沒開重連，或寫了 `failOnStartupError` 的第一次失敗。[`Shared::reconnect`] 可以救回來。
    GaveUp,
    /// 有一代收線確認不了。拒絕重連與啟用。
    Unclosed,
    Disabled,
}

enum Change {
    Keep,
    Start { retry_first: bool },
}

/// 管理者要的與監督者走到哪。所有改動都經同一個 `watch` 通道，彼此不交錯。
#[derive(Debug)]
struct Control {
    enabled: bool,
    /// 要跑第幾個監督者；`reconnect`、`disable`、`enable` 都加一，讓正在跑的那個停下。
    wanted: u64,
    /// 正在跑（或最後跑完）的是第幾個。
    running: u64,
    /// 下一個監督者第一次失敗時要不要照退避重試。
    retry_first: bool,
    attempt: u64,
    unclosed: bool,
    /// 這一份的工具要不要對模型藏起來：停用或監督者停了就藏，連上一代才放回來。
    hidden: bool,
    closing: bool,
    /// 放棄後由取用重起的那一輪，之後的取用最多等到這一刻；手動重連、啟用起的那一輪是 `None`。
    join_deadline: Option<Instant>,
}

impl Control {
    fn pending(&self) -> bool {
        self.wanted != self.running
    }
}

/// 池裡的一份：依序跑的監督者，與最近一代列出的東西。重連、停用、啟用都作用在同一個物件上，握著它的人不用換手。
pub struct Shared<G: Generation> {
    pub label: String,
    pub server: Server,
    /// 這一份要遮的值：池的（代理帳密等）與這份設定的。
    redactor: Redactor,
    current: Slot<Live<G>>,
    last: Slot<G::Listed>,
    state: watch::Sender<State>,
    ready: watch::Sender<Ready>,
    control: watch::Sender<Control>,
    task: Mutex<Option<JoinHandle<()>>>,
    log: Log,
}

impl<G: Generation> Shared<G> {
    /// 目前活著的那一代；斷線空窗或還沒連上是 `None`。
    pub fn current(&self) -> Option<Arc<Live<G>>> {
        self.current.lock().ok()?.clone()
    }

    /// 目前這一代的清單；空窗裡是最近一代的；一代都還沒連上是 `None`。
    pub fn listed(&self) -> Option<Arc<G::Listed>> {
        self.current()
            .map(|live| Arc::clone(&live.listed))
            .or_else(|| self.last.lock().ok()?.clone())
    }

    pub fn status(&self) -> Status {
        let control = self.control.borrow();
        if !control.enabled {
            return Status::Disabled;
        }
        if control.unclosed {
            return Status::Unclosed;
        }
        if control.pending() {
            return Status::Connecting { attempt: 0 };
        }
        match *self.state.borrow() {
            State::Connecting => Status::Connecting {
                attempt: control.attempt,
            },
            State::Up { .. } => Status::Connected,
            State::Reconnecting => Status::Reconnecting {
                attempt: control.attempt,
            },
            State::Stopped => Status::GaveUp,
        }
    }

    pub fn enabled(&self) -> bool {
        self.control.borrow().enabled
    }

    pub fn hidden(&self) -> bool {
        self.control.borrow().hidden
    }

    /// 等到 [`Shared::hidden`] 跟 `last` 不同，回新的值。
    pub async fn hidden_changed(&self, last: bool) -> bool {
        let mut control = self.control.subscribe();
        // 送端握在 `self` 裡，這裡借著 `self`，通道不會關。
        let _ = control.wait_for(|c| c.hidden != last).await;
        !last
    }

    /// 丟掉現在的監督者、起一個新的，預算重新起算；放棄之後也能用。立刻回來，結果看 [`Shared::status`]。
    ///
    /// # Errors
    /// 停用中、收線確認不了，或池已經在收。
    pub fn reconnect(&self) -> Result<(), String> {
        self.change(|control| {
            if !control.enabled {
                return Err("server is disabled — enable it first");
            }
            Ok(Change::Start { retry_first: true })
        })
    }

    /// 停掉這一份：之後的呼叫拒絕、工具藏起來、連線收掉。已經停用的不動。
    ///
    /// # Errors
    /// 池已經在收。
    pub fn disable(&self) -> Result<(), String> {
        let mut closing = false;
        self.control.send_modify(|control| {
            closing = control.closing;
            if closing || !control.enabled {
                return;
            }
            control.enabled = false;
            control.hidden = true;
            control.wanted += 1;
            put(&self.current, None);
            self.ready
                .send_replace(Some(Err(format!("{}: server is disabled", self.label))));
        });
        if closing {
            return Err(self.refusal("the pool is closing"));
        }
        Ok(())
    }

    /// 啟用停掉的那一份，起一個新的監督者。沒停用的不動（放棄了要用 [`Shared::reconnect`]）。
    ///
    /// # Errors
    /// 收線確認不了，或池已經在收。
    pub fn enable(&self) -> Result<(), String> {
        self.change(|control| {
            if control.enabled {
                return Ok(Change::Keep);
            }
            control.enabled = true;
            Ok(Change::Start { retry_first: true })
        })
    }

    fn change(
        &self,
        decide: impl FnOnce(&mut Control) -> Result<Change, &'static str>,
    ) -> Result<(), String> {
        let mut outcome = Ok(());
        self.control.send_modify(|control| {
            let refused = if control.closing {
                Some("the pool is closing")
            } else if control.unclosed {
                Some("transport closure could not be confirmed — restart the host to reconnect")
            } else {
                None
            };
            if let Some(why) = refused {
                outcome = Err(self.refusal(why));
                return;
            }
            let deadline = control.join_deadline.take();
            match decide(control) {
                Ok(Change::Start { retry_first }) => {
                    control.wanted += 1;
                    control.retry_first = retry_first;
                    control.attempt = 0;
                    put(&self.current, None);
                    self.ready.send_replace(None);
                }
                Ok(Change::Keep) => control.join_deadline = deadline,
                Err(why) => {
                    control.join_deadline = deadline;
                    outcome = Err(self.refusal(why));
                }
            }
        });
        outcome
    }

    fn refusal(&self, why: &str) -> String {
        format!("{}: {why}", self.label)
    }

    pub fn state(&self) -> State {
        self.state.borrow().clone()
    }

    /// 錯誤與診斷的文字：換掉這一份所有的秘密。
    pub fn scrub(&self, text: &str) -> String {
        self.redactor.scrub_text(text)
    }

    /// 成功結果與 resources：原地遮這一份夠長的秘密，見 [`Redactor::redact_json`]。
    pub fn redact_json(&self, value: &mut serde_json::Value) {
        self.redactor.redact_json(value);
    }

    /// 工具清單，見 [`Redactor::redact_tool_list`]。
    pub fn redact_tool_list(&self, tools: &mut serde_json::Value) {
        self.redactor.redact_tool_list(tools);
    }

    /// instructions 這類單獨的一段文字，規則同 [`Shared::redact_json`]。
    pub fn redact_text(&self, text: &str) -> String {
        self.redactor.redact_text(text)
    }

    /// 判 `live` 那一代卡死（transport 還開著、server 不回）：記一句，再照掉線走，監督者收掉它、重連。
    /// 那一代已經不是當下這一代就不理。訊息同 TS `supervisor.ts` 的 `stalled`。
    pub fn stalled(&self, live: &Live<G>) {
        // 比物件不比代號：每個監督者的代號都從 1 起算。
        if !self
            .current()
            .is_some_and(|now| std::ptr::eq(Arc::as_ptr(&now), live))
        {
            return;
        }
        (self.log.info)(&format!(
            "{}: server stopped responding; restarting it",
            self.label
        ));
        live.lost();
    }

    /// 啟用中而監督者停了，見 [`State::Stopped`]。
    pub fn gave_up(&self) -> bool {
        let control = self.control.borrow();
        control.enabled && !control.pending() && *self.state.borrow() == State::Stopped
    }

    /// 等第一次連線落定，最多 `limit`；逾時回 `None`。
    async fn settled(&self, limit: Option<Duration>) -> Option<Result<(), String>> {
        let mut ready = self.ready.subscribe();
        let wait = async move {
            ready
                .wait_for(Option::is_some)
                .await
                .ok()
                .and_then(|r| r.clone())
                .unwrap_or_else(|| Err(format!("{}: supervisor ended", self.label)))
        };
        match limit {
            None => Some(wait.await),
            Some(limit) => tokio::time::timeout(limit, wait).await.ok(),
        }
    }

    /// 不是建立、也沒重起這一份的取用最多再等多久。放棄後重起的那一輪只等到重起後 [`FIRST_CONNECT_WAIT`]：
    /// 那一輪還在重試時，工具對握著它的對話一直藏著，每一句都再取用，不能每一句都再等滿。
    fn join_wait(&self) -> Duration {
        self.control
            .borrow()
            .join_deadline
            .map_or(FIRST_CONNECT_WAIT, |deadline| {
                deadline.saturating_duration_since(Instant::now())
            })
    }

    /// 停掉監督者，等它收完（它自己對每一代套收線期限），最多等 [`POOL_CLOSE_TIMEOUT`]。
    /// 回 `false` 是外層逾時、放手了：監督者已收到停止、任務沒有被取消（丟掉 `JoinHandle` 只是不再等它）。
    /// 橋還活著時它照自己的收線期限收完、子行程的背景 task 照梯度收，不是洩漏；
    /// 關池時放手的，接著 `serve` 回來、執行環境拆掉，被分離的任務跑不完，子行程由 [`super::stdio::ChildGuard`] 的 drop 直接 SIGKILL。
    /// 這裡不記日誌，記不記是呼叫端的事（[`Pool::close`] 記）。
    pub async fn dispose(&self) -> bool {
        self.dispose_within(POOL_CLOSE_TIMEOUT).await
    }

    /// [`Shared::dispose`]，等待上限由呼叫端給。
    pub async fn dispose_within(&self, limit: Duration) -> bool {
        self.control.send_modify(|control| control.closing = true);
        let task = self.task.lock().ok().and_then(|mut t| t.take());
        match task {
            None => true,
            Some(task) => tokio::time::timeout(limit, task).await.is_ok(),
        }
    }

    fn still_connecting(&self, limit: Duration) -> String {
        format!(
            "{}: still connecting after {}ms — this assembly goes without its tools; the connection keeps trying in the background",
            self.label,
            limit.as_millis()
        )
    }
}

impl<G: Generation> Drop for Shared<G> {
    /// 沒經 [`Shared::dispose`] 就被丟掉時，叫它的任務照樣收掉。
    fn drop(&mut self) {
        self.control.send_modify(|control| control.closing = true);
    }
}

pub struct Acquired<G: Generation> {
    pub shared: Arc<Shared<G>>,
    /// 取用時那一份目前的監督者還沒連上過一代：它第一次連線失敗或等到期限還沒落定的錯誤。它連上過一代就是 `None`。
    pub error: Option<String>,
}

/// 還沒落定的連線嘗試。監督者丟下它時任務留在這裡，由 [`control_loop`] 收。
type Attempt<G> = Arc<tokio::sync::Mutex<Option<JoinHandle<Result<G, String>>>>>;

/// 監督者的 [`Hooks`]：每一代用池的 [`Connector`] 連。
struct PoolHooks<C: Connector> {
    wiring: Arc<Wiring<C>>,
    /// 這是第幾個監督者：被換掉之後連上的那一代不發布。
    epoch: u64,
}

/// 一份連線的每個監督者共用的東西。
struct Wiring<C: Connector> {
    server: Server,
    connector: Arc<C>,
    secrets: Vec<String>,
    current: Slot<Live<C::Generation>>,
    last: Slot<<C::Generation as Generation>::Listed>,
    control: watch::Sender<Control>,
    ready: watch::Sender<Ready>,
    attempt: Attempt<C::Generation>,
    log: Log,
}

impl<C: Connector> Hooks for PoolHooks<C> {
    type Generation = C::Generation;

    async fn connect(&mut self) -> Result<C::Generation, String> {
        let wiring = &self.wiring;
        // HTTP 的嘗試丟掉就沒了。stdio 握手之後被丟下的子行程要照收線梯度走幾秒，所以放在自己的任務裡，
        // 換監督者時等得到它收完。
        if !matches!(wiring.server.connection, Connection::Stdio(_)) {
            return wiring
                .connector
                .connect(&wiring.server, &wiring.secrets, &wiring.log)
                .await;
        }
        let (connector, server, secrets, log) = (
            Arc::clone(&wiring.connector),
            wiring.server.clone(),
            wiring.secrets.clone(),
            wiring.log.clone(),
        );
        let mut slot = wiring.attempt.lock().await;
        let task = slot.insert(tokio::spawn(async move {
            connector.connect(&server, &secrets, &log).await
        }));
        let outcome = task.await;
        slot.take();
        outcome.unwrap_or_else(|error| Err(format!("連線的任務中斷了：{error}")))
    }

    fn adopted(&mut self, generation: u64, gen: &C::Generation) {
        let listed = Arc::new(gen.listed());
        if let Ok(mut last) = self.wiring.last.lock() {
            *last = Some(Arc::clone(&listed));
        }
        let live = Arc::new(Live {
            generation,
            peer: gen.peer(),
            listed,
            lost: gen.lost_signal(),
            probing: AtomicBool::new(false),
        });
        self.wiring.control.send_modify(|control| {
            if control.enabled && control.wanted == self.epoch {
                control.hidden = false;
                control.attempt = 0;
                put(&self.wiring.current, Some(live));
                self.wiring.ready.send_replace(Some(Ok(())));
            }
        });
    }

    async fn down(&mut self, gen: &C::Generation) {
        gen.down().await;
    }

    async fn close(&mut self, gen: C::Generation) {
        put(&self.wiring.current, None);
        gen.close().await;
    }

    fn report(&mut self, message: &str) {
        (self.wiring.log.info)(message);
    }

    fn error(&mut self, message: &str) {
        (self.wiring.log.error)(message);
    }

    fn retrying(&mut self, attempt: u64) {
        self.wiring
            .control
            .send_modify(|control| control.attempt = attempt);
    }
}

/// 一份連線的任務：照 [`Control`] 依序跑監督者，直到池收它。監督者只在這裡起、這裡等它結束，所以同時最多一個。
async fn control_loop<C: Connector>(
    wiring: Arc<Wiring<C>>,
    label: String,
    state: watch::Sender<State>,
) {
    let mut control = wiring.control.subscribe();
    loop {
        let start = {
            let now = control.borrow_and_update();
            if now.closing {
                return;
            }
            (now.enabled && !now.unclosed && now.pending()).then_some((now.wanted, now.retry_first))
        };
        let Some((epoch, retry_first)) = start else {
            if control.changed().await.is_err() {
                return;
            }
            continue;
        };
        wiring.control.send_modify(|c| {
            state.send_replace(State::Connecting);
            c.running = epoch;
        });
        let exit = supervise(&wiring, &label, epoch, retry_first, &state).await;
        let drained = drain(&wiring, &label).await;
        let unclosed = exit == Exit::Unclosed || drained == Exit::Unclosed;
        wiring.control.send_modify(|c| {
            c.unclosed |= unclosed;
            // 沒被換掉就自己結束了：放棄、沒開重連，或收不乾淨。
            if unclosed || (c.wanted == epoch && !c.closing) {
                c.hidden = true;
            }
        });
    }
}

async fn supervise<C: Connector>(
    wiring: &Arc<Wiring<C>>,
    label: &str,
    epoch: u64,
    retry_first: bool,
    state: &watch::Sender<State>,
) -> Exit {
    let hooks = PoolHooks {
        wiring: Arc::clone(wiring),
        epoch,
    };
    // 被換掉的監督者的第一次結果不寫進 `ready`：那時等的人要的是新的那一個。
    let publish = |outcome: Result<(), String>| {
        wiring.control.send_if_modified(|c| {
            if c.wanted == epoch {
                wiring.ready.send_replace(Some(outcome));
            }
            false
        });
    };
    let (first_tx, mut first_rx) = oneshot::channel();
    let (stop, stop_rx) = watch::channel(false);
    let run = supervisor::run(
        hooks,
        wiring.server.reconnect,
        label.to_string(),
        retry_first,
        first_tx,
        state.clone(),
        stop_rx,
    );
    let replaced = replaced(wiring.control.subscribe(), epoch);
    tokio::pin!(run, replaced);
    let (mut stopping, mut settled) = (false, false);
    let exit = loop {
        tokio::select! {
            biased;
            _ = &mut replaced, if !stopping => {
                stopping = true;
                stop.send_replace(true);
            }
            outcome = &mut first_rx, if !settled => {
                settled = true;
                if let Ok(outcome) = outcome {
                    publish(outcome);
                }
            }
            exit = &mut run => break exit,
        }
    };
    if !settled {
        if let Ok(outcome) = first_rx.try_recv() {
            publish(outcome);
        }
    }
    exit
}

async fn replaced(mut control: watch::Receiver<Control>, epoch: u64) {
    let _ = control.wait_for(|c| c.closing || c.wanted != epoch).await;
}

/// 收掉監督者丟下的連線嘗試。池在收時直接丟掉它（子行程由 drop 收）；否則等它落定、連上了就收掉，確認了才准起下一個。
async fn drain<C: Connector>(wiring: &Arc<Wiring<C>>, label: &str) -> Exit {
    let Some(mut task) = wiring.attempt.lock().await.take() else {
        return Exit::Closed;
    };
    let mut control = wiring.control.subscribe();
    let outcome = tokio::select! {
        outcome = &mut task => Some(outcome),
        _ = async { let _ = control.wait_for(|c| c.closing).await; } => None,
    };
    match outcome {
        None => {
            task.abort();
            let _ = task.await;
        }
        Some(Ok(Ok(generation))) => {
            if tokio::time::timeout(GENERATION_CLOSE_TIMEOUT, generation.close())
                .await
                .is_err()
            {
                (wiring.log.error)(&format!(
                    "{label}: transport closure could not be confirmed during disposal — server shutdown may be incomplete"
                ));
                return Exit::Unclosed;
            }
        }
        Some(_) => {}
    }
    Exit::Closed
}

/// MCP 連線池。要在 tokio 執行環境裡用。
pub struct Pool<C: Connector> {
    connector: Arc<C>,
    /// 代理的帳密等，每一份連線的錯誤都要換掉。
    secrets: Vec<String>,
    log: Log,
    first_acquire_wait: Option<Duration>,
    entries: Mutex<HashMap<String, Arc<Shared<C::Generation>>>>,
    opened: Mutex<Vec<Arc<Shared<C::Generation>>>>,
    closed: Mutex<bool>,
}

impl<C: Connector> Pool<C> {
    /// `secrets`：每一份連線的錯誤都要換掉的字串（代理帳密等）。`first_acquire_wait`：建立那一份的取用最多等多久；`None` 等到落定。
    pub fn new(
        connector: C,
        secrets: Vec<String>,
        log: Log,
        first_acquire_wait: Option<Duration>,
    ) -> Pool<C> {
        Pool {
            connector: Arc::new(connector),
            secrets,
            log,
            first_acquire_wait,
            entries: Mutex::default(),
            opened: Mutex::default(),
            closed: Mutex::new(false),
        }
    }

    /// 取這份設定的那一份連線；沒有就建，已放棄重連就在同一份上重起監督者。停用中的照樣交出去，不啟用。
    /// 回錯：池已經關了；或寫了 `failOnStartupError`，而第一次連線失敗、等到期限還沒落定，或停用中而沒有清單。
    pub async fn acquire(
        &self,
        server: &Server,
        elicitation: bool,
    ) -> Result<Acquired<C::Generation>, String> {
        let key = server.pool_key(elicitation);
        let (shared, created, restarted) = {
            let closed = self.closed.lock().map_err(|_| "池的鎖壞了")?;
            if *closed {
                return Err("MCP 連線池已經關了".into());
            }
            let mut entries = self.entries.lock().map_err(|_| "池的鎖壞了")?;
            let reusable = entries.get(&key).filter(|existing| {
                let control = existing.control.borrow();
                !(control.enabled && control.unclosed)
            });
            match reusable {
                Some(existing) => {
                    let restarted = existing.gave_up()
                        && existing
                            .change(|_| {
                                Ok(Change::Start {
                                    retry_first: !server.fail_on_startup_error,
                                })
                            })
                            .is_ok();
                    (Arc::clone(existing), false, restarted)
                }
                None => {
                    let shared = self.open(server);
                    entries.insert(key.clone(), Arc::clone(&shared));
                    (shared, true, false)
                }
            }
        };
        if restarted {
            shared.control.send_modify(|control| {
                control.join_deadline = Some(Instant::now() + FIRST_CONNECT_WAIT);
            });
        }
        let wait = if created || restarted {
            self.first_acquire_wait
        } else {
            Some(shared.join_wait())
        };
        let Some(outcome) = shared.settled(wait).await else {
            // 只剩部分時間的取用，訊息照樣講整段上限。
            let limit = if created || restarted {
                wait.unwrap_or_default()
            } else {
                FIRST_CONNECT_WAIT
            };
            let error = shared.still_connecting(limit);
            if server.fail_on_startup_error {
                return Err(error);
            }
            return Ok(Acquired {
                shared,
                error: Some(error),
            });
        };
        let error = match outcome {
            // 停用中但連上過：清單照給（工具藏著），啟用後這一條 thread 就用得到。
            Err(_) if !shared.enabled() && shared.listed().is_some() => None,
            outcome => outcome.err(),
        };
        if let (Some(error), true) = (&error, server.fail_on_startup_error) {
            // 建立那一份就失敗的不留在表裡；既有的可能還有人握著，留著。
            if created {
                if let Ok(mut entries) = self.entries.lock() {
                    if entries.get(&key).is_some_and(|e| Arc::ptr_eq(e, &shared)) {
                        entries.remove(&key);
                    }
                }
                shared.dispose().await;
            }
            return Err(error.clone());
        }
        Ok(Acquired { shared, error })
    }

    /// 表裡現在的每一份，給查狀態與控制用。
    pub fn connections(&self) -> Vec<Arc<Shared<C::Generation>>> {
        self.entries
            .lock()
            .map(|entries| entries.values().cloned().collect())
            .unwrap_or_default()
    }

    /// 收掉池裡每一份（含被取代的、還在連第一次的），同時收，最多等 [`POOL_CLOSE_TIMEOUT`]。冪等。
    pub async fn close(&self) {
        self.close_within(POOL_CLOSE_TIMEOUT).await;
    }

    /// [`Pool::close`]，每一份的等待上限由呼叫端給。沒收完的記一行錯誤帶出是哪幾份。
    pub async fn close_within(&self, limit: Duration) {
        let opened: Vec<Arc<Shared<C::Generation>>> = {
            let mut closed = self.closed.lock().unwrap_or_else(|e| e.into_inner());
            *closed = true;
            self.opened
                .lock()
                .map(|mut o| std::mem::take(&mut *o))
                .unwrap_or_default()
        };
        let unfinished = futures_join_all(opened, limit).await;
        if !unfinished.is_empty() {
            (self.log.error)(&format!(
                "MCP 連線池關閉時有 {} 份沒在 {}ms 內收完，不再等：{}",
                unfinished.len(),
                limit.as_millis(),
                unfinished.join("、")
            ));
        }
    }

    /// 建一份、起它的任務；呼叫端同步放進表裡。
    fn open(&self, server: &Server) -> Arc<Shared<C::Generation>> {
        let label = server.label();
        let current: Slot<Live<C::Generation>> = Arc::default();
        let last: Slot<<C::Generation as Generation>::Listed> = Arc::default();
        let (state, _) = watch::channel(State::Connecting);
        let (ready, _) = watch::channel::<Ready>(None);
        let (control, _) = watch::channel(Control {
            enabled: true,
            wanted: 1,
            running: 0,
            retry_first: !server.fail_on_startup_error,
            attempt: 0,
            unclosed: false,
            hidden: false,
            closing: false,
            join_deadline: None,
        });
        let mut secrets = self.secrets.clone();
        secrets.extend(server.secrets());
        let wiring = Arc::new(Wiring {
            server: server.clone(),
            connector: Arc::clone(&self.connector),
            secrets: secrets.clone(),
            current: Arc::clone(&current),
            last: Arc::clone(&last),
            control: control.clone(),
            ready: ready.clone(),
            attempt: Arc::default(),
            log: self.log.clone(),
        });
        let task = tokio::spawn(control_loop(wiring, label.clone(), state.clone()));
        let shared = Arc::new(Shared {
            label,
            server: server.clone(),
            redactor: Redactor::new(secrets),
            current,
            last,
            state,
            ready,
            control,
            task: Mutex::new(Some(task)),
            log: self.log.clone(),
        });
        if let Ok(mut opened) = self.opened.lock() {
            opened.push(Arc::clone(&shared));
        }
        shared
    }
}

/// 同時收每一份，回沒在 `limit` 內收完的那幾份的標籤。
async fn futures_join_all<G: Generation>(all: Vec<Arc<Shared<G>>>, limit: Duration) -> Vec<String> {
    let handles: Vec<(String, JoinHandle<bool>)> = all
        .into_iter()
        .map(|shared| {
            (
                shared.label.clone(),
                tokio::spawn(async move { shared.dispose_within(limit).await }),
            )
        })
        .collect();
    let mut unfinished = Vec::new();
    for (label, handle) in handles {
        if !handle.await.unwrap_or(false) {
            unfinished.push(label);
        }
    }
    unfinished
}
