//! MCP 連線池：**一份設定一份連線**，同一個池共用。規則照 `harness/packages/nexus-mcp-pool/src/pool.ts`：
//!
//! - 鍵是整份設定加實際的 elicitation 旗標（[`Server::pool_key`]）。
//! - 舊的一份留到池關：不數使用者、不回收。
//! - 建立那一份（與讓放棄的那一份重起）的取用等第一次連線落定，建池給了 `first_acquire_wait` 時最多等那麼久，寫了 `failOnStartupError` 的列也一樣；
//!   其餘的取用最多等 [`FIRST_CONNECT_WAIT`]。到期或第一次失敗時，寫了 `failOnStartupError` 就回錯，否則錯誤放在 [`Acquired::error`]、照樣回。
//!   在期限內就失敗、又寫了 `failOnStartupError` 的那一份池裡不留；到期的那一份留著，連線在背景繼續。
//! - 斷線空窗裡 [`Shared::current`] 是 `None`，[`Shared::listed`] 回最近一代的清單。判了斷線（[`Live::lost`]）還沒收掉的那一代也算空窗。
//! - HTTP 判了斷線的那一代，已經送出去的呼叫都有結論才收，在背景等，不擋重連（[`linger`]）。
//! - 開對話用 [`Pool::acquire_or_listed`]：手上有清單就馬上回，不等連線。從沒連上過、正在等下一次重試的，催一次再回（[`Shared::hurry`]）。
//! - 放棄重連之後，下一次取用在**同一份**上重起監督者、重新起算預算，握著它的綁定跟著恢復。
//! - 放棄之後只要還有綁定握著（[`Shared::hold`]），[`control_loop`] 每隔 `maxDelayMs`（至少 [`MIN_RETRY_INTERVAL`]）再試一次，每次只連一次。
//!   試的期間狀態仍是放棄，連上才變；失敗的原因跟上次不同種時記一行，相同就不記（[`PoolHooks::failed`]）。停用、沒開重連、收線確認不了的不試。
//! - 呼叫要連線時（[`Shared::reconnected`]）不等退避與定時：下一次嘗試立刻起，離上一次落定至少 [`MIN_RETRY_INTERVAL`]。
//!   已經在跑的那一次不動，重試次數不歸零；全部的呼叫等的是同一次。
//! - 工具只在三種情形藏起來（[`Shared::hidden`]）：停用、收線確認不了、沒開重連而監督者停了。
//! - 每一份可以查狀態、手動重連、停用、啟用（[`Shared::status`]、[`Shared::reconnect`]、[`Shared::disable`]、[`Shared::enable`]）。停用只記在記憶體裡。
//! - 一份同時最多一個監督者：全部由那一份自己的任務（[`control_loop`]）依序跑，上一個結束、收線確認了才起下一個。
//!   收線確認不了的那一份拒絕重連與啟用；之後的取用另建一份（停用中的除外）。
//!
//! 查池關了沒、找表、建立與放進表都在同一段鎖裡，同時來的取用不會各建一份，關池之後也不會再建。
//!
//! 一代怎麼連由 [`Connector`] 決定，池只管上面這些規則。

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{oneshot, watch, Notify};
use tokio::task::JoinHandle;
use tokio::time::{Instant, Sleep};

use super::config::{Connection, Server};
use super::failure::{ConnectError, Failure, Reason};
use super::redact::Redactor;
use super::supervisor::{self, millis, Exit, Hooks, State, GENERATION_CLOSE_TIMEOUT};

/// 不是建立那一份的取用，最多等第一次連線多久，同 `FIRST_CONNECT_WAIT_MS`。
pub const FIRST_CONNECT_WAIT: Duration = Duration::from_secs(5);

/// 放棄之後再試、呼叫要連線時再試的間隔下限：`maxDelayMs` 寫得很小時，stdio 每次再試都起一個行程。
pub const MIN_RETRY_INTERVAL: Duration = Duration::from_secs(1);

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
    ) -> impl Future<Output = Result<Self::Generation, ConnectError>> + Send;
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
    dead: AtomicBool,
    probing: AtomicBool,
    /// 送到這一代、還沒有結論的呼叫數。
    calls: watch::Sender<usize>,
}

/// 一次送到某一代、還沒有結論的呼叫；丟掉就算有結論了。
pub struct Calling(watch::Sender<usize>);

impl Drop for Calling {
    fn drop(&mut self) {
        self.0.send_modify(|calls| *calls -= 1);
    }
}

impl<G: Generation> Live<G> {
    /// 呼叫判斷這一代斷線了。從這一刻起 [`Shared::current`] 就不再交出它，不等監督者收掉。
    /// 已經送到這一代的別的呼叫照樣等自己的回應，見 [`linger`]。
    pub fn lost(&self) {
        self.dead.store(true, Ordering::Release);
        self.lost.notify_one();
    }

    /// 登記一次要送到這一代的呼叫。拿到這一代之後、第一個 await 之前就要登記，不然它可能已經被收掉。
    pub fn calling(&self) -> Calling {
        self.calls.send_modify(|calls| *calls += 1);
        Calling(self.calls.clone())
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

impl Log {
    /// `quiet` 是真的時候丟掉，變成假之後照寫。
    fn unless(&self, quiet: &Arc<AtomicBool>) -> Log {
        let gate = |write: &Arc<dyn Fn(&str) + Send + Sync>| -> Arc<dyn Fn(&str) + Send + Sync> {
            let (write, quiet) = (Arc::clone(write), Arc::clone(quiet));
            Arc::new(move |line| {
                if !quiet.load(Ordering::Acquire) {
                    write(line);
                }
            })
        };
        Log {
            info: gate(&self.info),
            error: gate(&self.error),
        }
    }
}

/// 一次連線嘗試的錯誤行怎麼處置。一次失敗會從幾個地方寫，有的在 [`Connector::connect`] 回來之後才到；整次一起定，不逐行看文字。
enum Fate {
    /// 嘗試還在跑：先收著。嘗試被中止就停在這裡，收著的跟著丟掉。
    Held(Vec<String>),
    /// 寫。有值的是這次失敗的原因，真的寫出第一行時記成 [`Logged::Tail`]。
    Write(Option<String>),
    Discard,
}

/// 一次連線嘗試的錯誤級日誌，只給寫了 `failOnStartupError` 的列用。
#[derive(Clone)]
struct AttemptErrors {
    noted: Noted,
    write: Arc<dyn Fn(&str) + Send + Sync>,
    fate: Arc<Mutex<Fate>>,
}

impl AttemptErrors {
    fn new(noted: Noted, write: Arc<dyn Fn(&str) + Send + Sync>) -> AttemptErrors {
        AttemptErrors {
            noted,
            write,
            fate: Arc::new(Mutex::new(Fate::Held(Vec::new()))),
        }
    }

    fn log(&self, line: &str) {
        self.locked(|fate, recent| match fate {
            Fate::Held(held) => held.push(line.into()),
            Fate::Write(reason) => self.emit(line, reason, recent),
            Fate::Discard => {}
        });
    }

    /// 嘗試落定了：`failed` 是失敗的原因，`quiet` 是放棄之後的靜默再試。
    fn settle(&self, failed: Option<&str>, quiet: bool) {
        self.locked(|fate, recent| {
            let discard =
                failed.is_some_and(|reason| quiet || recent.contains(Logged::Tail, reason));
            let mut reason = failed.map(String::from);
            if let (Fate::Held(held), false) = (&*fate, discard) {
                for line in held {
                    self.emit(line, &mut reason, recent);
                }
            }
            *fate = if discard {
                Fate::Discard
            } else {
                Fate::Write(reason)
            };
        });
    }

    fn emit(&self, line: &str, reason: &mut Option<String>, recent: &mut Recent) {
        (self.write)(line);
        if let Some(reason) = reason.take() {
            recent.note(Logged::Tail, &reason);
        }
    }

    /// 查、記與改狀態在同一段鎖裡。
    fn locked(&self, f: impl FnOnce(&mut Fate, &mut Recent)) {
        self.noted.locked(|recent| {
            let mut fate = self.fate.lock().unwrap_or_else(|e| e.into_inner());
            f(&mut fate, recent);
        });
    }
}

/// 要求失敗的列連不上時，同一個原因隔多久才再記一次日誌：對話行程會一直再取用。
const REPEAT_LOG_INTERVAL: Duration = Duration::from_secs(600);

/// 一次失敗可能寫的兩行。各記各的：寫了一行，不省掉另一行。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Logged {
    /// `connection attempt failed`。
    Attempt,
    /// 錯誤級、帶 stderr 尾段的。
    Tail,
}

/// 一份設定在間隔內記過的：哪一行、失敗的原因、什麼時候寫的。同一台壞著時原因可能在幾句之間來回，所以記一組。
#[derive(Default)]
struct Recent(Vec<(Logged, String, Instant)>);

impl Recent {
    /// 整句原因相同才算。
    fn contains(&self, logged: Logged, reason: &str) -> bool {
        let mut lines = self.0.iter();
        lines.any(|(line, noted, _)| *line == logged && noted == reason)
    }

    fn note(&mut self, logged: Logged, reason: &str) {
        self.0.push((logged, reason.into(), Instant::now()));
    }
}

/// 照池的鍵：上次連上之後記過的連線失敗。
struct Failures {
    interval: Duration,
    by_key: Mutex<HashMap<String, Recent>>,
}

impl Default for Failures {
    fn default() -> Failures {
        Failures {
            interval: REPEAT_LOG_INTERVAL,
            by_key: Mutex::default(),
        }
    }
}

/// 一份設定記過的連線失敗。「記過」是那一行真的寫進了日誌：放棄之後的再試不寫、stderr 沒有輸出的沒有那一行，都不算。
#[derive(Clone)]
struct Noted {
    failures: Arc<Failures>,
    key: String,
}

impl Noted {
    /// 鎖著讀寫這份設定記過的；過了間隔的先丟掉。
    fn locked(&self, f: impl FnOnce(&mut Recent)) {
        let Failures { interval, by_key } = &*self.failures;
        let mut by_key = by_key.lock().unwrap_or_else(|e| e.into_inner());
        by_key.retain(|_, recent| {
            recent.0.retain(|(.., at)| at.elapsed() < *interval);
            !recent.0.is_empty()
        });
        f(by_key.entry(self.key.clone()).or_default());
    }

    /// 連上了：之後再失敗照記。
    fn clear(&self) {
        if let Ok(mut by_key) = self.failures.by_key.lock() {
            by_key.remove(&self.key);
        }
    }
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

/// 放棄（[`Status::GaveUp`]）之後宿主會不會自己再試。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Retry {
    /// 沒開重連，不會自己再試。
    Stopped,
    /// 有人在用，照 [`retry_interval`] 定時再試。
    Scheduled,
    /// 沒有人在用，有人用了才再試。
    OnDemand,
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
    /// 正在跑的是放棄之後的再試，而且還沒連上。
    retrying: bool,
    /// 握著這一份的綁定數，見 [`InUse`]。
    bindings: usize,
    unclosed: bool,
    /// 這一份的工具要不要對模型藏起來，見 [`Shared::hidden`]。
    hidden: bool,
    closing: bool,
    /// 有呼叫在等連線，等到什麼時候；連上一代就清掉。
    demand: Option<Instant>,
    /// 上一次連線嘗試什麼時候落定。
    settled_at: Option<Instant>,
    /// 最後一次失敗，給管理者看的；連上就清掉。給取用與試連的錯誤文字是另一份（[`Shared::last_failure`]）。
    failure: Option<Failure>,
}

impl Control {
    fn pending(&self) -> bool {
        self.wanted != self.running
    }

    /// 還有呼叫在等連線。
    fn demanded(&self) -> bool {
        self.demand.is_some_and(|until| until > Instant::now())
    }

    /// 放棄之後到了再試的時間要不要試：有綁定握著，或有呼叫在等。
    fn in_use(&self) -> bool {
        self.bindings > 0 || self.demanded()
    }
}

/// 有呼叫在等連線、而且離上一次嘗試落定滿 [`MIN_RETRY_INTERVAL`] 才完成。
async fn hurried(mut control: watch::Receiver<Control>) {
    loop {
        let at = {
            let c = control.borrow_and_update();
            let now = Instant::now();
            let at = c
                .settled_at
                .map_or(now, |settled| settled + MIN_RETRY_INTERVAL);
            c.demand.filter(|until| *until > at.max(now)).map(|_| at)
        };
        let due = async {
            match at {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            changed = control.changed() => {
                if changed.is_err() {
                    return std::future::pending().await;
                }
            }
            () = due => return,
        }
    }
}

/// 一個綁定握著這一份；握著的期間放棄了會再試。丟掉就不算。
pub struct InUse(watch::Sender<Control>);

impl InUse {
    fn new(control: &watch::Sender<Control>) -> InUse {
        count_bindings(control, |n| n + 1);
        InUse(control.clone())
    }
}

impl Drop for InUse {
    fn drop(&mut self) {
        count_bindings(&self.0, |n| n - 1);
    }
}

/// 只有到期的再試讀這個數，所以不叫醒等 [`Control`] 的人。
fn count_bindings(control: &watch::Sender<Control>, next: impl FnOnce(usize) -> usize) {
    control.send_if_modified(|c| {
        c.bindings = next(c.bindings);
        false
    });
}

/// 池裡的一份：依序跑的監督者，與最近一代列出的東西。重連、停用、啟用都作用在同一個物件上，握著它的人不用換手。
pub struct Shared<G: Generation> {
    pub label: String,
    /// 池裡第幾個建的。
    created: u64,
    pub server: Server,
    /// 這一份要遮的值：池的（代理帳密等）與這份設定的。
    redactor: Redactor,
    current: Slot<Live<G>>,
    last: Slot<G::Listed>,
    failure: Slot<String>,
    state: watch::Sender<State>,
    ready: watch::Sender<Ready>,
    control: watch::Sender<Control>,
    task: Mutex<Option<JoinHandle<()>>>,
    log: Log,
}

impl<G: Generation> Shared<G> {
    /// 目前活著的那一代；斷線空窗、判了斷線還沒收掉、或還沒連上是 `None`。
    pub fn current(&self) -> Option<Arc<Live<G>>> {
        self.current
            .lock()
            .ok()?
            .clone()
            .filter(|live| !live.dead.load(Ordering::Acquire))
    }

    /// 最近一次連線失敗的原因（已遮蔽）；連上之後清掉。
    pub fn last_failure(&self) -> Option<String> {
        self.failure.lock().ok()?.as_deref().cloned()
    }

    /// 呼叫時會不會重連：沒開重連、停用、收線確認不了、池在收的不會。
    pub fn reconnects(&self) -> bool {
        let control = self.control.borrow();
        self.server.reconnect.enabled && control.enabled && !control.unclosed && !control.closing
    }

    /// 要一條活著的連線，最多等到 `until`；等的期間不等退避與定時就試。已經在跑的嘗試照跑，重試次數不歸零。
    /// 回 `None`：等到期限，或等的期間變成不會重連了（[`Shared::reconnects`]）。之後背景照原本的規則繼續連。
    pub async fn reconnected(&self, until: Instant) -> Option<Arc<Live<G>>> {
        let mut control = self.control.subscribe();
        self.control.send_if_modified(|c| {
            let later = c.demand.is_none_or(|now| now < until);
            if later {
                c.demand = Some(until);
            }
            later
        });
        loop {
            // 先標成看過再查：這之後才連上的一定會再叫醒。
            control.borrow_and_update();
            if let Some(live) = self.current() {
                return Some(live);
            }
            if !self.reconnects() {
                return None;
            }
            if !matches!(
                tokio::time::timeout_at(until, control.changed()).await,
                Ok(Ok(()))
            ) {
                return None;
            }
        }
    }

    /// 催一次連線，等到連上，或催了之後第一次落定的失敗；最多等 `limit`。離上一次落定還沒滿 [`MIN_RETRY_INTERVAL`] 的，滿了才試。
    /// 已經在跑的那一次算數。不像 [`Shared::reconnected`]，失敗了就回，不等下一次。
    async fn hurry(&self, limit: Duration) -> Result<(), String> {
        let until = Instant::now() + limit;
        let mut control = self.control.subscribe();
        let mut settled_at = None;
        self.control.send_if_modified(|c| {
            settled_at = c.settled_at;
            let now = Instant::now();
            let due = c.settled_at.map_or(now, |at| at + MIN_RETRY_INTERVAL);
            // 只夠這一次：它失敗之後，下一次最早也在這之後。
            let once = due.max(now) + MIN_RETRY_INTERVAL;
            let later = c.demand.is_none_or(|demand| demand < once);
            if later {
                c.demand = Some(once);
            }
            later
        });
        loop {
            // 連上的那一次，落定到發布之間沒有 await（橋是單執行緒的），這裡看不到中間。
            let settled = control.borrow_and_update().settled_at != settled_at;
            if self.current().is_some() {
                return Ok(());
            }
            if settled || !self.reconnects() {
                return Err(self
                    .last_failure()
                    .unwrap_or_else(|| self.refusal("server is disconnected")));
            }
            if !matches!(
                tokio::time::timeout_at(until, control.changed()).await,
                Ok(Ok(()))
            ) {
                return Err(self.still_connecting(limit));
            }
        }
    }

    /// 第一次連線已經落定、沒連上，而且會再試：[`Shared::hurry`] 催得動。
    fn backing_off(&self) -> bool {
        self.reconnects() && matches!(&*self.ready.borrow(), Some(Err(_)))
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

    /// 放棄之後會不會自己再試；不是放棄就是 `None`。跟真的再試（[`begin_retry`]、[`retry_interval`]）看同一個條件。
    pub fn retry(&self) -> Option<Retry> {
        if self.status() != Status::GaveUp {
            return None;
        }
        Some(if retry_interval(&self.server).is_none() {
            Retry::Stopped
        } else if self.control.borrow().in_use() {
            Retry::Scheduled
        } else {
            Retry::OnDemand
        })
    }

    /// 最後一次失敗的原因與時間；連上之後清掉，停用中不給。
    pub fn failure(&self) -> Option<Failure> {
        let control = self.control.borrow();
        control.failure.filter(|_| control.enabled)
    }

    /// 登記一個握著這一份的綁定。試連（`Probe`）不登記。
    pub fn hold(&self) -> InUse {
        InUse::new(&self.control)
    }

    pub fn enabled(&self) -> bool {
        self.control.borrow().enabled
    }

    /// 這一份的工具要不要對模型藏起來：停用、收線確認不了，或沒開重連而監督者停了。斷線與放棄重連不藏，呼叫時會重連。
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
            // 手上有清單就不等連上，呼叫時會重連；沒開重連的要等連上。
            control.hidden = !(self.server.reconnect.enabled && self.listed().is_some());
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
            match decide(control) {
                Ok(Change::Start { retry_first }) => {
                    control.wanted += 1;
                    control.retry_first = retry_first;
                    control.attempt = 0;
                    put(&self.current, None);
                    self.ready.send_replace(None);
                }
                Ok(Change::Keep) => {}
                Err(why) => outcome = Err(self.refusal(why)),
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
type Attempt<G> = Arc<tokio::sync::Mutex<Option<JoinHandle<Result<G, ConnectError>>>>>;

/// 監督者的 [`Hooks`]：每一代用池的 [`Connector`] 連。
struct PoolHooks<C: Connector> {
    wiring: Arc<Wiring<C>>,
    /// 這是第幾個監督者：被換掉之後連上的那一代不發布。
    epoch: u64,
    /// 再試還沒連上：連線自己寫的日誌（stdio 的 stderr 尾段）不記。連上之後照記。
    quiet: Arc<AtomicBool>,
    /// 下一次失敗監督者會不會自己記原因：第一次嘗試而且 `retry_first` 是 `false` 的不會。
    unreported: bool,
    /// 發布過、還沒收的那一代。
    live: Option<Arc<Live<C::Generation>>>,
}

/// 一份連線的每個監督者共用的東西。
struct Wiring<C: Connector> {
    server: Server,
    connector: Arc<C>,
    secrets: Vec<String>,
    current: Slot<Live<C::Generation>>,
    last: Slot<<C::Generation as Generation>::Listed>,
    failure: Slot<String>,
    control: watch::Sender<Control>,
    ready: watch::Sender<Ready>,
    attempt: Attempt<C::Generation>,
    /// 判了斷線、還在等手上的呼叫的那幾代，見 [`linger`]。
    lingering: Mutex<Vec<JoinHandle<()>>>,
    log: Log,
    /// 寫了 `failOnStartupError` 的才有。
    noted: Option<Noted>,
}

/// 判了斷線的 HTTP 那一代留著，讓已經送出去的呼叫等到自己的回應，再收掉。每個呼叫只看自己的回應，才分得出有沒有執行。
///
/// 在背景跑，不擋重連：HTTP 沒有子行程，新舊兩代同時在不要緊。停用或池在收時馬上收，還沒有結論的呼叫就中斷。
/// 最多等一次呼叫自己的期限，所以每個呼叫不是有回應，就是自己逾時。
async fn linger<C: Connector>(
    wiring: Arc<Wiring<C>>,
    gen: C::Generation,
    live: Arc<Live<C::Generation>>,
) {
    let server = &wiring.server;
    let limit = server
        .reply_timeout(server.tool_call_timeout)
        .saturating_add(LINGER_GRACE);
    let mut calls = live.calls.subscribe();
    let mut control = wiring.control.subscribe();
    tokio::select! {
        _ = calls.wait_for(|calls| *calls == 0) => {}
        _ = control.wait_for(|c| c.closing || !c.enabled) => {}
        () = tokio::time::sleep(limit) => {}
    }
    if tokio::time::timeout(GENERATION_CLOSE_TIMEOUT, gen.close())
        .await
        .is_err()
    {
        (wiring.log.error)(&format!(
            "{}: a replaced connection did not close in time",
            server.label()
        ));
    }
}

/// [`linger`] 比呼叫自己的期限多等的：讓呼叫自己的逾時先到。
const LINGER_GRACE: Duration = Duration::from_secs(1);

impl<C: Connector> PoolHooks<C> {
    /// 記下這一次失敗，回上一次的原因。被換掉的監督者走不到這裡：[`supervise`] 先停掉它，才輪到它落定。
    fn failed(&self, reason: Reason) -> Option<Reason> {
        let mut previous = None;
        self.wiring.control.send_if_modified(|c| {
            previous = c.failure.map(|failure| failure.reason);
            c.failure = Some(Failure::now(reason));
            false
        });
        previous
    }

    /// `connection attempt failed` 那一行：監督者會自己寫的（不是 `unreported`）只記成記過，其餘的要記就由這裡寫。
    fn log_failure(&self, error: &ConnectError, unreported: bool, previous: Option<Reason>) {
        let wiring = &self.wiring;
        let same_kind = previous.map(Reason::code) == Some(error.reason.code());
        // 放棄之後的再試，同一種原因過了間隔也不再記；取用起的只看間隔。
        if same_kind && self.quiet.load(Ordering::Acquire) {
            return;
        }
        let report = || {
            if unreported {
                (wiring.log.info)(&format!(
                    "{}: connection attempt failed: {error}",
                    wiring.server.label()
                ));
            }
        };
        let Some(noted) = &wiring.noted else {
            return report();
        };
        noted.locked(|recent| {
            if !unreported || !recent.contains(Logged::Attempt, &error.message) {
                report();
                recent.note(Logged::Attempt, &error.message);
            }
        });
    }

    async fn attempt(&mut self) -> Result<C::Generation, ConnectError> {
        let wiring = &self.wiring;
        let mut log = wiring.log.unless(&self.quiet);
        let errors = wiring
            .noted
            .clone()
            .map(|noted| AttemptErrors::new(noted, Arc::clone(&wiring.log.error)));
        if let Some(errors) = errors.clone() {
            log.error = Arc::new(move |line| errors.log(line));
        }
        let (connector, server, secrets, quiet) = (
            Arc::clone(&wiring.connector),
            wiring.server.clone(),
            wiring.secrets.clone(),
            Arc::clone(&self.quiet),
        );
        // 一回來就在這裡定，不等監督者：監督者可能已經丟下這一次。
        let connecting = async move {
            let outcome = connector.connect(&server, &secrets, &log).await;
            if let Some(errors) = errors {
                let failed = outcome.as_ref().err().map(|error| error.message.as_str());
                errors.settle(failed, quiet.load(Ordering::Acquire));
            }
            outcome
        };
        // HTTP 的嘗試丟掉就沒了。stdio 握手之後被丟下的子行程要照收線梯度走幾秒，所以放在自己的任務裡，
        // 換監督者時等得到它收完。
        if !matches!(wiring.server.connection, Connection::Stdio(_)) {
            return connecting.await;
        }
        let mut slot = wiring.attempt.lock().await;
        let task = slot.insert(tokio::spawn(connecting));
        let outcome = task.await;
        slot.take();
        outcome.unwrap_or_else(|error| {
            Err(ConnectError::new(
                Reason::Other,
                format!("連線的任務中斷了：{error}"),
            ))
        })
    }
}

impl<C: Connector> Hooks for PoolHooks<C> {
    type Generation = C::Generation;

    async fn connect(&mut self) -> Result<C::Generation, String> {
        let outcome = self.attempt().await;
        let unreported = std::mem::take(&mut self.unreported);
        if let Err(error) = &outcome {
            put(&self.wiring.failure, Some(Arc::new(error.message.clone())));
            let previous = self.failed(error.reason);
            self.log_failure(error, unreported, previous);
        }
        self.wiring
            .control
            .send_modify(|c| c.settled_at = Some(Instant::now()));
        outcome.map_err(|error| error.message)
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
            dead: AtomicBool::new(false),
            probing: AtomicBool::new(false),
            calls: watch::Sender::new(0),
        });
        self.live = Some(Arc::clone(&live));
        let mut recovered = false;
        self.wiring.control.send_modify(|control| {
            if control.enabled && control.wanted == self.epoch {
                recovered = std::mem::take(&mut control.retrying);
                control.hidden = false;
                control.attempt = 0;
                control.demand = None;
                control.failure = None;
                put(&self.wiring.failure, None);
                put(&self.wiring.current, Some(live));
                self.wiring.ready.send_replace(Some(Ok(())));
            }
        });
        self.quiet.store(false, Ordering::Release);
        if let Some(noted) = &self.wiring.noted {
            noted.clear();
        }
        // 再試一次就連上時 [`supervisor::Backoff`] 沒有失敗過，不會說重連上了。
        if recovered {
            self.report(&format!("{}: reconnected", self.wiring.server.label()));
        }
    }

    async fn down(&mut self, gen: &C::Generation) {
        gen.down().await;
        self.failed(Reason::Lost);
    }

    async fn close(&mut self, gen: C::Generation) {
        put(&self.wiring.current, None);
        let judged = self.live.take().filter(|live| {
            live.dead.load(Ordering::Acquire)
                && *live.calls.borrow() > 0
                && matches!(self.wiring.server.connection, Connection::Http { .. })
        });
        let Some(live) = judged else {
            return gen.close().await;
        };
        if let Ok(mut lingering) = self.wiring.lingering.lock() {
            lingering.retain(|task| !task.is_finished());
            lingering.push(tokio::spawn(linger(Arc::clone(&self.wiring), gen, live)));
        }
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

    fn hurried(&mut self) -> impl Future<Output = ()> {
        hurried(self.wiring.control.subscribe())
    }
}

/// 一份連線的任務：照 [`Control`] 依序跑監督者，直到池收它。監督者只在這裡起、這裡等它結束，所以同時最多一個。
/// 監督者自己停了、還有綁定握著時，隔 [`retry_interval`] 再起一個只連一次的；有呼叫在等連線就不等那個間隔。
async fn control_loop<C: Connector>(
    wiring: Arc<Wiring<C>>,
    label: String,
    state: watch::Sender<State>,
) {
    let mut control = wiring.control.subscribe();
    // 在監督者結束時定好；[`Control`] 的別的變動叫醒這裡時不重算。
    let mut retry: Option<Pin<Box<Sleep>>> = None;
    loop {
        let start = {
            let now = control.borrow_and_update();
            if now.closing {
                return;
            }
            (now.enabled && !now.unclosed && now.pending()).then_some((now.wanted, now.retry_first))
        };
        let (epoch, retry_first, retrying) = match start {
            Some((epoch, retry_first)) => {
                wiring.control.send_modify(|c| {
                    state.send_replace(State::Connecting);
                    c.running = epoch;
                });
                (epoch, retry_first, false)
            }
            None => {
                let stopped = retry.is_some();
                tokio::select! {
                    biased;
                    changed = control.changed() => {
                        if changed.is_err() {
                            return;
                        }
                        continue;
                    }
                    () = due(&mut retry) => {}
                    () = hurried(wiring.control.subscribe()), if stopped => {}
                }
                retry = None;
                match begin_retry(&wiring) {
                    Due::Retry(epoch) => (epoch, false, true),
                    Due::Unused => {
                        retry = retry_interval(&wiring.server).map(sleep);
                        continue;
                    }
                    Due::Moot => continue,
                }
            }
        };
        let exit = supervise(&wiring, &label, epoch, retry_first, retrying, &state).await;
        let drained = drain(&wiring, &label).await;
        let unclosed = exit == Exit::Unclosed || drained == Exit::Unclosed;
        let mut stopped = false;
        wiring.control.send_modify(|c| {
            c.retrying = false;
            c.unclosed |= unclosed;
            if unclosed {
                c.failure = Some(Failure::now(Reason::Unclosed));
            }
            // 沒被換掉就自己結束了：放棄、沒開重連，或收不乾淨。
            stopped = c.wanted == epoch && !c.closing;
            if unclosed || (stopped && !wiring.server.reconnect.enabled) {
                c.hidden = true;
            }
        });
        retry = stopped
            .then(|| retry_interval(&wiring.server).map(sleep))
            .flatten();
    }
}

/// 放棄之後隔多久再試；沒開重連的不試。
fn retry_interval(server: &Server) -> Option<Duration> {
    let policy = &server.reconnect;
    policy
        .enabled
        .then(|| millis(policy.max_delay_ms).max(MIN_RETRY_INTERVAL))
}

fn sleep(delay: Duration) -> Pin<Box<Sleep>> {
    Box::pin(tokio::time::sleep(delay))
}

/// 等到 `timer` 到期；沒有就一直等。
async fn due(timer: &mut Option<Pin<Box<Sleep>>>) {
    match timer {
        Some(timer) => timer.as_mut().await,
        None => std::future::pending().await,
    }
}

/// 再試的時間到了。
enum Due {
    /// 起這一個監督者。
    Retry(u64),
    /// 沒有綁定握著、也沒有人在等連線，等下一輪。
    Unused,
    /// 收不乾淨，或已經排了別的監督者（含停用）：不再試。
    Moot,
}

/// 到期時再查一次該不該試。停用一定同時讓 [`Control::pending`] 成立，池在收時起了也會在連線之前停下，所以兩者不另外查。
/// 該試就把 `wanted` 與 `running` 一起往前推，[`Shared::status`] 因此一直是 [`Status::GaveUp`]。
fn begin_retry<C: Connector>(wiring: &Wiring<C>) -> Due {
    let mut outcome = Due::Moot;
    wiring.control.send_if_modified(|c| {
        if c.unclosed || c.pending() {
            return false;
        }
        if !c.in_use() {
            outcome = Due::Unused;
            return false;
        }
        c.wanted += 1;
        c.running = c.wanted;
        c.retrying = true;
        wiring.ready.send_replace(None);
        outcome = Due::Retry(c.wanted);
        true
    });
    outcome
}

async fn supervise<C: Connector>(
    wiring: &Arc<Wiring<C>>,
    label: &str,
    epoch: u64,
    retry_first: bool,
    retrying: bool,
    state: &watch::Sender<State>,
) -> Exit {
    let hooks = PoolHooks {
        wiring: Arc::clone(wiring),
        epoch,
        quiet: Arc::new(AtomicBool::new(retrying)),
        unreported: !retry_first,
        live: None,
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
    failures: Arc<Failures>,
    /// 建過幾份。
    created: AtomicU64,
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
            failures: Arc::default(),
            created: AtomicU64::new(0),
        }
    }

    /// 換掉 [`REPEAT_LOG_INTERVAL`]，給測試用。
    pub fn repeating_logs_after(mut self, interval: Duration) -> Pool<C> {
        self.failures = Arc::new(Failures {
            interval,
            by_key: Mutex::default(),
        });
        self
    }

    /// 取這份設定的那一份連線；沒有就建，已放棄重連就在同一份上重起監督者。停用中的照樣交出去，不啟用。
    /// 回錯：池已經關了；或寫了 `failOnStartupError`，而第一次連線失敗、等到期限還沒落定，或停用中而沒有清單。
    pub async fn acquire(
        &self,
        server: &Server,
        elicitation: bool,
    ) -> Result<Acquired<C::Generation>, String> {
        self.acquire_as(server, elicitation, false).await
    }

    /// [`Pool::acquire`]，但手上有清單就馬上回、不帶錯誤，連線在背景繼續；寫了 `failOnStartupError` 也一樣。
    /// 沒開重連的照 [`Pool::acquire`]：呼叫時不會重連，交出叫不動的工具沒有用。
    pub async fn acquire_or_listed(
        &self,
        server: &Server,
        elicitation: bool,
    ) -> Result<Acquired<C::Generation>, String> {
        self.acquire_as(server, elicitation, true).await
    }

    /// [`Pool::acquire`]，而且要真的有一條活著的連線：斷線空窗裡重連，最多再等 [`FIRST_CONNECT_WAIT`]，連不上就算取用失敗。
    pub async fn acquire_connected(
        &self,
        server: &Server,
        elicitation: bool,
    ) -> Result<Acquired<C::Generation>, String> {
        let mut acquired = self.acquire(server, elicitation).await?;
        let shared = &acquired.shared;
        if acquired.error.is_none()
            && shared.enabled()
            && shared
                .reconnected(Instant::now() + FIRST_CONNECT_WAIT)
                .await
                .is_none()
        {
            let error = shared
                .last_failure()
                .unwrap_or_else(|| format!("{}: server is disconnected", shared.label));
            if server.fail_on_startup_error {
                return Err(error);
            }
            acquired.error = Some(error);
        }
        Ok(acquired)
    }

    async fn acquire_as(
        &self,
        server: &Server,
        elicitation: bool,
        listed_is_enough: bool,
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
                    let mut restarted = false;
                    if existing.gave_up() {
                        // 池在收時不重起，照樣等它落定。
                        let _ = existing.change(|control| {
                            // 正在再試的 stdio 行程可能快起好了：等那一次的結果，不收掉重來。
                            if control.retrying && matches!(server.connection, Connection::Stdio(_))
                            {
                                return Ok(Change::Keep);
                            }
                            restarted = true;
                            Ok(Change::Start {
                                retry_first: !server.fail_on_startup_error,
                            })
                        });
                    }
                    (Arc::clone(existing), false, restarted)
                }
                None => {
                    let shared = self.open(server, &key);
                    entries.insert(key.clone(), Arc::clone(&shared));
                    (shared, true, false)
                }
            }
        };
        if listed_is_enough && server.reconnect.enabled && shared.listed().is_some() {
            return Ok(Acquired {
                shared,
                error: None,
            });
        }
        if listed_is_enough && !server.fail_on_startup_error && shared.backing_off() {
            let error = shared.hurry(FIRST_CONNECT_WAIT).await.err();
            return Ok(Acquired { shared, error });
        }
        let wait = if created || restarted {
            self.first_acquire_wait
        } else {
            Some(FIRST_CONNECT_WAIT)
        };
        let Some(outcome) = shared.settled(wait).await else {
            let error = shared.still_connecting(wait.unwrap_or_default());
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
                // 不留在關池的清單裡：對話行程會一直再試，清單不能跟著變長。
                if let Ok(mut opened) = self.opened.lock() {
                    opened.retain(|e| !Arc::ptr_eq(e, &shared));
                }
            }
            return Err(error.clone());
        }
        Ok(Acquired { shared, error })
    }

    /// 表裡現在的每一份，照建立順序，給查狀態與控制用。
    pub fn connections(&self) -> Vec<Arc<Shared<C::Generation>>> {
        let mut all: Vec<_> = self
            .entries
            .lock()
            .map(|entries| entries.values().cloned().collect())
            .unwrap_or_default();
        all.sort_by_key(|shared: &Arc<Shared<C::Generation>>| shared.created);
        all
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
    fn open(&self, server: &Server, key: &str) -> Arc<Shared<C::Generation>> {
        let label = server.label();
        let current: Slot<Live<C::Generation>> = Arc::default();
        let last: Slot<<C::Generation as Generation>::Listed> = Arc::default();
        let failure: Slot<String> = Arc::default();
        let (state, _) = watch::channel(State::Connecting);
        let (ready, _) = watch::channel::<Ready>(None);
        let (control, _) = watch::channel(Control {
            enabled: true,
            wanted: 1,
            running: 0,
            retry_first: !server.fail_on_startup_error,
            attempt: 0,
            retrying: false,
            bindings: 0,
            unclosed: false,
            hidden: false,
            closing: false,
            demand: None,
            settled_at: None,
            failure: None,
        });
        let mut secrets = self.secrets.clone();
        secrets.extend(server.secrets());
        let wiring = Arc::new(Wiring {
            server: server.clone(),
            connector: Arc::clone(&self.connector),
            secrets: secrets.clone(),
            current: Arc::clone(&current),
            last: Arc::clone(&last),
            failure: Arc::clone(&failure),
            control: control.clone(),
            ready: ready.clone(),
            attempt: Arc::default(),
            lingering: Mutex::default(),
            log: self.log.clone(),
            noted: server.fail_on_startup_error.then(|| Noted {
                failures: Arc::clone(&self.failures),
                key: key.into(),
            }),
        });
        let running = control_loop(Arc::clone(&wiring), label.clone(), state.clone());
        let task = tokio::spawn(async move {
            running.await;
            // 池在收：它們看到就收線，這裡等它們收完。
            let lingering = wiring.lingering.lock().map(|mut l| std::mem::take(&mut *l));
            for task in lingering.unwrap_or_default() {
                let _ = task.await;
            }
        });
        let shared = Arc::new(Shared {
            label,
            created: self.created.fetch_add(1, Ordering::Relaxed),
            server: server.clone(),
            redactor: Redactor::new(secrets),
            current,
            last,
            failure,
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
