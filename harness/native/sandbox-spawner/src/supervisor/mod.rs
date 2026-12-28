//! 監督行程：起一個前台、按前台的要求每條 thread 起一個對話行程，
//! 管它們的生死，寫稽核紀錄。資料不經這裡：前台直接連對話行程的 socket（成對時是組合行程的）。訊息格式在 [`crate::supervisor_protocol`]。
//!
//! **嚴格單執行緒**：子行程的 `PR_SET_PDEATHSIG` 看的是起它的那條執行緒，那條執行緒結束子行程就會被殺。不要在這裡起 thread。
//!
//! 啟動：擋下 SIGINT／SIGTERM／SIGHUP／SIGCHLD 改由 signalfd 收；設 `PR_SET_CHILD_SUBREAPER`（子行程的後代成了孤兒也掛回這裡收）；
//! 準備 `--run-dir`（0700）；開稽核紀錄。前四步任一失敗就結束、回 1。接著先補預熱池再起前台，前台送出的第一則 `stats` 才數得到池裡的；
//! 前台起不來就寫稽核，隔 `--front-restart-ms` 再起（起好過之前有次數上限，見下）。
//!
//! 前台的控制通道是它的 stdin／stdout：
//!
//! - `ensure(thread, open)`：停機中一律回 `down(thread, shutdown)`。這條 thread 已經有對話行程就再回一次 `up`；正在起就等它；
//!   逐出、正在收的就排隊（已經在排的只升 `open`），跟其他排著的一起重算名額：有名額就等它收完，先回 `down(evicted)` 再照排隊順序起；
//!   沒名額當場回 `capacity`，收完照樣送 `down(evicted)`。死因不是 `evicted`、正在收、又沒在等 `drain` 回答的不理，收完回的 `down` 就是回答；送了 `drain` 還沒回答就等：回 `busy` 或逾時就回 `up`；回 `drained` 就收掉，
//!   前台先收到 `down(evicted)`，這條跟其他排著的一起重算名額，收完照排隊順序起，沒名額回 `capacity`。等回答期間它跟自己的行程互抵，
//!   不回 `capacity`，別的行程讓出的名額也不拿去替它起第二個。
//!   這條 thread 連續失敗（第二次起，見 README 〈每條 thread 的重起退避〉）而窗還沒過：只回 `down(thread, 上一次的死因)`，不起、不排隊、不讓位。閘在停機判斷之後、其餘判斷之前，只在這裡。
//!   都沒有就從預熱池拿一個（先拿已經 `ready` 的）；池裡沒有、名額也還有就起一個；名額滿了就排隊，見下面的容量。已經在排的再要，只把 `open` 升成 `run`。
//!   對話行程送 `ready` 之後，已經指派了 thread 的送它 `bind(thread)`，沒指派的留在預熱池；回同一個 id 的 `bound` 之後回前台 `up(thread, socket)`。
//!   `open` 是 `read-only` 的標成只讀開啟；同一條 thread 之後收到 `ensure(run)` 或 `turn(begin)` 就轉成一般的。
//! - `release(thread)`：只收只讀開啟的，已經轉成一般的不理。已經閒置就送 `drain`；還沒閒置（含正在等 `drain` 回答的）就記著，一回報閒置就送，之間再被 `ensure` 或轉成一般的就作廢。
//! - 前台結束（不是停機）：寫稽核，隔 `--front-restart-ms` 重起；重起之後對每條已經 `up` 的對話行程再送一次 `up`。
//!   例外是前台以 [`FRONT_EXIT_START`] 結束（serve 起好之前就失敗，設定或環境錯），而它是這個監督行程第一個結束的前台（沒起成的不算）：
//!   重起也一樣起不來，所以不重起，整台停機、回 6；錯誤是前台自己印在 stderr 上的那一句。有前台以別的方式結束過之後的照舊重起。
//!   從沒有前台送過 `ready`（serve 起好、在聽了）時，前台結束與沒起成的累到 [`FRONT_START_FAILURES`] 次也整台停機、回 6；
//!   起好過一次之後不再算。
//!   前台不在的期間要給它的訊息丟掉。
//!
//! 容量：同時活著的對話行程（含預熱池、起動中與正在收的）最多 `--capacity` 個，沒給就照記憶體上限算
//! （[`memory::auto_capacity`]）。名額滿時，排著的每一條都要有一個正在收、或在等 `drain` 回答的行程讓出名額：不夠就挑一個閒置的送 `drain`，
//! 只讀的先，同類裡閒置最久的先（閒置從回報閒置與最後一次被 `ensure` 要到兩者較晚的算）。挑不到的，從最晚排進來的起回 `capacity`。
//! 有行程收完就起排著的，排的都起完才補預熱池。`drain` 回 `drained` 才收（死因 `evicted`，走拆除梯度；逾時之後才到的也照收）；回 `busy` 或
//! `--drain-timeout-ms` 內沒回答都不收，當它不閒置，等它下次回報閒置。閒置超過 `--idle-ms`（只讀的 `--read-only-idle-ms`）也送 `drain`。
//! 預熱池補到 `--warm` 個；池裡的沒綁就死了（或起不來），隔退避起點（[`args::backoff_start`]）才再補，每失敗一次加倍到上限（[`args::WARM_BACKOFF_MAX`]，[`Supervisor::warm_failed`]）。停機時排著的都回 `down(shutdown)`，那條 thread 還有行程的等它結束時回一次。
//! 每 `--stats-ms` 給前台一次 `stats`，前台（重）起時也送一次。
//!
//! 對話行程的死因（判法在 [`memory::classify`]）：監督行程自己決定收的照那個理由，停機是 `shutdown`，回了 `drained` 是 `evicted`，RSS 超過 `--rss-limit-mb` 是
//! `memory`，心跳斷了超過 `--stall-ms`（壓住時只算放它跑的時間）、成對時等 `ready` 超過 `--start-timeout-ms` 是 `stalled`，控制通道上送了解不開的框或綁錯 thread 是 `crash`。其餘的照結束方式判：以 SIGABRT 結束、stderr 結尾附近有 heap 用完的
//! 那一行（判法見 [`process::StderrTap`]）是 `heap`；被 SIGKILL 而 cgroup 的 `oom_kill` 多了是 `host-oom`；其他（非零、被別的訊號殺、沒人叫它停卻自己結束、沒起成）
//! 都是 `crash`。每一個都寫一行稽核、回前台 `down(thread, cause)`；預熱池裡還沒指派的只寫稽核（`thread` 是空字串）。
//!
//! 對話行程的 stderr 接到監督行程（[`process::StderrTap`]）：每次可讀時最多讀 `READ_BUDGET`，原樣寫到自己的 fd 2，順便找 heap
//! 訊息；收屍時再讀最多 `STDERR_DRAIN` 才判死因，之後就關掉。fd 2 阻塞而沒人讀時，整個迴圈停在寫那一步；寫不出去的（轉出的與
//! 監督行程自己的訊息）丟掉、記數，下次寫得出去時先講一句。前台的 stderr 照監督行程的。
//!
//! 有對話行程時，每 `--rss-poll-ms` 讀一次各 leader 的 `VmRSS`，最高值寫進稽核的 `rss_kb`。送出 `bind` 起收到的每個框都算聽到，相鄰兩次（第一次與送出 `bind`）之間最長的間隔寫進稽核的
//! `max_silence_ms`，死前最後一段不算。監督行程每一輪取兩次時間（迴圈開頭與 poll 回來），相鄰兩次之間比准許的晚了超過 `--stall-ms` 的一半時，判定自己被停住過，
//! 所有沉默從那一刻重新起算；一對等 `ready` 的時間也一樣，門檻是 `--start-timeout-ms` 的一半（[`Pace`]、[`Supervisor::check_resumed`]）。
//!
//! 拆除梯度：關 stdin（EOF）→ 等 `--eof-grace-ms` → 對群組送 SIGTERM → 等 `--term-grace-ms` → 對群組送 SIGKILL。RSS 超過上限與
//! 心跳斷了超過 `--stall-ms`、一對等 `ready` 超過 `--start-timeout-ms` 的不走梯度，當場對群組送 SIGKILL。
//!
//! 沉默又一直要 CPU 的 leader 交替送 SIGSTOP／SIGCONT（[`cpu`]）；走拆除梯度或送 `drain` 之前先 SIGCONT。
//! leader 結束時（收屍之前）再對它的群組送一次 SIGKILL，群組裡剩下的一起帶走。
//!
//! 每條控制通道的第一框都是 `hello`（[`crate::supervisor_protocol`] 的檔頭）：子行程一起來監督行程就先送自己的（給對話行程與前台的帶身分 token），
//! 子行程送來的第一框也要是 `hello`、版本相等；對話行程的還要宣告 loop 在自己這裡。對話行程不是：死因 `protocol`，當場 SIGKILL。前台或宿主不是：重起也是同一支執行檔、一樣對不上，
//! 所以不重起，整台停機、回 3。第一框解不開的照解不開的框處置（對話行程 `crash`，前台殺掉重起，宿主殺掉、算一次 `ready` 之前的失敗）。
//!
//! 宿主（`--host`；沒給就不起）：跟前台一起起，不擋前台。它的 stdin／stdout 是控制通道，
//! stderr 照監督行程的。它送 `ready` 之後，監督行程把身分表整張送過去：每個前台、對話行程與組合行程一筆（pid、token、角色、綁的 thread）。
//! 之後起的行程，spawn 當下先送宿主那一筆、再把 token 交給它；指派 thread 時更新那一筆；收屍之前撤掉（[`process::reap`] 的 `before_reap`，
//! 宿主 `ready` 而且沒在停才送，那時 pid 還沒被收，撤銷寫進 pipe 才收；500 ms 內寫不進去就殺掉宿主）。宿主回報某個 pid 違反協定時寫一行稽核
//! （`event: protocol`），那個身分隔離到它結束（稽核只記剛隔離那一次）：之後宿主重起重送的表裡沒有它的 `grant`、有它的 `quarantine`；宿主 `ready` 而且沒在停的，當下就送 `quarantine`，蓋掉可能還排在這邊、沒寫出去的那一筆 `grant`。回報的是 pid 不在宿主表上（`unregistered`）、
//! 而那個 pid 是活著、沒被隔離的前台、對話行程或組合行程的，不算違規、不寫稽核：那一筆還沒寫進宿主的 pipe（宿主剛起來或剛重起、
//! 這邊還沒處理它的 `ready`，或那一筆還排在這邊），或那是撤銷之前就連上的連線（pid 被重用、同一個號碼上一個行程留下的，或重用得比宿主讀 pipe 快、新行程先連上的）；只記一行警告，帶 pid 與宿主的連線編號。其餘照違規記。宿主結束了就照退避重起：第一次等 `--host-backoff-ms`，
//! 之後每次加倍到 `--host-backoff-max-ms`，活過 `--host-stable-ms` 才結束的回到起始。`ready` 之前的失敗（沒起成、`ready` 之前結束、
//! `--host-ready-timeout-ms` 內沒 `ready`）連續 `--host-start-failures` 次，整台停機、回 4；`ready` 一次就歸零。`ready` 之後的失敗只退避重起，
//! 不會讓整台結束：在 `ready` 之前宿主還沒開始收連線，那之前的失敗一定是它自己（執行檔、設定、環境）的問題，之後的可能是客戶端觸發的。
//!
//! 停機：收到 SIGINT／SIGTERM／SIGHUP，順序是 ① 送前台 `stop-admission`，等它回答最多 `--admission-timeout-ms`（前台不在、或在等的時候結束了就不等）；
//! ② 所有對話行程走拆除梯度（還沒 `ready` 的，成對時看組合行程的 `ready`，沒收過 `bind`：跳過 EOF 那一步，關 stdin 的同時送 SIGTERM）；③ 全部收完之後宿主走一次；④ 宿主收完之後前台走一次；前台收完就回 0（停機是 `hello` 對不上、宿主起不來、宿主設定壞了或前台起動就失敗或起好之前連續失敗造成的，回 3、4、5 或 6）。
//! 停機中再收到一次這些訊號，所有對話行程與宿主的群組當場 SIGKILL。「再一次」指第二輪外部停止訊號：停機若是內部開始的（上面回 3–6 的那幾種），第一輪外部訊號只在 stderr 記一行、照拆除梯度的順序走，第二輪才殺。被殺的對話行程與組合行程也算停機收的（還沒有死因的記 `shutdown`，在 ① 還沒等完時也一樣）；前台照樣先收到它們的 `down`（排著的框寫完才關它的 stdin），① 等完之後再走拆除梯度。
//!
//! 一對（`--composition`；沒給就是上面的一條對話一個行程）：每條對話是組合行程
//! （[`Composition`]）加葉子（[`Conversation`]，就是 `--conversation`），佔一個名額。先起組合行程，收到它不宣告 loop 的 `hello` 才起葉子；
//! `ready`、`bound` 看組合行程的，`bind` 也送給它，`up` 給的是它的 socket；`turn`、閒置、`drain` 走葉子。
//! 從起組合行程（補葉子時從補的那一刻）到讀到 `ready` 超過 `--start-timeout-ms` 就殺組合行程、整對收（[`Supervisor::check_starts`]）；
//! 不成對的對話行程從 spawn 起到 `ready` 也是這一個期限，過了殺它自己。
//! 葉子死了照它的死因回 `down`：上一則 `bind` 回過 `bound`、又是它自己壞掉的，組合行程留著等下一個 `ensure` 補葉子
//! （留到 `--idle-ms`，名額滿時最先收；補了之後等它替新葉子再回一則 `ready` 才重送 `bind`）；其餘的葉子收完就連帶收組合行程。組合行程死了整對收：判完它的死因才對葉子送 SIGKILL。
//! 被連帶收掉的那一個稽核記 `peer`，不回 `down`、不進死因累計；留著等葉子的組合行程因 `--idle-ms` 或名額滿被收時也記 `peer`
//! （那條 thread 的 `down` 在葉子死時回過）。兩個行程的沉默各算各的；RSS 上限與壓 CPU 只管葉子。
//! 停機與拆除都是先葉子後組合行程；停機中再收到訊號時不分先後，全部當場 SIGKILL。

/// 監督行程自己的一行訊息，走跟轉送對話行程 stderr 同一條路（[`process::write_stderr`]）：寫不出去就丟掉、記數，不 panic。
macro_rules! say {
    ($($arg:tt)*) => {
        $crate::supervisor::process::write_stderr(format!("{} {}\n", $crate::supervisor::LOG, format_args!($($arg)*)).as_bytes())
    };
}

mod args;
mod audit;
mod composition;
mod cpu;
mod gate;
mod memory;
pub mod process;
pub mod sweep;

use crate::supervisor_protocol::{
    decode_conversation_report, decode_front_request, decode_host_report,
    encode_conversation_command, encode_front_event, encode_host_command, ConversationCommand,
    ConversationReport, DeathCause, FrontEvent, FrontRequest, HostCommand, HostReport,
    McpProbeOutcome, OpenMode, Role, TurnPhase, DEATH_CAUSES, FRONT_EXIT_START, HOST_EXIT_CONFIG,
    PROTOCOL_VERSION,
};
use crate::sys::pollfd;
use audit::{Audit, Exit, Record};
use composition::Composition;
#[cfg(test)]
use composition::PairState;
use memory::OomCounter;
use process::{Chan, StderrTap};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const LOG: &str = "[nexus-supervisor]";

/// 對話行程 socket 的檔名最長的樣子（序號是 u64）。`--run-dir` 加上它要放得進 `sun_path`。
const LONGEST_SOCKET_NAME: &str = "/c18446744073709551615.sock";
/// 成對時最長的是橋與葉子的那兩個（`.p.sock`、`.l.sock`）。
const LONGEST_PAIR_SOCKET_NAME: &str = "/c18446744073709551615.p.sock";
/// 對話行程在自己的暫存目錄（`<--run-dir>/t<序號>`，序號是 u64）裡最長的 socket：spawner 的控制 socket 是 `<TMPDIR>/s<6 碼>/s`
/// （`sandbox-spawner-client.ts` 的 `privateSocketDir`）。`--run-dir` 加上它也要放得進 `sun_path`，對話行程就不必退到系統暫存目錄。
const LONGEST_TMP_SOCKET_NAME: &str = "/t18446744073709551615/sXXXXXX/s";
/// 監督行程設給前台的環境變數：對話行程的 Landlock 用的 ABI（0 是沒上）；沒有 `--conversation-write` 就不設。前台起動時那一行沙箱狀態讀它。
pub const CONVERSATION_LANDLOCK_ENV: &str = "NEXUS_CONVERSATION_LANDLOCK_ABI";

/// 對話行程的 `TMPDIR` 換成自己的暫存目錄之前、監督行程自己的那一個（沒設是空字串）。經宿主起的 MCP server 是共用的、活得比對話行程久，
/// 對話行程交給宿主的環境照它換回來，不帶自己的暫存目錄。
pub const SERVE_TMPDIR_ENV: &str = "NEXUS_SERVE_TMPDIR";
/// `sockaddr_un.sun_path` 的長度，含結尾的 NUL。
const SUN_PATH: usize = 108;
/// 收屍時 stderr 最多再讀多少：還握著寫端的後代一直寫，也不會卡住收屍。1 MiB 是 Linux `pipe-max-size` 的預設值，
/// 管線沒被調得比它大時，leader 死前留在管線裡的一定讀得完。
const STDERR_DRAIN: usize = 1 << 20;
/// `poll` 失敗要結束時，收屍最多等多久、隔多久看一次。
const FAILED_POLL_REAP_LIMIT: Duration = Duration::from_secs(5);
const FAILED_POLL_REAP_RETRY: Duration = Duration::from_millis(10);

/// 拆除梯度走到哪一步。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    /// 已關 stdin，期限到了送 SIGTERM。
    Eof,
    /// 已送 SIGTERM，期限到了送 SIGKILL。
    Term,
    /// 已送 SIGKILL，等它結束。
    Kill,
}

struct Proc {
    pid: libc::pid_t,
    chan: Chan,
    /// 拆除梯度：哪一步、下一步的期限。
    stop: Option<(Step, Option<Instant>)>,
    /// 收到它對的 `hello` 了（版本相等；對話行程的還要宣告 loop 在自己這裡）。
    hello: bool,
}

impl Proc {
    fn new(pid: libc::pid_t, chan: Chan) -> Proc {
        Proc {
            pid,
            chan,
            stop: None,
            hello: false,
        }
    }

    fn begin_stop(&mut self, now: Instant, eof_grace: Duration) {
        if self.stop.is_none() {
            self.chan.finish();
            self.stop = Some((Step::Eof, Some(now + eof_grace)));
        }
    }

    fn stop_from_sigterm(&mut self, now: Instant, term_grace: Duration) {
        if self.stop.is_none() {
            self.chan.finish();
            process::signal_group(self.pid, libc::SIGTERM);
            self.stop = Some((Step::Term, Some(now + term_grace)));
        }
    }

    fn kill_now(&mut self) {
        process::signal_group(self.pid, libc::SIGKILL);
        self.chan.close_write();
        self.stop = Some((Step::Kill, None));
    }

    fn advance_stop(&mut self, now: Instant, term_grace: Duration) {
        match self.stop {
            Some((Step::Eof, Some(at))) if at <= now => {
                process::signal_group(self.pid, libc::SIGTERM);
                self.stop = Some((Step::Term, Some(now + term_grace)));
            }
            Some((Step::Term, Some(at))) if at <= now => self.kill_now(),
            _ => {}
        }
    }

    fn deadline(&self) -> Option<Instant> {
        self.stop.and_then(|(_, at)| at)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// 起了，還沒送 `ready`。
    Starting,
    /// 預熱池裡的：送了 `ready`，還沒指派 thread。
    Warm,
    /// 送了 `bind`，還沒回 `bound`；成對時組合行程在收之後才讀到的 `bound` 不理，也停在這裡。
    Binding,
    /// 收到同一個 thread 的 `bound`；沒在收的才會給前台 `up`。
    Up,
}

struct Conversation {
    proc: Proc,
    /// 預熱池裡還沒指派的是 `None`。
    thread: Option<Vec<u8>>,
    /// 只讀開啟：閒置時間用 `--read-only-idle-ms`，名額滿時先逐出。收到 `turn(begin)` 或 `ensure(run)` 就轉成一般的。
    read_only: bool,
    /// 它回報閒置起算的時間點；不閒置（還沒回報過、回了 `busy`、`drain` 逾時）是 `None`。
    idle_since: Option<Instant>,
    /// 最後一次被 `ensure` 要到、被起、或從預熱池指派的時間；逐出的先後與閒置時限都從它與 `idle_since` 較晚的那個算。
    used_at: Instant,
    /// spawn 它的時間，等 `ready` 的期限（`--start-timeout-ms`）從這裡算。不用 `used_at`：它在 `ensure` 要到、從預熱池指派時都會更新，
    /// 預熱池裡的一被指派就等於重新起算。只有監督行程被停住過時才重設（[`Supervisor::check_resumed`]）。
    started_at: Instant,
    /// 等 `ready` 超過期限被監督行程殺的；稽核記 `error`。
    timed_out: bool,
    /// 送出 `drain`、還沒收到回答的時間點。
    drain: Option<Instant>,
    /// 只讀開啟時被前台 `release` 過、還沒閒置（含在等 `drain` 回答時，回了 `busy` 或逾時）：一回報閒置就送 `drain`；再被 `ensure` 或收到 `turn(begin)` 就清掉。
    released: bool,
    /// 最近一次輪詢到的 RSS（kB），給 `stats` 加總。
    rss_now_kb: u64,
    socket: PathBuf,
    phase: Phase,
    /// 收到幾次 `turn(begin)`，寫進稽核。
    turns: u32,
    /// 監督行程決定收它的理由；沒有就是它自己結束的。
    cause: Option<DeathCause>,
    stderr: Option<StderrTap>,
    /// 輪詢看到的最高 RSS（kB），寫進稽核。
    rss_kb: u64,
    /// 送出 `bind` 之後最後一次聽到它的時間；還沒送 `bind` 是 `None`，不判 `stalled`。
    heard_at: Option<Instant>,
    /// 送出 `bind` 之後，兩則回報之間最長隔了多久，寫進稽核。
    max_silence: Duration,
    /// 吃滿 CPU 時的壓制（[`cpu`]）。
    cpu: cpu::Guard,
    /// 連宿主用的身分（ASCII），隨 `hello` 交給它。
    token: Vec<u8>,
    /// 宿主回報它違反協定：不再放進身分表，到它結束為止。
    quarantined: bool,
    /// spawn 它時發的序號，見 [`HostCommand::Grant`]。
    generation: u32,
    /// 成對時它是哪一對的葉子（[`Composition::serial`]）；這時 `socket` 是組合行程收前台的那個，`phase` 照組合行程的 `ready`／`bound` 走。
    pair: Option<u64>,
    /// 成對時它自己收連線的 socket（組合行程連它），收屍時刪的是這個。
    leaf_socket: Option<PathBuf>,
    /// 組合行程先死、被連帶收掉的：稽核記 `peer`，不回 `down`、不進死因累計。
    peer: bool,
    tmpdir: PathBuf,
}

impl Conversation {
    /// 聽到它的一則回報。
    fn hear(&mut self, now: Instant) {
        if let Some(at) = self.heard_at {
            self.max_silence = self.max_silence.max(now.saturating_duration_since(at));
            self.heard_at = Some(now);
        }
        if self.cpu.holding() {
            say!("對話行程 {} 出聲了，不再壓它", self.proc.pid);
        }
        if self.cpu.heard() {
            cpu::signal(self.proc.pid, cpu::Signal::Cont);
        }
    }

    /// 走拆除梯度。壓制中的先放開：停住的行程讀不到 EOF，SIGTERM 也要等 SIGCONT 才送得到。
    fn begin_stop(&mut self, now: Instant, eof_grace: Duration) {
        self.release(now);
        self.proc.begin_stop(now, eof_grace);
    }

    fn begin_shutdown_stop(&mut self, now: Instant, eof_grace: Duration, term_grace: Duration) {
        if self.phase == Phase::Starting {
            self.release(now);
            self.proc.stop_from_sigterm(now, term_grace);
        } else {
            self.begin_stop(now, eof_grace);
        }
    }

    fn release(&mut self, now: Instant) {
        if self.cpu.release(now) {
            cpu::signal(self.proc.pid, cpu::Signal::Cont);
        }
    }

    /// 可以判要不要壓：已經 `up`、沒在收、沒在等 `drain` 的回答。`bind` 到 `bound` 之間是冷開，不壓。
    fn throttleable(&self) -> bool {
        self.phase == Phase::Up
            && self.proc.stop.is_none()
            && self.drain.is_none()
            && self.heard_at.is_some()
    }

    /// 閒置、已經 `up`、沒在收也沒在等 `drain` 的回答。只講葉子自己；成對時組合行程正在收的不能逐出，
    /// 那一半在 [`Supervisor::can_evict`]，要不要送 `drain` 一律問它，不直接呼叫這個。
    fn evictable(&self) -> bool {
        self.idle_since.is_some()
            && self.phase == Phase::Up
            && self.proc.stop.is_none()
            && self.drain.is_none()
    }

    /// 閒置從什麼時候算：回報閒置的時間點與最後一次被要到的時間點較晚的那個。
    fn idle_from(&self) -> Option<Instant> {
        self.idle_since.map(|at| at.max(self.used_at))
    }

    /// 預熱池裡的（還沒指派 thread、沒在收）。
    fn warm(&self) -> bool {
        self.thread.is_none() && self.proc.stop.is_none()
    }

    /// 還在等 `ready`、沒在收、也不是一對的葉子（那一種由組合行程的 `ready` 管，見 [`Composition::starting_since`]）：從什麼時候起。
    fn starting_since(&self) -> Option<Instant> {
        (self.phase == Phase::Starting && self.pair.is_none() && self.proc.stop.is_none())
            .then_some(self.started_at)
    }

    /// 送出 `bind` 之後、還沒在收，而且已經 `stall` 沒聽到它（壓住時停住的時間不算，見 [`cpu::Guard::silence`]）。
    fn stalled(&self, now: Instant, stall: Duration) -> bool {
        self.proc.stop.is_none()
            && self
                .heard_at
                .is_some_and(|at| self.cpu.silence(now, at) >= stall)
    }
}

struct Host {
    proc: Proc,
    /// 送過 `ready` 了。
    ready: bool,
    started: Instant,
    /// 在 `--host-ready-timeout-ms` 內沒 `ready`，是監督行程殺的。
    timed_out: bool,
    /// 宿主在 `ready` 之前報的 `config-broken`：插件清單壞了的那句原文。
    config_broken: Option<String>,
}

/// `hello` 對不上（前台或宿主）而停機時的結束碼。
const EXIT_PROTOCOL: i32 = 3;
/// 宿主在 `ready` 之前連續失敗到上限而停機時的結束碼。
const EXIT_HOST_FAILED: i32 = 4;
/// 這個監督行程起來之後宿主一次都還沒 `ready` 過、插件清單就壞了（宿主報 `config-broken` 或回 [`crate::supervisor_protocol::HOST_EXIT_CONFIG`]）而停機時的結束碼。
const EXIT_HOST_CONFIG: i32 = 5;
/// 前台起不起來而停機時的結束碼：第一個結束的前台就以 [`FRONT_EXIT_START`] 結束，或起好之前失敗累到上限。
const EXIT_FRONT_START: i32 = 6;
const FRONT_START_FAILURES: u32 = 5;
/// 撤銷寫進宿主控制通道最多等這麼久；收屍會等它，所以要短。
const REVOKE_WRITE_LIMIT: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShutdownStage {
    Conversation,
    Composition,
    Host,
    Front,
}

impl ShutdownStage {
    fn waits_per_pair(self) -> bool {
        self == Self::Composition
    }
}

const SHUTDOWN_LADDER: [ShutdownStage; 3] = [
    ShutdownStage::Conversation,
    ShutdownStage::Host,
    ShutdownStage::Front,
];
const PAIRED_SHUTDOWN_LADDER: [ShutdownStage; 4] = [
    ShutdownStage::Conversation,
    ShutdownStage::Composition,
    ShutdownStage::Host,
    ShutdownStage::Front,
];

/// 一條 thread 最近的連續失敗，見 [`Supervisor::thread_backoff`]。
struct ThreadBackoff {
    /// 連續第幾次。
    failures: u32,
    /// 最近一次失敗的時間。
    at: Instant,
    /// 這個窗的結束：這之前來的 `ensure` 被閘回掉。第一次失敗等於 `at`，沒有窗。
    until: Instant,
    /// 再失敗一次要等多久。
    next_wait: Duration,
    /// 最近一次的死因，閘回 `down` 時用。
    cause: DeathCause,
    /// 這個窗已經寫過那一行稽核。
    noted: bool,
}

struct Supervisor {
    args: args::Args,
    audit: Audit,
    sigfd: libc::c_int,
    front: Option<Proc>,
    front_restart_at: Option<Instant>,
    front_ever_ready: bool,
    front_start_failures: u32,
    /// 有前台以 [`FRONT_EXIT_START`] 以外的方式結束過。
    front_exited_otherwise: bool,
    conversations: Vec<Conversation>,
    /// 有給 `--composition` 才會有。
    compositions: Vec<Composition>,
    next_socket: u64,
    next_tmpdir: u64,
    conversation_abi: i32,
    oom_score_adj_path: std::ffi::CString,
    shared_threads: HashSet<Vec<u8>>,
    shutting_down: bool,
    oom: OomCounter,
    rss_poll_at: Instant,
    pace: Pace,
    /// 同時活著的對話行程最多幾個（含預熱池、起動中與正在收的）；成對時一對算一個（[`Supervisor::live`]）。
    capacity: u32,
    /// 名額滿而排著的 thread 與開啟方式，先排的在前；有行程收完就從前面起。
    pending: Vec<(Vec<u8>, OpenMode)>,
    /// 預熱池的行程沒綁就死了（或起不來）：這時間之前不補。只由 [`Supervisor::warm_failed`] 設。現有四處由 `every_place_that_schedules_a_warm_retry_goes_through_warm_failed` 釘；之後新增的寫法直接寫它就繞過退避，沒有測試會紅。
    warm_retry_at: Option<Instant>,
    /// 下一次預熱失敗要等多久；初值是 [`args::backoff_start`]，每失敗一次加倍到 [`args::WARM_BACKOFF_MAX`]。
    warm_backoff: Duration,
    /// 上一次預熱失敗的時間；[`Supervisor::warm_failed`] 用它判斷「離上一次失敗夠久了」。只由 `warm_failed` 寫。
    warm_failed_at: Option<Instant>,
    /// 每條 thread 最近的連續失敗（[`Supervisor::thread_down`] 在回前台 `down` 之後記；鍵是 thread id）。窗還沒過的 thread 來的 `ensure`，
    /// 在 [`Supervisor::ensure`] 最前面（停機判斷之後）就被回掉，不起行程、不排隊、不拿預熱的、不讓位。**只放 `ensure` 一處靠的是：窗裡的 thread
    /// 沒有新起的行程**（起行程的路是 `ensure` 裡的補葉子、拿預熱、當場起，與排隊之後的 [`Supervisor::serve_pending`]）。排著的 thread 是過了閘才排的，但排了之後它自己的行程死了開出窗，所以 [`Supervisor::thread_down`] 開窗時把它從隊伍拿掉。
    /// 加新的起行程的路要過閘，不然繞過去，沒有測試會紅。另外直接 `tell_front` 送 `down` 的地方不經 [`Supervisor::thread_down`] 就不進表。
    thread_backoff: HashMap<Vec<u8>, ThreadBackoff>,
    /// 下次送 `stats` 的時間。
    stats_at: Option<Instant>,
    /// 各類死因的累計，依死因碼的順序。
    deaths: [u32; DEATH_CAUSES],
    /// 現在這個前台的身分 token。
    front_token: Vec<u8>,
    front_quarantined: bool,
    front_generation: u32,
    /// 最後發出的序號；還沒發過是 0。
    last_generation: u32,
    host: Option<Host>,
    host_restart_at: Option<Instant>,
    /// 下一次重起前要等多久。
    host_backoff: Duration,
    /// `ready` 之前連續失敗了幾次。
    host_failures: u32,
    /// 這個監督行程起來之後，宿主 `ready` 過至少一次。
    host_ever_ready: bool,
    /// 停機中、還在等前台回答 `stop-admission` 的期限。
    admission_until: Option<Instant>,
    /// 停機完成時回的碼。
    exit_code: i32,
    /// 收過幾輪外部停止訊號（一輪讀到的幾個只算一次）。`shutting_down` 不能拿來數：內部觸發的停機也會把它設成 true。
    stop_rounds: u32,
    /// 全機的模型請求並行閘（[`gate`]）；沒給 `--model-requests` 是 `None`。
    gate: Option<gate::Gate>,
    mcp_probes: Vec<composition::McpProbeRequest>,
    next_mcp_probe: u32,
}

/// 執行檔的入口。回 0：停機完成；1：起不來（signalfd、`PR_SET_CHILD_SUBREAPER`、`--run-dir`、`--audit`），
/// 或執行中 poll 失敗（先殺掉它起的行程群組，再收屍、掃宿主的 session，最多等 [`FAILED_POLL_REAP_LIMIT`]）；2：參數錯；3：前台或宿主的 `hello` 對不上，停機完成；4：宿主 `ready` 之前連續失敗到上限，停機完成；
/// 5：宿主一次都還沒 `ready` 過、插件清單就壞了，停機完成。
pub fn run(argv: Vec<OsString>) -> i32 {
    let args = match args::parse(&argv) {
        Ok(args) => args,
        Err(err) => {
            say!("{err}\n用法：{}", args::USAGE);
            return 2;
        }
    };
    if let Some(warning) = args::stall_warning(args.stall) {
        say!("{warning}");
    }
    match start(args) {
        Ok(mut supervisor) => supervisor.run(),
        Err(err) => {
            say!("起不來：{err}");
            1
        }
    }
}

fn start(args: args::Args) -> Result<Supervisor, String> {
    let sigfd = signal_fd()?;
    become_subreaper()?;
    prepare_run_dir(&args.run_dir, args.composition.is_some())?;
    let audit = Audit::open(&args.audit)
        .map_err(|err| format!("稽核紀錄 {}：{err}", args.audit.display()))?;
    let capacity = match args.capacity {
        Some(capacity) => {
            say!("容量 {capacity} 個對話行程（--capacity 給的，不照記憶體算）");
            capacity
        }
        None => {
            let (capacity, limit) = memory::auto_capacity();
            match limit {
                Some(bytes) => say!(
                    "容量 {capacity} 個對話行程（記憶體上限 {} MiB）",
                    bytes >> 20
                ),
                None => say!("讀不到記憶體上限，容量用 {capacity}"),
            }
            capacity
        }
    };
    match &args.model_requests {
        Some(m) => say!(
            "模型請求並行上限：{}（全機，監督行程數；名額滿了排隊，等超過 {} 毫秒以 LOCAL_CAPACITY 失敗、不重試）",
            m.limit,
            m.wait.as_millis()
        ),
        None => say!("模型請求並行上限：不限"),
    }
    let mut supervisor = Supervisor::assemble(args, audit, sigfd, capacity);
    supervisor.announce_conversation_landlock();
    supervisor.announce_conversation_oom_score_adj();
    supervisor.fill_warm();
    supervisor.start_host();
    supervisor.start_front();
    Ok(supervisor)
}

impl Supervisor {
    /// 還沒起任何行程的監督行程。
    fn assemble(args: args::Args, audit: Audit, sigfd: libc::c_int, capacity: u32) -> Supervisor {
        let stats_at = args.stats.map(|every| Instant::now() + every);
        let front_restart = args.front_restart;
        let host_backoff = args
            .host
            .as_ref()
            .map_or(Duration::ZERO, |host| host.backoff);
        let gate = args
            .model_requests
            .as_ref()
            .map(|m| gate::Gate::new(m.limit, m.wait));
        let args_conversation_write = args.conversation_write.clone();
        Supervisor {
            args,
            audit,
            sigfd,
            front: None,
            front_restart_at: None,
            front_ever_ready: false,
            front_start_failures: 0,
            front_exited_otherwise: false,
            conversations: Vec::new(),
            compositions: Vec::new(),
            next_socket: 0,
            next_tmpdir: 0,
            conversation_abi: conversation_abi(&args_conversation_write),
            oom_score_adj_path: process::oom_score_adj_path(),
            shared_threads: HashSet::new(),
            shutting_down: false,
            oom: OomCounter::open(),
            rss_poll_at: Instant::now(),
            pace: Pace::default(),
            capacity,
            pending: Vec::new(),
            warm_retry_at: None,
            warm_backoff: args::backoff_start(front_restart),
            warm_failed_at: None,
            thread_backoff: HashMap::new(),
            stats_at,
            deaths: [0; DEATH_CAUSES],
            front_token: Vec::new(),
            front_quarantined: false,
            front_generation: 0,
            last_generation: 0,
            host_backoff,
            host: None,
            host_restart_at: None,
            host_failures: 0,
            host_ever_ready: false,
            admission_until: None,
            exit_code: 0,
            stop_rounds: 0,
            gate,
            mcp_probes: Vec::new(),
            next_mcp_probe: 0,
        }
    }
}

#[cfg(target_os = "linux")]
fn become_subreaper() -> Result<(), String> {
    // SAFETY：只設這個行程的屬性。
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1) } != 0 {
        return Err(format!(
            "PR_SET_CHILD_SUBREAPER：{}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn become_subreaper() -> Result<(), String> {
    Err("監督行程只在 Linux 上跑（PR_SET_CHILD_SUBREAPER）".to_string())
}

#[cfg(not(target_os = "linux"))]
fn signal_fd() -> Result<libc::c_int, String> {
    Err("監督行程只在 Linux 上跑（signalfd）".to_string())
}

/// 擋下要改由 signalfd 收的訊號，回 signalfd。SIGPIPE 忽略：對方不收了由寫的那一側處理。
#[cfg(target_os = "linux")]
fn signal_fd() -> Result<libc::c_int, String> {
    // SAFETY：只動這個行程的訊號遮罩與處置。
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP, libc::SIGCHLD] {
            libc::sigaddset(&mut set, signal);
        }
        if libc::sigprocmask(libc::SIG_BLOCK, &set, std::ptr::null_mut()) != 0 {
            return Err(format!("sigprocmask：{}", std::io::Error::last_os_error()));
        }
        let fd = libc::signalfd(-1, &set, libc::SFD_CLOEXEC | libc::SFD_NONBLOCK);
        if fd < 0 {
            return Err(format!("signalfd：{}", std::io::Error::last_os_error()));
        }
        Ok(fd)
    }
}

/// `--run-dir` 不在就建（0700）；在就要是目錄（不是連結）、擁有者是自己、權限恰好 0700。主機多人共用時，邊界是這個目錄的權限。
fn prepare_run_dir(dir: &Path, paired: bool) -> Result<(), String> {
    let longest = if paired {
        LONGEST_PAIR_SOCKET_NAME
    } else {
        LONGEST_SOCKET_NAME
    }
    .len()
    .max(LONGEST_TMP_SOCKET_NAME.len());
    if dir.as_os_str().len() + longest >= SUN_PATH {
        return Err(format!(
            "--run-dir 太長，socket 路徑放不進 {SUN_PATH} bytes：{}",
            dir.display()
        ));
    }
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(format!("建不了 --run-dir {}：{err}", dir.display())),
    }
    let meta = std::fs::symlink_metadata(dir)
        .map_err(|err| format!("--run-dir {}：{err}", dir.display()))?;
    // SAFETY：無副作用。
    let uid = unsafe { libc::geteuid() };
    if !meta.file_type().is_dir() || meta.uid() != uid || meta.mode() & 0o777 != 0o700 {
        return Err(format!(
            "--run-dir {} 要是自己擁有、權限 0700 的目錄（現在：{}，擁有者 {}，權限 {:o}）",
            dir.display(),
            if meta.file_type().is_dir() {
                "目錄"
            } else {
                "不是目錄"
            },
            meta.uid(),
            meta.mode() & 0o777
        ));
    }
    sweep_stale_tmpdirs(dir);
    Ok(())
}

fn sweep_stale_tmpdirs(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.as_bytes();
        if name.len() > 1 && name[0] == b't' && name[1..].iter().all(u8::is_ascii_digit) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(target_os = "linux")]
fn conversation_abi(write: &[PathBuf]) -> i32 {
    if write.is_empty() {
        return 0;
    }
    crate::landlock::effective_abi(
        crate::landlock::kernel_abi(),
        crate::landlock::test_abi_cap(),
    )
}

#[cfg(not(target_os = "linux"))]
fn conversation_abi(_write: &[PathBuf]) -> i32 {
    0
}

#[cfg(target_os = "linux")]
fn fill_random(buf: &mut [u8]) -> isize {
    // SAFETY：寫進 buf。
    unsafe { libc::getrandom(buf.as_mut_ptr().cast(), buf.len(), 0) }
}

#[cfg(not(target_os = "linux"))]
fn fill_random(buf: &mut [u8]) -> isize {
    // SAFETY：寫進 buf；getentropy 一次最多 256 byte，這裡只要 16。
    if unsafe { libc::getentropy(buf.as_mut_ptr().cast(), buf.len()) } == 0 {
        buf.len() as isize
    } else {
        -1
    }
}

/// 連宿主用的身分 token：16 個隨機 byte 的十六進位（32 個 ASCII 字元）。
fn new_token() -> std::io::Result<Vec<u8>> {
    let mut raw = [0u8; 16];
    let mut filled = 0;
    while filled < raw.len() {
        let n = fill_random(&mut raw[filled..]);
        if n < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return Err(err);
        }
        filled += n as usize;
    }
    Ok(raw
        .iter()
        .flat_map(|b| format!("{b:02x}").into_bytes())
        .collect())
}

/// 第一框不是對的 `hello` 時，寫進訊息的那一段。
fn hello_mismatch(request: &FrontRequest) -> String {
    match request {
        FrontRequest::Hello { version } => format!("版本 {version}"),
        _ => "別的訊息".to_string(),
    }
}

/// poll 的一格是誰的、讀還是寫。
#[derive(Clone, Copy)]
enum Slot {
    Signal,
    Front { write: bool },
    Host { write: bool },
    Conversation { pid: libc::pid_t, write: bool },
    ConversationStderr { pid: libc::pid_t },
    Composition { pid: libc::pid_t, write: bool },
}

/// 量監督行程自己有沒有停住過：相鄰兩次取時間之間隔了多久，扣掉這一段准許花的時間。
///
/// 一輪取兩次：迴圈開頭（判 `stalled` 用的就是這一次的時間）與 poll 回來。開頭到 poll 回來准許花 poll 的 timeout，poll 回來到下一輪開頭
/// 不准許花時間，所以扣掉准許的時間之後，停頓落在一輪的哪裡都算得到；判 `stalled` 的時間與量停頓的時間是同一次取的，中間沒有量不到的空檔。
#[derive(Default)]
struct Pace {
    last: Option<Instant>,
}

impl Pace {
    /// 取到 `now`；從上一次到這一次准許花 `allowed`（`None` 是 poll 沒有期限，等多久都不算晚）。回比准許的晚了多久；第一次回 0。
    fn lap(&mut self, now: Instant, allowed: Option<Duration>) -> Duration {
        let late = match (self.last, allowed) {
            (Some(last), Some(allowed)) => {
                now.saturating_duration_since(last).saturating_sub(allowed)
            }
            _ => Duration::ZERO,
        };
        self.last = Some(now);
        late
    }
}

/// 只給整合測試（`test-hooks`）：環境變數 `name` 指的檔案存在時刪掉它，對自己送 SIGSTOP。測試用它讓監督行程停在迴圈裡指定的位置，
/// 不靠運氣。出貨的建置不讀這個環境變數。
#[cfg(feature = "test-hooks")]
fn test_stop(name: &str) {
    let Some(path) = std::env::var_os(name) else {
        return;
    };
    if std::fs::remove_file(path).is_ok() {
        // SAFETY：只對自己送訊號。
        unsafe { libc::raise(libc::SIGSTOP) };
    }
}

#[cfg(not(feature = "test-hooks"))]
fn test_stop(_name: &str) {}

/// 只給整合測試（`test-hooks`）：`NEXUS_SUPERVISOR_TEST_FAIL_POLL` 指的檔案存在時刪掉它，回一個超過任何 `RLIMIT_NOFILE` 的 `nfds`，
/// 這一次 `poll` 由核心回 `EINVAL`。
#[cfg(feature = "test-hooks")]
fn test_poll_nfds(nfds: libc::nfds_t) -> libc::nfds_t {
    match std::env::var_os("NEXUS_SUPERVISOR_TEST_FAIL_POLL") {
        Some(path) if std::fs::remove_file(&path).is_ok() => libc::nfds_t::MAX,
        _ => nfds,
    }
}

#[cfg(not(feature = "test-hooks"))]
fn test_poll_nfds(nfds: libc::nfds_t) -> libc::nfds_t {
    nfds
}

impl Supervisor {
    fn run(&mut self) -> i32 {
        loop {
            #[cfg(debug_assertions)]
            self.check_pairs();
            let now = Instant::now();
            let late = self.pace.lap(now, Some(Duration::ZERO));
            self.check_resumed(now, late);
            self.on_timers(now);
            if self.shutting_down {
                if let Some(code) = self.advance_shutdown(now) {
                    return code;
                }
            }

            let mut fds = vec![pollfd(self.sigfd, libc::POLLIN)];
            let mut slots = vec![Slot::Signal];
            let mut watch = |chan: &Chan, read_slot: Slot, write_slot: Slot| {
                let (read, write) = chan.poll_fds();
                if let Some(fd) = read {
                    fds.push(pollfd(fd, libc::POLLIN));
                    slots.push(read_slot);
                }
                if let Some(fd) = write {
                    fds.push(pollfd(fd, libc::POLLOUT));
                    slots.push(write_slot);
                }
            };
            if let Some(front) = &self.front {
                watch(
                    &front.chan,
                    Slot::Front { write: false },
                    Slot::Front { write: true },
                );
            }
            if let Some(host) = &self.host {
                watch(
                    &host.proc.chan,
                    Slot::Host { write: false },
                    Slot::Host { write: true },
                );
            }
            for conversation in &self.conversations {
                watch(
                    &conversation.proc.chan,
                    Slot::Conversation {
                        pid: conversation.proc.pid,
                        write: false,
                    },
                    Slot::Conversation {
                        pid: conversation.proc.pid,
                        write: true,
                    },
                );
            }
            for composition in &self.compositions {
                watch(
                    &composition.proc.chan,
                    Slot::Composition {
                        pid: composition.proc.pid,
                        write: false,
                    },
                    Slot::Composition {
                        pid: composition.proc.pid,
                        write: true,
                    },
                );
            }
            for conversation in &self.conversations {
                if let Some(fd) = conversation.stderr.as_ref().and_then(StderrTap::poll_fd) {
                    fds.push(pollfd(fd, libc::POLLIN));
                    slots.push(Slot::ConversationStderr {
                        pid: conversation.proc.pid,
                    });
                }
            }

            test_stop("NEXUS_SUPERVISOR_TEST_STOP_BEFORE_POLL");
            let timeout = self.next_deadline().map_or(-1, |at| {
                let left = at.saturating_duration_since(Instant::now());
                // 進位到毫秒，免得差不到 1 ms 時 poll 立刻回來、空轉到期限。
                let millis = left.as_millis() + u128::from(left.subsec_nanos() % 1_000_000 != 0);
                millis.min(i32::MAX as u128) as i32
            });
            let allowed = u64::try_from(timeout).ok().map(Duration::from_millis);
            let nfds = test_poll_nfds(fds.len() as libc::nfds_t);
            // SAFETY：fds 在這次呼叫期間有效；`nfds` 超過 `fds` 長度只出現在測試建置，那時核心先比上限就回錯、不讀 `fds`。
            let n = unsafe { libc::poll(fds.as_mut_ptr(), nfds, timeout) };
            let woke = Instant::now();
            let late = self.pace.lap(woke, allowed);
            self.check_resumed(woke, late);
            if n < 0 {
                if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                say!(
                    "poll 失敗：{}；殺掉所有群組、收屍後結束",
                    std::io::Error::last_os_error()
                );
                self.kill_everything();
                self.reap_before_giving_up(FAILED_POLL_REAP_LIMIT);
                return 1;
            }
            let mut signals = false;
            for (pollfd, slot) in fds.iter().zip(slots) {
                if pollfd.revents == 0 {
                    continue;
                }
                match slot {
                    Slot::Signal => signals = true,
                    Slot::Front { write: true } => {
                        if let Some(front) = self.front.as_mut() {
                            front.chan.flush();
                        }
                    }
                    Slot::Front { write: false } => self.on_front_readable(),
                    Slot::Host { write: true } => {
                        if let Some(host) = self.host.as_mut() {
                            host.proc.chan.flush();
                        }
                    }
                    Slot::Host { write: false } => self.on_host_readable(),
                    Slot::ConversationStderr { pid } => {
                        let conversation =
                            self.conversations.iter_mut().find(|c| c.proc.pid == pid);
                        if let Some(tap) = conversation.and_then(|c| c.stderr.as_mut()) {
                            tap.pump(process::READ_BUDGET);
                        }
                    }
                    Slot::Conversation { pid, write } => {
                        let Some(index) = self.conversations.iter().position(|c| c.proc.pid == pid)
                        else {
                            continue;
                        };
                        if write {
                            self.conversations[index].proc.chan.flush();
                        } else {
                            self.on_conversation_readable(index);
                        }
                    }
                    Slot::Composition { pid, write } => {
                        let Some(index) = self.compositions.iter().position(|p| p.proc.pid == pid)
                        else {
                            continue;
                        };
                        if write {
                            self.compositions[index].proc.chan.flush();
                        } else {
                            self.on_composition_readable(index);
                        }
                    }
                }
            }
            if signals {
                self.on_signals();
            }
            test_stop("NEXUS_SUPERVISOR_TEST_STOP_AFTER_EVENTS");
        }
    }

    /// `poll` 壞了之後的收尾：它起的行程群組已經全部 SIGKILL（[`Self::kill_everything`]），照 [`Self::reap`] 收掉、掃宿主的 session、記稽核。
    /// 不靠 `poll`，隔 [`FAILED_POLL_REAP_RETRY`] 收一次；過了 `limit` 還有收不到的就放棄，那一個的稽核與掃描也就沒有。
    fn reap_before_giving_up(&mut self, limit: Duration) {
        // 收屍途中不補行程，也不重起宿主與前台。
        self.shutting_down = true;
        let deadline = Instant::now() + limit;
        loop {
            self.reap();
            if self.host.is_none()
                && self.front.is_none()
                && self.conversations.is_empty()
                && self.compositions.is_empty()
            {
                return;
            }
            if Instant::now() >= deadline {
                say!("{} ms 內收不完子行程，不等了", limit.as_millis());
                return;
            }
            std::thread::sleep(FAILED_POLL_REAP_RETRY);
        }
    }

    fn on_timers(&mut self, now: Instant) {
        let term_grace = self.args.term_grace;
        for conversation in &mut self.conversations {
            conversation.proc.advance_stop(now, term_grace);
        }
        for composition in &mut self.compositions {
            composition.proc.advance_stop(now, term_grace);
        }
        if let Some(front) = self.front.as_mut() {
            front.advance_stop(now, term_grace);
        }
        if let Some(host) = self.host.as_mut() {
            host.proc.advance_stop(now, term_grace);
            if self.host_ready_deadline().is_some_and(|at| at <= now) {
                say!(
                    "宿主起了 {} ms 還沒 ready，殺掉",
                    self.args
                        .host
                        .as_ref()
                        .map_or(0, |h| h.ready_timeout.as_millis())
                );
                if let Some(host) = self.host.as_mut() {
                    host.timed_out = true;
                    host.proc.kill_now();
                }
            }
        }
        if self.host_restart_at.is_some_and(|at| at <= now) && !self.shutting_down {
            self.host_restart_at = None;
            self.start_host();
        }
        if self.rss_poll_at <= now {
            self.rss_poll_at = now + self.args.rss_poll;
            self.poll_rss();
        }
        if let Some(stall) = self.args.stall {
            self.check_stalls(now, stall);
        }
        if let Some(config) = self.args.throttle {
            self.throttle(now, config);
        }
        if self.front_restart_at.is_some_and(|at| at <= now) && !self.shutting_down {
            self.front_restart_at = None;
            self.start_front();
        }
        self.check_drains(now);
        self.check_idle(now);
        self.check_leafless(now);
        self.check_starts(now);
        self.expire_model_requests(now);
        if self.warm_retry_at.is_some_and(|at| at <= now) {
            self.warm_retry_at = None;
            self.fill_warm();
        }
        if let (Some(at), Some(every)) = (self.stats_at, self.args.stats) {
            if at <= now {
                self.stats_at = Some(now + every);
                self.send_stats();
            }
        }
    }

    /// 有對話行程在判 `stalled` 時，poll 最多等 `--stall-ms` 的四分之一，停在 poll 裡的停頓才不會被 [`Pace`] 准許的時間蓋掉。
    fn next_deadline(&self) -> Option<Instant> {
        let restart = self.front_restart_at.filter(|_| !self.shutting_down);
        self.conversations
            .iter()
            .filter_map(|c| c.proc.deadline())
            .chain(self.compositions.iter().filter_map(|p| p.proc.deadline()))
            .chain(self.front.as_ref().and_then(Proc::deadline))
            .chain(restart)
            .chain(
                (!self.conversations.is_empty() || !self.compositions.is_empty())
                    .then_some(self.rss_poll_at),
            )
            .chain(self.args.stall.into_iter().flat_map(|stall| {
                self.compositions
                    .iter()
                    .filter(|p| p.proc.stop.is_none())
                    .filter_map(move |p| Some(p.heard_at? + stall))
            }))
            .chain(self.args.idle.into_iter().flat_map(|idle| {
                self.compositions
                    .iter()
                    .filter(|p| p.proc.stop.is_none())
                    .filter_map(move |p| Some(p.leafless_since()? + idle))
            }))
            .chain(
                self.args
                    .start_timeout
                    .filter(|_| !self.shutting_down)
                    .into_iter()
                    .flat_map(|limit| {
                        self.compositions
                            .iter()
                            .filter_map(move |p| Some(p.starting_since()? + limit))
                            .chain(
                                self.conversations
                                    .iter()
                                    .filter_map(move |c| Some(c.starting_since()? + limit)),
                            )
                    }),
            )
            .chain(self.args.stall.into_iter().flat_map(|stall| {
                self.conversations
                    .iter()
                    .filter(|c| c.proc.stop.is_none())
                    .filter_map(move |c| c.cpu.stall_at(c.heard_at?, stall))
            }))
            .chain(
                self.conversations
                    .iter()
                    .filter(|c| c.throttleable())
                    .filter_map(|c| c.cpu.deadline()),
            )
            .chain(
                self.args
                    .stall
                    .filter(|_| {
                        self.conversations.iter().any(|c| c.heard_at.is_some())
                            || self.compositions.iter().any(|p| p.heard_at.is_some())
                    })
                    .map(|stall| Instant::now() + stall / 4),
            )
            .chain(
                self.conversations
                    .iter()
                    .filter_map(|c| c.drain.map(|at| at + self.args.drain_timeout)),
            )
            .chain(
                self.conversations
                    .iter()
                    .filter_map(|c| self.idle_deadline(c)),
            )
            .chain(self.warm_retry_at.filter(|_| !self.shutting_down))
            .chain(self.stats_at)
            .chain(self.host.as_ref().and_then(|host| host.proc.deadline()))
            .chain(self.host_ready_deadline())
            .chain(self.host_restart_at.filter(|_| !self.shutting_down))
            .chain(self.admission_until)
            .chain(self.gate.as_ref().and_then(gate::Gate::deadline))
            .min()
    }

    /// 宿主還沒 `ready`、還沒在停：到這個時間點就當它起不來。
    fn host_ready_deadline(&self) -> Option<Instant> {
        let host = self
            .host
            .as_ref()
            .filter(|host| !host.ready && host.proc.stop.is_none())?;
        Some(host.started + self.args.host.as_ref()?.ready_timeout)
    }

    /// 監督行程相鄰兩次取時間之間比准許的晚了 `late`（[`Pace`]）：超過 `--stall-ms` 的一半，判定自己被停住過（通常是整棵樹一起被凍住：docker pause、
    /// cgroup freezer、VM 暫停或快照）。這時對話行程也一起停了，遲到的心跳還沒送出來，照樣判就會把每一條都殺掉；所以所有的沉默從 `now` 重新起算。
    ///
    /// 門檻取一半：一輪的處理時間加排程延遲在預設的 `--stall-ms` 下遠低於它（`--stall-ms` 不到約 1 s 時，收屍等宿主收撤銷這類有上限的
    /// 同步等待可能跨過門檻）。凍住前對話行程照常送心跳時，會造成誤判的停住，它所在那一段量到的 `late` 至少是 `stall` 的四分之三減一個心跳間隔：
    /// 每一段准許的時間最多是 poll 的 timeout，[`Self::next_deadline`] 讓它不超過 `stall` 的四分之一。所以心跳間隔不到 `stall` 的四分之一時一定認得出來。
    ///
    /// 每個等 `ready` 的（一對、不成對的對話行程、預熱池裡的）等的時間（`--start-timeout-ms`）也從 `now` 重新起算，門檻是它自己的一半，跟 `--stall-ms` 開不開無關：凍住的那段葉子也沒辦法登記。
    /// 這裡沒有 `stall` 四分之一那樣的上限：有一對時 poll 最晚每 `--rss-poll-ms` 醒一次，停在 poll 裡的停頓要扣掉那一段才算 `late`。
    fn check_resumed(&mut self, now: Instant, late: Duration) {
        let waiting = self
            .compositions
            .iter()
            .any(|p| p.starting_since().is_some())
            || self
                .conversations
                .iter()
                .any(|c| c.starting_since().is_some());
        if waiting
            && self
                .args
                .start_timeout
                .is_some_and(|limit| late >= limit / 2)
        {
            say!(
                "監督行程比准許的晚了 {} ms，判定自己被停住過；每一個等 ready 的行程的時間從現在重新起算",
                late.as_millis()
            );
            for composition in &mut self.compositions {
                composition.restart_start(now);
            }
            for conversation in &mut self.conversations {
                if conversation.starting_since().is_some() {
                    conversation.started_at = now;
                }
            }
        }
        let Some(stall) = self.args.stall else { return };
        if late < stall / 2 {
            return;
        }
        say!(
            "監督行程比准許的晚了 {} ms，判定自己被停住過；所有對話行程的沉默從現在重新起算",
            late.as_millis()
        );
        for conversation in &mut self.conversations {
            if conversation.heard_at.is_some() {
                conversation.heard_at = Some(now);
                conversation.cpu.restart(now);
            }
        }
        for composition in &mut self.compositions {
            if composition.heard_at.is_some() {
                composition.heard_at = Some(now);
            }
        }
    }

    /// 送出 `bind` 之後 `stall` 沒聽到回報的，當場殺掉整個群組，死因 `stalled`。不走拆除梯度：事件迴圈卡住的行程讀不到 EOF，
    /// 也跑不了自己的 SIGTERM handler，梯度的兩段寬限只會讓它多佔那麼久的 CPU。監督行程自己停住過（fd 2 阻塞、被 SIGSTOP）時，
    /// 回報可能還在管線裡沒讀，所以判之前先讀一次它的控制通道。
    fn check_stalls(&mut self, now: Instant, stall: Duration) {
        for index in 0..self.conversations.len() {
            if !self.conversations[index].stalled(now, stall) {
                continue;
            }
            self.on_conversation_readable(index);
            let conversation = &mut self.conversations[index];
            if conversation.stalled(now, stall) {
                say!(
                    "對話行程 {} 已經 {} ms 沒有回報（壓住時停住的時間不算），殺掉",
                    conversation.proc.pid,
                    stall.as_millis()
                );
                conversation.cause.get_or_insert(DeathCause::Stalled);
                conversation.proc.kill_now();
            }
        }
        // 一對裡兩個行程各看各的：葉子停住只殺葉子（上面），組合行程停住殺組合行程，葉子等它收完屍才連帶收。
        for index in 0..self.compositions.len() {
            if !self.compositions[index].stalled(now, stall) {
                continue;
            }
            self.on_composition_readable(index);
            let composition = &mut self.compositions[index];
            if composition.stalled(now, stall) {
                say!(
                    "組合行程 {} 已經 {} ms 沒有回報，殺掉",
                    composition.proc.pid,
                    stall.as_millis()
                );
                composition.cause.get_or_insert(DeathCause::Stalled);
                composition.proc.kill_now();
            }
        }
    }

    /// 壓住吃滿 CPU 的對話行程（[`cpu`]）：可以壓的照 [`cpu::Guard::tick`] 開始或切換。開始收、送 `drain` 的當場就放開了，見 [`Conversation::release`]。
    fn throttle(&mut self, now: Instant, config: cpu::Config) {
        for conversation in &mut self.conversations {
            let Some(heard_at) = conversation
                .heard_at
                .filter(|_| conversation.throttleable())
            else {
                continue;
            };
            let holding = conversation.cpu.holding();
            if let Some(signal) = conversation.cpu.tick(now, heard_at, config) {
                if !holding {
                    say!(
                        "對話行程 {} 沉默 {} ms 而且一直要 CPU，開始壓住它",
                        conversation.proc.pid,
                        config.after.as_millis()
                    );
                }
                cpu::signal(conversation.proc.pid, signal);
            }
        }
    }

    /// 讀每個對話行程 leader 的 RSS，記最高值；超過 `--rss-limit-mb` 而還沒送過 SIGKILL 的，當場殺掉整個群組。死因記 `memory`，
    /// 已經在收的（例如停機）照原本的理由。
    ///
    /// 只量 leader：只讀它自己的 `VmRSS`，不含子孫行程（TODO(#2494)）。常駐的 spawner 與 `--guard` 包的 MCP 伺服器不 `setsid`，跟著群組一起被殺；spawner 起的工具與 `--exec` 包的 MCP 伺服器各自 `setsid`，群組 SIGKILL 打不到，靠 `PR_SET_PDEATHSIG` 跟著父行程（spawner／對話行程）死。
    fn poll_rss(&mut self) {
        let now = Instant::now();
        for conversation in &mut self.conversations {
            if self.args.throttle.is_some() && conversation.throttleable() {
                if let Some(ns) = cpu::demand_ns(conversation.proc.pid) {
                    conversation.cpu.sample(now, ns);
                }
            }
            let Some(kb) = memory::vm_rss_kb(conversation.proc.pid) else {
                continue;
            };
            conversation.rss_now_kb = kb;
            conversation.rss_kb = conversation.rss_kb.max(kb);
            let over = self.args.rss_limit_kb.is_some_and(|limit| kb > limit);
            if over && !matches!(conversation.proc.stop, Some((Step::Kill, _))) {
                say!(
                    "對話行程 {} 的 RSS {kb} kB 超過上限，殺掉",
                    conversation.proc.pid
                );
                conversation.cause.get_or_insert(DeathCause::Memory);
                conversation.proc.kill_now();
            }
        }
        // 組合行程只記不殺：`--rss-limit-mb` 只管葉子。
        for composition in &mut self.compositions {
            if let Some(kb) = memory::vm_rss_kb(composition.proc.pid) {
                composition.rss_now_kb = kb;
                composition.rss_kb = composition.rss_kb.max(kb);
            }
        }
    }

    fn start_front(&mut self) {
        match new_token().and_then(|token| {
            Ok((
                process::spawn(&self.args.front, &self.args.front_args, false)?,
                token,
            ))
        }) {
            Ok(((pid, chan, _), token)) => {
                // 先登記、再交 token：宿主 ready 而且沒在停，那一筆先排進宿主的通道；還沒的，等它 ready 時整張送。連線比那一筆先到，見 `on_unregistered`。
                self.front = Some(Proc::new(pid, chan));
                self.front_token = token.clone();
                self.front_quarantined = false;
                self.front_generation = self.next_generation();
                self.regrant(pid);
                let Some(mut front) = self.front.take() else {
                    return;
                };
                front.chan.send(&encode_front_event(&FrontEvent::Hello {
                    version: PROTOCOL_VERSION,
                    token,
                }));
                for conversation in self.conversations.iter().filter(|c| {
                    c.phase == Phase::Up && c.proc.stop.is_none() && !self.composition_stopping(c)
                }) {
                    let Some(thread) = &conversation.thread else {
                        continue;
                    };
                    front.chan.send(&encode_front_event(&FrontEvent::Up {
                        thread_id: thread.clone(),
                        socket: conversation.socket.as_os_str().as_bytes().to_vec(),
                    }));
                }
                self.front = Some(front);
                if self.args.stats.is_some() {
                    self.send_stats();
                }
            }
            Err(err) => {
                say!("前台起不來：{err}");
                let error = err.to_string();
                self.audit.record(&Record::Front {
                    pid: 0,
                    exit: Exit::NOT_STARTED,
                    error: Some(&error),
                });
                if !self.count_front_start_failure() {
                    self.front_restart_at = Some(Instant::now() + self.args.front_restart);
                }
            }
        }
    }

    fn count_front_start_failure(&mut self) -> bool {
        if self.front_ever_ready || self.shutting_down {
            return false;
        }
        self.front_start_failures += 1;
        if self.front_start_failures < FRONT_START_FAILURES {
            return false;
        }
        say!(
            "前台起好之前連續失敗 {} 次，整台停機",
            self.front_start_failures
        );
        self.begin_shutdown(EXIT_FRONT_START);
        true
    }

    fn tell_front(&mut self, event: &FrontEvent) {
        if let Some(front) = self.front.as_mut().filter(|front| front.stop.is_none()) {
            front.chan.send(&encode_front_event(event));
        }
    }

    fn on_front_readable(&mut self) {
        let Some(front) = self.front.as_mut() else {
            return;
        };
        let frames = front.chan.receive();
        let frames = match frames {
            Ok(frames) => frames,
            Err(err) => {
                say!("前台送來解不開的框（{}），殺掉前台", err.0);
                front.kill_now();
                return;
            }
        };
        for payload in frames {
            let request = decode_front_request(&payload);
            if let Some(front) = self.front.as_mut().filter(|front| !front.hello) {
                match &request {
                    Ok(FrontRequest::Hello {
                        version: PROTOCOL_VERSION,
                    }) => {
                        front.hello = true;
                        continue;
                    }
                    Ok(other) => {
                        say!(
                            "前台的第一框不是版本 {PROTOCOL_VERSION} 的 hello（{}），整台停機",
                            hello_mismatch(other)
                        );
                        front.kill_now();
                        self.begin_shutdown(EXIT_PROTOCOL);
                        return;
                    }
                    Err(_) => {}
                }
            }
            match request {
                Ok(FrontRequest::Ensure {
                    thread_id,
                    open,
                    shared_root,
                }) => {
                    if shared_root {
                        self.note_shared(&thread_id);
                    }
                    self.ensure(thread_id, open);
                }
                Ok(FrontRequest::Release { thread_id }) => self.release(&thread_id),
                Ok(FrontRequest::Approve {
                    request,
                    thread_id,
                    interrupt_id,
                }) => self.approve(request, &thread_id, interrupt_id),
                Ok(FrontRequest::McpProbe { request, name }) => self.mcp_probe(request, name),
                Ok(FrontRequest::Ready) => self.front_ever_ready = true,
                Ok(FrontRequest::AdmissionStopped) => self.admission_until = None,
                Ok(FrontRequest::Hello { .. }) => {}
                Err(err) => {
                    say!("前台送來解不開的訊息（{}），殺掉前台", err.0);
                    if let Some(front) = self.front.as_mut() {
                        front.kill_now();
                    }
                    return;
                }
            }
        }
    }

    fn note_shared(&mut self, thread: &[u8]) {
        if self.args.shared_write.is_some() && self.conversation_abi >= 1 {
            self.shared_threads.insert(thread.to_vec());
        }
    }

    fn ensure(&mut self, thread: Vec<u8>, open: OpenMode) {
        if self.shutting_down {
            self.tell_front(&FrontEvent::Down {
                thread_id: thread,
                cause: DeathCause::Shutdown,
            });
            return;
        }
        let now = Instant::now();
        if let Some(entry) = self
            .thread_backoff
            .get_mut(&thread)
            .filter(|entry| now < entry.until)
        {
            // 這條連續失敗、窗還沒過：回上一次的死因，不起行程、不排隊、不拿預熱的、不讓位。每個窗只寫一行稽核。
            let (cause, failures, wait) = (entry.cause, entry.failures, entry.until - entry.at);
            let first = !std::mem::replace(&mut entry.noted, true);
            if first {
                self.audit.record(&Record::Backoff {
                    thread: &thread,
                    cause,
                    failures,
                    wait_ms: wait.as_millis().min(u128::from(u64::MAX)) as u64,
                });
                say!(
                    "thread {} 連續失敗 {failures} 次，{} ms 內不再起",
                    String::from_utf8_lossy(&thread),
                    wait.as_millis()
                );
            }
            self.tell_front(&FrontEvent::Down {
                thread_id: thread,
                cause,
            });
            return;
        }
        if let Some(index) = self
            .conversations
            .iter()
            .position(|c| c.thread.as_ref() == Some(&thread))
        {
            let composition_stopping = self.composition_stopping(&self.conversations[index]);
            let conversation = &mut self.conversations[index];
            conversation.used_at = now;
            conversation.released = false;
            if open == OpenMode::Run {
                conversation.read_only = false;
            }
            if conversation.drain.is_some() {
                // 等它回答：回 `busy` 或逾時就回 `up`（成對而組合行程在收的不回，等這一對的 `down`）；回 `drained` 就收掉，這條跟其他排著的一起重算名額，收完照順序起。
                self.queue(thread, open);
            } else if conversation.phase == Phase::Up
                && conversation.proc.stop.is_none()
                && !composition_stopping
            {
                let socket = conversation.socket.as_os_str().as_bytes().to_vec();
                self.tell_front(&FrontEvent::Up {
                    thread_id: thread,
                    socket,
                });
            } else if conversation.peer
                || (conversation.proc.stop.is_some()
                    && conversation.cause == Some(DeathCause::Evicted))
            {
                // 逐出、正在收：前台收到 `down(evicted)` 不算回答，所以排進隊伍（已經在排的只升開啟方式），跟其他排著的一起重算名額。
                // 別的死因不理：收完回的 `down` 就是回答。前台（`harness/apps/harness/src/supervisor-client.ts` 的 `#apply`）收到 `down` 會重送 `ensure`，
                // 理由寫在那邊；這裡哪些死因排隊一改，那邊要跟著看。被組合行程連帶收掉的（`peer`）`down` 已經送過，不分死因都排隊，它收屍時不再送。
                self.queue(thread, open);
                self.make_room();
            }
            return;
        }
        if let Some(index) = self
            .compositions
            .iter()
            .position(|p| p.thread.as_ref() == Some(&thread))
        {
            // 這一對沒有葉子：還沒起（組合行程還沒 `hello`）、死了留著、或正在收。
            let composition = &mut self.compositions[index];
            if composition.proc.stop.is_none() {
                if open == OpenMode::Run {
                    composition.read_only = false;
                }
                if composition.leafless_since().is_some() {
                    self.refill(index, open);
                }
            } else if composition.told || composition.peer {
                // `down` 已經送過，它收完才有名額：照逐出中的那樣排隊。還沒送過的不理，收完回的 `down` 就是回答。前台（`supervisor-client.ts` 的 `#apply`）也靠這句重送一次 `ensure`。
                self.queue(thread, open);
                self.make_room();
            }
            return;
        }
        if self.upgrade_pending(&thread, open) {
            return;
        }
        if self.take_warm(&thread, open) {
            self.fill_warm();
            return;
        }
        if self.live() < self.capacity as usize {
            self.start_conversation(Some(thread), open);
            return;
        }
        self.queue(thread, open);
        self.make_room();
    }

    /// 排進等名額的隊伍；已經在排的不重排，見 [`Self::upgrade_pending`]。
    fn queue(&mut self, thread: Vec<u8>, open: OpenMode) {
        if !self.upgrade_pending(&thread, open) {
            self.pending.push((thread, open));
        }
    }

    /// 這條 thread 在排的話，要的是 `run` 就把排著的升成 `run`；回它在不在排。
    fn upgrade_pending(&mut self, thread: &[u8], open: OpenMode) -> bool {
        let Some(waiting) = self.pending.iter_mut().find(|(t, _)| t == thread) else {
            return false;
        };
        if open == OpenMode::Run {
            waiting.1 = OpenMode::Run;
        }
        true
    }

    /// 把預熱池裡的一個指派給 `thread`，先挑已經 `ready` 的。還沒 `ready` 的等它 `ready` 再送 `bind`。
    fn take_warm(&mut self, thread: &[u8], open: OpenMode) -> bool {
        // 預熱的起的時候沒有給 `--shared-write`，起了就加不上。
        if self.shared_threads.contains(thread) {
            return false;
        }
        if self.args.composition.is_some() {
            return self.take_warm_pair(thread, open);
        }
        let Some(index) = self
            .conversations
            .iter()
            .position(|c| c.warm() && c.phase == Phase::Warm)
            .or_else(|| self.conversations.iter().position(Conversation::warm))
        else {
            return false;
        };
        let conversation = &mut self.conversations[index];
        conversation.thread = Some(thread.to_vec());
        conversation.read_only = open == OpenMode::ReadOnly;
        conversation.used_at = Instant::now();
        if conversation.phase == Phase::Warm {
            Self::bind(conversation);
        }
        let pid = conversation.proc.pid;
        self.regrant(pid);
        true
    }

    fn bind(conversation: &mut Conversation) {
        let Some(thread) = &conversation.thread else {
            return;
        };
        conversation.phase = Phase::Binding;
        conversation.heard_at = Some(Instant::now());
        let bind = ConversationCommand::Bind {
            thread_id: thread.clone(),
        };
        conversation
            .proc
            .chan
            .send(&encode_conversation_command(&bind));
    }

    /// 這條 thread 排著，是在等它自己那個行程回答 `drain`：回 `busy` 就用原來的，回 `drained` 就用它讓出的名額，兩者互抵。
    fn waiting_own_drain(&self, thread: &[u8]) -> bool {
        self.conversations.iter().any(|c| {
            c.thread.as_deref() == Some(thread) && c.drain.is_some() && c.proc.stop.is_none()
        })
    }

    /// 在等自己 `drain` 回答的那條與它自己的行程互抵，兩邊都不算，也不回 `capacity`。
    fn make_room(&mut self) {
        let needed = self
            .pending
            .iter()
            .filter(|(t, _)| !self.waiting_own_drain(t))
            .count();
        let mut freeing = self.freeing();
        while freeing < needed {
            // 成對時先收沒有葉子的：它佔著名額，卻沒有對話在用。
            let leafless = self
                .compositions
                .iter_mut()
                .filter(|p| p.proc.stop.is_none())
                .filter(|p| p.leafless_since().is_some())
                .min_by_key(|p| p.leafless_since());
            if let Some(composition) = leafless {
                say!("名額滿，先收沒有葉子的組合行程 {}", composition.proc.pid);
                composition.collect(Instant::now(), self.args.eof_grace);
                freeing += 1;
                continue;
            }
            if self.collect_warm() {
                freeing += 1;
                continue;
            }
            let victim = self
                .conversations
                .iter()
                .enumerate()
                .filter(|(_, c)| self.can_evict(c))
                .min_by_key(|(_, c)| (!c.read_only, c.idle_from()))
                .map(|(index, _)| index);
            let Some(index) = victim else { break };
            Self::drain(&mut self.conversations[index]);
            freeing += 1;
        }
        while freeing < needed {
            let Some(at) = self
                .pending
                .iter()
                .rposition(|(t, _)| !self.waiting_own_drain(t))
            else {
                break;
            };
            let (thread, _) = self.pending.remove(at);
            freeing += 1;
            let (current, limit) = (self.live() as u32, self.capacity);
            say!("名額滿（{current}／{limit}），沒有可逐出的對話行程");
            self.tell_front(&FrontEvent::Capacity {
                thread_id: thread,
                current,
                limit,
            });
        }
    }

    fn collect_warm(&mut self) -> bool {
        let (now, grace) = (Instant::now(), self.args.eof_grace);
        if self.args.composition.is_some() {
            let Some(index) = self
                .compositions
                .iter()
                .position(|p| self.free_warm_pair(p))
            else {
                return false;
            };
            let composition = &mut self.compositions[index];
            say!("名額滿，收掉預熱的組合行程 {}", composition.proc.pid);
            composition.collect(now, grace);
            // 葉子可能比組合行程先結束：先記成連帶收的，不然那一次會記成預熱失敗。
            let serial = Some(composition.serial);
            for leaf in self.conversations.iter_mut().filter(|c| c.pair == serial) {
                leaf.peer = true;
            }
            return true;
        }
        let Some(conversation) = self.conversations.iter_mut().find(|c| c.warm()) else {
            return false;
        };
        say!("名額滿，收掉預熱的對話行程 {}", conversation.proc.pid);
        conversation.cause = Some(DeathCause::Evicted);
        conversation.begin_stop(now, grace);
        true
    }

    fn drain(conversation: &mut Conversation) {
        let now = Instant::now();
        conversation.release(now);
        conversation.drain = Some(now);
        conversation
            .proc
            .chan
            .send(&encode_conversation_command(&ConversationCommand::Drain));
    }

    /// 有名額就照排隊順序起排著的；這條 thread 還有行程（在等它回答 `drain`、或正在收）的留著，等那個行程的結果。排的都起完了再補預熱池。
    fn serve_pending(&mut self) {
        // 排著的那條還留著沒有葉子的組合行程：補葉子就好，不用新名額。
        while !self.shutting_down {
            let Some((at, index)) = self.pending.iter().enumerate().find_map(|(at, (t, _))| {
                let index = self.compositions.iter().position(|p| {
                    p.thread.as_ref() == Some(t)
                        && p.leafless_since().is_some()
                        && p.proc.stop.is_none()
                })?;
                Some((at, index))
            }) else {
                break;
            };
            let (_, open) = self.pending.remove(at);
            self.refill(index, open);
        }
        while self.live() < self.capacity as usize && !self.shutting_down {
            let Some(at) = self.pending.iter().position(|(t, _)| !self.has_process(t)) else {
                break;
            };
            let (thread, open) = self.pending.remove(at);
            if !self.take_warm(&thread, open) {
                self.start_conversation(Some(thread), open);
            }
        }
        self.fill_warm();
    }

    /// 預熱池的行程沒綁就死了、或起不來：隔 `warm_backoff` 再補，下一次的等待加倍到 [`args::WARM_BACKOFF_MAX`]
    /// （比 `--front-restart-ms` 小就用後者）。不放棄：預熱池只是加速，停了之後沒有人會把它開回來。
    /// 起點是 [`args::backoff_start`]，不低於 [`args::BACKOFF_FLOOR`]。
    ///
    /// 級數回到起點有兩條路，任一條成立就回去：
    /// - 距上一次預熱失敗至少 [`args::WARM_STABLE`]：**看的是失敗的時間，不看有沒有行程被指派**。預熱行程正常是被指派走、不是死掉，
    ///   「被指派就歸零」在 `ensure` 很密時每次都歸零，退避等於沒做；失敗的間隔小於這個時間就照長，`ensure` 多密都不影響。
    /// - `settled`：這個行程到過 `ready`、而且活過 [`args::WARM_STABLE`]。**這一條幾乎被上面那條包住**：
    ///   一個行程活過 [`args::WARM_STABLE`]，它就是上一次失敗之後才起的，離上一次失敗也超過這麼久；只有 `--warm` ≥ 2 時，
    ///   池裡一個老行程閒放很久才死、另一個位子正在連續失敗的那種情況，`settled` 會歸零、時間規則不會。
    ///   所以 `settled` 只在那種情況有作用。
    ///
    /// 時間規則看的是兩次失敗的間隔，間隔含重補的行程活到失敗為止的時間：永不 `ready` 的行程會活到 `--start-timeout-ms`（預設 30 秒），
    /// 等待長到 30 秒那一輪間隔就到 60 秒，級數歸零重來。這時兩次補之間至少隔 30 秒的起動期限，比一直停在上限慢不了多少，不是失效。
    fn warm_failed(&mut self, now: Instant, settled: bool) {
        let quiet = self
            .warm_failed_at
            .is_some_and(|at| now.saturating_duration_since(at) >= args::WARM_STABLE);
        if settled || quiet {
            self.warm_backoff = self.backoff_start();
        }
        self.warm_failed_at = Some(now);
        let wait = self.warm_backoff;
        self.warm_backoff = (wait * 2).min(args::WARM_BACKOFF_MAX.max(self.args.front_restart));
        say!("預熱池 {} ms 後再補", wait.as_millis());
        self.warm_retry_at = Some(now + wait);
    }

    /// 有 thread 的行程（成對是一對）結束或沒起成：回前台 `down`，然後（死因不是 `evicted`、`shutdown`）記一筆。**先送、後記**：
    /// 之後窗裡來的 `ensure` 被閘回掉的 `down` 一定排在這一則死訊後面。成對時 `down` 一個事件只送一次，記帳跟著它走。
    fn thread_down(&mut self, thread: Vec<u8>, cause: DeathCause) {
        self.tell_front(&FrontEvent::Down {
            thread_id: thread.clone(),
            cause,
        });
        if !matches!(cause, DeathCause::Evicted | DeathCause::Shutdown) {
            let now = Instant::now();
            self.note_thread_failure(thread.clone(), cause, now);
            // 窗開了：這條排在隊伍裡的請求已經拿到上面那則 `down`，不能留著，不然 `serve_pending` 照起、窗內的 `ensure` 卻拿到 `down`。
            if self
                .thread_backoff
                .get(&thread)
                .is_some_and(|e| now < e.until)
            {
                self.pending.retain(|(queued, _)| *queued != thread);
            }
        }
    }

    /// 退避的起點，預熱池與每條 thread 共用（理由在 [`args::backoff_start`]）。
    fn backoff_start(&self) -> Duration {
        args::backoff_start(self.args.front_restart)
    }

    /// 一條 thread 失敗了一次。距這條上一次失敗不到忘記時間才算連續，不然從第一次數；忘記時間是 [`args::THREAD_BACKOFF_FORGET`]
    /// 與實際上限兩倍的較大者。第一次不等：前台收到 `down` 會重送一次 `ensure`，那一次要照常起；第二次起等 [`args::backoff_start`]，每次加倍到
    /// [`args::THREAD_BACKOFF_MAX`]（實際上限是兩者較大者）。不放棄。
    /// 順手清掉過期的；表滿了丟最舊的。
    fn note_thread_failure(&mut self, thread: Vec<u8>, cause: DeathCause, now: Instant) {
        let start = self.backoff_start();
        let cap = args::THREAD_BACKOFF_MAX.max(start);
        let forget = args::THREAD_BACKOFF_FORGET.max(cap * 2);
        self.thread_backoff
            .retain(|_, entry| now.duration_since(entry.at) < forget);
        if self.thread_backoff.len() >= args::THREAD_BACKOFF_ENTRIES
            && !self.thread_backoff.contains_key(&thread)
        {
            if let Some(oldest) = self
                .thread_backoff
                .iter()
                .min_by_key(|(_, entry)| entry.at)
                .map(|(key, _)| key.clone())
            {
                self.thread_backoff.remove(&oldest);
            }
        }
        let (failures, wait, next_wait) = match self.thread_backoff.get(&thread) {
            None => (1, Duration::ZERO, start),
            Some(entry) => (
                entry.failures.saturating_add(1),
                entry.next_wait,
                (entry.next_wait * 2).min(cap),
            ),
        };
        self.thread_backoff.insert(
            thread,
            ThreadBackoff {
                failures,
                at: now,
                until: now + wait,
                next_wait,
                cause,
                noted: false,
            },
        );
    }

    /// 預熱池補到 `--warm` 個：有排著的、名額滿、停機中、上一個預熱的剛失敗，都不補。
    fn fill_warm(&mut self) {
        while !self.shutting_down
            && self.warm_retry_at.is_none()
            && self.pending.is_empty()
            && self.warm_slots() < self.args.warm as usize
            && self.live() < self.capacity as usize
        {
            self.start_conversation(None, OpenMode::Run);
        }
    }

    fn release(&mut self, thread: &[u8]) {
        if self.shutting_down {
            return;
        }
        let Some(index) = self
            .conversations
            .iter()
            .position(|c| c.thread.as_deref() == Some(thread))
        else {
            return;
        };
        if !self.conversations[index].read_only {
            return;
        }
        if self.can_evict(&self.conversations[index]) {
            Self::drain(&mut self.conversations[index]);
        } else if self.conversations[index].proc.stop.is_none() {
            self.conversations[index].released = true;
        }
    }

    /// 這條的閒置時限到期的時間點；還沒 `up`、不在閒置、在收、在等 `drain` 的回答、這種開啟方式不照時間逐出的，沒有。
    /// 停機中也沒有：停機不送 `drain`，全部照停機收。
    fn idle_deadline(&self, conversation: &Conversation) -> Option<Instant> {
        if self.shutting_down || !self.can_evict(conversation) {
            return None;
        }
        let limit = if conversation.read_only {
            self.args.read_only_idle
        } else {
            self.args.idle
        };
        Some(conversation.idle_from()? + limit?)
    }

    fn check_idle(&mut self, now: Instant) {
        for index in 0..self.conversations.len() {
            if self
                .idle_deadline(&self.conversations[index])
                .is_some_and(|at| at <= now)
            {
                Self::drain(&mut self.conversations[index]);
            }
        }
    }

    /// `drain` 送出 `--drain-timeout-ms` 還沒回答，當它不閒置：不收，等它下次回報閒置。
    fn check_drains(&mut self, now: Instant) {
        for index in 0..self.conversations.len() {
            let conversation = &mut self.conversations[index];
            if conversation
                .drain
                .is_some_and(|at| at + self.args.drain_timeout <= now)
            {
                say!("對話行程 {} 沒回答 drain，不收", conversation.proc.pid);
                self.not_drained(index);
            }
        }
    }

    /// `drain` 的回答是不收（`busy` 或逾時）：排著等它的那條 thread 回 `up`（成對而組合行程在收的不回），其餘排著的另找名額。
    fn not_drained(&mut self, index: usize) {
        let composition_stopping = self.composition_stopping(&self.conversations[index]);
        let conversation = &mut self.conversations[index];
        conversation.drain = None;
        conversation.idle_since = None;
        if let Some(thread) = conversation.thread.clone() {
            if let Some(at) = self.pending.iter().position(|(t, _)| *t == thread) {
                self.pending.remove(at);
                // 組合行程在收：不回 `up`，這一對收完回的 `down` 就是回答。
                if conversation.phase == Phase::Up
                    && conversation.proc.stop.is_none()
                    && !composition_stopping
                {
                    let socket = conversation.socket.as_os_str().as_bytes().to_vec();
                    self.tell_front(&FrontEvent::Up {
                        thread_id: thread,
                        socket,
                    });
                }
            }
        }
        self.make_room();
    }

    fn send_stats(&mut self) {
        let live = self.live() as u32;
        let warm = self.warm_count() as u32;
        let rss_kib = self
            .conversations
            .iter()
            .map(|c| c.rss_now_kb)
            .chain(self.compositions.iter().map(|p| p.rss_now_kb))
            .sum::<u64>()
            .min(u64::from(u32::MAX)) as u32;
        self.tell_front(&FrontEvent::Stats {
            live,
            warm,
            rss_kib,
            deaths: self.deaths,
        });
    }

    /// 發一個新的序號：從 1 起遞增，繞回時跳過 0。
    fn next_generation(&mut self) -> u32 {
        self.last_generation = self.last_generation.checked_add(1).unwrap_or(1);
        self.last_generation
    }

    fn count_death(&mut self, cause: DeathCause) {
        let slot = &mut self.deaths[cause as usize - 1];
        *slot = slot.saturating_add(1);
    }

    fn announce_conversation_landlock(&mut self) {
        if self.args.conversation_write.is_empty() {
            return;
        }
        let abi = self.conversation_abi;
        // 還沒起任何子行程、也還沒有別的執行緒：改自己的環境是安全的，之後起的前台繼承它。
        std::env::set_var(CONVERSATION_LANDLOCK_ENV, abi.to_string());
        let wanted = crate::LANDLOCK_WANTED_ABI;
        if abi >= wanted {
            say!("對話行程：寫入受 Landlock 限制（ABI {abi}）");
            return;
        }
        let status = if abi == 0 { "none" } else { "partial" };
        if abi == 0 {
            say!("對話行程：這台沒有 Landlock，對話行程沒有核心級的寫入限制，照起");
        } else {
            say!("對話行程：Landlock ABI {abi}，寫入限制只有部分（完整要 ABI {wanted}），照起");
        }
        self.audit
            .record(&Record::ConversationLandlock { abi, status });
    }

    #[cfg(target_os = "linux")]
    fn announce_conversation_oom_score_adj(&mut self) {
        let Err(errno) = process::probe_oom_score_adj(&self.oom_score_adj_path) else {
            return;
        };
        say!(
            "對話行程：oom_score_adj 寫不進去（errno {errno}），記憶體不夠時核心不會先挑對話行程，照起"
        );
        self.audit
            .record(&Record::ConversationOomScoreAdj { errno });
    }

    #[cfg(not(target_os = "linux"))]
    fn announce_conversation_oom_score_adj(&mut self) {}

    fn spawn_confined(
        &self,
        args: &[OsString],
        tmpdir: &Path,
        shared: bool,
    ) -> std::io::Result<(libc::pid_t, process::Chan, Option<process::StderrTap>)> {
        let _ = std::fs::remove_dir_all(tmpdir);
        std::fs::DirBuilder::new().mode(0o700).create(tmpdir)?;
        let ruleset = self.conversation_ruleset(tmpdir, shared)?;
        process::spawn_confined(
            &self.args.conversation,
            args,
            &process::Confine {
                tmpdir: Some(tmpdir),
                ruleset: ruleset.as_ref().map(std::os::fd::AsRawFd::as_raw_fd),
                oom_score_adj: Some(&self.oom_score_adj_path),
            },
        )
    }

    #[cfg(target_os = "linux")]
    fn conversation_ruleset(
        &self,
        tmpdir: &Path,
        shared: bool,
    ) -> std::io::Result<Option<std::os::fd::OwnedFd>> {
        if self.args.conversation_write.is_empty() || self.conversation_abi < 1 {
            return Ok(None);
        }
        let bytes = |p: &Path| p.as_os_str().as_bytes().to_vec();
        let writable: Vec<Vec<u8>> = self
            .args
            .conversation_write
            .iter()
            .map(|p| bytes(p))
            .chain(
                self.args
                    .shared_write
                    .iter()
                    .filter(|_| shared)
                    .map(|p| bytes(p)),
            )
            .chain(std::iter::once(bytes(tmpdir)))
            .collect();
        crate::landlock::write_ruleset(
            self.conversation_abi,
            &writable,
            &[bytes(&self.args.run_dir)],
        )
        .map(Some)
        .map_err(|err| std::io::Error::other(format!("對話行程的 Landlock 規則建不起來：{err}")))
    }

    #[cfg(not(target_os = "linux"))]
    fn conversation_ruleset(
        &self,
        _tmpdir: &Path,
        _shared: bool,
    ) -> std::io::Result<Option<std::os::fd::OwnedFd>> {
        Ok(None)
    }

    fn start_conversation(&mut self, thread: Option<Vec<u8>>, open: OpenMode) {
        if self.args.composition.is_some() {
            self.start_pair(thread, open);
            return;
        }
        self.next_socket += 1;
        let socket = self
            .args
            .run_dir
            .join(format!("c{}.sock", self.next_socket));
        self.spawn_conversation(thread, open, socket, None);
    }

    /// 起一個對話行程，回它的 pid；起不來就寫稽核、回 `down`（預熱的不回 `down`，照 [`Supervisor::warm_failed`] 再補）。`pair` 是成對時的（序號、橋的 socket、前台連的 socket），
    /// 這時 `socket` 是葉子自己收連線的那個，而且先告訴組合行程葉子的 pid、才把 `hello` 交給葉子。
    fn spawn_conversation(
        &mut self,
        thread: Option<Vec<u8>>,
        open: OpenMode,
        socket: PathBuf,
        pair: Option<(u64, PathBuf, PathBuf)>,
    ) -> Option<libc::pid_t> {
        let _ = std::fs::remove_file(&socket);
        self.next_tmpdir += 1;
        let tmpdir = self.args.run_dir.join(format!("t{}", self.next_tmpdir));
        let mut args = self.args.conversation_args.clone();
        args.push("--socket".into());
        args.push(socket.clone().into_os_string());
        let serial = pair.as_ref().map(|(serial, _, _)| *serial);
        let (socket, leaf_socket) = match pair {
            Some((_, bridge, front)) => {
                args.push("--pair-socket".into());
                args.push(bridge.into_os_string());
                (front, Some(socket))
            }
            None => (socket, None),
        };
        if self.args.host.is_some() {
            args.push("--host-socket".into());
            args.push(self.host_socket().into_os_string());
        }
        let shared = thread
            .as_ref()
            .is_some_and(|t| self.shared_threads.contains(t));
        match new_token()
            .and_then(|token| Ok((self.spawn_confined(&args, &tmpdir, shared)?, token)))
        {
            Ok(((pid, chan, stderr), token)) => {
                let generation = self.next_generation();
                self.conversations.push(Conversation {
                    proc: Proc::new(pid, chan),
                    thread,
                    read_only: open == OpenMode::ReadOnly,
                    idle_since: None,
                    used_at: Instant::now(),
                    started_at: Instant::now(),
                    timed_out: false,
                    drain: None,
                    released: false,
                    rss_now_kb: 0,
                    socket,
                    phase: Phase::Starting,
                    turns: 0,
                    cause: None,
                    stderr,
                    rss_kb: 0,
                    heard_at: None,
                    max_silence: Duration::ZERO,
                    cpu: cpu::Guard::default(),
                    token: token.clone(),
                    quarantined: false,
                    generation,
                    pair: serial,
                    leaf_socket,
                    peer: false,
                    tmpdir,
                });
                // 先登記、再交 token：同 `start_front`。
                self.regrant(pid);
                if let (Some(composition), Ok(pid)) = (
                    self.compositions
                        .iter_mut()
                        .find(|p| Some(p.serial) == serial),
                    u32::try_from(pid),
                ) {
                    let leaf = ConversationCommand::Leaf { pid };
                    composition
                        .proc
                        .chan
                        .send(&encode_conversation_command(&leaf));
                }
                if let Some(conversation) = self.conversations.last_mut() {
                    let hello = ConversationCommand::Hello {
                        version: PROTOCOL_VERSION,
                        token,
                        model_requests: self.gate.as_ref().map_or(0, gate::Gate::limit),
                    };
                    conversation
                        .proc
                        .chan
                        .send(&encode_conversation_command(&hello));
                }
                Some(pid)
            }
            Err(err) => {
                say!("對話行程起不來：{err}");
                let _ = std::fs::remove_dir_all(&tmpdir);
                let error = err.to_string();
                self.audit.record(&Record::Conversation {
                    pair: serial.map(|serial| audit::Pair {
                        serial,
                        composition: false,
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
                None
            }
        }
    }

    /// 佔著名額的對話數。成對時一對算一個：數組合行程，加上組合行程已經收完、自己還沒收完的葉子。
    fn live(&self) -> usize {
        if self.args.composition.is_none() {
            return self.conversations.len();
        }
        self.compositions.len() + self.conversations.iter().filter(|c| self.orphan(c)).count()
    }

    /// 成對的葉子，組合行程已經收完了。
    fn orphan(&self, conversation: &Conversation) -> bool {
        conversation
            .pair
            .is_some_and(|serial| !self.compositions.iter().any(|p| p.serial == serial))
    }

    /// 這條 thread 還有行程（葉子或組合行程）。
    fn has_process(&self, thread: &[u8]) -> bool {
        self.conversations
            .iter()
            .any(|c| c.thread.as_deref() == Some(thread))
            || self
                .compositions
                .iter()
                .any(|p| p.thread.as_deref() == Some(thread))
    }

    /// 這條 thread 還有一個結束時會回 `down`、而且前台拿那則當回答的行程。被連帶收的（`peer`）與葉子那一側回過的組合行程（`told`）
    /// 不會再回；被逐出的回的是 `down(evicted)`，前台不拿它了結 `ensure`，所以也不算。成對時它的組合行程等葉子收完才連帶收、
    /// 也不會回，一起不算。
    fn will_tell_down(&self, thread: &[u8]) -> bool {
        let evicted = |c: &Conversation| c.cause == Some(DeathCause::Evicted);
        self.conversations
            .iter()
            .any(|c| c.thread.as_deref() == Some(thread) && !c.peer && !evicted(c))
            || self.compositions.iter().any(|p| {
                p.thread.as_deref() == Some(thread)
                    && !p.peer
                    && !p.told
                    && !self
                        .conversations
                        .iter()
                        .any(|c| c.pair == Some(p.serial) && evicted(c))
            })
    }

    /// 預熱池佔著的位子：沒有 thread 的，連已經被殺、還沒收屍的也算。`fill_warm` 數這個：被殺到收屍之間不算數的話，別的行程剛好收屍時
    /// 會當場補一個，繞過 [`Supervisor::warm_failed`] 排的等待。`warm_count` 只數沒在收的，`stats` 用它。
    fn warm_slots(&self) -> usize {
        if self.args.composition.is_none() {
            return self
                .conversations
                .iter()
                .filter(|c| c.thread.is_none())
                .count();
        }
        // 成對時一對算一個位子，組合行程先收屍、葉子還在收的也要算：只數組合行程的話，組合行程一收屍位子就少一個，`fill_warm` 當場多補一對，
        // 等葉子收屍之後 `warm_failed` 才排等待，那時池子已經是滿的。有 thread 的葉子不算，它不是預熱池的。
        self.compositions
            .iter()
            .filter(|p| p.thread.is_none())
            .count()
            + self
                .conversations
                .iter()
                .filter(|c| {
                    c.thread.is_none()
                        && c.pair.is_some_and(|serial| {
                            !self.compositions.iter().any(|p| p.serial == serial)
                        })
                })
                .count()
    }

    fn warm_count(&self) -> usize {
        if self.args.composition.is_none() {
            return self.conversations.iter().filter(|c| c.warm()).count();
        }
        self.compositions.iter().filter(|p| p.warm()).count()
    }

    /// 正在讓出名額的有幾個：正在收的，加上在等 `drain` 回答、而那條 thread 自己沒在排的。成對時以一對為單位。
    fn freeing(&self) -> usize {
        let leaving = |c: &Conversation| {
            c.proc.stop.is_some()
                || (c.drain.is_some()
                    && !c
                        .thread
                        .as_ref()
                        .is_some_and(|t| self.pending.iter().any(|(p, _)| p == t)))
        };
        if self.args.composition.is_none() {
            return self.conversations.iter().filter(|c| leaving(c)).count();
        }
        self.compositions
            .iter()
            .filter(|p| {
                p.proc.stop.is_some()
                    || self
                        .conversations
                        .iter()
                        .any(|c| c.pair == Some(p.serial) && leaving(c))
            })
            .count()
            + self.conversations.iter().filter(|c| self.orphan(c)).count()
    }

    fn on_conversation_readable(&mut self, index: usize) {
        let conversation = &mut self.conversations[index];
        let frames = match conversation.proc.chan.receive() {
            Ok(frames) => frames,
            Err(err) => {
                say!(
                    "對話行程 {} 送來解不開的框（{}），殺掉",
                    conversation.proc.pid,
                    err.0
                );
                conversation.cause.get_or_insert(DeathCause::Crash);
                conversation.proc.kill_now();
                return;
            }
        };
        if !frames.is_empty() {
            self.conversations[index].hear(Instant::now());
        }
        for payload in frames {
            let composition_stopping = self.composition_stopping(&self.conversations[index]);
            let conversation = &mut self.conversations[index];
            let report = match decode_conversation_report(&payload) {
                Ok(report) => report,
                Err(err) => {
                    say!(
                        "對話行程 {} 送來解不開的訊息（{}），殺掉",
                        conversation.proc.pid,
                        err.0
                    );
                    conversation.cause.get_or_insert(DeathCause::Crash);
                    conversation.proc.kill_now();
                    return;
                }
            };
            if !conversation.proc.hello {
                if report
                    == (ConversationReport::Hello {
                        version: PROTOCOL_VERSION,
                        runs_loop: true,
                    })
                {
                    conversation.proc.hello = true;
                    continue;
                }
                say!(
                    "對話行程 {} 的第一框不是版本 {PROTOCOL_VERSION}、宣告 loop 在自己這裡的 hello（{}），殺掉",
                    conversation.proc.pid,
                    match report {
                        ConversationReport::Hello {
                            version: PROTOCOL_VERSION,
                            ..
                        } => "沒有宣告 loop".to_string(),
                        ConversationReport::Hello { version, .. } => format!("版本 {version}"),
                        _ => "別的訊息".to_string(),
                    }
                );
                conversation.cause.get_or_insert(DeathCause::Protocol);
                conversation.proc.kill_now();
                return;
            }
            if gate::is_gate_report(&report) {
                let pid = conversation.proc.pid;
                self.on_gate_report(pid, &report);
                continue;
            }
            match report {
                // 成對時 `ready` 與 `bound` 看組合行程的（[`Self::on_composition_readable`]），葉子送的不理。
                ConversationReport::Ready
                    if conversation.phase == Phase::Starting && conversation.pair.is_none() =>
                {
                    if conversation.thread.is_some() {
                        Self::bind(conversation);
                    } else {
                        conversation.phase = Phase::Warm;
                    }
                }
                ConversationReport::Bound { thread_id }
                    if conversation.phase == Phase::Binding && conversation.pair.is_none() =>
                {
                    if Some(&thread_id) != conversation.thread.as_ref() {
                        say!("對話行程 {} 綁錯 thread，殺掉", conversation.proc.pid);
                        conversation.cause.get_or_insert(DeathCause::Crash);
                        conversation.proc.kill_now();
                        return;
                    }
                    conversation.phase = Phase::Up;
                    if conversation.proc.stop.is_none() {
                        let socket = conversation.socket.as_os_str().as_bytes().to_vec();
                        self.tell_front(&FrontEvent::Up { thread_id, socket });
                    }
                }
                ConversationReport::Turn {
                    phase: TurnPhase::Begin,
                } => {
                    conversation.turns = conversation.turns.saturating_add(1);
                    conversation.read_only = false;
                    conversation.released = false;
                }
                ConversationReport::Idle { idle_ms } => {
                    let now = Instant::now();
                    conversation.idle_since = Some(
                        now.checked_sub(Duration::from_millis(idle_ms.into()))
                            .unwrap_or(now),
                    );
                    if self.conversations[index].released
                        && self.can_evict(&self.conversations[index])
                        && !self.shutting_down
                    {
                        let conversation = &mut self.conversations[index];
                        conversation.released = false;
                        Self::drain(conversation);
                    }
                }
                ConversationReport::Busy => {
                    if conversation.drain.is_some() {
                        self.not_drained(index);
                    } else {
                        conversation.idle_since = None;
                    }
                }
                ConversationReport::Drained
                    if conversation.proc.stop.is_none() && !composition_stopping =>
                {
                    conversation.drain = None;
                    // 停機中才回的不算逐出：留給停機照順序收，回的 `down(shutdown)` 才是排著等它的那則 `ensure` 的回答。
                    if !self.shutting_down {
                        // 死因 `evicted` 只在這裡記：回過 `drained`（閒置、沒有進行中的一輪）才算。停機靠這一點：排著等它的 thread
                        // 當場回 `down(shutdown)`（[`Self::will_tell_down`]），前台這時就關掉它的連線，不等它收完。
                        conversation.cause.get_or_insert(DeathCause::Evicted);
                        conversation.begin_stop(Instant::now(), self.args.eof_grace);
                        // 在等它回答的那條 thread 現在要一個新行程，跟其他排著的一起重算名額。
                        self.make_room();
                    }
                }
                _ => {}
            }
        }
    }

    #[cfg(target_os = "linux")]
    fn next_signal(&self) -> Option<bool> {
        // SAFETY：讀進一個 signalfd_siginfo 大小的緩衝。
        let mut info: libc::signalfd_siginfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::signalfd_siginfo>();
        let n = unsafe {
            libc::read(
                self.sigfd,
                (&mut info as *mut libc::signalfd_siginfo).cast(),
                size,
            )
        };
        (n == size as isize).then_some(info.ssi_signo == libc::SIGCHLD as u32)
    }

    #[cfg(not(target_os = "linux"))]
    fn next_signal(&self) -> Option<bool> {
        None
    }

    fn on_signals(&mut self) {
        let mut stop = false;
        let mut child = false;
        while let Some(is_child) = self.next_signal() {
            if is_child {
                child = true;
            } else {
                stop = true;
            }
        }
        if child {
            self.reap();
        }
        if stop {
            self.on_stop_signal();
        }
    }

    /// 這一輪讀到外部停止訊號。第一輪若還沒停機就開始停機；第二輪起才當場 SIGKILL。
    /// 停機若是內部開始的（見檔頭〈停機〉），第一輪外部訊號只記一行、照拆除梯度走：
    /// 操作的人只按了一次，不該讓正在拆除的行程少掉梯度。
    fn on_stop_signal(&mut self) {
        self.stop_rounds += 1;
        if !self.shutting_down {
            self.begin_shutdown(0);
        } else if self.stop_rounds >= 2 {
            say!("停機中又收到停止訊號，所有對話行程與宿主當場 SIGKILL");
            self.kill_children();
        } else {
            say!("停機已經開始（不是外部停止訊號開始的），再收到一次停止訊號才強制 SIGKILL");
        }
    }

    /// 開始停機（見檔頭的順序）；已經在停機的只記下結束碼（先記到的非 0 碼優先）。
    fn begin_shutdown(&mut self, code: i32) {
        if self.exit_code == 0 {
            self.exit_code = code;
        }
        if self.shutting_down {
            return;
        }
        self.shutting_down = true;
        self.host_restart_at = None;
        // 還有行程會回 `down` 的那幾條，等那個行程結束。
        for (thread, _) in std::mem::take(&mut self.pending) {
            if self.will_tell_down(&thread) {
                continue;
            }
            self.tell_front(&FrontEvent::Down {
                thread_id: thread,
                cause: DeathCause::Shutdown,
            });
        }
        if self
            .front
            .as_ref()
            .is_some_and(|front| front.stop.is_none())
        {
            self.tell_front(&FrontEvent::StopAdmission);
            self.admission_until = Some(Instant::now() + self.args.admission_timeout);
        }
    }

    /// 停機的下一步；全部收完回結束碼。
    fn advance_shutdown(&mut self, now: Instant) -> Option<i32> {
        let front_admitting = self
            .front
            .as_ref()
            .is_some_and(|front| front.stop.is_none());
        if front_admitting && self.admission_until.is_some_and(|at| at > now) {
            return None;
        }
        self.admission_until = None;
        let ladder: &[ShutdownStage] = if self.args.composition.is_some() {
            &PAIRED_SHUTDOWN_LADDER
        } else {
            &SHUTDOWN_LADDER
        };
        let mut earlier_left = false;
        for &stage in ladder {
            if earlier_left && !stage.waits_per_pair() {
                return None;
            }
            earlier_left |= self.begin_shutdown_stage_has_left(stage, now);
        }
        if earlier_left {
            None
        } else {
            Some(self.exit_code)
        }
    }

    fn begin_shutdown_stage_has_left(&mut self, stage: ShutdownStage, now: Instant) -> bool {
        match stage {
            ShutdownStage::Conversation => {
                for conversation in &mut self.conversations {
                    conversation.cause.get_or_insert(DeathCause::Shutdown);
                    conversation.begin_shutdown_stop(
                        now,
                        self.args.eof_grace,
                        self.args.term_grace,
                    );
                }
                !self.conversations.is_empty()
            }
            ShutdownStage::Composition => {
                for index in 0..self.compositions.len() {
                    if !self.has_leaf(self.compositions[index].serial) {
                        let composition = &mut self.compositions[index];
                        if composition.proc.stop.is_none() {
                            composition.cause.get_or_insert(DeathCause::Shutdown);
                            composition.proc.begin_stop(now, self.args.eof_grace);
                        }
                    }
                }
                !self.compositions.is_empty()
            }
            ShutdownStage::Host => match self.host.as_mut() {
                None => false,
                Some(host) => {
                    host.proc.begin_stop(now, self.args.eof_grace);
                    true
                }
            },
            ShutdownStage::Front => match self.front.as_mut() {
                None => false,
                Some(front) => {
                    front.begin_stop(now, self.args.eof_grace);
                    true
                }
            },
        }
    }

    fn kill_everything(&mut self) {
        self.kill_children();
        if let Some(front) = self.front.as_mut() {
            front.kill_now();
        }
    }

    /// 所有對話行程、組合行程與宿主當場 SIGKILL。對話行程與組合行程還沒有死因的記 `shutdown`，已經有的不蓋：
    /// 停機還在等前台回 `admission-stopped` 時，[`Self::advance_shutdown`] 還沒走到記死因的地方。
    fn kill_children(&mut self) {
        for conversation in &mut self.conversations {
            conversation.cause.get_or_insert(DeathCause::Shutdown);
            conversation.proc.kill_now();
        }
        for composition in &mut self.compositions {
            composition.cause.get_or_insert(DeathCause::Shutdown);
            composition.proc.kill_now();
        }
        if let Some(host) = self.host.as_mut() {
            host.proc.kill_now();
        }
    }

    /// 宿主 bind 的路徑；對話行程經 `--host-socket` 拿到的也是這一個。
    fn host_socket(&self) -> PathBuf {
        self.args.run_dir.join("host.sock")
    }

    fn start_host(&mut self) {
        let socket = self.host_socket();
        let Some(config) = &self.args.host else {
            return;
        };
        let mut args = config.args.clone();
        if self.args.composition.is_some() {
            args.push("--mcp-composition-only".into());
        }
        args.push("--socket".into());
        args.push(socket.into_os_string());
        match process::spawn_in_session(&config.program, &args) {
            Ok((pid, chan, _)) => {
                let mut proc = Proc::new(pid, chan);
                proc.chan.send(&encode_host_command(&HostCommand::Hello {
                    version: PROTOCOL_VERSION,
                }));
                self.host = Some(Host {
                    proc,
                    ready: false,
                    started: Instant::now(),
                    timed_out: false,
                    config_broken: None,
                });
            }
            Err(err) => {
                say!("宿主起不來：{err}");
                let error = err.to_string();
                self.audit.record(&Record::Host {
                    pid: 0,
                    exit: Exit::NOT_STARTED,
                    ready: false,
                    error: Some(&error),
                });
                self.host_failed(true, Duration::ZERO);
            }
        }
    }

    /// 宿主沒了（沒起成或結束了），照退避排下一次重起；停機中不重起。
    /// `counts`：這次失敗算進 `--host-start-failures` 的連續次數，到上限就停機；不算的只排退避。
    fn host_failed(&mut self, counts: bool, lived: Duration) {
        let Some(config) = &self.args.host else {
            return;
        };
        if self.shutting_down {
            return;
        }
        if counts {
            self.host_failures += 1;
            if self.host_failures >= config.start_failures {
                say!(
                    "宿主在 ready 之前連續失敗 {} 次，整台停機",
                    self.host_failures
                );
                self.begin_shutdown(EXIT_HOST_FAILED);
                return;
            }
        }
        if lived >= config.stable {
            self.host_backoff = config.backoff;
        }
        let wait = self.host_backoff;
        self.host_backoff = (wait * 2).min(config.backoff_max);
        say!("宿主 {} ms 後重起", wait.as_millis());
        self.host_restart_at = Some(Instant::now() + wait);
    }

    fn on_host_readable(&mut self) {
        let Some(host) = self.host.as_mut() else {
            return;
        };
        let frames = match host.proc.chan.receive() {
            Ok(frames) => frames,
            Err(err) => {
                say!("宿主送來解不開的框（{}），殺掉宿主", err.0);
                host.proc.kill_now();
                return;
            }
        };
        for payload in frames {
            let Some(host) = self.host.as_mut() else {
                return;
            };
            let report = match decode_host_report(&payload) {
                Ok(report) => report,
                Err(err) => {
                    say!("宿主送來解不開的訊息（{}），殺掉宿主", err.0);
                    host.proc.kill_now();
                    return;
                }
            };
            if !host.proc.hello {
                if report
                    == (HostReport::Hello {
                        version: PROTOCOL_VERSION,
                    })
                {
                    host.proc.hello = true;
                    continue;
                }
                say!("宿主的第一框不是版本 {PROTOCOL_VERSION} 的 hello，整台停機");
                host.proc.kill_now();
                self.begin_shutdown(EXIT_PROTOCOL);
                return;
            }
            match report {
                HostReport::Ready if !host.ready && host.proc.stop.is_none() => {
                    host.ready = true;
                    self.host_failures = 0;
                    self.host_ever_ready = true;
                    say!("宿主 {} ready", host.proc.pid);
                    let grants: Vec<HostCommand> = self
                        .identities()
                        .filter_map(|pid| self.grant_of(pid))
                        .collect();
                    let quarantines: Vec<HostCommand> = self
                        .identities()
                        .filter(|&pid| self.quarantined(pid))
                        .filter_map(|pid| u32::try_from(pid).ok())
                        .map(|pid| HostCommand::Quarantine { pid })
                        .collect();
                    if let Some(host) = self.host.as_mut() {
                        for command in grants.into_iter().chain(quarantines) {
                            host.proc.chan.send(&encode_host_command(&command));
                        }
                        // 表送完的記號：表是空的也送。宿主收到之前不讀客戶端的連線。
                        host.proc
                            .chan
                            .send(&encode_host_command(&HostCommand::Synced));
                    }
                }
                HostReport::Violation {
                    pid,
                    generation,
                    reason,
                } => self.on_violation(pid, Some(generation), &reason),
                HostReport::Unregistered { pid, conn, reason } => {
                    self.on_unregistered(pid, conn, &reason)
                }
                HostReport::Denied {
                    pid,
                    generation,
                    service,
                    method,
                } => self.on_denied(pid, generation, &service, &method),
                HostReport::ConfigBroken { reason } if !host.ready => {
                    host.config_broken = Some(String::from_utf8_lossy(&reason).into_owned());
                }
                _ => {}
            }
        }
    }

    /// 前台、每個對話行程與每個組合行程的 pid。
    fn identities(&self) -> impl Iterator<Item = libc::pid_t> + '_ {
        self.front
            .iter()
            .map(|front| front.pid)
            .chain(self.conversations.iter().map(|c| c.proc.pid))
            .chain(self.compositions.iter().map(|p| p.proc.pid))
    }

    /// 這個 pid 現在的前台、對話行程或組合行程是不是隔離了。
    fn quarantined(&self, pid: libc::pid_t) -> bool {
        (self.front_quarantined && self.front.as_ref().is_some_and(|front| front.pid == pid))
            || self
                .conversations
                .iter()
                .any(|c| c.proc.pid == pid && c.quarantined)
            || self
                .compositions
                .iter()
                .any(|p| p.proc.pid == pid && p.quarantined)
    }

    /// 這個 pid 在身分表上的那一筆：沒被隔離的前台、對話行程或組合行程才有。spawn 當下就有，`hello` 對不上的會被殺掉、收屍前撤掉。
    fn grant_of(&self, pid: libc::pid_t) -> Option<HostCommand> {
        let (generation, token, role, thread) =
            if self.front.as_ref().is_some_and(|front| front.pid == pid) {
                if self.front_quarantined {
                    return None;
                }
                (
                    self.front_generation,
                    self.front_token.clone(),
                    Role::Front,
                    Vec::new(),
                )
            } else if let Some(composition) = self
                .compositions
                .iter()
                .find(|p| p.proc.pid == pid && !p.quarantined)
            {
                (
                    composition.generation,
                    composition.token.clone(),
                    Role::Composition,
                    composition.thread.clone().unwrap_or_default(),
                )
            } else {
                let conversation = self
                    .conversations
                    .iter()
                    .find(|c| c.proc.pid == pid && !c.quarantined)?;
                (
                    conversation.generation,
                    conversation.token.clone(),
                    Role::Conversation,
                    conversation.thread.clone().unwrap_or_default(),
                )
            };
        Some(HostCommand::Grant {
            pid: u32::try_from(pid).ok()?,
            generation,
            token,
            role,
            thread,
        })
    }

    /// 這個 pid 的那一筆有了或變了：宿主 `ready` 而且沒在停就送過去（還沒 `ready` 的，等它 `ready` 時整張送）。
    fn regrant(&mut self, pid: libc::pid_t) {
        let Some(grant) = self.grant_of(pid) else {
            return;
        };
        if let Some(host) = self
            .host
            .as_mut()
            .filter(|host| host.ready && host.proc.stop.is_none())
        {
            host.proc.chan.send(&encode_host_command(&grant));
        }
    }

    /// 宿主拒了一條 pid 不在它表上的連線，或一條撤過的連線。那個 pid 是活著、沒被隔離的前台、對話行程或組合行程時，它那一筆 spawn 當下就登記了，
    /// 宿主沒有只會是還沒寫進宿主的 pipe：排在這邊、還沒寫出去（宿主在收到整張表與 `synced` 之前不讀連線，所以不會回這種報告）；撤過的連線是撤銷之前
    /// 就連上的：同一個號碼上一個行程留下的，或 pid 重用得比宿主讀 pipe 快、新行程先連上的。兩種都不是它的錯：不隔離、不寫稽核，只在運作 log 記一行警告，帶 pid 與宿主的連線編號（`conn`，
    /// 宿主自己的 log 也寫這個號）。其餘的（不是我們的 pid、已經隔離的）照違規記，稽核的理由是宿主回給那條連線的。
    fn on_unregistered(&mut self, pid: u32, conn: u32, reason: &[u8]) {
        let live = libc::pid_t::try_from(pid)
            .ok()
            .filter(|&pid| pid > 0)
            .is_some_and(|pid| self.grant_of(pid).is_some());
        if live {
            say!("警告：宿主拒了 pid {pid} 的連線 #{conn}：表還在路上，或是撤銷之前就連上的連線；不隔離、不寫稽核");
            return;
        }
        self.on_violation(pid, None, reason);
    }

    /// 宿主斷了一條違反協定的連線（或 `on_unregistered` 判成違規的）。那個 pid 是前台、對話行程或組合行程的，隔離到它結束：
    /// 稽核只在剛隔離時寫一行，之後同一個身分再被報只記 stderr；之後重送身分表時不再放進去；宿主 `ready` 而且沒在停的，送一次 `quarantine`：
    /// 它那一筆 `grant` 可能還排在這邊沒寫出去，排在它後面才蓋得掉。還沒 `ready` 的不必送：`ready` 時整張送的表本來就沒有它的 `grant`、有它的
    /// `quarantine`。只送一次：隔離之後不會再送它的 `grant`，每筆 `quarantine` 都讓宿主把 backlog 收乾淨，重送只會讓違規的行程反覆觸發這件事。
    /// 不是我們的 pid（含 0），或 `generation` 對不上現在那個行程的（同一個 pid 號碼上一個行程的回報，在它收屍、號碼被重用之後才讀到），
    /// 只寫稽核，`role` 記 `unknown`。序號 0 是宿主表上沒有那個 pid 時、還沒送 `hello` 的連線報的，只有已經隔離的照它的身分記：
    /// 它那一筆撤掉了，之後報的就是 0；而宿主在上一個行程收屍之前回報的 0，排在能讓重用同一個 pid 的新行程被隔離的任何回報前面
    /// （新行程的回報帶它自己的序號，宿主讀到它那一筆才有，那一筆在收屍之後才寫），讀到時新行程還沒隔離，記 `unknown`。
    /// 「已經隔離」是那一筆 [`Conversation`] 或 [`Composition`]（前台是 `front_quarantined`，起新的前台時清掉）自己的狀態，收屍時跟著它收掉，新行程不繼承。
    /// 代價是活著、那一筆還沒寫進宿主 pipe 的行程在 `hello` 之前送壞框，只記 `unknown`、不隔離：
    /// 那條連線已經斷了，沒通過 `hello` 拿不到任何東西，那一筆到了之後再犯，帶的就是它自己的序號。`None` 只比 pid：它是
    /// `on_unregistered` 轉來的，那時 pid 已經不在身分表上。
    fn on_violation(&mut self, pid: u32, generation: Option<u32>, reason: &[u8]) {
        let reason = String::from_utf8_lossy(reason);
        let pid = libc::pid_t::try_from(pid).unwrap_or(-1);
        let current = |own: u32, quarantined: bool| {
            generation.is_none_or(|g| g == own || (g == 0 && quarantined))
        };
        let (role, thread, newly) = if self.front.as_ref().is_some_and(|front| front.pid == pid)
            && current(self.front_generation, self.front_quarantined)
        {
            (
                "front",
                Vec::new(),
                !std::mem::replace(&mut self.front_quarantined, true),
            )
        } else if let Some(composition) = self
            .compositions
            .iter_mut()
            .find(|p| p.proc.pid == pid && current(p.generation, p.quarantined))
        {
            (
                "composition",
                composition.thread.clone().unwrap_or_default(),
                !std::mem::replace(&mut composition.quarantined, true),
            )
        } else if let Some(conversation) = self
            .conversations
            .iter_mut()
            .find(|c| c.proc.pid == pid && current(c.generation, c.quarantined))
        {
            (
                "conversation",
                conversation.thread.clone().unwrap_or_default(),
                !std::mem::replace(&mut conversation.quarantined, true),
            )
        } else {
            ("unknown", Vec::new(), false)
        };
        if role == "composition" && newly {
            self.requeue_mcp_probes(pid);
        }
        if role == "unknown" {
            let generation = generation.map_or_else(String::new, |g| format!("，序號 {g}"));
            say!("宿主斷了 pid {pid}{generation} 的連線：{reason}；對不上現在這邊起的行程（序號 0 只對已隔離的），只寫稽核");
        } else {
            say!("宿主斷了 pid {pid}（{role}）的連線：{reason}；這個身分隔離到它結束");
        }
        if newly || role == "unknown" {
            self.audit.record(&Record::Protocol {
                pid,
                role,
                thread: &thread,
                reason: &reason,
            });
        }
        if let (true, Ok(pid), Some(host)) = (
            newly,
            u32::try_from(pid),
            self.host
                .as_mut()
                .filter(|host| host.ready && host.proc.stop.is_none()),
        ) {
            host.proc
                .chan
                .send(&encode_host_command(&HostCommand::Quarantine { pid }));
        }
    }

    /// 宿主拒了一次 `call`（角色不對）：寫一行稽核，不隔離、不撤身分。pid 與序號都對上現在的前台、對話行程或組合行程才記它的角色與 thread，
    /// 否則（上一個同號行程的回報）`role` 記 `unknown`。
    fn on_denied(&mut self, pid: u32, generation: u32, service: &[u8], method: &[u8]) {
        let raw = libc::pid_t::try_from(pid).unwrap_or(-1);
        let (role, thread) = if self.front.as_ref().is_some_and(|f| f.pid == raw)
            && self.front_generation == generation
        {
            ("front", Vec::new())
        } else if let Some(p) = self
            .compositions
            .iter()
            .find(|p| p.proc.pid == raw && p.generation == generation)
        {
            ("composition", p.thread.clone().unwrap_or_default())
        } else if let Some(c) = self
            .conversations
            .iter()
            .find(|c| c.proc.pid == raw && c.generation == generation)
        {
            ("conversation", c.thread.clone().unwrap_or_default())
        } else {
            ("unknown", Vec::new())
        };
        let service = String::from_utf8_lossy(service);
        let method = String::from_utf8_lossy(method);
        say!("宿主拒了 pid {pid}（{role}）的 {service}/{method}：角色不對；連線與身分不動");
        self.audit.record(&Record::Denied {
            pid: i32::try_from(pid).unwrap_or(-1),
            role,
            thread: &thread,
            service: &service,
            method: &method,
        });
    }

    fn reap(&mut self) {
        let leaders: Vec<libc::pid_t> = self
            .conversations
            .iter()
            .map(|c| c.proc.pid)
            .chain(self.compositions.iter().map(|p| p.proc.pid))
            .chain(self.front.as_ref().map(|f| f.pid))
            .chain(self.host.as_ref().map(|h| h.proc.pid))
            .collect();
        // 隔離中的也算：它那一筆 `grant` 與 `quarantine` 可能還排在這邊沒寫出去，收屍前要一起寫進 pipe；這一筆 `revoke` 也叫宿主忘掉它的隔離。
        let identities: Vec<libc::pid_t> = self.identities().collect();
        let host = &mut self.host;
        let audit = &mut self.audit;
        let host_pid = host.as_ref().map(|h| h.proc.pid);
        let mut exited = Vec::new();
        process::reap(
            |pid| {
                if leaders.contains(&pid) {
                    process::signal_group(pid, libc::SIGKILL);
                }
                // 宿主自成 session：它底下自己換組的行程（MCP server 與子孫）不在上面那一組裡，收屍之前（殭屍還在，session 號不會被重用）另外掃一次。
                if host_pid == Some(pid) {
                    let swept = sweep::sweep(pid, sweep::list_members, |member| {
                        sweep::kill_member(pid, member)
                    });
                    if swept.worth_recording() {
                        audit.record(&Record::Sweep {
                            pid,
                            rounds: swept.rounds,
                            signalled: &swept.signalled,
                            left: &swept.left,
                            fallback: swept.fallback,
                            error: swept.error.as_deref(),
                        });
                    }
                }
                // 收屍之前撤掉它的身分：這時 pid 還沒被收，不會被重用。撤銷要在收屍之前真的進 pipe；宿主每一輪先讀乾淨控制通道才處理連線，
                // 所以 pid 被重用之後才來的連線，一定排在撤銷後面。寫不進去就當場殺掉宿主：不在停機時它照退避重起，新的宿主拿到的表本來就沒有這個 pid。
                // 宿主正在停（`stop` 是 Some）的不送：`kill_now` 之後寫端已經關了，送了也丟掉，`flush_until` 回 false 不代表它收不下；
                // `begin_stop` 之後它讀到 EOF 就刪掉 socket 結束，表跟著行程沒了（`finish` 時還排著沒寫完的那段窗口見 README n2）。
                // 寫端被 EPIPE 關掉、`stop` 還是 None 的，照收不下處理：殺用 `kill_now`，`stop` 跟著設上，同一輪後面的身分不再往它送，不會再印一次、再殺一次。
                if let (true, Ok(pid), Some(host)) = (
                    identities.contains(&pid),
                    u32::try_from(pid),
                    host.as_mut()
                        .filter(|host| host.ready && host.proc.stop.is_none()),
                ) {
                    host.proc
                        .chan
                        .send(&encode_host_command(&HostCommand::Revoke { pid }));
                    if !host
                        .proc
                        .chan
                        .flush_until(Instant::now() + REVOKE_WRITE_LIMIT)
                    {
                        say!("宿主 {} 收不下撤銷，殺掉它", host.proc.pid);
                        host.proc.kill_now();
                    }
                }
            },
            |pid, status| exited.push((pid, Exit::from_status(status))),
        );
        for (pid, exit) in exited {
            self.on_exit(pid, exit);
        }
    }

    fn on_exit(&mut self, pid: libc::pid_t, exit: Exit) {
        if self.host.as_ref().is_some_and(|host| host.proc.pid == pid) {
            let Some(host) = self.host.take() else { return };
            let config_broken = (!host.ready && exit.code == Some(HOST_EXIT_CONFIG))
                || host.config_broken.is_some();
            let error = match (&host.config_broken, config_broken) {
                (Some(reason), _) => Some(format!("宿主設定壞了：{reason}")),
                (None, true) => Some("宿主設定壞了".to_string()),
                (None, false) => host.timed_out.then(|| "ready 之前逾時".to_string()),
            };
            self.audit.record(&Record::Host {
                pid,
                exit,
                ready: host.ready,
                error: error.as_deref(),
            });
            // 設定錯每次重起都一樣。宿主還沒 ready 過就直接停機；ready 過的照退避重起、不算進連續失敗的次數，
            // 修好清單之後下一次重起就接上，宿主不在時對話照常跑。
            if let (true, Some(error)) = (config_broken, &error) {
                if !self.shutting_down {
                    if self.host_ever_ready {
                        say!("{error}，照退避重起");
                    } else {
                        say!("{error}，整台停機");
                        self.begin_shutdown(EXIT_HOST_CONFIG);
                        return;
                    }
                }
                self.host_failed(false, host.started.elapsed());
                return;
            }
            if !self.shutting_down {
                say!(
                    "宿主結束了（{exit:?}，{}）",
                    if host.ready {
                        "ready 之後"
                    } else {
                        "ready 之前"
                    }
                );
            }
            self.host_failed(!host.ready, host.started.elapsed());
            return;
        }
        if self.front.as_ref().is_some_and(|front| front.pid == pid) {
            self.front = None;
            self.mcp_probes.clear();
            let start_failed = exit.code == Some(FRONT_EXIT_START);
            self.audit.record(&Record::Front {
                pid,
                exit,
                error: start_failed.then_some("起動失敗"),
            });
            if start_failed && !self.front_exited_otherwise && !self.shutting_down {
                say!("前台起動就失敗了，整台停機");
                self.begin_shutdown(EXIT_FRONT_START);
                return;
            }
            self.front_exited_otherwise |= !start_failed;
            if self.count_front_start_failure() {
                return;
            }
            if !self.shutting_down {
                say!(
                    "前台結束了（{exit:?}），{} ms 後重起",
                    self.args.front_restart.as_millis()
                );
                self.front_restart_at = Some(Instant::now() + self.args.front_restart);
            }
            return;
        }
        self.reclaim_model_requests(pid);
        if let Some(index) = self.compositions.iter().position(|p| p.proc.pid == pid) {
            self.on_composition_exit(index, exit);
            return;
        }
        let Some(index) = self.conversations.iter().position(|c| c.proc.pid == pid) else {
            return;
        };
        let mut conversation = self.conversations.remove(index);
        // 結束前寫出、還沒讀的框：只數輪次（寫進稽核），其餘的對一個已經收掉的行程沒有意義。
        for payload in conversation.proc.chan.receive().unwrap_or_default() {
            if let Ok(ConversationReport::Turn {
                phase: TurnPhase::Begin,
            }) = decode_conversation_report(&payload)
            {
                conversation.turns = conversation.turns.saturating_add(1);
            }
        }
        let heap_message = conversation.stderr.as_mut().is_some_and(|tap| {
            tap.pump(STDERR_DRAIN);
            tap.heap_message_near_end()
        });
        let oom = &mut self.oom;
        let cause = memory::classify(conversation.cause, exit.signal, heap_message, || {
            oom.claim()
        });
        self.audit.record(&Record::Conversation {
            pair: conversation.pair.map(|serial| audit::Pair {
                serial,
                composition: false,
                peer: conversation.peer,
            }),
            thread: conversation.thread.as_deref().unwrap_or_default(),
            pid,
            cause,
            exit,
            turns: conversation.turns,
            rss_kb: conversation.rss_kb,
            max_silence_ms: conversation
                .max_silence
                .as_millis()
                .min(u128::from(u64::MAX)) as u64,
            error: conversation.timed_out.then_some("ready 之前逾時"),
        });
        let _ = std::fs::remove_file(
            conversation
                .leaf_socket
                .as_ref()
                .unwrap_or(&conversation.socket),
        );
        let _ = std::fs::remove_dir_all(&conversation.tmpdir);
        if conversation.peer {
            // 組合行程先死：`down` 與死因累計在它那邊算過了。
            self.serve_pending();
            return;
        }
        self.count_death(cause);
        match conversation.thread {
            Some(thread) => self.thread_down(thread, cause),
            None if !matches!(cause, DeathCause::Shutdown | DeathCause::Evicted) => {
                let now = Instant::now();
                let settled = conversation.phase != Phase::Starting
                    && now.duration_since(conversation.started_at) >= args::WARM_STABLE;
                self.warm_failed(now, settled);
            }
            None => {}
        }
        if let Some(serial) = conversation.pair {
            self.on_leaf_gone(serial, cause);
        }
        self.serve_pending();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "linux")]
    use std::os::unix::fs::PermissionsExt;

    fn temp(tag: &str) -> PathBuf {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("nsup-unit-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 只用來呼叫 [`Supervisor::on_violation`] 的對話行程：pid 是假的，`on_violation` 不送訊號。
    fn conversation(pid: libc::pid_t, generation: u32, quarantined: bool) -> Conversation {
        let (read, write) = std::os::unix::net::UnixStream::pair().unwrap();
        Conversation {
            proc: Proc::new(
                pid,
                process::Chan::from_fds(
                    std::os::fd::OwnedFd::from(read),
                    std::os::fd::OwnedFd::from(write),
                    1024,
                ),
            ),
            thread: Some(b"t".to_vec()),
            read_only: false,
            idle_since: None,
            used_at: Instant::now(),
            started_at: Instant::now(),
            timed_out: false,
            drain: None,
            released: false,
            rss_now_kb: 0,
            socket: PathBuf::new(),
            phase: Phase::Up,
            turns: 0,
            cause: None,
            stderr: None,
            rss_kb: 0,
            heard_at: None,
            max_silence: Duration::ZERO,
            cpu: cpu::Guard::default(),
            token: Vec::new(),
            quarantined,
            generation,
            pair: None,
            leaf_socket: None,
            peer: false,
            tmpdir: PathBuf::new(),
        }
    }

    /// 一輪的兩次取時間：迴圈開頭（上一段不准許花時間）與 poll 回來（准許花 poll 的 timeout）。
    #[test]
    fn pace_measures_a_stop_anywhere_in_the_round() {
        let ms = Duration::from_millis;
        let start = Instant::now();
        let quarter = Some(ms(500));
        let top = Some(Duration::ZERO);

        // 第一次沒有上一次可以比。
        let mut pace = Pace::default();
        assert_eq!(pace.lap(start + ms(60_000), top), Duration::ZERO);

        // 沒停住：poll 等滿或提早回來，處理事件花一點時間，都不算晚到要緊的程度。
        let mut pace = Pace::default();
        pace.lap(start, top);
        assert_eq!(pace.lap(start + ms(500), quarter), Duration::ZERO);
        assert_eq!(pace.lap(start + ms(503), top), ms(3));
        assert_eq!(pace.lap(start + ms(540), quarter), Duration::ZERO);

        // 停在 poll 裡。
        let mut pace = Pace::default();
        pace.lap(start, top);
        assert_eq!(pace.lap(start + ms(2_300), quarter), ms(1_800));

        // 停在 poll 回來之後、下一輪開頭之前（處理事件那一段）。
        let mut pace = Pace::default();
        pace.lap(start, top);
        pace.lap(start + ms(40), quarter);
        assert_eq!(pace.lap(start + ms(2_340), top), ms(2_300));

        // 停在迴圈開頭之後、進 poll 之前：poll 回來時算得到，扣掉的是 poll 准許等的時間。
        let mut pace = Pace::default();
        pace.lap(start, top);
        assert_eq!(pace.lap(start + ms(2_300 + 500), quarter), ms(2_300));
    }

    /// 扣的是那一次 poll 實際准許等的時間，不是固定的值：沒有對話行程在判 `stalled` 時 poll 可以等很久，甚至沒有期限。
    #[test]
    fn pace_allows_whatever_the_poll_was_given() {
        let ms = Duration::from_millis;
        let start = Instant::now();
        let mut pace = Pace::default();
        pace.lap(start, Some(Duration::ZERO));
        assert_eq!(
            pace.lap(start + ms(60_000), Some(ms(60_000))),
            Duration::ZERO
        );
        assert_eq!(pace.lap(start + ms(60_001), Some(Duration::ZERO)), ms(1));
        assert_eq!(pace.lap(start + ms(3_600_000), None), Duration::ZERO);
        // 沒有期限的那一次之後，照樣從它回來的時間量起。
        assert_eq!(
            pace.lap(start + ms(3_602_000), Some(Duration::ZERO)),
            ms(2_000)
        );
    }

    fn assembled(run_dir: &str, conversation: &str, flags: &[&str], audit: &Path) -> Supervisor {
        let argv: Vec<OsString> = [
            "--run-dir",
            run_dir,
            "--audit",
            "a",
            "--front",
            "/bin/true",
            "--conversation",
            conversation,
        ]
        .iter()
        .chain(flags)
        .map(OsString::from)
        .collect();
        Supervisor::assemble(
            args::parse(&argv).unwrap(),
            Audit::open(audit).unwrap(),
            -1,
            4,
        )
    }

    /// 已隔離的 P1 收屍之後，P2 重用同一個 pid；這時才讀到的序號 0（宿主在 P1 收屍之前回報的）記 `unknown`，P2 不隔離：
    /// 「已隔離」是 P1 那一筆自己的狀態，跟著它收掉，P2 不繼承。
    #[test]
    fn a_zero_generation_read_after_the_pid_is_reused_does_not_inherit_the_quarantine() {
        let dir = temp("reuse");
        let audit = dir.join("audit.jsonl");
        let mut supervisor = assembled("r", "/bin/true", &[], &audit);
        supervisor.conversations.push(conversation(4242, 1, false));
        supervisor.on_violation(4242, Some(1), "測試違規".as_bytes());
        assert!(supervisor.conversations[0].quarantined);
        supervisor.conversations.remove(0);
        supervisor.conversations.push(conversation(4242, 2, false));
        supervisor.on_violation(4242, Some(0), "框太大".as_bytes());
        let lines = std::fs::read_to_string(&audit).unwrap();
        let stale = lines.lines().find(|l| l.contains("框太大")).unwrap();
        assert!(stale.contains("\"role\":\"unknown\""), "{lines}");
        assert!(!supervisor.conversations[0].quarantined);
        supervisor.conversations[0].quarantined = true;
        supervisor.on_violation(4242, Some(0), "框太大".as_bytes());
        assert!(std::fs::read_to_string(&audit)
            .unwrap()
            .contains("\"role\":\"conversation\""));
    }

    /// 組合行程跟葉子一樣在身分表上：`Role::Composition`、自己的 token 與序號、綁的那條 thread；隔離之後不再發。宿主重起後整張表重送靠 `identities`。
    #[test]
    fn a_composition_has_its_own_entry_on_the_identity_table() {
        let (mut supervisor, ..) = with_a_pair("grant", PairState::Bound);
        supervisor.compositions[0].token = b"tok".to_vec();
        supervisor.compositions[0].generation = 7;
        assert!(supervisor.identities().any(|pid| pid == COMPOSITION));
        assert_eq!(
            supervisor.grant_of(COMPOSITION),
            Some(HostCommand::Grant {
                pid: u32::try_from(COMPOSITION).unwrap(),
                generation: 7,
                token: b"tok".to_vec(),
                role: Role::Composition,
                thread: b"t".to_vec(),
            })
        );
        supervisor.compositions[0].quarantined = true;
        assert_eq!(supervisor.grant_of(COMPOSITION), None);
    }

    /// 宿主斷了組合行程的連線：隔離它到結束，稽核記 `composition`；序號對不上的（上一個行程的）不隔離。
    #[test]
    fn a_composition_the_host_cut_off_is_quarantined_and_audited_as_composition() {
        let (mut supervisor, audit, _) = with_a_pair("violate", PairState::Bound);
        supervisor.compositions[0].generation = 7;
        supervisor.on_violation(
            u32::try_from(COMPOSITION).unwrap(),
            Some(6),
            "舊的".as_bytes(),
        );
        assert!(!supervisor.compositions[0].quarantined);
        supervisor.on_violation(
            u32::try_from(COMPOSITION).unwrap(),
            Some(7),
            "框太大".as_bytes(),
        );
        assert!(supervisor.compositions[0].quarantined);
        let lines = std::fs::read_to_string(&audit).unwrap();
        let line = lines.lines().find(|l| l.contains("框太大")).unwrap();
        assert!(line.contains("\"role\":\"composition\""), "{lines}");
    }

    /// 前台加兩對（a、b）。兩個角色都有兩個行程，挑錯行程、挑成同角色的第一個，都看得出來；pid 與序號各不相同。
    struct Identity {
        pid: libc::pid_t,
        generation: u32,
        role: Role,
        name: &'static str,
        thread: &'static str,
    }

    const IDENTITIES: [Identity; 5] = {
        const fn identity(
            pid: libc::pid_t,
            role: Role,
            name: &'static str,
            thread: &'static str,
        ) -> Identity {
            Identity {
                pid,
                generation: pid as u32 % 100,
                role,
                name,
                thread,
            }
        }
        [
            identity(4211, Role::Front, "front", ""),
            identity(4212, Role::Conversation, "conversation", "a"),
            identity(4213, Role::Composition, "composition", "a"),
            identity(4214, Role::Conversation, "conversation", "b"),
            identity(4215, Role::Composition, "composition", "b"),
        ]
    };

    /// 對手是自己的通道：監督行程送出去的讀得回來，寫進去的就是對手送來的。
    fn looped(pid: libc::pid_t) -> Proc {
        let (read, write) = std::os::unix::net::UnixStream::pair().unwrap();
        Proc::new(
            pid,
            process::Chan::from_fds(read.into(), write.into(), 1024),
        )
    }

    /// 起好 [`IDENTITIES`] 與宿主的監督行程，每個行程的 token 是自己的 pid。
    fn with_every_identity(audit: &Path) -> Supervisor {
        let mut supervisor = assembled("r", "/bin/true", &[], audit);
        for who in &IDENTITIES {
            let token = who.pid.to_string().into_bytes();
            let thread = Some(who.thread.as_bytes().to_vec());
            match who.role {
                Role::Front => {
                    supervisor.front = Some(looped(who.pid));
                    supervisor.front_token = token;
                    supervisor.front_generation = who.generation;
                }
                Role::Conversation => {
                    let mut leaf = conversation(who.pid, who.generation, false);
                    leaf.token = token;
                    leaf.thread = thread;
                    supervisor.conversations.push(leaf);
                }
                Role::Composition => {
                    let mut own = Composition::staged(looped(who.pid), thread, PairState::Bound);
                    own.token = token;
                    own.generation = who.generation;
                    supervisor.compositions.push(own);
                }
            }
        }
        let mut proc = looped(4216);
        proc.hello = true;
        supervisor.host = Some(Host {
            proc,
            ready: true,
            started: Instant::now(),
            timed_out: false,
            config_broken: None,
        });
        supervisor
    }

    fn sent_to_host(supervisor: &mut Supervisor) -> Vec<HostCommand> {
        let chan = &mut supervisor.host.as_mut().unwrap().proc.chan;
        let frames = chan.receive().unwrap();
        frames
            .iter()
            .map(|frame| crate::supervisor_protocol::decode_host_command(frame).unwrap())
            .collect()
    }

    /// 宿主重起、送 `ready`：重送的整張表剛好是 `quarantined` 各一筆 `quarantine`、其他人各一筆自己的 `grant`，最後才是 `synced`。
    fn assert_resent_table(supervisor: &mut Supervisor, quarantined: &[libc::pid_t]) {
        let host = supervisor.host.as_mut().unwrap();
        host.ready = false;
        let ready = crate::supervisor_protocol::encode_host_report(&HostReport::Ready);
        host.proc.chan.send(&ready);
        supervisor.on_host_readable();
        let mut table = sent_to_host(supervisor);
        assert_eq!(table.pop(), Some(HostCommand::Synced));
        let pid_of = |command: &HostCommand| match command {
            HostCommand::Grant { pid, .. } | HostCommand::Quarantine { pid } => *pid,
            other => panic!("表裡不該有 {other:?}"),
        };
        table.sort_by_key(pid_of);
        let expected: Vec<HostCommand> = IDENTITIES
            .iter()
            .map(|who| {
                let pid = u32::try_from(who.pid).unwrap();
                if quarantined.contains(&who.pid) {
                    return HostCommand::Quarantine { pid };
                }
                HostCommand::Grant {
                    pid,
                    generation: who.generation,
                    token: who.pid.to_string().into_bytes(),
                    role: who.role,
                    thread: who.thread.as_bytes().to_vec(),
                }
            })
            .collect();
        assert_eq!(table, expected, "已隔離 {quarantined:?}");
    }

    /// 稽核的 `protocol` 那幾行，去掉時間。
    fn protocol_lines(audit: &Path) -> Vec<String> {
        audit_lines(audit)
            .iter()
            .filter_map(|line| line.split_once("\"event\":\"protocol\","))
            .map(|(_, rest)| rest.to_string())
            .collect()
    }

    fn protocol_line(pid: libc::pid_t, role: &str, thread: &str, reason: &str) -> String {
        format!(
            "\"pid\":{pid},\"role\":\"{role}\",\"thread\":\"{thread}\",\"reason\":\"{reason}\"}}"
        )
    }

    /// 前台、對話行程、組合行程一個接一個違規（正著一輪，倒著、宿主還沒 `ready` 一輪）。每一步之間對每個行程報一遍不該隔離任何人的回報：不是我們的 pid
    /// （帶別人的序號、0，或 `unregistered`）、舊序號、序號 0、`unregistered`，已隔離的另外再報一次它自己的序號。
    /// 只有對得上的那一個被隔離，它的稽核與 `quarantine` 都只有剛隔離那一次；對不上的每次一行 `unknown`。
    #[test]
    fn a_report_quarantines_only_the_process_it_names_whatever_its_role() {
        const STRANGER: libc::pid_t = 4299;
        const STALE: u32 = 99;
        fn harmless(supervisor: &mut Supervisor, quarantined: &[libc::pid_t]) -> Vec<String> {
            let mut expected = Vec::new();
            let unknown = |pid| protocol_line(pid, "unknown", "", "無關");
            let reason = "無關".as_bytes();
            let stranger = STRANGER as u32;
            for generation in IDENTITIES.iter().map(|who| who.generation).chain([0]) {
                supervisor.on_violation(stranger, Some(generation), reason);
                expected.push(unknown(STRANGER));
            }
            supervisor.on_unregistered(stranger, 1, reason);
            expected.push(unknown(STRANGER));
            for who in &IDENTITIES {
                let pid = who.pid as u32;
                supervisor.on_violation(pid, Some(STALE), reason);
                expected.push(unknown(who.pid));
                supervisor.on_violation(pid, Some(0), reason);
                supervisor.on_unregistered(pid, 1, reason);
                if quarantined.contains(&who.pid) {
                    supervisor.on_violation(pid, Some(who.generation), reason);
                } else {
                    expected.push(unknown(who.pid));
                }
            }
            expected
        }

        let dir = temp("every-role");
        for ready in [true, false] {
            let audit = dir.join(format!("audit-{ready}.jsonl"));
            let mut supervisor = with_every_identity(&audit);
            let mut order: Vec<&Identity> = IDENTITIES.iter().collect();
            if !ready {
                order.reverse();
            }
            let mut quarantined = Vec::new();
            let mut expected = harmless(&mut supervisor, &quarantined);
            assert_eq!(protocol_lines(&audit), expected);
            assert_eq!(sent_to_host(&mut supervisor), [], "沒有人違規");
            assert_resent_table(&mut supervisor, &quarantined);
            for who in order {
                let pid = u32::try_from(who.pid).unwrap();
                supervisor.host.as_mut().unwrap().ready = ready;
                supervisor.on_violation(pid, Some(who.generation), "違規".as_bytes());
                quarantined.push(who.pid);
                expected.push(protocol_line(who.pid, who.name, who.thread, "違規"));
                expected.extend(harmless(&mut supervisor, &quarantined));
                assert_eq!(protocol_lines(&audit), expected, "已隔離 {quarantined:?}");
                let sent = sent_to_host(&mut supervisor);
                if ready {
                    assert_eq!(sent, [HostCommand::Quarantine { pid }]);
                } else {
                    assert_eq!(sent, [], "還沒 ready 的等整張表");
                }
                assert_resent_table(&mut supervisor, &quarantined);
            }
        }
    }

    /// 宿主正在停：違規照樣隔離、照樣寫稽核，但不再往它送 `quarantine`。
    #[test]
    fn a_violation_sends_nothing_to_a_host_that_is_stopping() {
        let audit = temp("stopping-host").join("audit.jsonl");
        let mut supervisor = with_every_identity(&audit);
        // 寫端留著沒關：送了就讀得到。
        supervisor.host.as_mut().unwrap().proc.stop = Some((Step::Eof, None));
        for who in &IDENTITIES {
            supervisor.on_violation(who.pid as u32, Some(who.generation), "違規".as_bytes());
            assert!(supervisor.quarantined(who.pid), "{}", who.pid);
        }
        assert_eq!(sent_to_host(&mut supervisor), []);
        assert_eq!(
            protocol_lines(&audit),
            IDENTITIES.map(|who| protocol_line(who.pid, who.name, who.thread, "違規"))
        );
    }

    /// 前台重起：新的那個不繼承隔離，在身分表上有自己的一筆；上一個前台的序號對它來說是舊的。
    #[test]
    fn a_restarted_front_does_not_inherit_the_quarantine_or_the_generation() {
        let audit = temp("front-again").join("audit.jsonl");
        let mut supervisor = assembled("r", "/bin/true", &[], &audit);
        supervisor.args.front = "/bin/sh".into();
        supervisor.start_front();
        let (first, stale) = (
            supervisor.front.take().unwrap(),
            supervisor.front_generation,
        );
        supervisor.front_quarantined = true;
        supervisor.start_front();
        let again = supervisor.front.as_ref().unwrap().pid;
        assert!(supervisor.grant_of(again).is_some());
        supervisor.on_violation(again as u32, Some(stale), "舊的".as_bytes());
        assert_eq!(
            protocol_lines(&audit),
            [protocol_line(again, "unknown", "", "舊的")]
        );
        assert!(supervisor.grant_of(again).is_some());
        for pid in [first.pid, again] {
            // SAFETY：這兩個是這條測試自己起的子行程，還沒收屍。
            unsafe {
                libc::kill(pid, libc::SIGKILL);
                libc::waitpid(pid, std::ptr::null_mut(), 0);
            }
        }
    }

    #[test]
    fn a_quarantined_composition_gives_back_its_mcp_probes_and_gets_no_more() {
        let (mut supervisor, ..) = with_a_pair("probe-quarantine", PairState::Bound);
        supervisor.compositions[0].generation = 7;
        supervisor.compositions[0].proc.hello = true;
        supervisor.mcp_probe(1, b"docs".to_vec());
        assert_eq!(supervisor.mcp_probes[0].handed_to, Some(COMPOSITION));
        supervisor.on_violation(
            u32::try_from(COMPOSITION).unwrap(),
            Some(7),
            "框太大".as_bytes(),
        );
        assert_eq!(supervisor.mcp_probes[0].handed_to, None);
        supervisor.mcp_probe(2, b"docs".to_vec());
        assert!(supervisor
            .mcp_probes
            .iter()
            .all(|probe| probe.handed_to.is_none()));
    }

    /// 宿主拒了一次 `call`：稽核一行 `denied`，帶角色、thread、被叫的服務與方法；不隔離、不撤身分；序號對不上現在行程的記 `unknown`。
    #[test]
    fn a_denied_call_is_audited_without_quarantining() {
        let (mut supervisor, audit, _) = with_a_pair("denied", PairState::Bound);
        supervisor.conversations[0].generation = 5;
        supervisor.on_denied(u32::try_from(LEAF).unwrap(), 5, b"mcp/client", b"open");
        supervisor.on_denied(u32::try_from(LEAF).unwrap(), 4, b"mcp/client", b"call");
        assert!(!supervisor.conversations[0].quarantined);
        let lines = std::fs::read_to_string(&audit).unwrap();
        let denied: Vec<&str> = lines
            .lines()
            .filter(|l| l.contains("\"event\":\"denied\""))
            .collect();
        assert_eq!(denied.len(), 2, "{lines}");
        assert!(
            denied[0].contains("\"role\":\"conversation\"")
                && denied[0].contains("\"thread\":\"t\""),
            "{lines}"
        );
        assert!(
            denied[0].contains("\"service\":\"mcp/client\"")
                && denied[0].contains("\"method\":\"open\""),
            "{lines}"
        );
        assert!(denied[1].contains("\"role\":\"unknown\""), "{lines}");
    }

    /// 不存在的 pid：`kill_now` 對它的群組送訊號只會拿到 ESRCH。
    const LEAF: libc::pid_t = libc::pid_t::MAX - 1;
    const COMPOSITION: libc::pid_t = libc::pid_t::MAX - 2;
    const KILLED: Exit = Exit {
        code: None,
        signal: Some(libc::SIGKILL),
    };

    /// 手上有一對（序號 1）走到 `state` 的監督行程：有葉子，thread 是 `t`（[`PairState::Ready`] 是預熱池裡的，沒有 thread）。
    /// 兩個行程的 pid 都是假的，`oom_kill` 讀 `events` 這個檔。
    fn with_a_pair(tag: &str, state: PairState) -> (Supervisor, PathBuf, PathBuf) {
        let dir = temp(tag);
        let audit = dir.join("audit.jsonl");
        let events = dir.join("memory.events");
        std::fs::write(&events, "oom_kill 0\n").unwrap();
        let flags = ["--composition", "/bin/true", "--warm", "0"];
        let run = dir.join("run");
        let mut supervisor = assembled(run.to_str().unwrap(), "/bin/true", &flags, &audit);
        supervisor.oom = OomCounter::at(Some(events.clone()));
        let (read, write) = std::os::unix::net::UnixStream::pair().unwrap();
        let thread = (state != PairState::Ready).then(|| b"t".to_vec());
        supervisor.compositions.push(Composition::staged(
            Proc::new(
                COMPOSITION,
                process::Chan::from_fds(
                    std::os::fd::OwnedFd::from(read),
                    std::os::fd::OwnedFd::from(write),
                    1024,
                ),
            ),
            thread.clone(),
            state,
        ));
        let mut leaf = conversation(LEAF, 1, false);
        leaf.pair = Some(1);
        leaf.thread = thread;
        leaf.phase = match state {
            PairState::Starting { .. } | PairState::Refilling { .. } => Phase::Starting,
            PairState::Ready => Phase::Warm,
            PairState::Binding => Phase::Binding,
            PairState::Bound => Phase::Up,
            PairState::Leafless { .. } => panic!("Leafless 沒有葉子：從 Bound 殺掉葉子走到"),
        };
        supervisor.conversations.push(leaf);
        supervisor.check_pairs();
        (supervisor, audit, events)
    }

    /// 現在才補了葉子、在等 `ready` 的狀態。
    fn refilling() -> PairState {
        PairState::Refilling {
            since: Instant::now(),
        }
    }

    fn audit_lines(audit: &Path) -> Vec<String> {
        std::fs::read_to_string(audit)
            .unwrap()
            .lines()
            .map(String::from)
            .collect()
    }

    fn walk_shutdown(supervisor: &mut Supervisor) -> Vec<ShutdownStage> {
        const HOST: libc::pid_t = libc::pid_t::MAX - 4;
        const CLEAN: Exit = Exit {
            code: Some(0),
            signal: None,
        };
        front_events(supervisor);
        let (read, write) = std::os::unix::net::UnixStream::pair().unwrap();
        supervisor.host = Some(Host {
            proc: Proc::new(
                HOST,
                process::Chan::from_fds(
                    std::os::fd::OwnedFd::from(read),
                    std::os::fd::OwnedFd::from(write),
                    1024,
                ),
            ),
            ready: true,
            started: Instant::now(),
            timed_out: false,
            config_broken: None,
        });
        supervisor.begin_shutdown(0);
        let after_admission = Instant::now() + supervisor.args.admission_timeout * 2;
        let mut walked = Vec::new();
        for _ in 0..8 {
            if let Some(code) = supervisor.advance_shutdown(after_admission) {
                assert_eq!(code, 0);
                assert!(
                    supervisor.conversations.is_empty()
                        && supervisor.compositions.is_empty()
                        && supervisor.host.is_none()
                        && supervisor.front.is_none(),
                    "還有行程沒收就結束：已走 {walked:?}"
                );
                return walked;
            }
            let mut stopping: Vec<(ShutdownStage, Vec<libc::pid_t>)> = Vec::new();
            let conversations: Vec<_> = supervisor
                .conversations
                .iter()
                .filter(|c| c.proc.stop.is_some())
                .map(|c| c.proc.pid)
                .collect();
            let compositions: Vec<_> = supervisor
                .compositions
                .iter()
                .filter(|c| c.proc.stop.is_some())
                .map(|c| c.proc.pid)
                .collect();
            for (stage, pids) in [
                (ShutdownStage::Conversation, conversations),
                (ShutdownStage::Composition, compositions),
            ] {
                if !pids.is_empty() {
                    stopping.push((stage, pids));
                }
            }
            if let Some(host) = supervisor.host.as_ref().filter(|h| h.proc.stop.is_some()) {
                stopping.push((ShutdownStage::Host, vec![host.proc.pid]));
            }
            if let Some(front) = supervisor.front.as_ref().filter(|f| f.stop.is_some()) {
                stopping.push((ShutdownStage::Front, vec![front.pid]));
            }
            let [(stage, pids)] = stopping.as_slice() else {
                panic!("一輪要剛好在收一段：{stopping:?}，已走 {walked:?}");
            };
            walked.push(*stage);
            for &pid in pids {
                supervisor.on_exit(pid, CLEAN);
            }
        }
        panic!("停不完：已走 {walked:?}");
    }

    #[test]
    fn a_paired_shutdown_walks_the_paired_ladder() {
        let (mut supervisor, ..) = with_a_pair("ladder-paired", PairState::Bound);
        assert_eq!(walk_shutdown(&mut supervisor), PAIRED_SHUTDOWN_LADDER);
    }

    #[test]
    fn a_composition_without_a_leaf_does_not_wait_for_other_pairs_leaves() {
        let (mut supervisor, ..) = with_a_pair("ladder-leafless", PairState::Bound);
        let (read, write) = std::os::unix::net::UnixStream::pair().unwrap();
        let mut starting = Composition::staged(
            Proc::new(
                libc::pid_t::MAX - 5,
                process::Chan::from_fds(
                    std::os::fd::OwnedFd::from(read),
                    std::os::fd::OwnedFd::from(write),
                    1024,
                ),
            ),
            None,
            PairState::Starting {
                since: Instant::now(),
            },
        );
        starting.serial = 2;
        supervisor.compositions.push(starting);
        supervisor.check_pairs();
        supervisor.begin_shutdown(0);
        assert!(supervisor.advance_shutdown(Instant::now()).is_none());
        assert!(supervisor.conversations[0].proc.stop.is_some());
        assert!(supervisor.compositions[0].proc.stop.is_none());
        assert!(supervisor.compositions[1].proc.stop.is_some());
    }

    #[test]
    fn shutdown_leaves_the_cause_of_a_composition_already_collected() {
        let (mut supervisor, ..) = with_a_pair(
            "ladder-collected",
            PairState::Starting {
                since: Instant::now(),
            },
        );
        supervisor.conversations.clear();
        let earlier = Instant::now();
        supervisor.compositions[0].collect(earlier, supervisor.args.eof_grace);
        supervisor.begin_shutdown(0);
        assert!(supervisor.advance_shutdown(Instant::now()).is_none());
        let composition = &supervisor.compositions[0];
        assert!(composition.peer && composition.cause.is_none());
        assert_eq!(
            composition.proc.stop,
            Some((Step::Eof, Some(earlier + supervisor.args.eof_grace)))
        );
    }

    #[test]
    fn an_unpaired_shutdown_walks_the_unpaired_ladder() {
        let dir = temp("ladder-unpaired");
        let mut supervisor = assembled("r", "/bin/true", &[], &dir.join("audit.jsonl"));
        supervisor.conversations.push(conversation(LEAF, 1, false));
        assert_eq!(walk_shutdown(&mut supervisor), SHUTDOWN_LADDER);
    }

    #[test]
    fn shutdown_skips_eof_only_for_a_conversation_still_starting() {
        let since = Instant::now();
        let step = |s: &Supervisor| s.conversations[0].proc.stop;

        let (mut starting, _, _) = with_a_pair("term-starting", PairState::Starting { since });
        starting.shutting_down = true;
        let term = Some((Step::Term, Some(since + starting.args.term_grace)));
        starting.advance_shutdown(since);
        assert_eq!(step(&starting), term);
        starting.advance_shutdown(since + Duration::from_millis(1));
        assert_eq!(step(&starting), term);

        let (mut ready, _, _) = with_a_pair("term-ready", PairState::Ready);
        ready.shutting_down = true;
        ready.advance_shutdown(since);
        let eof = Some((Step::Eof, Some(since + ready.args.eof_grace)));
        assert_eq!(step(&ready), eof);
    }

    /// 葉子被核心 OOM kill、組合行程接著被連帶收掉（最後也是 SIGKILL）：那一次 `oom_kill` 記在葉子，連帶收的那一行是 `peer`、不進死因累計。
    #[test]
    fn a_host_oom_of_the_leaf_stays_with_the_leaf_when_the_composition_follows() {
        let (mut supervisor, audit, events) = with_a_pair("oom-leaf", PairState::Binding);
        std::fs::write(&events, "oom_kill 1\n").unwrap();
        supervisor.on_exit(LEAF, KILLED);
        assert!(supervisor.compositions[0].peer);
        supervisor.on_exit(COMPOSITION, KILLED);
        let lines = audit_lines(&audit);
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!(
            lines[0].contains("\"role\":\"conversation\"")
                && lines[0].contains("\"cause\":\"host-oom\"")
                && lines[0].contains("\"pair\":1"),
            "{lines:?}"
        );
        assert!(
            lines[1].contains("\"role\":\"composition\"")
                && lines[1].contains("\"cause\":\"peer\"")
                && lines[1].contains("\"pair\":1"),
            "{lines:?}"
        );
        assert_eq!(supervisor.deaths[DeathCause::HostOom as usize - 1], 1);
        assert_eq!(supervisor.deaths.iter().sum::<u32>(), 1);
    }

    /// 組合行程被核心 OOM kill、葉子被連帶 SIGKILL：那一次記在組合行程，葉子那一行是 `peer`、不進死因累計。
    #[test]
    fn a_host_oom_of_the_composition_is_not_claimed_by_the_leaf_it_takes_down() {
        let (mut supervisor, audit, events) = with_a_pair("oom-composition", PairState::Bound);
        std::fs::write(&events, "oom_kill 1\n").unwrap();
        supervisor.on_exit(COMPOSITION, KILLED);
        assert!(supervisor.conversations[0].peer);
        assert_eq!(
            supervisor.conversations[0].proc.stop,
            Some((Step::Kill, None))
        );
        assert_eq!(supervisor.live(), 1, "葉子還沒收完，名額還佔著");
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(supervisor.live(), 0);
        let lines = audit_lines(&audit);
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!(
            lines[0].contains("\"role\":\"composition\"")
                && lines[0].contains("\"cause\":\"host-oom\""),
            "{lines:?}"
        );
        assert!(
            lines[1].contains("\"role\":\"conversation\"")
                && lines[1].contains("\"cause\":\"peer\""),
            "{lines:?}"
        );
        assert_eq!(supervisor.deaths[DeathCause::HostOom as usize - 1], 1);
        assert_eq!(supervisor.deaths.iter().sum::<u32>(), 1);
    }

    /// 葉子已經在收（這裡是停住被殺）時組合行程先死：這一對只進一次死因累計，是葉子的；組合行程那一行照它自己的死因寫稽核。
    #[test]
    fn a_composition_that_dies_while_the_leaf_is_being_collected_is_not_counted_twice() {
        let (mut supervisor, audit, _) = with_a_pair("once", PairState::Bound);
        supervisor.conversations[0].cause = Some(DeathCause::Stalled);
        supervisor.conversations[0].proc.kill_now();
        supervisor.on_exit(
            COMPOSITION,
            Exit {
                code: Some(1),
                signal: None,
            },
        );
        assert!(!supervisor.conversations[0].peer);
        assert_eq!(supervisor.deaths.iter().sum::<u32>(), 0);
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(supervisor.live(), 0);
        let lines = audit_lines(&audit);
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!(
            lines[0].contains("\"role\":\"composition\"")
                && lines[0].contains("\"cause\":\"crash\""),
            "{lines:?}"
        );
        assert!(lines[1].contains("\"cause\":\"stalled\""), "{lines:?}");
        assert_eq!(supervisor.deaths[DeathCause::Stalled as usize - 1], 1);
        assert_eq!(supervisor.deaths.iter().sum::<u32>(), 1);
    }

    /// 葉子死了、組合行程留著，之後停機收掉它：這一對只進一次死因累計，是葉子的；組合行程那一行照它自己的死因寫稽核。
    #[test]
    fn a_composition_kept_after_its_leaf_died_is_not_counted_again() {
        let (mut supervisor, audit, _) = with_a_pair("kept", PairState::Bound);
        supervisor.on_exit(LEAF, KILLED);
        assert!(matches!(
            supervisor.compositions[0].state(),
            PairState::Leafless { .. }
        ));
        assert_eq!(supervisor.deaths.iter().sum::<u32>(), 1);
        supervisor.compositions[0].cause = Some(DeathCause::Shutdown);
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(supervisor.live(), 0);
        let lines = audit_lines(&audit);
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!(
            lines[1].contains("\"role\":\"composition\"")
                && lines[1].contains("\"cause\":\"shutdown\""),
            "{lines:?}"
        );
        assert_eq!(supervisor.deaths[DeathCause::Crash as usize - 1], 1);
        assert_eq!(supervisor.deaths.iter().sum::<u32>(), 1);
    }

    /// 外部停止訊號開始的停機：第一輪開始停機、不殺；第二輪才當場 SIGKILL。
    #[test]
    fn a_stop_signal_that_starts_the_shutdown_kills_only_on_the_second_round() {
        let (mut supervisor, _, _) = with_a_pair("stop-external", PairState::Bound);
        supervisor.on_stop_signal();
        assert!(supervisor.shutting_down);
        assert_eq!(supervisor.conversations[0].cause, None);
        supervisor.on_stop_signal();
        assert_eq!(
            supervisor.conversations[0].cause,
            Some(DeathCause::Shutdown)
        );
        assert_eq!(supervisor.exit_code, 0);
    }

    /// 內部觸發的停機（這裡用 `begin_shutdown(4)`）之後，第一輪外部停止訊號照梯度走、不殺；第二輪才當場 SIGKILL。結束碼還是內部記的 4。
    #[test]
    fn the_first_stop_signal_after_an_internal_shutdown_does_not_kill() {
        let (mut supervisor, _, _) = with_a_pair("stop-internal", PairState::Bound);
        supervisor.begin_shutdown(4);
        supervisor.on_stop_signal();
        assert_eq!(supervisor.conversations[0].cause, None);
        assert_eq!(supervisor.compositions[0].cause, None);
        supervisor.on_stop_signal();
        assert_eq!(
            supervisor.conversations[0].cause,
            Some(DeathCause::Shutdown)
        );
        assert_eq!(supervisor.exit_code, 4);
    }

    /// 停機中，還沒有死因的一對被 [`Supervisor::kill_children`] 當場殺掉：兩邊都記 `shutdown`，不管誰先收屍，
    /// 這一對只進一次死因累計，進 `shutdown` 那一格；已經有死因的不蓋。
    #[test]
    fn killing_every_child_records_shutdown_without_overwriting_a_cause() {
        for leaf_first in [true, false] {
            let (mut supervisor, audit, _) = with_a_pair("kill-children", PairState::Bound);
            supervisor.shutting_down = true;
            supervisor.kill_children();
            assert_eq!(
                supervisor.conversations[0].cause,
                Some(DeathCause::Shutdown)
            );
            assert_eq!(supervisor.compositions[0].cause, Some(DeathCause::Shutdown));
            if leaf_first {
                supervisor.on_exit(LEAF, KILLED);
                supervisor.on_exit(COMPOSITION, KILLED);
            } else {
                supervisor.on_exit(COMPOSITION, KILLED);
                supervisor.on_exit(LEAF, KILLED);
            }
            assert_eq!(audit_lines(&audit).len(), 2);
            assert_eq!(supervisor.deaths[DeathCause::Shutdown as usize - 1], 1);
            assert_eq!(supervisor.deaths.iter().sum::<u32>(), 1, "{leaf_first}");
        }

        let (mut supervisor, _, _) = with_a_pair("kill-children-decided", PairState::Bound);
        supervisor.conversations[0].cause = Some(DeathCause::Evicted);
        supervisor.compositions[0].cause = Some(DeathCause::Stalled);
        supervisor.kill_children();
        assert_eq!(supervisor.conversations[0].cause, Some(DeathCause::Evicted));
        assert_eq!(supervisor.compositions[0].cause, Some(DeathCause::Stalled));
    }

    /// 預熱池裡的一對兩個行程都已經在收（停機中再收到訊號）、葉子先收屍：組合行程沒被標成連帶收，這一對照樣只進一次死因累計。
    #[test]
    fn a_warm_pair_killed_together_is_counted_once() {
        let (mut supervisor, audit, _) = with_a_pair("warm-once", PairState::Ready);
        supervisor.compositions[0].cause = Some(DeathCause::Shutdown);
        supervisor.conversations[0].cause = Some(DeathCause::Shutdown);
        supervisor.compositions[0].proc.kill_now();
        supervisor.conversations[0].proc.kill_now();
        supervisor.on_exit(LEAF, KILLED);
        assert!(!supervisor.compositions[0].peer);
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(audit_lines(&audit).len(), 2);
        assert_eq!(supervisor.deaths[DeathCause::Shutdown as usize - 1], 1);
        assert_eq!(supervisor.deaths.iter().sum::<u32>(), 1);
    }

    /// [`Supervisor::will_tell_down`]：被連帶收的葉子、葉子那一側算過死因的組合行程、逐出正在收的葉子與它的組合行程都不算；
    /// 停機時排著的 thread 靠它決定要不要等。
    #[test]
    fn will_tell_down_skips_peer_told_and_evicted() {
        let (mut supervisor, _, _) = with_a_pair("tell", PairState::Bound);
        let thread = supervisor.compositions[0].thread.clone().unwrap();
        supervisor.conversations[0].thread = Some(thread.clone());
        assert!(supervisor.will_tell_down(&thread));
        // 組合行程先死：`down` 回過了，葉子被連帶收。
        supervisor.on_exit(COMPOSITION, KILLED);
        assert!(supervisor.has_process(&thread));
        assert!(!supervisor.will_tell_down(&thread));

        let (mut supervisor, _, _) = with_a_pair("told", PairState::Binding);
        let thread = supervisor.compositions[0].thread.clone().unwrap();
        supervisor.conversations[0].thread = Some(thread.clone());
        // 葉子先死、整對收：`down` 回過了，組合行程還在收。
        supervisor.on_exit(LEAF, KILLED);
        assert!(supervisor.has_process(&thread));
        assert!(!supervisor.will_tell_down(&thread));

        let (mut supervisor, _, _) = with_a_pair("kept-told", PairState::Bound);
        let thread = supervisor.compositions[0].thread.clone().unwrap();
        supervisor.conversations[0].thread = Some(thread.clone());
        // 葉子先死、組合行程留著：`down` 回過了，組合行程沒被標成連帶收。
        supervisor.on_exit(LEAF, KILLED);
        assert!(!supervisor.compositions[0].peer);
        assert!(!supervisor.will_tell_down(&thread));

        let (mut supervisor, _, _) = with_a_pair("stopping", PairState::Bound);
        let thread = supervisor.compositions[0].thread.clone().unwrap();
        supervisor.conversations[0].thread = Some(thread.clone());
        let grace = supervisor.args.eof_grace;
        // 葉子自己壞掉、正在收：收完回的 `down` 就是回答。
        supervisor.conversations[0].cause = Some(DeathCause::Stalled);
        supervisor.conversations[0].begin_stop(Instant::now(), grace);
        assert!(supervisor.will_tell_down(&thread));
        // 逐出、正在收：回的是 `down(evicted)`，葉子與等它收完的組合行程都不算。
        supervisor.conversations[0].cause = Some(DeathCause::Evicted);
        assert!(!supervisor.will_tell_down(&thread));
        // 不成對的也一樣。
        supervisor.conversations[0].pair = None;
        supervisor.compositions.clear();
        assert!(!supervisor.will_tell_down(&thread));
        supervisor.conversations[0].cause = Some(DeathCause::Stalled);
        assert!(supervisor.will_tell_down(&thread));
    }

    /// 上一則 `bind` 回過 `bound`、葉子自己壞掉：組合行程留著；還沒回 `bound` 的整對收。
    #[test]
    fn the_composition_outlives_the_leaf_only_after_bound() {
        let (mut supervisor, _, _) = with_a_pair("keep", PairState::Bound);
        supervisor.on_exit(LEAF, KILLED);
        let composition = &supervisor.compositions[0];
        assert!(matches!(composition.state(), PairState::Leafless { .. }));
        assert!(composition.proc.stop.is_none());
        let (mut supervisor, _, _) = with_a_pair("collect", PairState::Binding);
        supervisor.on_exit(LEAF, KILLED);
        let composition = &supervisor.compositions[0];
        assert_eq!(composition.state(), PairState::Ready);
        assert!(composition.proc.stop.is_some());
    }

    /// [`Supervisor::check_pairs`] 擋得住兩邊對不上的：組合行程回過 `bound`，葉子卻不是 `Up`。
    #[test]
    #[should_panic(expected = "葉子的 phase 跟一對的狀態不同")]
    fn check_pairs_rejects_a_bound_pair_whose_leaf_is_not_up() {
        let (mut supervisor, _, _) = with_a_pair("mismatch", PairState::Bound);
        supervisor.conversations[0].phase = Phase::Binding;
        supervisor.check_pairs();
    }

    /// 組合行程的一則 `ready` 進了管線、監督行程還沒讀（當成它已經送過 `hello`）。測試裡它的通道兩端接在一起，寫進去的下一次就讀得到。
    fn composition_ready_in_the_pipe(supervisor: &mut Supervisor) {
        let composition = &mut supervisor.compositions[0];
        composition.proc.hello = true;
        composition
            .proc
            .chan
            .send(&crate::supervisor_protocol::encode_conversation_report(
                &ConversationReport::Ready,
            ));
    }

    /// 組合行程送來一則 `ready`。
    fn composition_says_ready(supervisor: &mut Supervisor) {
        composition_ready_in_the_pipe(supervisor);
        supervisor.on_composition_readable(0);
    }

    /// 在等補起的葉子時（[`PairState::Refilling`]）不算它的沉默；`ready` 到了才送 `bind`、才起算。
    #[test]
    fn a_refilled_leaf_is_bound_when_its_ready_comes() {
        let (mut supervisor, _, _) = with_a_pair("refilling", refilling());
        let later = Instant::now() + Duration::from_secs(3600);
        supervisor.check_stalls(later, Duration::from_secs(1));
        assert!(supervisor.conversations[0].proc.stop.is_none());
        assert!(matches!(
            supervisor.compositions[0].state(),
            PairState::Refilling { .. }
        ));

        composition_says_ready(&mut supervisor);
        assert_eq!(supervisor.compositions[0].state(), PairState::Binding);
        let leaf = &supervisor.conversations[0];
        assert!(leaf.phase == Phase::Binding && leaf.heard_at.is_some());
    }

    /// 不在等補起的葉子時多出來的 `ready` 不理。`Binding`、`Bound` 時再送 `bind`，組合行程當場以協定錯誤結束；沒有葉子時送的會被它留著，
    /// 補葉子後的那一則 `bind` 就撞上。
    #[test]
    fn a_ready_nobody_waits_for_does_not_bind() {
        for (tag, state) in [
            ("stray-binding", PairState::Binding),
            ("stray-bound", PairState::Bound),
        ] {
            let (mut supervisor, _, _) = with_a_pair(tag, state);
            composition_says_ready(&mut supervisor);
            assert_eq!(supervisor.compositions[0].state(), state, "{tag}");
            assert!(supervisor.conversations[0].heard_at.is_none(), "{tag}");
        }
        // 葉子死了、還沒補：留著的組合行程收到的也不理。
        let (mut supervisor, _, _) = with_a_pair("stray-leafless", PairState::Bound);
        supervisor.on_exit(LEAF, KILLED);
        composition_says_ready(&mut supervisor);
        let composition = &supervisor.compositions[0];
        assert!(matches!(composition.state(), PairState::Leafless { .. }));
        assert!(composition.heard_at.is_none() && composition.proc.stop.is_none());
        // 補起的葉子登記完就死，監督行程收完它的屍才讀到組合行程替它送的 `ready`：不理。
        let (mut supervisor, _, _) = with_a_pair("stray-collected", refilling());
        let composition = &mut supervisor.compositions[0];
        composition.proc.hello = true;
        composition.heard_at = Some(Instant::now() - Duration::from_secs(1));
        composition
            .proc
            .chan
            .send(&crate::supervisor_protocol::encode_conversation_report(
                &ConversationReport::Ready,
            ));
        supervisor.on_exit(LEAF, KILLED);
        supervisor.on_composition_readable(0);
        let composition = &supervisor.compositions[0];
        assert_eq!(composition.state(), PairState::Ready);
        assert!(composition.proc.stop.is_some() && composition.cause.is_none());
        assert!(
            composition.max_silence >= Duration::from_secs(1),
            "那則 `ready` 沒有讀到"
        );
    }

    /// 沒有前台時接一個假的（通道兩端接在一起）並回空；有了就回上一次呼叫之後送給它的事件。
    fn front_events(supervisor: &mut Supervisor) -> Vec<FrontEvent> {
        if supervisor.front.is_none() {
            let (read, write) = std::os::unix::net::UnixStream::pair().unwrap();
            supervisor.front = Some(Proc::new(
                libc::pid_t::MAX - 3,
                process::Chan::from_fds(
                    std::os::fd::OwnedFd::from(read),
                    std::os::fd::OwnedFd::from(write),
                    1024,
                ),
            ));
            return Vec::new();
        }
        let front = supervisor.front.as_mut().unwrap();
        front.chan.flush();
        front
            .chan
            .receive()
            .unwrap()
            .iter()
            .map(|frame| crate::supervisor_protocol::decode_front_event(frame).unwrap())
            .collect()
    }

    #[test]
    fn an_mcp_probe_answer_for_an_old_front_is_not_given_to_the_new_one() {
        fn drain(supervisor: &mut Supervisor) {
            let chan = &mut supervisor.compositions[0].proc.chan;
            chan.flush();
            chan.receive().unwrap();
        }
        let (mut supervisor, ..) = with_a_pair("probe-ids", PairState::Bound);
        supervisor.compositions[0].proc.hello = true;
        front_events(&mut supervisor);
        supervisor.mcp_probe(1, b"a".to_vec());
        drain(&mut supervisor);
        let old = supervisor.mcp_probes[0].wire_id;
        let front = supervisor.front.as_ref().unwrap().pid;
        supervisor.on_exit(front, KILLED);
        front_events(&mut supervisor);
        supervisor.mcp_probe(1, b"b".to_vec());
        drain(&mut supervisor);
        let new = supervisor.mcp_probes[0].wire_id;
        assert_ne!(old, new);
        let chan = &mut supervisor.compositions[0].proc.chan;
        for (id, outcome) in [
            (
                old,
                McpProbeOutcome::Warning {
                    message: b"a".to_vec(),
                },
            ),
            (new, McpProbeOutcome::Ready),
        ] {
            chan.send(&crate::supervisor_protocol::encode_conversation_report(
                &ConversationReport::McpProbed {
                    request: id,
                    outcome,
                },
            ));
        }
        supervisor.on_composition_readable(0);
        assert_eq!(
            front_events(&mut supervisor),
            [FrontEvent::McpProbed {
                request: 1,
                outcome: McpProbeOutcome::Ready,
            }]
        );
        assert!(supervisor.mcp_probes.is_empty());
    }

    /// 被當場殺（不是逐出）、還沒收屍的對話行程或組合行程，這時來的 `ensure` 什麼都不回：收完回的 `down` 就是回答。前台重送 `ensure`
    /// 靠這件事得到回答，所以釘在這裡：不成對、成對的葉子、成對的組合行程三種。
    #[test]
    fn an_ensure_for_a_thread_being_collected_after_a_kill_is_not_answered() {
        let (mut supervisor, _) =
            with_an_unpaired_starter("ensure-killed", Some(b"t"), Instant::now());
        supervisor.conversations[0].phase = Phase::Up;
        supervisor.conversations[0].cause = Some(DeathCause::Memory);
        supervisor.conversations[0].proc.kill_now();
        front_events(&mut supervisor);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(front_events(&mut supervisor), []);
        assert!(supervisor.pending.is_empty());
        assert_eq!(supervisor.conversations.len(), 1, "當場起了新的");

        let (mut supervisor, _, _) = with_a_pair("ensure-killed-pair", PairState::Bound);
        supervisor.conversations[0].cause = Some(DeathCause::Memory);
        supervisor.conversations[0].proc.kill_now();
        front_events(&mut supervisor);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(front_events(&mut supervisor), []);
        assert!(supervisor.pending.is_empty());
        assert_eq!(supervisor.conversations.len(), 1, "當場起了新的葉子");
        assert_eq!(supervisor.compositions.len(), 1, "當場起了新的一對");

        // 組合行程被當場殺、還沒收屍：葉子還是 `Up`，靠 `composition_stopping` 不回 `up`，也不排隊。
        let (mut supervisor, _, _) = with_a_pair("ensure-killed-composition", PairState::Bound);
        supervisor.compositions[0].cause = Some(DeathCause::Stalled);
        supervisor.compositions[0].proc.kill_now();
        front_events(&mut supervisor);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(front_events(&mut supervisor), []);
        assert!(supervisor.pending.is_empty());
        assert_eq!(supervisor.conversations.len(), 1, "當場起了新的葉子");
        assert_eq!(supervisor.compositions.len(), 1, "當場起了新的一對");
    }

    /// 收屍送出 `down` 之後才來的 `ensure` 是新的請求：起新的對話行程（這裡名額夠）。前台重送 `ensure` 靠這件事得到回答。
    #[cfg(target_os = "linux")]
    #[test]
    fn an_ensure_after_the_down_starts_a_new_conversation_for_the_thread() {
        let (mut supervisor, _) =
            with_an_unpaired_starter("ensure-after-down", Some(b"t"), Instant::now());
        supervisor.conversations[0].phase = Phase::Up;
        supervisor.conversations[0].cause = Some(DeathCause::Memory);
        supervisor.conversations[0].proc.kill_now();
        front_events(&mut supervisor);
        supervisor.on_exit(LEAF, KILLED);
        only_down(&mut supervisor, b"t", DeathCause::Memory);
        assert!(supervisor.conversations.is_empty());
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(
            supervisor.conversations.len(),
            1,
            "{:?}",
            supervisor.pending
        );
        assert_ne!(supervisor.conversations[0].proc.pid, LEAF);
        assert_eq!(
            supervisor.conversations[0].thread.as_deref(),
            Some(&b"t"[..])
        );
    }

    /// 組合行程被當場殺、還沒收屍：葉子這時回 `busy`（或 `drain` 逾時）不回 `up`，排著的那條 thread 等到的是收屍之後的 `down`。
    #[test]
    fn a_leaf_whose_composition_is_being_collected_is_not_reported_up() {
        let (mut supervisor, _, _) = with_a_pair("not-drained", PairState::Bound);
        front_events(&mut supervisor);
        supervisor.conversations[0].idle_since = Some(Instant::now());
        supervisor.conversations[0].drain = Some(Instant::now());
        supervisor.pending.push((b"t".to_vec(), OpenMode::Run));
        supervisor.compositions[0].cause = Some(DeathCause::Stalled);
        supervisor.compositions[0].proc.kill_now();
        supervisor.not_drained(0);
        assert_eq!(front_events(&mut supervisor), []);
        assert!(supervisor.pending.is_empty());
        supervisor.on_exit(COMPOSITION, KILLED);
        only_down(&mut supervisor, b"t", DeathCause::Stalled);
    }

    /// 組合行程沒在收時照舊：葉子回 `busy`，排著的那條 thread 回 `up`。
    #[test]
    fn a_leaf_that_is_not_drained_is_reported_up() {
        let (mut supervisor, _, _) = with_a_pair("not-drained-up", PairState::Bound);
        front_events(&mut supervisor);
        supervisor.conversations[0].idle_since = Some(Instant::now());
        supervisor.conversations[0].drain = Some(Instant::now());
        supervisor.pending.push((b"t".to_vec(), OpenMode::Run));
        supervisor.not_drained(0);
        assert!(matches!(
            front_events(&mut supervisor)[..],
            [FrontEvent::Up { ref thread_id, .. }] if thread_id == b"t"
        ));
    }

    /// 成對、已 `up`、閒置很久的葉子；`collected` 為真時組合行程已經被當場殺、還沒收屍。
    fn an_idle_pair(tag: &str, collected: bool) -> Supervisor {
        let (mut supervisor, _, _) = with_a_pair(tag, PairState::Bound);
        front_events(&mut supervisor);
        supervisor.args.idle = Some(Duration::from_secs(60));
        supervisor.conversations[0].proc.hello = true;
        supervisor.conversations[0].idle_since =
            Instant::now().checked_sub(Duration::from_secs(3600));
        if collected {
            supervisor.compositions[0].cause = Some(DeathCause::Stalled);
            supervisor.compositions[0].proc.kill_now();
        }
        supervisor
    }

    fn the_leaf_reports(supervisor: &mut Supervisor, report: &ConversationReport) {
        supervisor.conversations[0].proc.chan.send(
            &crate::supervisor_protocol::encode_conversation_report(report),
        );
        supervisor.on_conversation_readable(0);
    }

    #[test]
    fn make_room_does_not_count_a_dying_warm_pair_twice() {
        let (mut supervisor, _, _) = with_a_pair("dying-warm-pair", PairState::Ready);
        front_events(&mut supervisor);
        supervisor.capacity = 1;
        supervisor.conversations[0].proc.kill_now();
        supervisor.pending.push((b"u".to_vec(), OpenMode::Run));
        supervisor.pending.push((b"v".to_vec(), OpenMode::Run));
        supervisor.make_room();
        assert_eq!(
            front_events(&mut supervisor),
            [FrontEvent::Capacity {
                thread_id: b"v".to_vec(),
                current: 1,
                limit: 1,
            }]
        );
        assert_eq!(supervisor.pending, [(b"u".to_vec(), OpenMode::Run)]);
    }

    #[test]
    fn a_leaf_of_a_collected_warm_pair_is_not_a_warm_failure() {
        let (mut supervisor, _, _) = with_a_pair("collected-warm-leaf-first", PairState::Ready);
        front_events(&mut supervisor);
        supervisor.capacity = 1;
        supervisor.pending.push((b"u".to_vec(), OpenMode::Run));
        supervisor.make_room();
        supervisor.on_exit(
            LEAF,
            Exit {
                code: Some(0),
                signal: None,
            },
        );
        assert!(supervisor.warm_retry_at.is_none());
        assert_eq!(supervisor.deaths, [0; DEATH_CAUSES]);
    }

    #[test]
    fn collecting_a_warm_pair_leaves_other_leaves_alone() {
        let (mut supervisor, _, _) = with_a_pair("warm-pair-other-leaf", PairState::Ready);
        front_events(&mut supervisor);
        let (read, write) = std::os::unix::net::UnixStream::pair().unwrap();
        let mut bound = Composition::staged(
            Proc::new(
                COMPOSITION - 10,
                process::Chan::from_fds(
                    std::os::fd::OwnedFd::from(read),
                    std::os::fd::OwnedFd::from(write),
                    1024,
                ),
            ),
            Some(b"b".to_vec()),
            PairState::Bound,
        );
        bound.serial = 2;
        supervisor.compositions.push(bound);
        let mut other = conversation(LEAF - 10, 1, false);
        other.pair = Some(2);
        other.thread = Some(b"b".to_vec());
        other.phase = Phase::Up;
        supervisor.conversations.push(other);
        supervisor.check_pairs();
        supervisor.capacity = 2;
        supervisor.pending.push((b"u".to_vec(), OpenMode::Run));
        supervisor.make_room();
        assert!(supervisor.conversations[0].peer);
        assert!(!supervisor.conversations[1].peer);
    }

    /// 組合行程被當場殺、還沒收屍：名額不夠時不選這一對的葉子逐出（它不會騰出名額，`drain` 只會多一個沒人收的等待）。
    #[test]
    fn make_room_does_not_evict_a_leaf_whose_composition_is_being_collected() {
        let mut supervisor = an_idle_pair("evict-make-room", true);
        // 兩條排著：組合行程在收算騰出一個，還差一個，才會去找可逐出的。
        supervisor.pending.push((b"u".to_vec(), OpenMode::Run));
        supervisor.pending.push((b"v".to_vec(), OpenMode::Run));
        supervisor.make_room();
        assert!(supervisor.conversations[0].drain.is_none());
    }

    /// 葉子已經被送了 `drain`、之後組合行程才被殺，這時葉子回 `drained`：不記 `evicted`、不收葉子；
    /// 組合行程收屍後前台只收到一則 `down`，死因是組合行程的。
    #[cfg(target_os = "linux")]
    #[test]
    fn a_drained_from_a_leaf_whose_composition_is_being_collected_is_not_an_eviction() {
        let mut supervisor = an_idle_pair("evict-drained", false);
        supervisor.conversations[0].drain = Some(Instant::now());
        supervisor.pending.push((b"t".to_vec(), OpenMode::Run));
        supervisor.compositions[0].cause = Some(DeathCause::Stalled);
        supervisor.compositions[0].proc.kill_now();
        the_leaf_reports(&mut supervisor, &ConversationReport::Drained);
        assert!(supervisor.conversations[0].cause.is_none());
        assert!(supervisor.conversations[0].proc.stop.is_none());
        supervisor.on_exit(COMPOSITION, KILLED);
        only_down(&mut supervisor, b"t", DeathCause::Stalled);
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(front_events(&mut supervisor), []);
    }

    /// 唯讀閒置的葉子，前台放開（`release`）：組合行程在收時不逐出它；組合行程沒在收時照舊逐出。
    #[test]
    fn release_does_not_evict_a_read_only_leaf_whose_composition_is_being_collected() {
        let mut supervisor = an_idle_pair("evict-release", true);
        supervisor.conversations[0].read_only = true;
        supervisor.release(b"t");
        assert!(supervisor.conversations[0].drain.is_none());

        let mut supervisor = an_idle_pair("evict-release-control", false);
        supervisor.conversations[0].read_only = true;
        supervisor.release(b"t");
        assert!(supervisor.conversations[0].drain.is_some());
    }

    /// 唯讀被放開（`released`）的葉子回報閒置：組合行程在收時不補送 `drain`。
    #[test]
    fn an_idle_report_does_not_drain_a_released_leaf_whose_composition_is_being_collected() {
        let mut supervisor = an_idle_pair("evict-idle", true);
        supervisor.conversations[0].read_only = true;
        supervisor.conversations[0].released = true;
        the_leaf_reports(&mut supervisor, &ConversationReport::Idle { idle_ms: 5 });
        assert!(supervisor.conversations[0].drain.is_none());
    }

    /// 到期的時間點只給還會被逐出的葉子；組合行程在收的這一對整對照收，不照時間逐出。
    #[test]
    fn a_leaf_whose_composition_is_being_collected_has_no_idle_deadline() {
        let supervisor = an_idle_pair("evict-deadline", true);
        assert_eq!(supervisor.idle_deadline(&supervisor.conversations[0]), None);
    }

    /// 對照：組合行程沒在收時，四件事照舊（防條件寫反）。
    #[test]
    fn a_leaf_whose_composition_is_running_is_still_evicted() {
        let mut supervisor = an_idle_pair("evict-control-room", false);
        supervisor.pending.push((b"u".to_vec(), OpenMode::Run));
        supervisor.pending.push((b"v".to_vec(), OpenMode::Run));
        supervisor.make_room();
        assert!(supervisor.conversations[0].drain.is_some());

        let mut supervisor = an_idle_pair("evict-control-idle", false);
        supervisor.conversations[0].read_only = true;
        supervisor.conversations[0].released = true;
        the_leaf_reports(&mut supervisor, &ConversationReport::Idle { idle_ms: 5 });
        assert!(supervisor.conversations[0].drain.is_some());

        let supervisor = an_idle_pair("evict-control-deadline", false);
        assert!(supervisor
            .idle_deadline(&supervisor.conversations[0])
            .is_some());

        let mut supervisor = an_idle_pair("evict-control-drained", false);
        supervisor.conversations[0].drain = Some(Instant::now());
        the_leaf_reports(&mut supervisor, &ConversationReport::Drained);
        assert_eq!(supervisor.conversations[0].cause, Some(DeathCause::Evicted));
    }

    /// 組合行程的通道讀端讀到 EOF 為止（最多 5 秒），一路把可讀的事件交給 [`Supervisor::on_composition_readable`]。
    /// 這幾支測試用 `UnixStream::pair()` 把兩端接成一條通道，EOF 要等寫端的每一份 fd 都關掉才到；同一個測試行程裡別的測試執行緒
    /// 正在 fork 子行程時，子行程在 exec 之前握著一份寫端，EOF 晚一點才到，所以不能在 `kill_now()` 之後當場斷言 `read_closed()`。
    fn read_the_composition_to_eof(supervisor: &mut Supervisor) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !supervisor.compositions[0].proc.chan.read_closed() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
            supervisor.on_composition_readable(0);
        }
    }

    /// `Binding` 的一對，組合行程被當場殺、管線裡已經有 `bound`：不進 `Bound`，葉子不變成 `Up`，也不回 `up`。
    #[test]
    fn a_bound_from_a_composition_being_collected_does_not_advance_the_pair() {
        let (mut supervisor, _, _) = with_a_pair("late-bound", PairState::Binding);
        front_events(&mut supervisor);
        let composition = &mut supervisor.compositions[0];
        composition.proc.hello = true;
        composition
            .proc
            .chan
            .send(&crate::supervisor_protocol::encode_conversation_report(
                &ConversationReport::Bound {
                    thread_id: b"t".to_vec(),
                },
            ));
        composition.proc.kill_now();
        supervisor.on_composition_readable(0);
        read_the_composition_to_eof(&mut supervisor);
        let composition = &supervisor.compositions[0];
        assert!(composition.proc.chan.read_closed() && composition.cause.is_none());
        assert_eq!(composition.state(), PairState::Binding);
        assert_eq!(supervisor.conversations[0].phase, Phase::Binding);
        assert_eq!(front_events(&mut supervisor), []);
    }

    /// 葉子被當場殺、組合行程還沒在收，這時讀到 `ready`：不送 `bind`，狀態與沉默的起算都不動。
    #[test]
    fn a_ready_for_a_leaf_being_collected_does_not_bind() {
        let since = Instant::now();
        for (tag, state) in [
            ("leaf-collected-starting", PairState::Starting { since }),
            ("leaf-collected-refilling", PairState::Refilling { since }),
        ] {
            let (mut supervisor, _, _) = with_a_pair(tag, state);
            composition_ready_in_the_pipe(&mut supervisor);
            supervisor.conversations[0].proc.kill_now();
            supervisor.on_composition_readable(0);
            let composition = &mut supervisor.compositions[0];
            assert_eq!(composition.state(), state, "{tag}");
            assert!(composition.heard_at.is_none(), "{tag}");
            // 兩端接在一起：送過 `bind` 的話這裡讀得到一框。
            composition.proc.chan.flush();
            assert_eq!(composition.proc.chan.receive().unwrap().len(), 0, "{tag}");
            assert_eq!(supervisor.conversations[0].phase, Phase::Starting, "{tag}");
        }
    }

    /// 在收的組合行程，晚到的 `ready` 不推進這一對：狀態不進 `Binding`、不起算沉默。測試裡開始收之後通道的寫端就關了，
    /// 所以 `ready` 先放進管線再開始收；之後讀端讀到 EOF、死因還是空的，表示那則 `ready` 讀到了、也解開了（解不開的會記 `crash`）。
    #[test]
    fn a_ready_from_a_composition_being_collected_does_not_advance_the_pair() {
        let since = Instant::now();
        // 葉子登記完就死，監督行程收完它的屍才讀到組合行程替它送的 `ready`。
        let (mut supervisor, _, _) = with_a_pair("late-leaf-died", PairState::Starting { since });
        composition_ready_in_the_pipe(&mut supervisor);
        supervisor.on_exit(LEAF, KILLED);
        supervisor.on_composition_readable(0);
        read_the_composition_to_eof(&mut supervisor);
        let composition = &supervisor.compositions[0];
        assert!(composition.proc.stop.is_some() && composition.proc.chan.read_closed());
        assert!(composition.cause.is_none());
        assert_eq!(composition.state(), PairState::Starting { since });
        assert!(composition.heard_at.is_none());

        // 被當場殺掉（起動期限到了；補葉子時也可能是停住太久），判之前讀過的那一次之後才進管線的 `ready`。葉子還在：它等組合行程收完屍才連帶收。
        for (tag, state) in [
            ("late-starting", PairState::Starting { since }),
            ("late-refilling", PairState::Refilling { since }),
        ] {
            let (mut supervisor, _, _) = with_a_pair(tag, state);
            composition_ready_in_the_pipe(&mut supervisor);
            supervisor.compositions[0].proc.kill_now();
            supervisor.on_composition_readable(0);
            read_the_composition_to_eof(&mut supervisor);
            let composition = &supervisor.compositions[0];
            assert!(composition.proc.chan.read_closed(), "{tag}");
            assert!(composition.cause.is_none(), "{tag}");
            assert_eq!(composition.state(), state, "{tag}");
            assert!(composition.heard_at.is_none(), "{tag}");
            let leaf = &supervisor.conversations[0];
            assert!(
                leaf.phase == Phase::Starting && leaf.heard_at.is_none(),
                "{tag}"
            );
        }
    }

    /// 補起的葉子還沒等到 `ready` 就死：整對收（理由見 [`Supervisor::on_leaf_gone`]）。
    #[test]
    fn a_refilled_leaf_that_dies_before_its_ready_takes_the_pair_with_it() {
        let (mut supervisor, _, _) = with_a_pair("refill-died", refilling());
        supervisor.on_exit(LEAF, KILLED);
        let composition = &supervisor.compositions[0];
        assert!(composition.proc.stop.is_some());
        assert_eq!(composition.state(), PairState::Ready);
    }

    /// 等 `ready` 的一對（剛起的與補了葉子的）到了 `--start-timeout-ms` 才殺組合行程：死因 `stalled`、稽核帶 `error`，葉子等它收完屍才連帶收，
    /// 死因累計一次（`down` 一次由 `tests/supervisor.rs` 釘）。差 1 ms 還沒到的不動。
    #[test]
    fn a_pair_still_waiting_for_ready_at_the_start_deadline_is_killed() {
        let since = Instant::now();
        for (tag, state) in [
            ("start-starting", PairState::Starting { since }),
            ("start-refilling", PairState::Refilling { since }),
        ] {
            let (mut supervisor, audit, _) = with_a_pair(tag, state);
            let limit = supervisor.args.start_timeout.unwrap();
            supervisor.check_starts(since + limit - Duration::from_millis(1));
            assert!(supervisor.compositions[0].proc.stop.is_none(), "{tag}");
            supervisor.check_starts(since + limit);
            let composition = &supervisor.compositions[0];
            assert!(composition.proc.stop.is_some(), "{tag}");
            assert_eq!(composition.cause, Some(DeathCause::Stalled), "{tag}");
            assert!(supervisor.conversations[0].proc.stop.is_none(), "{tag}");
            // 再晚一點叫一次：一對的葉子也在 `Starting`、這時也過期了，不成對那一圈不能選它（葉子 `started_at` 比 `since` 晚一點，上一次叫的時間它還沒過期）。
            supervisor.check_starts(since + limit + Duration::from_secs(1));
            assert!(supervisor.conversations[0].proc.stop.is_none(), "{tag}");
            assert!(!supervisor.conversations[0].timed_out, "{tag}");

            supervisor.on_exit(COMPOSITION, KILLED);
            assert!(supervisor.conversations[0].peer, "{tag}");
            supervisor.on_exit(LEAF, KILLED);
            assert_eq!(supervisor.live(), 0, "{tag}");
            let lines = audit_lines(&audit);
            assert_eq!(lines.len(), 2, "{lines:?}");
            assert!(
                lines[0].contains("\"role\":\"composition\"")
                    && lines[0].contains("\"cause\":\"stalled\"")
                    && lines[0].contains("\"error\":\"ready 之前逾時\""),
                "{lines:?}"
            );
            assert!(lines[1].contains("\"cause\":\"peer\""), "{lines:?}");
            assert_eq!(supervisor.deaths[DeathCause::Stalled as usize - 1], 1);
            assert_eq!(supervisor.deaths.iter().sum::<u32>(), 1, "{tag}");
        }
    }

    /// 期限到的時候 `ready` 已經在管線裡、還沒讀（監督行程自己慢了）：判之前先讀，讀到就不殺、照常送 `bind`。
    #[test]
    fn a_ready_already_in_the_pipe_at_the_start_deadline_is_read_first() {
        let since = Instant::now();
        for (tag, state) in [
            ("piped-starting", PairState::Starting { since }),
            ("piped-refilling", PairState::Refilling { since }),
        ] {
            let (mut supervisor, _, _) = with_a_pair(tag, state);
            let limit = supervisor.args.start_timeout.unwrap();
            let composition = &mut supervisor.compositions[0];
            composition.proc.hello = true;
            composition
                .proc
                .chan
                .send(&crate::supervisor_protocol::encode_conversation_report(
                    &ConversationReport::Ready,
                ));
            supervisor.check_starts(since + limit);
            let composition = &supervisor.compositions[0];
            assert_eq!(composition.state(), PairState::Binding, "{tag}");
            assert!(
                composition.proc.stop.is_none() && composition.cause.is_none(),
                "{tag}"
            );
        }
    }

    /// 不判起動期限的：`--start-timeout-ms 0`、停機中、組合行程已經在收。
    #[test]
    fn the_start_deadline_skips_off_shutdown_and_stopping() {
        let since = Instant::now();
        let late = since + Duration::from_secs(3600);
        let (mut supervisor, _, _) = with_a_pair("start-off", PairState::Starting { since });
        supervisor.args.start_timeout = None;
        supervisor.check_starts(late);
        assert!(supervisor.compositions[0].proc.stop.is_none());

        let (mut supervisor, _, _) = with_a_pair("start-shutdown", PairState::Starting { since });
        supervisor.shutting_down = true;
        supervisor.check_starts(late);
        assert!(supervisor.compositions[0].proc.stop.is_none());

        let (mut supervisor, _, _) = with_a_pair("start-stopping", PairState::Starting { since });
        let eof_grace = supervisor.args.eof_grace;
        supervisor.compositions[0].collect(since, eof_grace);
        supervisor.check_starts(late);
        let composition = &supervisor.compositions[0];
        assert!(composition.cause.is_none() && !composition.timed_out);
    }

    /// 等 `ready` 的一對，poll 最晚在它的起動期限醒來；停機中不算。
    #[test]
    fn the_start_deadline_wakes_the_poll() {
        let since = Instant::now();
        for (tag, state) in [
            ("wake-starting", PairState::Starting { since }),
            ("wake-refilling", PairState::Refilling { since }),
        ] {
            let (mut supervisor, _, _) = with_a_pair(tag, state);
            let limit = supervisor.args.start_timeout.unwrap();
            let far = since + Duration::from_secs(24 * 3600);
            supervisor.rss_poll_at = far;
            supervisor.stats_at = None;
            assert_eq!(supervisor.next_deadline(), Some(since + limit), "{tag}");
            supervisor.shutting_down = true;
            assert_eq!(supervisor.next_deadline(), Some(far), "{tag}");
        }
    }

    /// 整棵樹被凍住過：等 `ready` 的時間從判定那一刻重新起算，門檻是 `--start-timeout-ms` 的一半，`--stall-ms` 關著也一樣；
    /// 比准許的晚不到一半就不動。
    #[test]
    fn resuming_from_a_freeze_restarts_the_start_deadline() {
        let since = Instant::now() - Duration::from_secs(3600);
        for (tag, state) in [
            ("resume-starting", PairState::Starting { since }),
            ("resume-refilling", PairState::Refilling { since }),
        ] {
            let (mut supervisor, _, _) = with_a_pair(tag, state);
            supervisor.args.stall = None;
            let limit = supervisor.args.start_timeout.unwrap();
            let now = Instant::now();
            supervisor.check_resumed(now, limit / 2 - Duration::from_millis(1));
            assert_eq!(supervisor.compositions[0].starting_since(), Some(since));
            supervisor.check_resumed(now, limit / 2);
            assert_eq!(supervisor.compositions[0].starting_since(), Some(now));
            supervisor.check_starts(now);
            assert!(supervisor.compositions[0].proc.stop.is_none(), "{tag}");
        }
    }

    /// 不成對的對話行程等 `ready` 的起點：停在 `Starting`、不是一對的葉子、沒在收才有；一對的葉子由組合行程那一條管，兩邊都算會殺兩次。
    #[test]
    fn only_an_unpaired_conversation_waiting_for_ready_has_a_start_time() {
        let mut starting = conversation(1, 1, false);
        starting.phase = Phase::Starting;
        assert_eq!(starting.starting_since(), Some(starting.started_at));

        let mut leaf = conversation(2, 1, false);
        leaf.phase = Phase::Starting;
        leaf.pair = Some(1);
        assert_eq!(leaf.starting_since(), None);

        for phase in [Phase::Warm, Phase::Binding, Phase::Up] {
            let mut past = conversation(3, 1, false);
            past.phase = phase;
            assert_eq!(past.starting_since(), None);
        }

        let mut stopping = conversation(4, 1, false);
        stopping.phase = Phase::Starting;
        stopping
            .proc
            .begin_stop(Instant::now(), Duration::from_secs(1));
        assert_eq!(stopping.starting_since(), None);
    }

    /// 等 `ready` 的起點不是 `used_at`：同一條 thread 在 `Starting` 時又被 `ensure` 要到，`used_at` 會更新，期限不能跟著延後。
    #[test]
    fn asking_again_while_starting_does_not_move_the_start_time() {
        let mut starting = conversation(1, 1, false);
        starting.phase = Phase::Starting;
        let started = Instant::now() - Duration::from_secs(10);
        starting.started_at = started;
        starting.used_at = Instant::now();
        assert_eq!(starting.starting_since(), Some(started));
    }

    /// 手上有一條不成對、停在 `Starting` 等 `ready` 的對話行程：`thread` 是 `Some` 是已指派的，`None` 是預熱池裡的。
    /// argv 不帶 `--composition`（帶了就是成對）、`--warm 0`；pid 是假的，`kill_now` 只會拿到 ESRCH。
    fn with_an_unpaired_starter(
        tag: &str,
        thread: Option<&[u8]>,
        since: Instant,
    ) -> (Supervisor, PathBuf) {
        let dir = temp(tag);
        let audit = dir.join("audit.jsonl");
        let events = dir.join("memory.events");
        std::fs::write(&events, "oom_kill 0\n").unwrap();
        let run = dir.join("run");
        std::fs::DirBuilder::new().mode(0o700).create(&run).unwrap();
        let mut supervisor =
            assembled(run.to_str().unwrap(), "/bin/true", &["--warm", "0"], &audit);
        supervisor.oom = OomCounter::at(Some(events));
        let mut starter = conversation(LEAF, 1, false);
        starter.phase = Phase::Starting;
        starter.thread = thread.map(<[u8]>::to_vec);
        starter.started_at = since;
        supervisor.conversations.push(starter);
        (supervisor, audit)
    }

    /// 不成對、等 `ready` 的（已指派的與預熱池裡的）到了 `--start-timeout-ms` 才殺：死因 `stalled`、稽核帶 `error`、沒有 `pair`；差 1 ms 不動。
    /// 死因只累計一次。已指派的 `down` 與預熱池的補位由 `tests/supervisor.rs` 釘。
    #[test]
    fn an_unpaired_conversation_still_waiting_for_ready_at_the_start_deadline_is_killed() {
        let since = Instant::now();
        for (tag, thread) in [
            ("unpaired-assigned", Some(&b"t"[..])),
            ("unpaired-warm", None),
        ] {
            let (mut supervisor, audit) = with_an_unpaired_starter(tag, thread, since);
            let limit = supervisor.args.start_timeout.unwrap();
            supervisor.check_starts(since + limit - Duration::from_millis(1));
            assert!(supervisor.conversations[0].proc.stop.is_none(), "{tag}");
            supervisor.check_starts(since + limit);
            let starter = &supervisor.conversations[0];
            assert!(starter.proc.stop.is_some(), "{tag}");
            assert_eq!(starter.cause, Some(DeathCause::Stalled), "{tag}");
            assert!(starter.timed_out, "{tag}");

            supervisor.on_exit(LEAF, KILLED);
            let lines = audit_lines(&audit);
            assert_eq!(lines.len(), 1, "{lines:?}");
            assert!(
                lines[0].contains("\"role\":\"conversation\"")
                    && lines[0].contains("\"cause\":\"stalled\"")
                    && lines[0].contains("\"error\":\"ready 之前逾時\"")
                    && !lines[0].contains("\"pair\""),
                "{lines:?}"
            );
            assert_eq!(supervisor.deaths[DeathCause::Stalled as usize - 1], 1);
            assert_eq!(supervisor.deaths.iter().sum::<u32>(), 1, "{tag}");
        }
    }

    /// 期限到的時候 `ready` 已經在管線裡、還沒讀：判之前先讀，讀到就不殺。`Chan` 兩端是同一對 socket，讀到 `Ready` 會往同一條寫 `bind`，
    /// 所以 `check_starts` 只叫一次就斷言，不再讀第二次。
    #[test]
    fn an_unpaired_ready_already_in_the_pipe_at_the_start_deadline_is_read_first() {
        let since = Instant::now();
        for (tag, thread, phase) in [
            ("unpaired-piped-assigned", Some(&b"t"[..]), Phase::Binding),
            ("unpaired-piped-warm", None, Phase::Warm),
        ] {
            let (mut supervisor, _) = with_an_unpaired_starter(tag, thread, since);
            let limit = supervisor.args.start_timeout.unwrap();
            let starter = &mut supervisor.conversations[0];
            starter.proc.hello = true;
            starter
                .proc
                .chan
                .send(&crate::supervisor_protocol::encode_conversation_report(
                    &ConversationReport::Ready,
                ));
            supervisor.check_starts(since + limit);
            let starter = &supervisor.conversations[0];
            assert_eq!(starter.phase, phase, "{tag}");
            assert!(
                starter.proc.stop.is_none() && starter.cause.is_none() && !starter.timed_out,
                "{tag}"
            );
        }
    }

    /// 不判起動期限的：`--start-timeout-ms 0`、停機中、已經在收。
    #[test]
    fn the_start_deadline_skips_an_unpaired_conversation_when_off_shutdown_or_stopping() {
        let since = Instant::now();
        let late = since + Duration::from_secs(3600);
        let (mut supervisor, _) = with_an_unpaired_starter("un-off", Some(b"t"), since);
        supervisor.args.start_timeout = None;
        supervisor.check_starts(late);
        assert!(supervisor.conversations[0].proc.stop.is_none());

        let (mut supervisor, _) = with_an_unpaired_starter("un-shutdown", Some(b"t"), since);
        supervisor.shutting_down = true;
        supervisor.check_starts(late);
        assert!(supervisor.conversations[0].proc.stop.is_none());

        let (mut supervisor, _) = with_an_unpaired_starter("un-stopping", Some(b"t"), since);
        let eof_grace = supervisor.args.eof_grace;
        supervisor.conversations[0]
            .proc
            .begin_stop(since, eof_grace);
        supervisor.check_starts(late);
        let starter = &supervisor.conversations[0];
        assert!(starter.cause.is_none() && !starter.timed_out);
    }

    /// 等 `ready` 的不成對對話行程，poll 最晚在它的起動期限醒來；停機中不算。
    #[test]
    fn the_start_deadline_wakes_the_poll_for_an_unpaired_conversation() {
        let since = Instant::now();
        let (mut supervisor, _) = with_an_unpaired_starter("un-wake", Some(b"t"), since);
        let limit = supervisor.args.start_timeout.unwrap();
        let far = since + Duration::from_secs(24 * 3600);
        supervisor.rss_poll_at = far;
        supervisor.stats_at = None;
        assert_eq!(supervisor.next_deadline(), Some(since + limit));
        supervisor.shutting_down = true;
        assert_eq!(supervisor.next_deadline(), Some(far));
    }

    /// 整棵樹被凍住過：不成對的等 `ready` 的時間也從判定那一刻重新起算，門檻是 `--start-timeout-ms` 的一半，`--stall-ms` 關著也一樣；
    /// 已經 `ready` 的（`started_at` 不是它的事）不動。
    #[test]
    fn resuming_from_a_freeze_restarts_the_start_deadline_of_an_unpaired_conversation() {
        let since = Instant::now() - Duration::from_secs(3600);
        let (mut supervisor, _) = with_an_unpaired_starter("un-resume", Some(b"t"), since);
        let mut up = conversation(LEAF - 1, 1, false);
        up.started_at = since;
        supervisor.conversations.push(up);
        supervisor.args.stall = None;
        let limit = supervisor.args.start_timeout.unwrap();
        let now = Instant::now();
        supervisor.check_resumed(now, limit / 2 - Duration::from_millis(1));
        assert_eq!(supervisor.conversations[0].starting_since(), Some(since));
        supervisor.check_resumed(now, limit / 2);
        assert_eq!(supervisor.conversations[0].starting_since(), Some(now));
        assert_eq!(supervisor.conversations[1].started_at, since);
        supervisor.check_starts(now);
        assert!(supervisor.conversations[0].proc.stop.is_none());
    }

    /// 起不來的監督行程：`--conversation`（成對時 `--composition`）指到不存在的程式，`spawn` 回 `Err`。
    fn with_an_unspawnable(tag: &str, paired: bool) -> Supervisor {
        with_an_audited_unspawnable(tag, paired).0
    }

    /// 同 [`with_an_unspawnable`]，另回稽核檔的路徑。
    fn with_an_audited_unspawnable(tag: &str, paired: bool) -> (Supervisor, PathBuf) {
        with_an_unspawnable_and_flags(tag, paired, &[])
    }

    /// 同 [`with_an_audited_unspawnable`]，另給額外的旗標（例如 `--front-restart-ms`）：建構時就吃進去，初值才是它算出來的。
    fn with_an_unspawnable_and_flags(
        tag: &str,
        paired: bool,
        extra: &[&str],
    ) -> (Supervisor, PathBuf) {
        let dir = temp(tag);
        let mut flags = vec!["--warm", "0"];
        if paired {
            flags.extend(["--composition", "/nonexistent/composition"]);
        }
        flags.extend(extra);
        let audit = dir.join("audit.jsonl");
        let run = dir.join("run");
        let supervisor = assembled(
            run.to_str().unwrap(),
            "/nonexistent/conversation",
            &flags,
            &audit,
        );
        (supervisor, audit)
    }

    /// 下一次補要等多久（`warm_failed` 排的）。
    fn warm_wait(supervisor: &Supervisor, now: Instant) -> Duration {
        supervisor.warm_retry_at.unwrap().duration_since(now)
    }

    /// 連續失敗的等待從 `--front-restart-ms` 起、每次兩倍：直接叫 `warm_failed`。
    #[test]
    fn warm_failures_wait_twice_as_long_each_time() {
        let mut supervisor = with_an_unspawnable("warm-grow", false);
        let base = supervisor.args.front_restart;
        let now = Instant::now();
        for factor in [1u32, 2, 4, 8] {
            supervisor.warm_failed(now, false);
            assert_eq!(warm_wait(&supervisor, now), base * factor);
        }
    }

    /// 到 [`args::WARM_BACKOFF_MAX`] 就不再長；`--front-restart-ms` 比它大的時候上限跟著它，不會一開始就被壓小。
    #[test]
    fn warm_backoff_stops_growing_at_the_cap() {
        let mut supervisor = with_an_unspawnable("warm-cap", false);
        let now = Instant::now();
        for _ in 0..20 {
            supervisor.warm_failed(now, false);
        }
        assert_eq!(warm_wait(&supervisor, now), args::WARM_BACKOFF_MAX);
        supervisor.warm_failed(now, false);
        assert_eq!(warm_wait(&supervisor, now), args::WARM_BACKOFF_MAX);

        let mut supervisor = with_an_unspawnable("warm-cap-big", false);
        let big = args::WARM_BACKOFF_MAX * 2;
        supervisor.args.front_restart = big;
        supervisor.warm_backoff = big;
        supervisor.warm_failed(now, false);
        supervisor.warm_failed(now, false);
        assert_eq!(warm_wait(&supervisor, now), big);
    }

    /// `settled` 為真：這一次等的就是 `--front-restart-ms`，下一次從兩倍接著長。
    #[test]
    fn a_settled_warm_failure_goes_back_to_the_start() {
        let mut supervisor = with_an_unspawnable("warm-settled", false);
        let base = supervisor.args.front_restart;
        let now = Instant::now();
        for _ in 0..3 {
            supervisor.warm_failed(now, false);
        }
        supervisor.warm_failed(now, true);
        assert_eq!(warm_wait(&supervisor, now), base);
        supervisor.warm_failed(now, false);
        assert_eq!(warm_wait(&supervisor, now), base * 2);
    }

    /// 四處排重補的地方都經過 `warm_failed`：每一處失敗一次，`warm_backoff` 變兩倍、`warm_retry_at` 有排。
    #[test]
    fn every_place_that_schedules_a_warm_retry_goes_through_warm_failed() {
        let since = Instant::now();
        // 不成對：起不來、預熱的行程死了。
        let mut supervisor = with_an_unspawnable("warm-site-1", false);
        let base = supervisor.args.front_restart;
        supervisor.start_conversation(None, OpenMode::Run);
        assert_eq!(supervisor.warm_backoff, base * 2, "起不來");
        assert!(supervisor.warm_retry_at.is_some());

        let (mut supervisor, _) = with_an_unpaired_starter("warm-site-2", None, since);
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 2, "預熱的行程死了");
        assert!(supervisor.warm_retry_at.is_some());

        // 成對：組合行程起不來、預熱的一對收屍。
        let mut supervisor = with_an_unspawnable("warm-site-3", true);
        supervisor.start_conversation(None, OpenMode::Run);
        assert_eq!(supervisor.warm_backoff, base * 2, "組合行程起不來");
        assert!(supervisor.warm_retry_at.is_some());

        let (mut supervisor, _, _) = with_a_pair("warm-site-4", PairState::Ready);
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 2, "預熱的一對收屍");
        assert!(supervisor.warm_retry_at.is_some());
    }

    /// `settled` 不因沒到過 `ready` 的行程成立（這是 `--start-timeout-ms` 大過 [`args::WARM_STABLE`] 時永不 `ready` 的行程）；這裡沒有上一次失敗，所以時間規則也不成立。
    #[test]
    fn a_warm_process_that_never_got_ready_does_not_reset_the_backoff() {
        let long_ago = Instant::now() - Duration::from_secs(2 * 3600);
        let (mut supervisor, _) = with_an_unpaired_starter("warm-never-ready", None, long_ago);
        let base = supervisor.args.front_restart;
        supervisor.warm_backoff = base * 4;
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 8);

        let (mut supervisor, _, _) = with_a_pair(
            "warm-never-ready-pair",
            PairState::Starting { since: long_ago },
        );
        // 還沒 `ready` 的一對有 thread（`with_a_pair` 只有 `Ready` 是預熱的），這裡改成預熱的。
        supervisor.compositions[0].thread = None;
        supervisor.conversations[0].thread = None;
        supervisor.compositions[0].started_at = long_ago;
        supervisor.warm_backoff = base * 4;
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 8);
    }

    /// 到過 `ready` 而且活過 [`args::WARM_STABLE`] 的歸零；到過 `ready` 但只活了一下的不歸零。
    #[test]
    fn a_warm_process_that_got_ready_and_lived_long_resets_the_backoff() {
        let long_ago = Instant::now() - Duration::from_secs(2 * 3600);
        let (mut supervisor, _) = with_an_unpaired_starter("warm-stable", None, long_ago);
        supervisor.conversations[0].phase = Phase::Warm;
        let base = supervisor.args.front_restart;
        supervisor.warm_backoff = base * 4;
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 2);

        let (mut supervisor, _) = with_an_unpaired_starter("warm-short", None, Instant::now());
        supervisor.conversations[0].phase = Phase::Warm;
        supervisor.warm_backoff = base * 4;
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 8);

        let (mut supervisor, _, _) = with_a_pair("warm-stable-pair", PairState::Ready);
        supervisor.compositions[0].started_at = long_ago;
        supervisor.warm_backoff = base * 4;
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 2);

        let (mut supervisor, _, _) = with_a_pair("warm-short-pair", PairState::Ready);
        supervisor.warm_backoff = base * 4;
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 8);
    }

    /// 停機的死因不排、也不長：停機中沒有人要補。
    #[test]
    fn a_warm_process_dying_in_shutdown_schedules_nothing() {
        let (mut supervisor, _) = with_an_unpaired_starter("warm-shutdown", None, Instant::now());
        supervisor.conversations[0].cause = Some(DeathCause::Shutdown);
        let base = supervisor.args.front_restart;
        supervisor.on_exit(LEAF, KILLED);
        assert!(supervisor.warm_retry_at.is_none());
        assert_eq!(supervisor.warm_backoff, base);
    }

    /// 有 thread 的行程死了走 `down`，不是預熱池的事：不排、不長。
    #[test]
    fn an_assigned_process_dying_does_not_touch_the_warm_backoff() {
        let (mut supervisor, _) =
            with_an_unpaired_starter("warm-assigned", Some(b"t"), Instant::now());
        let base = supervisor.args.front_restart;
        supervisor.on_exit(LEAF, KILLED);
        assert!(supervisor.warm_retry_at.is_none());
        assert_eq!(supervisor.warm_backoff, base);
        assert!(
            supervisor.warm_failed_at.is_none(),
            "不是預熱失敗，不記時間"
        );
    }

    /// 預熱的行程被殺到收屍之間，`fill_warm` 照樣把它算進池子，不會當場補一個繞過等待。
    #[test]
    fn a_killed_warm_process_still_holds_its_slot_until_it_is_collected() {
        let (mut supervisor, _) = with_an_unpaired_starter("warm-slot", None, Instant::now());
        supervisor.args.warm = 1;
        supervisor.conversations[0].proc.kill_now();
        supervisor.fill_warm();
        assert_eq!(supervisor.conversations.len(), 1);

        let (mut supervisor, _, _) = with_a_pair("warm-slot-pair", PairState::Ready);
        supervisor.args.warm = 1;
        supervisor.compositions[0].proc.kill_now();
        supervisor.fill_warm();
        assert_eq!(supervisor.compositions.len(), 1);
    }

    /// 成對那一側：預熱的一對在停機時收屍，不排、不長。
    #[test]
    fn a_warm_pair_dying_in_shutdown_schedules_nothing() {
        let (mut supervisor, _, _) = with_a_pair("warm-pair-shutdown", PairState::Ready);
        supervisor.compositions[0].cause = Some(DeathCause::Shutdown);
        let base = supervisor.args.front_restart;
        supervisor.on_exit(COMPOSITION, KILLED);
        assert!(supervisor.warm_retry_at.is_none());
        assert_eq!(supervisor.warm_backoff, base);
    }

    /// 成對那一側：有 thread 的一對收屍走 `down`，不是預熱池的事，不排、不長。
    #[test]
    fn an_assigned_pair_dying_does_not_touch_the_warm_backoff() {
        let (mut supervisor, _, _) = with_a_pair("assigned-pair", PairState::Bound);
        let base = supervisor.args.front_restart;
        supervisor.on_exit(COMPOSITION, KILLED);
        assert!(supervisor.warm_retry_at.is_none());
        assert_eq!(supervisor.warm_backoff, base);
    }

    /// 預熱的一對葉子先死、組合行程跟著收屍：這一個事件只長一次（葉子那一側算過；連帶收組合行程時 `collect` 設了 `peer`、`on_leaf_gone` 設了 `told`，兩個都擋住組合行程那一側，這支測的是結果「只長一次」，不單獨守其中一個）。
    #[test]
    fn a_warm_pair_whose_leaf_dies_first_counts_one_failure() {
        let (mut supervisor, _, _) = with_a_pair("warm-pair-leaf-first", PairState::Ready);
        let base = supervisor.args.front_restart;
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 2);
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(supervisor.warm_backoff, base * 2);
        assert!(supervisor.warm_retry_at.is_some());
    }

    /// 距上一次預熱失敗至少 [`args::WARM_STABLE`]（剛好也算）：這一次等的是起點，下一次從兩倍接著長。
    #[test]
    fn a_warm_failure_long_after_the_last_one_goes_back_to_the_start() {
        let mut supervisor = with_an_unspawnable("warm-quiet", false);
        let base = supervisor.args.front_restart;
        let now = Instant::now();
        for _ in 0..4 {
            supervisor.warm_failed(now, false);
        }
        let later = now + args::WARM_STABLE;
        supervisor.warm_failed(later, false);
        assert_eq!(warm_wait(&supervisor, later), base);
        supervisor.warm_failed(later, false);
        assert_eq!(warm_wait(&supervisor, later), base * 2);
    }

    /// 差一點不到 [`args::WARM_STABLE`]：照長，不歸零。
    #[test]
    fn a_warm_failure_just_inside_the_window_keeps_growing() {
        let mut supervisor = with_an_unspawnable("warm-inside", false);
        let base = supervisor.args.front_restart;
        let now = Instant::now();
        for _ in 0..4 {
            supervisor.warm_failed(now, false);
        }
        let later = now + args::WARM_STABLE - Duration::from_millis(1);
        supervisor.warm_failed(later, false);
        assert_eq!(warm_wait(&supervisor, later), base * 16);
    }

    /// 第一次預熱失敗：等起點，並記下時間。
    #[test]
    fn the_first_warm_failure_waits_the_start() {
        let mut supervisor = with_an_unspawnable("warm-first", false);
        let base = supervisor.args.front_restart;
        assert!(supervisor.warm_failed_at.is_none());
        let now = Instant::now();
        supervisor.warm_failed(now, false);
        assert_eq!(warm_wait(&supervisor, now), base);
        assert_eq!(supervisor.warm_failed_at, Some(now));
    }

    /// 起不來或一起就死的行程，兩次失敗的間隔就是等待，不超過上限；穩定時間至少是上限的兩倍，這樣級數長到上限之前不會被時間規則歸零。
    #[test]
    fn the_quiet_time_is_at_least_twice_the_warm_cap() {
        assert!(args::WARM_STABLE >= args::WARM_BACKOFF_MAX * 2);
    }

    /// 旗標 0：起點是 [`args::BACKOFF_FLOOR`]，之後照樣加倍；建構時就是這樣（不是失敗一次之後才變）。
    #[test]
    fn a_zero_front_restart_still_backs_off_from_the_floor() {
        let (mut supervisor, _) =
            with_an_unspawnable_and_flags("floor-zero", false, &["--front-restart-ms", "0"]);
        assert_eq!(supervisor.args.front_restart, Duration::ZERO);
        let floor = args::BACKOFF_FLOOR;
        let now = Instant::now();
        for factor in [1u32, 2, 4, 8] {
            supervisor.warm_failed(now, false);
            assert_eq!(warm_wait(&supervisor, now), floor * factor);
        }
    }

    /// 歸零（`settled`）回到的也是下限，不是旗標本身。
    #[test]
    fn a_reset_goes_back_to_the_floor_not_to_zero() {
        let (mut supervisor, _) =
            with_an_unspawnable_and_flags("floor-reset", false, &["--front-restart-ms", "0"]);
        let now = Instant::now();
        for _ in 0..3 {
            supervisor.warm_failed(now, false);
        }
        supervisor.warm_failed(now, true);
        assert_eq!(warm_wait(&supervisor, now), args::BACKOFF_FLOOR);
        supervisor.warm_failed(now + args::WARM_STABLE, false);
        assert_eq!(
            warm_wait(&supervisor, now + args::WARM_STABLE),
            args::BACKOFF_FLOOR,
            "時間規則的歸零也是下限"
        );
    }

    /// 下限不蓋掉比它大的旗標：50 取 100，100 取 100，250 取 250。
    #[test]
    fn the_floor_does_not_override_a_larger_flag() {
        for (flag, start) in [("50", 100u64), ("100", 100), ("250", 250)] {
            let (mut supervisor, _) = with_an_unspawnable_and_flags(
                &format!("floor-{flag}"),
                false,
                &["--front-restart-ms", flag],
            );
            let now = Instant::now();
            supervisor.warm_failed(now, false);
            assert_eq!(
                warm_wait(&supervisor, now),
                Duration::from_millis(start),
                "旗標 {flag}"
            );
        }
    }

    /// 每條 thread 那一側：旗標 0，第二次連續失敗的窗是下限，不是 0。
    #[test]
    fn a_zero_front_restart_opens_a_window_of_the_floor_for_a_thread() {
        let (mut supervisor, _) =
            with_an_unspawnable_and_flags("floor-thread", false, &["--front-restart-ms", "0"]);
        let now = Instant::now();
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, now);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, now);
        assert_eq!(window(&supervisor, b"t"), args::BACKOFF_FLOOR);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, now);
        assert_eq!(window(&supervisor, b"t"), args::BACKOFF_FLOOR * 2);
    }

    /// 前台重起的間隔照舊是旗標本身：下限只管退避的起點。旗標 0 時前台起不來，隔 0 就重起，不是隔下限。
    #[test]
    fn the_front_restart_interval_is_the_flag_itself() {
        let (mut supervisor, _) =
            with_an_unspawnable_and_flags("floor-front", false, &["--front-restart-ms", "0"]);
        supervisor.args.front = OsString::from("/nonexistent/front");
        supervisor.front = None;
        let before = Instant::now();
        supervisor.start_front();
        let at = supervisor.front_restart_at.expect("前台起不來，要排重起");
        assert!(
            at < before + args::BACKOFF_FLOOR,
            "旗標是 0，重起的間隔不該被下限墊高"
        );
    }

    /// 預熱的一對：葉子在收、組合行程先收屍，這一對仍然佔著預熱池的位子，`fill_warm` 不會當場多補一對；葉子收屍才排等待。
    #[test]
    fn a_warm_pair_whose_leaf_is_still_dying_holds_its_slot() {
        let (mut supervisor, _, _) = with_a_pair("warm-pair-slot", PairState::Ready);
        supervisor.args.warm = 1;
        assert_eq!(supervisor.warm_slots(), 1, "一對只算一個位子，不是兩個");
        supervisor.conversations[0].proc.kill_now();
        supervisor.on_exit(COMPOSITION, KILLED);
        assert!(supervisor.compositions.is_empty());
        assert_eq!(supervisor.warm_slots(), 1, "葉子還在收，位子還被佔著");
        assert!(
            supervisor.compositions.is_empty(),
            "沒有當場多補一對（`fill_warm` 在 `on_exit` 裡跑過了）"
        );
        assert!(supervisor.warm_retry_at.is_none());
        supervisor.on_exit(LEAF, KILLED);
        assert!(supervisor.warm_retry_at.is_some(), "葉子收屍才排等待");
        assert_eq!(supervisor.warm_backoff, supervisor.args.front_restart * 2);
    }

    /// 有 thread 的一對同樣的順序不佔預熱位子：它不是預熱池的。
    #[test]
    fn an_assigned_pairs_leaf_does_not_hold_a_warm_slot() {
        let (mut supervisor, _, _) = with_a_pair("assigned-pair-slot", PairState::Bound);
        supervisor.conversations[0].proc.kill_now();
        supervisor.on_exit(COMPOSITION, KILLED);
        assert!(supervisor.compositions.is_empty());
        assert_eq!(supervisor.warm_slots(), 0);
    }

    /// 只殺組合行程、葉子沒被殺：組合行程這一側記一筆並回 `down`，葉子之後收屍不再記第二次、也不再送。
    #[test]
    fn a_composition_dying_alone_counts_once_and_its_leaf_adds_nothing() {
        let (mut supervisor, _, _) = with_a_pair("tb-7c", PairState::Bound);
        supervisor.compositions[0].cause = Some(DeathCause::Stalled);
        supervisor.compositions[0].proc.kill_now();
        front_events(&mut supervisor);
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(entry(&supervisor, b"t").failures, 1);
        only_down(&mut supervisor, b"t", DeathCause::Stalled);
        assert!(supervisor.conversations[0].peer, "葉子是被連帶收的");
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(entry(&supervisor, b"t").failures, 1, "葉子收屍不再記");
        assert_eq!(front_events(&mut supervisor), []);
        assert!(supervisor.conversations.is_empty());
    }

    /// 整棵樹被凍住過：一對裡兩個行程的沉默都從判定那一刻重新起算；比准許的晚不到 stall 的一半就都不動。
    #[test]
    fn resuming_from_a_freeze_restarts_the_silence_of_both_processes() {
        let (mut supervisor, _, _) = with_a_pair("resumed", PairState::Bound);
        let stall = supervisor.args.stall.unwrap();
        let before = Instant::now() - stall;
        supervisor.compositions[0].heard_at = Some(before);
        supervisor.conversations[0].heard_at = Some(before);
        supervisor.check_resumed(Instant::now(), stall / 2 - Duration::from_millis(1));
        assert_eq!(supervisor.compositions[0].heard_at, Some(before));
        assert_eq!(supervisor.conversations[0].heard_at, Some(before));
        supervisor.check_resumed(Instant::now(), stall / 2);
        assert!(supervisor.compositions[0].heard_at.unwrap() > before);
        assert!(supervisor.conversations[0].heard_at.unwrap() > before);
        assert!(!supervisor.compositions[0].stalled(Instant::now(), stall));
        assert!(!supervisor.conversations[0].stalled(Instant::now(), stall));
    }

    #[test]
    fn run_dir_is_created_0700() {
        let dir = temp("create").join("run");
        prepare_run_dir(&dir, false).unwrap();
        assert_eq!(std::fs::metadata(&dir).unwrap().mode() & 0o777, 0o700);
        prepare_run_dir(&dir, false).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn run_dir_must_be_0700_dir_not_link() {
        let base = temp("reject");
        let open = base.join("open");
        std::fs::create_dir(&open).unwrap();
        std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(prepare_run_dir(&open, false).unwrap_err().contains("755"));
        let file = base.join("file");
        std::fs::write(&file, b"").unwrap();
        assert!(prepare_run_dir(&file, false).is_err());
        let target = base.join("target");
        prepare_run_dir(&target, false).unwrap();
        let link = base.join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(prepare_run_dir(&link, false)
            .unwrap_err()
            .contains("不是目錄"));
    }

    #[test]
    fn run_dir_too_long_for_sun_path() {
        let long = PathBuf::from(format!(
            "/{}",
            "d".repeat(SUN_PATH - LONGEST_SOCKET_NAME.len())
        ));
        assert!(prepare_run_dir(&long, false).unwrap_err().contains("太長"));
        let long = PathBuf::from(format!(
            "/{}",
            "d".repeat(SUN_PATH - LONGEST_TMP_SOCKET_NAME.len())
        ));
        assert!(long.as_os_str().len() + LONGEST_PAIR_SOCKET_NAME.len() < SUN_PATH);
        assert!(prepare_run_dir(&long, true).unwrap_err().contains("太長"));
    }

    #[test]
    fn stale_tmpdirs_are_swept_at_start_and_nothing_else() {
        let base = temp("sweep-tmp");
        let run = base.join("run");
        std::fs::DirBuilder::new().mode(0o700).create(&run).unwrap();
        std::fs::create_dir_all(run.join("t7/s123456")).unwrap();
        std::fs::write(run.join("t7/s123456/s"), b"").unwrap();
        std::fs::create_dir(run.join("t")).unwrap();
        std::fs::create_dir(run.join("tx1")).unwrap();
        std::fs::write(run.join("c1.sock"), b"").unwrap();
        prepare_run_dir(&run, false).unwrap();
        assert!(!run.join("t7").exists());
        assert!(run.join("t").exists());
        assert!(run.join("tx1").exists());
        assert!(run.join("c1.sock").exists());
    }

    fn entry<'a>(supervisor: &'a Supervisor, thread: &[u8]) -> &'a ThreadBackoff {
        supervisor
            .thread_backoff
            .get(thread)
            .unwrap_or_else(|| panic!("沒有 {thread:?} 這一筆"))
    }

    /// 這一筆的窗有多長（第一次失敗是 0）。
    fn window(supervisor: &Supervisor, thread: &[u8]) -> Duration {
        let e = entry(supervisor, thread);
        e.until - e.at
    }

    /// 讓這條的窗過去：`until` 往前挪。
    fn expire_window(supervisor: &mut Supervisor, thread: &[u8]) {
        supervisor.thread_backoff.get_mut(thread).unwrap().until =
            Instant::now() - Duration::from_millis(1);
    }

    fn down(thread: &[u8], cause: DeathCause) -> FrontEvent {
        FrontEvent::Down {
            thread_id: thread.to_vec(),
            cause,
        }
    }

    #[track_caller]
    fn only_down(supervisor: &mut Supervisor, thread: &[u8], cause: DeathCause) {
        assert_eq!(front_events(supervisor), [down(thread, cause)]);
    }

    /// 起不來的監督行程接好假前台、清掉接前台那次的空回應。
    fn unspawnable_with_front(tag: &str, paired: bool) -> Supervisor {
        let mut supervisor = with_an_unspawnable(tag, paired);
        front_events(&mut supervisor);
        supervisor
    }

    #[test]
    fn the_first_failure_of_a_thread_opens_no_window() {
        let mut supervisor = unspawnable_with_front("tb-first", false);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        only_down(&mut supervisor, b"t", DeathCause::Crash);
        assert_eq!(entry(&supervisor, b"t").failures, 1);
        assert_eq!(window(&supervisor, b"t"), Duration::ZERO);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(entry(&supervisor, b"t").failures, 2, "第二次還是去起了");
    }

    /// 第二次失敗開 `--front-restart-ms` 的窗，窗內的 `ensure` 只得到 `down`：不起、不排隊；窗過了才放行。
    #[test]
    fn the_second_failure_opens_a_window_that_turns_ensure_away() {
        let mut supervisor = unspawnable_with_front("tb-second", false);
        let start = supervisor.args.front_restart;
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(window(&supervisor, b"t"), start);
        front_events(&mut supervisor);

        for _ in 0..3 {
            supervisor.ensure(b"t".to_vec(), OpenMode::Run);
            only_down(&mut supervisor, b"t", DeathCause::Crash);
        }
        assert_eq!(entry(&supervisor, b"t").failures, 2, "窗內沒有再去起");
        assert!(supervisor.pending.is_empty() && supervisor.conversations.is_empty());

        expire_window(&mut supervisor, b"t");
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(entry(&supervisor, b"t").failures, 3, "窗過了放行");
        assert_eq!(window(&supervisor, b"t"), start * 2);
    }

    /// 窗 0、起始、兩倍、四倍……到上限不再長；`--front-restart-ms` 比上限大時上限跟著它。
    #[test]
    fn the_window_doubles_up_to_the_cap() {
        let mut supervisor = unspawnable_with_front("tb-double", false);
        let start = supervisor.args.front_restart;
        let now = Instant::now();
        let waits: Vec<Duration> = (0..9u64)
            .map(|i| {
                supervisor.note_thread_failure(
                    b"t".to_vec(),
                    DeathCause::Crash,
                    now + Duration::from_millis(i),
                );
                window(&supervisor, b"t")
            })
            .collect();
        let secs = |s: u64| Duration::from_secs(s);
        assert_eq!(start, secs(1));
        assert_eq!(
            waits,
            [0, 1, 2, 4, 8, 16, 30, 30, 30].map(secs),
            "{waits:?}"
        );

        supervisor.thread_backoff.clear();
        supervisor.args.front_restart = secs(40);
        let waits: Vec<Duration> = (0..4u64)
            .map(|i| {
                supervisor.note_thread_failure(
                    b"t".to_vec(),
                    DeathCause::Crash,
                    now + Duration::from_millis(i),
                );
                window(&supervisor, b"t")
            })
            .collect();
        assert_eq!(waits, [0, 40, 40, 40].map(secs), "{waits:?}");
    }

    /// 距上一次失敗滿 [`args::THREAD_BACKOFF_FORGET`] 就從頭數；差 1 ms 還算連續。忘記時間至少是上限的兩倍，
    /// 不然窗開到上限那天就先被忘掉，退避永遠長不到上限。
    #[test]
    fn a_failure_after_the_forget_time_counts_from_the_start() {
        let mut supervisor = unspawnable_with_front("tb-forget", false);
        let t0 = Instant::now();
        let forget = args::THREAD_BACKOFF_FORGET;
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, t0);
        supervisor.note_thread_failure(
            b"t".to_vec(),
            DeathCause::Crash,
            t0 + forget - Duration::from_millis(1),
        );
        assert_eq!(entry(&supervisor, b"t").failures, 2);
        supervisor.note_thread_failure(
            b"t".to_vec(),
            DeathCause::Crash,
            t0 + forget - Duration::from_millis(1) + forget,
        );
        assert_eq!(entry(&supervisor, b"t").failures, 1, "滿了就忘");
        assert_eq!(window(&supervisor, b"t"), Duration::ZERO);

        // `--front-restart-ms` 大過 30 秒：上限跟著它，忘記時間是上限的兩倍（80 秒），不是 60 秒。
        supervisor.thread_backoff.clear();
        supervisor.args.front_restart = Duration::from_secs(40);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, t0);
        supervisor.note_thread_failure(
            b"t".to_vec(),
            DeathCause::Crash,
            t0 + Duration::from_millis(79_999),
        );
        assert_eq!(entry(&supervisor, b"t").failures, 2);
        supervisor.thread_backoff.clear();
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, t0);
        supervisor.note_thread_failure(
            b"t".to_vec(),
            DeathCause::Crash,
            t0 + Duration::from_secs(80),
        );
        assert_eq!(entry(&supervisor, b"t").failures, 1);

        // 旗標 120 秒：上限 120 秒，忘記時間 240 秒；窗退到上限時（每 120 秒一次失敗）這條不會在兩次失敗之間過期。
        supervisor.thread_backoff.clear();
        supervisor.args.front_restart = Duration::from_secs(120);
        let mut at = t0;
        for _ in 0..4 {
            supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, at);
            at += Duration::from_secs(120);
        }
        assert_eq!(entry(&supervisor, b"t").failures, 4);
        assert_eq!(window(&supervisor, b"t"), Duration::from_secs(120));
    }

    #[test]
    fn the_forget_time_is_at_least_twice_the_cap() {
        assert!(args::THREAD_BACKOFF_FORGET >= args::THREAD_BACKOFF_MAX * 2);
    }

    /// 死因表：heap、memory、host-oom、stalled、crash、protocol 算失敗；evicted、shutdown 不算（逐出與停機不是 thread 自己的毛病）。
    #[test]
    fn only_a_threads_own_deaths_count_as_failures() {
        for (cause, counts) in [
            (DeathCause::Heap, true),
            (DeathCause::Memory, true),
            (DeathCause::HostOom, true),
            (DeathCause::Stalled, true),
            (DeathCause::Crash, true),
            (DeathCause::Protocol, true),
            (DeathCause::Evicted, false),
            (DeathCause::Shutdown, false),
        ] {
            let mut supervisor = unspawnable_with_front("tb-causes", false);
            supervisor.thread_down(b"t".to_vec(), cause);
            assert_eq!(
                supervisor.thread_backoff.contains_key(&b"t"[..]),
                counts,
                "{cause:?}"
            );
            assert_eq!(front_events(&mut supervisor), [down(b"t", cause)]);
        }
    }

    /// 不成對的 `spawn` 失敗記一筆（死因 crash）。
    #[test]
    fn a_failed_unpaired_spawn_is_counted() {
        let mut supervisor = unspawnable_with_front("tb-6a", false);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(entry(&supervisor, b"t").cause, DeathCause::Crash);
    }

    /// 不成對的對話行程死了記一筆，帶它的死因。
    #[test]
    fn an_unpaired_conversation_exit_is_counted() {
        let (mut supervisor, _) = with_an_unpaired_starter("tb-6b", Some(b"t"), Instant::now());
        supervisor.conversations[0].phase = Phase::Up;
        supervisor.conversations[0].cause = Some(DeathCause::Memory);
        supervisor.conversations[0].proc.kill_now();
        front_events(&mut supervisor);
        supervisor.on_exit(LEAF, KILLED);
        assert_eq!(entry(&supervisor, b"t").cause, DeathCause::Memory);
        assert_eq!(entry(&supervisor, b"t").failures, 1);
    }

    /// 葉子死了、組合行程留著（`Leafless`）的這條連續失敗：窗裡的 `ensure` 只得到一則 `down`，不補葉子；
    /// 閘排在找行程之前，否則這條會走「只補一個葉子」的路繞過去。
    #[test]
    fn a_gated_ensure_does_not_refill_a_leafless_pair() {
        let (mut supervisor, _, _) = with_a_pair("tb-6e", PairState::Bound);
        supervisor.conversations[0].cause = Some(DeathCause::Crash);
        supervisor.conversations[0].proc.kill_now();
        front_events(&mut supervisor);
        supervisor.on_exit(LEAF, KILLED);
        assert!(matches!(
            supervisor.compositions[0].state(),
            PairState::Leafless { .. }
        ));
        assert_eq!(entry(&supervisor, b"t").failures, 1);
        front_events(&mut supervisor);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, Instant::now());
        assert_eq!(entry(&supervisor, b"t").failures, 2);

        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        only_down(&mut supervisor, b"t", DeathCause::Crash);
        assert!(matches!(
            supervisor.compositions[0].state(),
            PairState::Leafless { .. }
        ));
        assert!(supervisor.conversations.is_empty(), "沒有補葉子");
        assert!(supervisor.pending.is_empty());
    }

    /// 成對的 `start_pair` 失敗記一筆。
    #[test]
    fn a_failed_pair_start_is_counted() {
        let mut supervisor = unspawnable_with_front("tb-6c", true);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(entry(&supervisor, b"t").cause, DeathCause::Crash);
        assert_eq!(entry(&supervisor, b"t").failures, 1);
    }

    /// 成對的組合行程死了記一筆，帶它的死因。
    #[test]
    fn a_composition_exit_is_counted() {
        let (mut supervisor, _, _) = with_a_pair("tb-6d", PairState::Bound);
        supervisor.compositions[0].cause = Some(DeathCause::Stalled);
        supervisor.compositions[0].proc.kill_now();
        front_events(&mut supervisor);
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(entry(&supervisor, b"t").cause, DeathCause::Stalled);
        assert_eq!(entry(&supervisor, b"t").failures, 1);
    }

    /// 一對的兩個行程死的先後不同，這條只記一次、前台只收到一則 `down`。
    #[test]
    fn a_pair_dying_counts_once_in_either_order() {
        for (tag, order) in [
            ("tb-7-leaf-first", [LEAF, COMPOSITION]),
            ("tb-7-composition-first", [COMPOSITION, LEAF]),
        ] {
            let (mut supervisor, _, _) = with_a_pair(tag, PairState::Bound);
            supervisor.compositions[0].cause = Some(DeathCause::Stalled);
            supervisor.conversations[0].cause = Some(DeathCause::Stalled);
            supervisor.compositions[0].proc.kill_now();
            supervisor.conversations[0].proc.kill_now();
            front_events(&mut supervisor);
            for pid in order {
                supervisor.on_exit(pid, KILLED);
            }
            assert_eq!(entry(&supervisor, b"t").failures, 1, "{tag}");
            let downs = front_events(&mut supervisor);
            assert_eq!(downs, [down(b"t", DeathCause::Stalled)], "{tag}");
        }
    }

    /// 閘回的是表裡記的死因，不是固定值。
    #[test]
    fn the_gate_answers_with_the_recorded_cause() {
        let mut supervisor = unspawnable_with_front("tb-cause", false);
        let now = Instant::now();
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Memory, now);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Memory, now);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        only_down(&mut supervisor, b"t", DeathCause::Memory);
    }

    /// 事件順序：當場殺、收屍前的 `ensure` 不回；收屍送一則 `down`；窗裡再來的 `ensure` 被閘回一則 `down`，排在收屍的那則後面。
    #[test]
    fn the_gate_down_follows_the_death_notice() {
        let (mut supervisor, _) = with_an_unpaired_starter("tb-order", Some(b"t"), Instant::now());
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Memory, Instant::now());
        supervisor.conversations[0].phase = Phase::Up;
        supervisor.conversations[0].cause = Some(DeathCause::Memory);
        supervisor.conversations[0].proc.kill_now();
        front_events(&mut supervisor);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(front_events(&mut supervisor), []);
        supervisor.on_exit(LEAF, KILLED);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(
            front_events(&mut supervisor),
            [
                down(b"t", DeathCause::Memory),
                down(b"t", DeathCause::Memory)
            ]
        );
        assert!(supervisor.conversations.is_empty() && supervisor.pending.is_empty());
    }

    /// 名額滿、有可逐出的閒置行程時，被閘擋下的 `ensure` 不排隊、不讓位、不收任何行程。
    #[test]
    fn a_gated_ensure_makes_no_room_and_queues_nothing() {
        let mut supervisor = unspawnable_with_front("tb-room", false);
        for i in 0..4 {
            let mut idle = conversation(LEAF - i, 1, false);
            idle.thread = Some(vec![b'a' + i as u8]);
            idle.idle_since = Some(Instant::now() - Duration::from_secs(3600));
            supervisor.conversations.push(idle);
        }
        let now = Instant::now();
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, now);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, now);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        only_down(&mut supervisor, b"t", DeathCause::Crash);
        assert!(supervisor.pending.is_empty());
        assert!(supervisor
            .conversations
            .iter()
            .all(|c| c.proc.stop.is_none() && c.drain.is_none()));
    }

    /// 每個窗只寫一行稽核（`event:"backoff"`），帶這條的連續次數與窗長；`deaths` 不因被擋的請求變動。
    #[test]
    fn one_audit_line_per_window() {
        let (mut supervisor, audit) = with_an_audited_unspawnable("tb-audit", false);
        front_events(&mut supervisor);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        let before = audit_lines(&audit).len();
        let deaths = supervisor.deaths;
        for _ in 0..5 {
            supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        }
        let lines = audit_lines(&audit);
        assert_eq!(lines.len(), before + 1, "{lines:?}");
        let last = lines.last().unwrap();
        assert!(
            last.contains("\"event\":\"backoff\"")
                && last.contains("\"thread\":\"t\"")
                && last.contains("\"cause\":\"crash\"")
                && last.contains("\"failures\":2")
                && last.contains("\"wait_ms\":1000"),
            "{last}"
        );
        assert_eq!(supervisor.deaths, deaths, "被擋的請求不算死亡");

        // 下一個窗再寫一行。
        expire_window(&mut supervisor, b"t");
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        let backoffs = audit_lines(&audit)
            .iter()
            .filter(|line| line.contains("\"event\":\"backoff\""))
            .count();
        assert_eq!(backoffs, 2);
    }

    /// 窗裡的 `ensure` 不動預熱池的行程。
    #[test]
    fn a_gated_ensure_leaves_the_warm_pool_alone() {
        let mut supervisor = unspawnable_with_front("tb-warm", false);
        let mut warm = conversation(LEAF, 1, false);
        warm.thread = None;
        warm.phase = Phase::Warm;
        supervisor.conversations.push(warm);
        let now = Instant::now();
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, now);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, now);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(supervisor.conversations.len(), 1);
        assert_eq!(supervisor.conversations[0].thread, None);
    }

    /// 表不長過 [`args::THREAD_BACKOFF_ENTRIES`]：滿了丟最舊的；過了忘記時間的順手清掉。
    #[test]
    fn the_table_is_bounded_and_expires() {
        let mut supervisor = unspawnable_with_front("tb-table", false);
        let t0 = Instant::now();
        for i in 0..args::THREAD_BACKOFF_ENTRIES + 10 {
            supervisor.note_thread_failure(
                format!("t{i}").into_bytes(),
                DeathCause::Crash,
                t0 + Duration::from_micros(i as u64),
            );
        }
        assert_eq!(
            supervisor.thread_backoff.len(),
            args::THREAD_BACKOFF_ENTRIES
        );
        assert!(!supervisor.thread_backoff.contains_key(&b"t0"[..]));
        let last = format!("t{}", args::THREAD_BACKOFF_ENTRIES + 9).into_bytes();
        assert!(supervisor.thread_backoff.contains_key(&last));

        supervisor.note_thread_failure(
            b"late".to_vec(),
            DeathCause::Crash,
            t0 + args::THREAD_BACKOFF_FORGET + Duration::from_secs(1),
        );
        assert_eq!(supervisor.thread_backoff.len(), 1);
    }

    /// 停機中的 `ensure` 回 `down(shutdown)`，閘在它後面、不搶它。
    #[test]
    fn shutdown_is_answered_before_the_gate() {
        let mut supervisor = unspawnable_with_front("tb-shutdown", false);
        let now = Instant::now();
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Memory, now);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Memory, now);
        supervisor.shutting_down = true;
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        only_down(&mut supervisor, b"t", DeathCause::Shutdown);
        assert!(!entry(&supervisor, b"t").noted, "閘沒有跑");
    }

    /// 預熱池的退避與每條 thread 的表各算各的，互不牽動。
    #[test]
    fn the_warm_backoff_and_the_thread_table_are_independent() {
        let mut supervisor = unspawnable_with_front("tb-indep", false);
        let now = Instant::now();
        supervisor.warm_failed(now, false);
        assert!(supervisor.thread_backoff.is_empty());
        let (backoff, retry) = (supervisor.warm_backoff, supervisor.warm_retry_at);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, now);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, now);
        assert_eq!(
            (supervisor.warm_backoff, supervisor.warm_retry_at),
            (backoff, retry)
        );
    }

    /// 已經排在隊伍裡、表上沒有窗的 thread，名額出來就起（閘只在 `ensure`），成功起來也不多記一筆。
    #[cfg(target_os = "linux")]
    #[test]
    fn a_queued_thread_without_a_window_is_started_by_serve_pending() {
        let (mut supervisor, _) = with_an_unpaired_starter("tb-queued", Some(b"x"), Instant::now());
        supervisor.conversations.clear();
        supervisor.pending.push((b"t".to_vec(), OpenMode::Run));
        supervisor.serve_pending();
        assert_eq!(supervisor.conversations.len(), 1);
        assert_eq!(
            supervisor.conversations[0].thread.as_deref(),
            Some(&b"t"[..])
        );
        assert!(supervisor.thread_backoff.is_empty());
    }

    /// 等 `drain` 回答時被 `ensure` 排進隊伍的 thread，行程自己死了而這次開了窗：前台只收到那一則 `down`，隊伍裡的拿掉，
    /// `serve_pending` 不替它起；窗內再 `ensure` 得到閘的 `down`。
    #[test]
    fn an_unpaired_thread_queued_during_a_drain_is_not_restarted_when_its_death_opens_a_window() {
        let (mut supervisor, _) = with_an_unpaired_starter("tb-17", Some(b"t"), Instant::now());
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, Instant::now());
        supervisor.conversations[0].phase = Phase::Up;
        supervisor.conversations[0].drain = Some(Instant::now());
        front_events(&mut supervisor);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(supervisor.pending.len(), 1, "排進隊伍");
        supervisor.conversations[0].cause = Some(DeathCause::Crash);
        supervisor.conversations[0].proc.kill_now();
        supervisor.on_exit(LEAF, KILLED);
        only_down(&mut supervisor, b"t", DeathCause::Crash);
        assert!(supervisor.pending.is_empty());
        assert!(supervisor.conversations.is_empty(), "沒有替它起新的");
        assert_eq!(entry(&supervisor, b"t").failures, 2);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        only_down(&mut supervisor, b"t", DeathCause::Crash);
    }

    /// 成對同一件：組合行程留在 `Leafless`，`serve_pending` 不替排著的補葉子。
    #[test]
    fn a_paired_thread_queued_during_a_drain_is_not_refilled_when_its_death_opens_a_window() {
        let (mut supervisor, _, _) = with_a_pair("tb-18", PairState::Bound);
        supervisor.note_thread_failure(b"t".to_vec(), DeathCause::Crash, Instant::now());
        supervisor.conversations[0].drain = Some(Instant::now());
        front_events(&mut supervisor);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        assert_eq!(supervisor.pending.len(), 1, "排進隊伍");
        supervisor.conversations[0].cause = Some(DeathCause::Crash);
        supervisor.conversations[0].proc.kill_now();
        supervisor.on_exit(LEAF, KILLED);
        only_down(&mut supervisor, b"t", DeathCause::Crash);
        assert!(supervisor.pending.is_empty());
        assert!(matches!(
            supervisor.compositions[0].state(),
            PairState::Leafless { .. }
        ));
        assert!(supervisor.conversations.is_empty(), "沒有補葉子");
    }

    /// 等 `drain` 回答時被排進隊伍的 thread，行程自己死了、這是第一次失敗（沒有窗）：隊伍裡的留著，`serve_pending` 照起。
    #[cfg(target_os = "linux")]
    #[test]
    fn a_thread_queued_during_a_drain_is_restarted_when_its_first_failure_opens_no_window() {
        let (mut supervisor, _) = with_an_unpaired_starter("tb-19", Some(b"t"), Instant::now());
        supervisor.conversations[0].phase = Phase::Up;
        supervisor.conversations[0].drain = Some(Instant::now());
        front_events(&mut supervisor);
        supervisor.ensure(b"t".to_vec(), OpenMode::Run);
        supervisor.conversations[0].cause = Some(DeathCause::Crash);
        supervisor.conversations[0].proc.kill_now();
        supervisor.on_exit(LEAF, KILLED);
        only_down(&mut supervisor, b"t", DeathCause::Crash);
        assert_eq!(supervisor.conversations.len(), 1, "照起");
        assert_eq!(
            supervisor.conversations[0].thread.as_deref(),
            Some(&b"t"[..])
        );
        assert_eq!(entry(&supervisor, b"t").failures, 1);
    }

    /// 排在隊伍裡的 thread 自己的行程死了、這一次開了窗：它已經拿到那則 `down`，從隊伍拿掉，`serve_pending` 不再替它起；
    /// 沒開窗（第一次失敗）的照舊留著，由 `serve_pending` 起。
    #[test]
    fn a_failure_that_opens_a_window_takes_the_thread_out_of_the_queue() {
        let mut supervisor = unspawnable_with_front("tb-f1", false);
        supervisor.pending.push((b"t".to_vec(), OpenMode::Run));
        supervisor.pending.push((b"u".to_vec(), OpenMode::Run));
        supervisor.thread_down(b"t".to_vec(), DeathCause::Memory);
        assert_eq!(supervisor.pending.len(), 2, "第一次失敗沒有窗");
        supervisor.thread_down(b"t".to_vec(), DeathCause::Memory);
        assert_eq!(
            supervisor.pending,
            [(b"u".to_vec(), OpenMode::Run)],
            "第二次開了窗，t 拿掉，別的不動"
        );
        supervisor.thread_down(b"u".to_vec(), DeathCause::Evicted);
        assert_eq!(supervisor.pending.len(), 1, "逐出不算失敗");
    }

    /// 模型請求名額的兩個假對話行程（pid 是假的，`kill_now` 只會拿到 ESRCH）。
    const A: libc::pid_t = libc::pid_t::MAX - 10;
    const B: libc::pid_t = libc::pid_t::MAX - 11;

    /// 開了 `--model-requests <limit>`（等 1 秒）、手上有兩個已經 `up` 的對話行程 A、B 的監督行程。其他期限都關掉或推遠，
    /// [`Supervisor::next_deadline`] 看得到的只剩閘的。
    fn gated(tag: &str, limit: &str) -> Supervisor {
        let dir = temp(tag);
        let flags = [
            "--warm",
            "0",
            "--stats-ms",
            "0",
            "--stall-ms",
            "0",
            "--model-requests",
            limit,
            "--model-request-wait-ms",
            "1000",
        ];
        let run = dir.join("run");
        let mut supervisor = assembled(
            run.to_str().unwrap(),
            "/bin/true",
            &flags,
            &dir.join("audit.jsonl"),
        );
        supervisor.rss_poll_at = Instant::now() + Duration::from_secs(3600);
        for (pid, thread) in [(A, b"a"), (B, b"b")] {
            let mut conversation = conversation(pid, 1, false);
            conversation.proc.hello = true;
            conversation.thread = Some(thread.to_vec());
            supervisor.conversations.push(conversation);
        }
        supervisor
    }

    fn index_of(supervisor: &Supervisor, pid: libc::pid_t) -> usize {
        supervisor
            .conversations
            .iter()
            .position(|c| c.proc.pid == pid)
            .unwrap()
    }

    /// 對話行程 `pid` 送來一則回報。假行程的管線是接回自己的（[`conversation`]），所以先把監督行程送給它、還沒讀的框取走（[`commands_to`]）再叫。
    fn report_from(supervisor: &mut Supervisor, pid: libc::pid_t, report: ConversationReport) {
        let index = index_of(supervisor, pid);
        supervisor.conversations[index].proc.chan.send(
            &crate::supervisor_protocol::encode_conversation_report(&report),
        );
        supervisor.on_conversation_readable(index);
    }

    /// 監督行程送給 `pid` 的框。
    fn commands_to(supervisor: &mut Supervisor, pid: libc::pid_t) -> Vec<ConversationCommand> {
        let index = index_of(supervisor, pid);
        supervisor.conversations[index]
            .proc
            .chan
            .receive()
            .unwrap()
            .iter()
            .map(|payload| {
                crate::supervisor_protocol::decode_conversation_command(payload).unwrap()
            })
            .collect()
    }

    fn granted(request: u32) -> Vec<ConversationCommand> {
        vec![ConversationCommand::Granted { request }]
    }

    /// 兩條對話同時要：加總不超過上限，第三個排隊；A 還一個，名額直接交給 B 排著的那一個。
    #[test]
    fn two_conversations_share_one_machine_wide_limit() {
        let mut supervisor = gated("gate-sum", "2");
        report_from(
            &mut supervisor,
            A,
            ConversationReport::Acquire { request: 1 },
        );
        assert_eq!(commands_to(&mut supervisor, A), granted(1));
        report_from(
            &mut supervisor,
            B,
            ConversationReport::Acquire { request: 1 },
        );
        assert_eq!(commands_to(&mut supervisor, B), granted(1));
        report_from(
            &mut supervisor,
            B,
            ConversationReport::Acquire { request: 2 },
        );
        assert_eq!(commands_to(&mut supervisor, B), Vec::new());
        report_from(
            &mut supervisor,
            A,
            ConversationReport::Release { request: 1 },
        );
        assert_eq!(commands_to(&mut supervisor, A), Vec::new());
        assert_eq!(commands_to(&mut supervisor, B), granted(2));
        assert!(supervisor
            .conversations
            .iter()
            .all(|c| c.proc.stop.is_none()));
    }

    /// 拿著名額的 A 被殺：收屍時收回，名額交給隊首 B。
    #[test]
    fn a_killed_holder_gives_its_slot_to_the_head_of_the_queue() {
        let mut supervisor = gated("gate-kill", "1");
        report_from(
            &mut supervisor,
            A,
            ConversationReport::Acquire { request: 1 },
        );
        assert_eq!(commands_to(&mut supervisor, A), granted(1));
        report_from(
            &mut supervisor,
            A,
            ConversationReport::Acquire { request: 2 },
        );
        assert_eq!(commands_to(&mut supervisor, A), Vec::new());
        report_from(
            &mut supervisor,
            B,
            ConversationReport::Acquire { request: 7 },
        );
        assert_eq!(commands_to(&mut supervisor, B), Vec::new());
        assert!(supervisor
            .conversations
            .iter()
            .all(|c| c.proc.stop.is_none()));
        supervisor.on_exit(A, KILLED);
        assert_eq!(commands_to(&mut supervisor, B), granted(7));
    }

    /// 組合行程也可能持有名額（#1827 D278）：它送的 `acquire` 照給，它死了照收回。
    #[test]
    fn a_composition_holds_and_gives_back_slots_too() {
        let (mut supervisor, _, _) = with_a_pair("gate-composition", PairState::Bound);
        supervisor.gate = Some(gate::Gate::new(1, Duration::from_secs(60)));
        let composition = &mut supervisor.compositions[0];
        composition.proc.hello = true;
        composition
            .proc
            .chan
            .send(&crate::supervisor_protocol::encode_conversation_report(
                &ConversationReport::Acquire { request: 3 },
            ));
        supervisor.on_composition_readable(0);
        let answers: Vec<ConversationCommand> = supervisor.compositions[0]
            .proc
            .chan
            .receive()
            .unwrap()
            .iter()
            .map(|payload| {
                crate::supervisor_protocol::decode_conversation_command(payload).unwrap()
            })
            .collect();
        assert_eq!(answers, granted(3));
        supervisor.conversations[0].proc.hello = true;
        supervisor.conversations[0].proc.chan.send(
            &crate::supervisor_protocol::encode_conversation_report(&ConversationReport::Acquire {
                request: 4,
            }),
        );
        supervisor.on_conversation_readable(0);
        assert_eq!(commands_to(&mut supervisor, LEAF), Vec::new());
        supervisor.on_exit(COMPOSITION, KILLED);
        assert_eq!(commands_to(&mut supervisor, LEAF), granted(4));
    }

    /// 排過頭的回 `timed-out`，數字含它自己；期限在 [`Supervisor::next_deadline`] 裡，`on_timers` 到了才判。
    #[test]
    fn a_request_queued_past_the_wait_times_out_on_the_timer() {
        let mut supervisor = gated("gate-timeout", "1");
        report_from(
            &mut supervisor,
            A,
            ConversationReport::Acquire { request: 1 },
        );
        commands_to(&mut supervisor, A);
        let before = Instant::now();
        report_from(
            &mut supervisor,
            B,
            ConversationReport::Acquire { request: 5 },
        );
        let after = Instant::now();
        let deadline = supervisor.next_deadline().unwrap();
        let wait = Duration::from_millis(1000);
        assert!(
            before + wait <= deadline && deadline <= after + wait,
            "{deadline:?}"
        );
        supervisor.on_timers(deadline - Duration::from_millis(1));
        assert_eq!(commands_to(&mut supervisor, B), Vec::new());
        supervisor.on_timers(deadline);
        match commands_to(&mut supervisor, B).as_slice() {
            [ConversationCommand::TimedOut {
                request: 5,
                waited_ms,
                active: 1,
                waiting: 1,
                limit: 1,
            }] => assert!(*waited_ms >= 1000, "{waited_ms}"),
            other => panic!("{other:?}"),
        }
        assert_eq!(supervisor.next_deadline(), Some(supervisor.rss_poll_at));
        report_from(
            &mut supervisor,
            B,
            ConversationReport::Cancel { request: 5 },
        );
        report_from(
            &mut supervisor,
            B,
            ConversationReport::Acquire { request: 6 },
        );
        assert_eq!(commands_to(&mut supervisor, B), Vec::new());
    }

    /// 停機：對話行程開始收（stdin 關了）之後收不到框，排著的不交名額、直接丟掉，它新送的 `acquire` 也不理；拿著的照樣能還。
    #[test]
    fn at_shutdown_queued_requests_of_a_stopping_process_end_without_a_slot() {
        let mut supervisor = gated("gate-shutdown", "1");
        report_from(
            &mut supervisor,
            A,
            ConversationReport::Acquire { request: 1 },
        );
        commands_to(&mut supervisor, A);
        report_from(
            &mut supervisor,
            B,
            ConversationReport::Acquire { request: 1 },
        );
        supervisor.begin_shutdown(0);
        assert!(supervisor.advance_shutdown(Instant::now()).is_none());
        assert!(supervisor
            .conversations
            .iter()
            .all(|c| c.proc.stop.is_some()));
        supervisor.on_gate_report(B, &ConversationReport::Acquire { request: 2 });
        supervisor.on_gate_report(A, &ConversationReport::Release { request: 1 });
        let gate = supervisor.gate.as_ref().unwrap();
        assert_eq!((gate.active(), gate.waiting()), (0, 0));
        assert_eq!(
            supervisor.next_deadline(),
            Some(supervisor.rss_poll_at).min(
                supervisor
                    .conversations
                    .iter()
                    .filter_map(|c| c.proc.deadline())
                    .min()
            )
        );
    }

    /// 開始收了、但排著的框還沒寫完（寫端還開著）的行程也收不到回答：有空名額也不給它，它排著的輪到時跳過。
    #[test]
    fn a_process_being_stopped_with_frames_still_queued_gets_no_slot() {
        let mut supervisor = gated("gate-stopping", "1");
        report_from(
            &mut supervisor,
            A,
            ConversationReport::Acquire { request: 1 },
        );
        assert_eq!(commands_to(&mut supervisor, A), granted(1));
        report_from(
            &mut supervisor,
            B,
            ConversationReport::Acquire { request: 1 },
        );
        assert_eq!(commands_to(&mut supervisor, B), Vec::new());
        let b = index_of(&supervisor, B);
        supervisor.conversations[b].proc.stop = Some((Step::Eof, None));
        assert!(!supervisor.conversations[b].proc.chan.write_closed());
        supervisor.on_gate_report(A, &ConversationReport::Release { request: 1 });
        supervisor.on_gate_report(B, &ConversationReport::Acquire { request: 2 });
        let gate = supervisor.gate.as_ref().unwrap();
        assert_eq!((gate.active(), gate.waiting()), (0, 0));
        assert_eq!(commands_to(&mut supervisor, B), Vec::new());
    }

    /// 寫端已經關了（對方不收）、還沒開始收的行程也收不到回答：有空名額也不給它，它排著的輪到時跳過。
    #[test]
    fn a_process_whose_control_channel_no_longer_writes_gets_no_slot() {
        let mut supervisor = gated("gate-write-closed", "1");
        report_from(
            &mut supervisor,
            A,
            ConversationReport::Acquire { request: 1 },
        );
        assert_eq!(commands_to(&mut supervisor, A), granted(1));
        report_from(
            &mut supervisor,
            B,
            ConversationReport::Acquire { request: 1 },
        );
        assert_eq!(commands_to(&mut supervisor, B), Vec::new());
        let b = index_of(&supervisor, B);
        supervisor.conversations[b].proc.chan.close_write();
        assert!(supervisor.conversations[b].proc.stop.is_none());
        supervisor.on_gate_report(A, &ConversationReport::Release { request: 1 });
        supervisor.on_gate_report(B, &ConversationReport::Acquire { request: 2 });
        let gate = supervisor.gate.as_ref().unwrap();
        assert_eq!((gate.active(), gate.waiting()), (0, 0));
    }

    /// 出廠不開：沒給 `--model-requests`，`hello` 帶 0；照理不會來的 `acquire` 當場給、不記帳。
    #[test]
    fn without_the_flag_there_is_no_gate() {
        let dir = temp("gate-off");
        let mut supervisor = assembled(
            dir.join("run").to_str().unwrap(),
            "/bin/true",
            &["--warm", "0"],
            &dir.join("audit.jsonl"),
        );
        assert!(supervisor.gate.is_none());
        let mut conversation = conversation(A, 1, false);
        conversation.proc.hello = true;
        supervisor.conversations.push(conversation);
        for request in 1..=3 {
            report_from(&mut supervisor, A, ConversationReport::Acquire { request });
            assert_eq!(commands_to(&mut supervisor, A), granted(request));
        }
    }
}
