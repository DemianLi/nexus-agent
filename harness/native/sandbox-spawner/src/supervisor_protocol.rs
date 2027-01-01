//! 監督行程的控制面：監督行程與它起的三種子行程（每條對話一個的對話行程、一個前台、一個宿主）之間的訊息。
//! 這裡只定每則訊息的格式與意思（含哪一則回答哪一則）；什麼時候送、收到後怎麼處置，屬於監督行程與各個子行程。
//! 一對＝同一條 thread 的 Rust 組合行程加 Node 葉子行程；組合行程走對話行程的通道與編解碼。
//!
//! **每條通道兩個方向的第一框都是 `hello`**，帶 [`PROTOCOL_VERSION`]：監督行程起了子行程就先送自己的，子行程送出的第一框也要是它的。
//! 版本不相等就是錯配（同一次建置出貨的兩邊才相容，不做跨版本協商），判法見監督行程。給對話行程（含組合行程）與前台的 `hello` 另帶一個身分 token：
//! 它們連宿主時拿它證明自己是誰（宿主照監督行程給的身分表核對，見 [`HostCommand::Grant`]）。token 只走這條通道，不放環境變數或命令列。
//!
//! 框與欄位同 spawner 的控制通道（[`crate::protocol`] 的檔頭）：`u32 LE 長度` 接著內容，內容第一個 byte 是種類；數字是 `u32 LE`（`seq` 是 `u64 LE`），清單是 `u32 LE 個數` 接著每一項，
//! 字串是 `u32 LE 長度 + UTF-8 bytes`，列舉是一個 byte。送端只送 UTF-8；這裡照 bytes 收、不驗，TS 端解到壞序列換成 U+FFFD、不丟錯。資料（對話本身的請求與回應）不經這裡，前台直接連對話行程的 socket。
//!
//! 三條通道、六個方向，各有一組種類 byte、各自一支解碼器。**種類 byte 在六個方向之間不重複**：大寫是送給監督行程的，小寫是監督行程送出的。
//! 這幾條通道之間送錯通道或方向時，解碼器回「不認得的種類」，不會把它當成另一則形狀相同的訊息。跟 spawner 控制通道的種類 byte
//! 有重疊（`R`、`E`），那條通道的框送到這裡不在保證內。
//!
//! `decode_*` 遇到截斷、框尾多餘、不認得的種類或列舉碼都回 [`DecodeError`]；`encode_*` 不會失敗。
//!
//! 時間只送相對值：兩個行程的時鐘不同源，監督行程用自己的單調時鐘記收到的時間點。

use crate::protocol::{DecodeError, Reader, Writer};

/// 控制面的協定版本。兩邊各自的常數要跟 `supervisor-vectors.json` 的 `protocolVersion` 相等（兩邊的測試各自核對）；改了任何一則訊息的格式就加一。
/// 宿主 socket 的協定版本另算（`nexus-host` 的 `HOST_PROTOCOL_VERSION`，向量檔 `host-vectors.json`）。
pub const PROTOCOL_VERSION: u32 = 15;

/// 宿主的 `--plugins` 檔案讀不了或解析不過時的結束碼。監督行程看它判斷插件清單壞了，所以放在兩邊共用的協定這裡。
pub const HOST_EXIT_CONFIG: i32 = 4;

/// 前台在 serve 起好之前就失敗（設定或環境錯，例如嵌入方的對應表不合規、指標 token 檔權限過寬）時的結束碼。監督行程看它判斷前台起不來，
/// 前台（TS）那一側的常數要跟它與向量檔的 `frontExitStart` 相等。選 Node 自己不會用的碼：未捕捉的例外是 1，其他內部錯誤落在 1–14。
pub const FRONT_EXIT_START: i32 = 78;

/// 監督行程 → 對話行程，或一對裡的組合行程。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConversationCommand {
    /// 第一框。`token` 是這個行程連宿主時用的身分（ASCII）。`model_requests` 是全機的模型請求並行上限（`--model-requests`），0 是不限：
    /// 不是 0 時，這個行程每個模型請求送出之前都要經 [`ConversationReport::Acquire`] 取名額。
    Hello {
        version: u32,
        token: Vec<u8>,
        model_requests: u32,
    },
    /// 綁定一條 thread。預熱池裡的行程與一開始就為某條 thread 起的行程都走這一則。
    Bind { thread_id: Vec<u8> },
    /// 準備收：對話行程確認自己仍閒置才回 [`ConversationReport::Drained`]，否則回 [`ConversationReport::Busy`]。收掉是接著關 stdin。
    Drain,
    /// 只給組合行程：同一對裡葉子行程現在的 pid，以最後收到的一則為準；組合行程只認這個 pid 的連線。
    Leaf { pid: u32 },
    /// 只給組合行程：人核准了這條對話的 `interrupt_id`，或答了它問的「結果不明」（[`FrontRequest::Approve`]）。一般核准交給核准帳本（沒開就不記），
    /// 「結果不明」的回答對問題簿；之後回 [`ConversationReport::Approved`]，帶回 `request`。
    Approve {
        request: u32,
        interrupt_id: Vec<u8>,
        answer: Answer,
    },
    /// 回 [`ConversationReport::Acquire`]：這個 `request` 拿到一個名額了。
    Granted { request: u32 },
    /// 回 [`ConversationReport::Acquire`]：這個 `request` 排隊超過 `--model-request-wait-ms`，已經離開隊伍、沒拿到名額，請求不送出。
    /// `waited_ms` 是它排了多久；`active`、`waiting`、`limit` 是判逾時那一刻全機在跑的名額數、排隊數（含它自己）與上限，給對話行程寫那一行說明。
    TimedOut {
        request: u32,
        waited_ms: u32,
        active: u32,
        waiting: u32,
        limit: u32,
    },
}

/// 一輪的開始或結束。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnPhase {
    Begin = 0,
    End = 1,
}

/// 對話行程（或一對裡的組合行程）→ 監督行程。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConversationReport {
    /// 第一框。`runs_loop` 是這個行程宣告 agent loop 在自己這裡：[`ConversationReport::Turn`]、[`ConversationReport::Idle`]、[`ConversationReport::Busy`] 與
    /// [`ConversationCommand::Drain`] 的回答只由宣告的那個行程送。單獨一個對話行程一定要宣告；一對裡恰好一個宣告。
    Hello {
        version: u32,
        runs_loop: bool,
    },
    /// 根建好、插件載完，可以綁 thread。
    Ready,
    /// 已綁定 `thread_id`，帶回同一個 id。
    Bound {
        thread_id: Vec<u8>,
    },
    Turn {
        phase: TurnPhase,
    },
    /// 變成閒置（對話行程自己判斷的閒置）時送，帶送出時已經閒置了多久（毫秒）。超過 `u32::MAX`（約 49.7 天）時送端送 `u32::MAX`。
    Idle {
        idle_ms: u32,
    },
    /// 不再閒置。也是收到 [`ConversationCommand::Drain`] 時仍不閒置的回答。
    Busy,
    /// 一輪中定時送；監督行程用它判斷事件迴圈有沒有卡死。
    Heartbeat,
    /// 回 [`ConversationCommand::Drain`]：確認仍閒置，不再接新的請求，可以收了。
    Drained,
    /// 只有組合行程送：回 [`ConversationCommand::Approve`]。
    Approved {
        request: u32,
        receipt: Receipt,
    },
    /// 要一個模型請求的名額。`request` 是送端自己編的號（同一個行程裡不重複）；監督行程回 [`ConversationCommand::Granted`] 或 [`ConversationCommand::TimedOut`]。
    Acquire {
        request: u32,
    },
    /// 還一個拿到的名額。不認得的號不理（還過、或已經逾時）。
    Release {
        request: u32,
    },
    /// 不排了（等待中被中止）。已經拿到名額（`granted` 還在路上）的當成 [`ConversationReport::Release`]；不認得的號不理。
    Cancel {
        request: u32,
    },
}

/// 前台要一條 thread 的對話行程時，這次打開是為了什麼。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenMode {
    /// 要跑 agent。
    Run = 0,
    /// 只讀歷史：閒置時間短、名額滿時最先被逐出。
    ReadOnly = 1,
}

/// 前台 → 監督行程。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FrontRequest {
    /// 第一框。
    Hello { version: u32 },
    /// serve 起好、在聽了。`hello` 在這之前就送。
    Ready,
    /// 回 [`FrontEvent::StopAdmission`]：前台已經不收新的請求了。
    AdmissionStopped,
    /// 要這條 thread 的對話行程；監督行程回 [`FrontEvent::Up`]、[`FrontEvent::Down`] 或 [`FrontEvent::Capacity`]。
    /// `shared_root` 是「這條 thread 的可寫根就是 `--workspace`」（舊 thread，前台讀 header 判的）：行程要多給那一處的寫權，
    /// 監督行程上得了這份限制時不拿預熱池的，要起的時候才給（[`Supervisor`](crate::supervisor) 的 `--shared-write`）。
    Ensure {
        thread_id: Vec<u8>,
        open: OpenMode,
        shared_root: bool,
    },
    /// 前台用完了（例如讀完歷史），這條 thread 的行程可以先收。只收只讀開啟的；已經轉成一般的（收到過 `ensure(run)` 或 `turn(begin)`）不理，照閒置時限收。
    Release { thread_id: Vec<u8> },
    /// 人核准了 `thread_id` 上的 `interrupt_id`，或答了它問的「結果不明」。一般核准，前台收到帶同一個 `request`、回條是 [`Receipt::Approval`] 的
    /// [`FrontEvent::Approved`] 才把答覆轉給對話行程；「結果不明」的回答是 [`UnknownOutcome::Recorded`] 或 [`UnknownOutcome::Repeated`] 才轉。
    /// `request` 是前台自己編的號。
    Approve {
        request: u32,
        thread_id: Vec<u8>,
        interrupt_id: Vec<u8>,
        answer: Answer,
    },
}

/// 人對一筆結果不明的動作選了什麼。碼從 1 起。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Choice {
    /// 已經完成。
    Done = 1,
    /// 再做一次。
    Redo = 2,
    /// 停在這裡。
    Stop = 3,
}

/// 一筆結果不明的動作（`log` 加 `seq` 認它）與人的選擇。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answered {
    pub log: Vec<u8>,
    pub seq: u64,
    pub choice: Choice,
}

/// 人對一顆中斷的回答，在兩則 `approve` 裡。監督行程原樣轉送，不看內容。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Answer {
    /// 一般核准：准。
    Approval,
    /// 「結果不明」那一題每一筆的選擇。`question` 是組合行程發的編號。
    UnknownOutcome {
        question: Vec<u8>,
        answers: Vec<Answered>,
    },
}

/// 一份「結果不明」的回答收得怎樣。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UnknownOutcome {
    /// 第一個到的，記下了。
    Recorded,
    /// 跟記下的那份一樣。
    Repeated,
    /// 別的答案先到了。`choices` 是記下的選擇，照這次送來的順序。
    Answered { choices: Vec<Choice> },
    /// 沒有這個問題，或清單對不上。
    Stale,
}

/// 回 `approve` 的回條。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Receipt {
    /// 沒有可交的組合行程。只在監督行程 → 前台，[`ConversationReport::Approved`] 帶它解不開。
    None,
    /// 一般核准收到了。
    Approval,
    UnknownOutcome {
        question: Vec<u8>,
        result: UnknownOutcome,
    },
}

/// 對話行程為什麼結束。碼從 1 起，[`FrontEvent::Stats`] 的 `deaths` 依碼的順序排。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeathCause {
    /// V8 的 heap 上限。
    Heap = 1,
    /// 監督行程因 RSS 超過上限殺的。
    Memory = 2,
    /// 主機或 cgroup 的 OOM killer 殺的。
    HostOom = 3,
    /// 監督行程因時鐘或心跳殺的。
    Stalled = 4,
    /// 其他非零結束或訊號，含沒起成。
    Crash = 5,
    /// 閒置逐出。
    Evicted = 6,
    /// 整台停機。
    Shutdown = 7,
    /// 控制通道的第一框不是 `hello`、協定版本對不上，或對話行程的 `hello` 沒宣告 loop 在自己這裡。
    Protocol = 8,
}

/// 死因的種數，也是 [`FrontEvent::Stats`] 的 `deaths` 的長度。
pub const DEATH_CAUSES: usize = 8;

impl DeathCause {
    pub fn from_u8(v: u8) -> Option<DeathCause> {
        Some(match v {
            1 => DeathCause::Heap,
            2 => DeathCause::Memory,
            3 => DeathCause::HostOom,
            4 => DeathCause::Stalled,
            5 => DeathCause::Crash,
            6 => DeathCause::Evicted,
            7 => DeathCause::Shutdown,
            8 => DeathCause::Protocol,
            _ => return None,
        })
    }
}

/// 監督行程 → 前台。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FrontEvent {
    /// 第一框。`token` 是前台連宿主時用的身分（ASCII）；前台每次（重）起都換一個。
    Hello { version: u32, token: Vec<u8> },
    /// 整台要停機了：前台不再收新的請求，做到了回 [`FrontRequest::AdmissionStopped`]。監督行程等這個回答（有上限）才開始收對話行程。
    StopAdmission,
    /// 這條 thread 的對話行程在 `socket` 上聽，前台直接連。
    Up { thread_id: Vec<u8>, socket: Vec<u8> },
    /// 這條 thread 的對話行程結束了，或沒起成（`Crash`）。
    Down {
        thread_id: Vec<u8>,
        cause: DeathCause,
    },
    /// 名額滿、沒有可逐出的，這條 thread 沒起：前台回 `thread_at_capacity`。`current` 含預熱池與起動中的行程。
    Capacity {
        thread_id: Vec<u8>,
        current: u32,
        limit: u32,
    },
    /// 給前台的 `/metrics`：活著的對話行程數（含預熱池）、預熱池的大小、全部對話行程 RSS 的合計（KiB），與各類死因的累計。
    Stats {
        live: u32,
        warm: u32,
        rss_kib: u32,
        deaths: [u32; DEATH_CAUSES],
    },
    /// 回 [`FrontRequest::Approve`]。這條 thread 的組合行程回了就是它的回條（一般核准沒開核准帳本或沒有日誌時不記，照回 [`Receipt::Approval`]）；
    /// 沒有可交的組合行程（不成對、那一對不在、還沒送 `hello` 或正在收）由監督行程直接回 [`Receipt::None`]。
    Approved { request: u32, receipt: Receipt },
}

/// 宿主連線的身分是誰的。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Front = 0,
    Conversation = 1,
    /// 一對裡的組合行程。
    Composition = 2,
}

/// 監督行程 → 宿主。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostCommand {
    /// 第一框。
    Hello { version: u32 },
    /// 這個 pid 拿這個 token 連進來就是它：前台，或對話行程、組合行程（`thread` 是它綁的那條；還沒綁是空的）。同一個 pid 再送一次就整筆換掉
    /// （對話行程綁了 thread 時）。宿主每次（重）起送出 [`HostReport::Ready`] 之後，監督行程把當下整張表重送一遍。
    /// `generation` 是監督行程每 spawn 一個行程就發的序號（從 1 起，0 保留給「沒有」）：同一個行程的每一筆都一樣，pid 被重用之後的新行程不同。
    /// 宿主報 [`HostReport::Violation`] 時原樣帶回，監督行程才分得出那則回報是不是現在這個行程的。
    Grant {
        pid: u32,
        generation: u32,
        token: Vec<u8>,
        role: Role,
        thread: Vec<u8>,
    },
    /// 這個 pid 的身分作廢，而且行程結束了：監督行程在收屍之前送（那時 pid 還沒被收，不會被別的行程拿去用），宿主一併忘掉它的隔離。
    /// 宿主收到時先把 listen backlog 收完，再撤掉表上那一筆：它驗過身分的連線斷掉；還沒送 `hello` 的（含剛從 backlog 收進來的）
    /// 從此不管送什麼都只回 `rejected`、報 [`HostReport::Unregistered`]，同一個 pid 號碼之後再登記也不照新的那一筆驗。
    Revoke { pid: u32 },
    /// 這個 pid 的身分隔離到它結束：撤法同 [`HostCommand::Revoke`]，另外記住它，之後給它的 `rejected` 帶 `quarantined`，到收屍前的 `revoke` 為止。
    /// 監督行程在隔離的當下送；宿主（重）起時，還活著、已隔離的 pid 也各送一筆，排在 `synced` 之前。
    Quarantine { pid: u32 },
    /// 身分表送完了：宿主每次（重）起送出 [`HostReport::Ready`] 之後，監督行程把當下整張表的 [`HostCommand::Grant`] 與 [`HostCommand::Quarantine`] 都寫完，最後送這一筆；表是空的也送。
    /// 宿主收到之前不讀任何客戶端連線（`hello` 留在核心的緩衝區），這樣剛起來的宿主不會在表還沒到時把合法的行程回成「沒有登記」。
    /// 每個宿主行程一生只送一次；之後的 `grant`、`revoke`、`quarantine` 都是增量，不再送。
    Synced,
}

/// 宿主 → 監督行程。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostReport {
    /// 第一框。
    Hello { version: u32 },
    /// 在聽了，可以收身分表。在這之前的失敗（含沒起成）算「ready 之前的失敗」，見監督行程的退避。
    Ready,
    /// 一條連線違反協定（框太大、內容解不開、重複的 `hello`、版本或 token 不對），宿主已經斷了它，那個 pid 的身分也在宿主那邊作廢了
    /// （監督行程那邊還排著的 `grant` 寫過去會再登記，所以監督行程隔離時送 `quarantine`）。撤過的連線不會報這個，見 `Unregistered`。
    /// `pid` 是 `SO_PEERCRED` 讀到的，讀不到或 uid 不同是 0；`reason` 是給人看的一句話（UTF-8）。
    /// `generation` 是那條連線所屬的那一筆 [`HostCommand::Grant`] 的序號：送過 `hello` 的是驗它時那一筆，還沒送的是宿主讀乾淨控制通道之後
    /// 表上那個 pid 的那一筆；表上沒有是 0。監督行程只在 pid 與序號都對上現在的行程時隔離它。
    Violation {
        pid: u32,
        generation: u32,
        reason: Vec<u8>,
    },
    /// 宿主拒了一條連線、斷了它，沒有撤任何身分：它送了 `hello` 而 pid 不在宿主的表上，或它是撤過的連線（送什麼都算）。`pid` 同上。
    /// 不一定是違規：合法行程那一筆還沒寫進宿主的 pipe 時（宿主剛起來或剛重起、監督行程還沒送表，或那一筆還排在監督行程這邊），
    /// 或這是撤銷之前就連上的連線（pid 被重用、同一個號碼上一個行程留下的，或重用得比宿主讀 pipe 快、新行程先連上的），也是這樣；要不要算違規由監督行程判斷。
    /// `conn` 是宿主替連線編的號（這個宿主行程裡依 accept 的順序從 1 起），宿主自己的 log 也寫這個號，兩邊對得起來。
    /// `reason` 是宿主回給那條連線的理由（UTF-8）：送 `hello` 的是「沒有登記」；撤過的連線違反協定（壞框，或剛被撤的已驗連線送重複的 `hello`）是那個違規的理由；監督行程判成違規時照它寫稽核。
    Unregistered {
        pid: u32,
        conn: u32,
        reason: Vec<u8>,
    },
    /// 一個 `call` 被宿主的角色檢查拒絕（`mcp/client` 的 `control` 只收前台；宿主帶 `--mcp-composition-only` 時，`mcp/client` 的其餘方法只收組合行程）：連線沒斷、身分沒撤，只是這一次被擋，
    /// 呼叫方收到錯誤碼 `denied`。`pid` 與 `generation` 同 [`HostReport::Violation`]（那條連線所屬那一筆的序號），`service`、`method` 是被叫的（UTF-8）。
    /// 監督行程照 pid 與序號找到現在的行程、寫一行稽核；對不上現在的行程的（上一個同號行程的回報）只寫稽核、`role` 記 `unknown`。
    Denied {
        pid: u32,
        generation: u32,
        service: Vec<u8>,
        method: Vec<u8>,
    },
    /// `--plugins` 的插件清單讀不了或解析不過，取代 `ready`；送完宿主就以 [`HOST_EXIT_CONFIG`] 結束。`reason` 是宿主寫的那句錯誤（UTF-8）。
    ConfigBroken { reason: Vec<u8> },
}

const CMD_HELLO: u8 = b'w';
const CMD_BIND: u8 = b'b';
const CMD_DRAIN: u8 = b'd';
const CMD_LEAF: u8 = b'l';
const CMD_APPROVE: u8 = b'n';
const CMD_GRANTED: u8 = b'g';
const CMD_TIMED_OUT: u8 = b'e';
const REP_HELLO: u8 = b'V';
const REP_READY: u8 = b'R';
const REP_BOUND: u8 = b'B';
const REP_TURN: u8 = b'T';
const REP_IDLE: u8 = b'I';
const REP_BUSY: u8 = b'Y';
const REP_HEARTBEAT: u8 = b'H';
const REP_DRAINED: u8 = b'D';
const REP_APPROVED: u8 = b'W';
const REP_ACQUIRE: u8 = b'C';
const REP_RELEASE: u8 = b'U';
const REP_CANCEL: u8 = b'X';
const REQ_HELLO: u8 = b'F';
const REQ_ADMISSION_STOPPED: u8 = b'S';
const REQ_READY: u8 = b'O';
const REQ_ENSURE: u8 = b'E';
const REQ_RELEASE: u8 = b'L';
const REQ_APPROVE: u8 = b'A';
const EV_HELLO: u8 = b'f';
const EV_STOP_ADMISSION: u8 = b's';
const EV_UP: u8 = b'u';
const EV_DOWN: u8 = b'x';
const EV_CAPACITY: u8 = b'c';
const EV_STATS: u8 = b'm';
const EV_APPROVED: u8 = b'o';
const HCMD_HELLO: u8 = b'k';
const HCMD_GRANT: u8 = b'a';
const HCMD_REVOKE: u8 = b'r';
const HCMD_SYNCED: u8 = b'y';
const HCMD_QUARANTINE: u8 = b'q';
const HREP_HELLO: u8 = b'K';
const HREP_READY: u8 = b'Q';
const HREP_VIOLATION: u8 = b'P';
const HREP_UNREGISTERED: u8 = b'N';
const HREP_CONFIG_BROKEN: u8 = b'G';
const HREP_DENIED: u8 = b'D';

fn write_choice(w: &mut Writer, choice: Choice) {
    w.u8(choice as u8);
}

fn read_choice(r: &mut Reader<'_>) -> Result<Choice, DecodeError> {
    Ok(match r.u8()? {
        1 => Choice::Done,
        2 => Choice::Redo,
        3 => Choice::Stop,
        _ => return Err(DecodeError("不認得的選擇")),
    })
}

/// 讀一份清單：個數，再逐項讀。一項最少 `item` bytes，個數多過剩下的內容就先擋掉，不配置一個巨大的 `Vec`。
fn read_list<T>(
    r: &mut Reader<'_>,
    item: usize,
    read: fn(&mut Reader<'_>) -> Result<T, DecodeError>,
) -> Result<Vec<T>, DecodeError> {
    let count = r.u32()? as usize;
    if count > r.buf.len() / item {
        return Err(DecodeError("清單個數超過內容"));
    }
    (0..count).map(|_| read(r)).collect()
}

fn write_answer(w: &mut Writer, answer: &Answer) {
    match answer {
        Answer::Approval => w.u8(0),
        Answer::UnknownOutcome { question, answers } => {
            w.u8(1);
            w.bytes(question);
            w.u32(answers.len() as u32);
            for answer in answers {
                w.bytes(&answer.log);
                w.u64(answer.seq);
                write_choice(w, answer.choice);
            }
        }
    }
}

fn read_answer(r: &mut Reader<'_>) -> Result<Answer, DecodeError> {
    Ok(match r.u8()? {
        0 => Answer::Approval,
        1 => Answer::UnknownOutcome {
            question: r.bytes()?,
            answers: read_list(r, 13, |r| {
                Ok(Answered {
                    log: r.bytes()?,
                    seq: r.u64()?,
                    choice: read_choice(r)?,
                })
            })?,
        },
        _ => return Err(DecodeError("不認得的回答")),
    })
}

fn write_receipt(w: &mut Writer, receipt: &Receipt) {
    match receipt {
        Receipt::None => w.u8(0),
        Receipt::Approval => w.u8(1),
        Receipt::UnknownOutcome { question, result } => {
            w.u8(2);
            w.bytes(question);
            match result {
                UnknownOutcome::Recorded => w.u8(0),
                UnknownOutcome::Repeated => w.u8(1),
                UnknownOutcome::Answered { choices } => {
                    w.u8(2);
                    w.u32(choices.len() as u32);
                    for choice in choices {
                        write_choice(w, *choice);
                    }
                }
                UnknownOutcome::Stale => w.u8(3),
            }
        }
    }
}

fn read_receipt(r: &mut Reader<'_>) -> Result<Receipt, DecodeError> {
    Ok(match r.u8()? {
        0 => Receipt::None,
        1 => Receipt::Approval,
        2 => Receipt::UnknownOutcome {
            question: r.bytes()?,
            result: match r.u8()? {
                0 => UnknownOutcome::Recorded,
                1 => UnknownOutcome::Repeated,
                2 => UnknownOutcome::Answered {
                    choices: read_list(r, 1, read_choice)?,
                },
                3 => UnknownOutcome::Stale,
                _ => return Err(DecodeError("不認得的回答結果")),
            },
        },
        _ => return Err(DecodeError("不認得的核准回條")),
    })
}

fn decoded<T>(
    mut r: Reader<'_>,
    read: impl FnOnce(&mut Reader<'_>, u8) -> Result<T, DecodeError>,
) -> Result<T, DecodeError> {
    let kind = r.u8()?;
    let value = read(&mut r, kind)?;
    r.end()?;
    Ok(value)
}

pub fn encode_conversation_command(command: &ConversationCommand) -> Vec<u8> {
    let mut w = Writer(Vec::new());
    match command {
        ConversationCommand::Hello {
            version,
            token,
            model_requests,
        } => {
            w.u8(CMD_HELLO);
            w.u32(*version);
            w.bytes(token);
            w.u32(*model_requests);
        }
        ConversationCommand::Bind { thread_id } => {
            w.u8(CMD_BIND);
            w.bytes(thread_id);
        }
        ConversationCommand::Drain => w.u8(CMD_DRAIN),
        ConversationCommand::Leaf { pid } => {
            w.u8(CMD_LEAF);
            w.u32(*pid);
        }
        ConversationCommand::Approve {
            request,
            interrupt_id,
            answer,
        } => {
            w.u8(CMD_APPROVE);
            w.u32(*request);
            w.bytes(interrupt_id);
            write_answer(&mut w, answer);
        }
        ConversationCommand::Granted { request } => {
            w.u8(CMD_GRANTED);
            w.u32(*request);
        }
        ConversationCommand::TimedOut {
            request,
            waited_ms,
            active,
            waiting,
            limit,
        } => {
            w.u8(CMD_TIMED_OUT);
            w.u32(*request);
            w.u32(*waited_ms);
            w.u32(*active);
            w.u32(*waiting);
            w.u32(*limit);
        }
    }
    w.0
}

pub fn decode_conversation_command(payload: &[u8]) -> Result<ConversationCommand, DecodeError> {
    decoded(Reader { buf: payload }, |r, kind| {
        Ok(match kind {
            CMD_HELLO => ConversationCommand::Hello {
                version: r.u32()?,
                token: r.bytes()?,
                model_requests: r.u32()?,
            },
            CMD_BIND => ConversationCommand::Bind {
                thread_id: r.bytes()?,
            },
            CMD_DRAIN => ConversationCommand::Drain,
            CMD_LEAF => ConversationCommand::Leaf { pid: r.u32()? },
            CMD_APPROVE => ConversationCommand::Approve {
                request: r.u32()?,
                interrupt_id: r.bytes()?,
                answer: read_answer(r)?,
            },
            CMD_GRANTED => ConversationCommand::Granted { request: r.u32()? },
            CMD_TIMED_OUT => ConversationCommand::TimedOut {
                request: r.u32()?,
                waited_ms: r.u32()?,
                active: r.u32()?,
                waiting: r.u32()?,
                limit: r.u32()?,
            },
            _ => return Err(DecodeError("不認得的種類")),
        })
    })
}

pub fn encode_conversation_report(report: &ConversationReport) -> Vec<u8> {
    let mut w = Writer(Vec::new());
    match report {
        ConversationReport::Hello { version, runs_loop } => {
            w.u8(REP_HELLO);
            w.u32(*version);
            w.u8(u8::from(*runs_loop));
        }
        ConversationReport::Ready => w.u8(REP_READY),
        ConversationReport::Bound { thread_id } => {
            w.u8(REP_BOUND);
            w.bytes(thread_id);
        }
        ConversationReport::Turn { phase } => {
            w.u8(REP_TURN);
            w.u8(*phase as u8);
        }
        ConversationReport::Idle { idle_ms } => {
            w.u8(REP_IDLE);
            w.u32(*idle_ms);
        }
        ConversationReport::Busy => w.u8(REP_BUSY),
        ConversationReport::Heartbeat => w.u8(REP_HEARTBEAT),
        ConversationReport::Drained => w.u8(REP_DRAINED),
        ConversationReport::Approved { request, receipt } => {
            w.u8(REP_APPROVED);
            w.u32(*request);
            write_receipt(&mut w, receipt);
        }
        ConversationReport::Acquire { request } => {
            w.u8(REP_ACQUIRE);
            w.u32(*request);
        }
        ConversationReport::Release { request } => {
            w.u8(REP_RELEASE);
            w.u32(*request);
        }
        ConversationReport::Cancel { request } => {
            w.u8(REP_CANCEL);
            w.u32(*request);
        }
    }
    w.0
}

pub fn decode_conversation_report(payload: &[u8]) -> Result<ConversationReport, DecodeError> {
    decoded(Reader { buf: payload }, |r, kind| {
        Ok(match kind {
            REP_HELLO => ConversationReport::Hello {
                version: r.u32()?,
                runs_loop: match r.u8()? {
                    0 => false,
                    1 => true,
                    _ => return Err(DecodeError("不認得的 loop 宣告")),
                },
            },
            REP_READY => ConversationReport::Ready,
            REP_BOUND => ConversationReport::Bound {
                thread_id: r.bytes()?,
            },
            REP_TURN => ConversationReport::Turn {
                phase: match r.u8()? {
                    0 => TurnPhase::Begin,
                    1 => TurnPhase::End,
                    _ => return Err(DecodeError("不認得的一輪階段")),
                },
            },
            REP_IDLE => ConversationReport::Idle { idle_ms: r.u32()? },
            REP_BUSY => ConversationReport::Busy,
            REP_HEARTBEAT => ConversationReport::Heartbeat,
            REP_DRAINED => ConversationReport::Drained,
            REP_APPROVED => ConversationReport::Approved {
                request: r.u32()?,
                receipt: match read_receipt(r)? {
                    Receipt::None => return Err(DecodeError("組合行程的回條不能是 none")),
                    receipt => receipt,
                },
            },
            REP_ACQUIRE => ConversationReport::Acquire { request: r.u32()? },
            REP_RELEASE => ConversationReport::Release { request: r.u32()? },
            REP_CANCEL => ConversationReport::Cancel { request: r.u32()? },
            _ => return Err(DecodeError("不認得的種類")),
        })
    })
}

pub fn encode_front_request(request: &FrontRequest) -> Vec<u8> {
    let mut w = Writer(Vec::new());
    match request {
        FrontRequest::Hello { version } => {
            w.u8(REQ_HELLO);
            w.u32(*version);
        }
        FrontRequest::Ready => w.u8(REQ_READY),
        FrontRequest::AdmissionStopped => w.u8(REQ_ADMISSION_STOPPED),
        FrontRequest::Ensure {
            thread_id,
            open,
            shared_root,
        } => {
            w.u8(REQ_ENSURE);
            w.bytes(thread_id);
            w.u8(*open as u8);
            w.u8(u8::from(*shared_root));
        }
        FrontRequest::Release { thread_id } => {
            w.u8(REQ_RELEASE);
            w.bytes(thread_id);
        }
        FrontRequest::Approve {
            request,
            thread_id,
            interrupt_id,
            answer,
        } => {
            w.u8(REQ_APPROVE);
            w.u32(*request);
            w.bytes(thread_id);
            w.bytes(interrupt_id);
            write_answer(&mut w, answer);
        }
    }
    w.0
}

pub fn decode_front_request(payload: &[u8]) -> Result<FrontRequest, DecodeError> {
    decoded(Reader { buf: payload }, |r, kind| {
        Ok(match kind {
            REQ_HELLO => FrontRequest::Hello { version: r.u32()? },
            REQ_READY => FrontRequest::Ready,
            REQ_ADMISSION_STOPPED => FrontRequest::AdmissionStopped,
            REQ_ENSURE => FrontRequest::Ensure {
                thread_id: r.bytes()?,
                open: match r.u8()? {
                    0 => OpenMode::Run,
                    1 => OpenMode::ReadOnly,
                    _ => return Err(DecodeError("不認得的打開方式")),
                },
                shared_root: match r.u8()? {
                    0 => false,
                    1 => true,
                    _ => return Err(DecodeError("不認得的可寫根種類")),
                },
            },
            REQ_RELEASE => FrontRequest::Release {
                thread_id: r.bytes()?,
            },
            REQ_APPROVE => FrontRequest::Approve {
                request: r.u32()?,
                thread_id: r.bytes()?,
                interrupt_id: r.bytes()?,
                answer: read_answer(r)?,
            },
            _ => return Err(DecodeError("不認得的種類")),
        })
    })
}

pub fn encode_front_event(event: &FrontEvent) -> Vec<u8> {
    let mut w = Writer(Vec::new());
    match event {
        FrontEvent::Hello { version, token } => {
            w.u8(EV_HELLO);
            w.u32(*version);
            w.bytes(token);
        }
        FrontEvent::StopAdmission => w.u8(EV_STOP_ADMISSION),
        FrontEvent::Up { thread_id, socket } => {
            w.u8(EV_UP);
            w.bytes(thread_id);
            w.bytes(socket);
        }
        FrontEvent::Down { thread_id, cause } => {
            w.u8(EV_DOWN);
            w.bytes(thread_id);
            w.u8(*cause as u8);
        }
        FrontEvent::Capacity {
            thread_id,
            current,
            limit,
        } => {
            w.u8(EV_CAPACITY);
            w.bytes(thread_id);
            w.u32(*current);
            w.u32(*limit);
        }
        FrontEvent::Stats {
            live,
            warm,
            rss_kib,
            deaths,
        } => {
            w.u8(EV_STATS);
            w.u32(*live);
            w.u32(*warm);
            w.u32(*rss_kib);
            for count in deaths {
                w.u32(*count);
            }
        }
        FrontEvent::Approved { request, receipt } => {
            w.u8(EV_APPROVED);
            w.u32(*request);
            write_receipt(&mut w, receipt);
        }
    }
    w.0
}

pub fn decode_front_event(payload: &[u8]) -> Result<FrontEvent, DecodeError> {
    decoded(Reader { buf: payload }, |r, kind| {
        Ok(match kind {
            EV_HELLO => FrontEvent::Hello {
                version: r.u32()?,
                token: r.bytes()?,
            },
            EV_STOP_ADMISSION => FrontEvent::StopAdmission,
            EV_UP => FrontEvent::Up {
                thread_id: r.bytes()?,
                socket: r.bytes()?,
            },
            EV_DOWN => FrontEvent::Down {
                thread_id: r.bytes()?,
                cause: DeathCause::from_u8(r.u8()?).ok_or(DecodeError("不認得的死因"))?,
            },
            EV_APPROVED => FrontEvent::Approved {
                request: r.u32()?,
                receipt: read_receipt(r)?,
            },
            EV_CAPACITY => FrontEvent::Capacity {
                thread_id: r.bytes()?,
                current: r.u32()?,
                limit: r.u32()?,
            },
            EV_STATS => {
                let (live, warm, rss_kib) = (r.u32()?, r.u32()?, r.u32()?);
                let mut deaths = [0; DEATH_CAUSES];
                for count in &mut deaths {
                    *count = r.u32()?;
                }
                FrontEvent::Stats {
                    live,
                    warm,
                    rss_kib,
                    deaths,
                }
            }
            _ => return Err(DecodeError("不認得的種類")),
        })
    })
}

pub fn encode_host_command(command: &HostCommand) -> Vec<u8> {
    let mut w = Writer(Vec::new());
    match command {
        HostCommand::Hello { version } => {
            w.u8(HCMD_HELLO);
            w.u32(*version);
        }
        HostCommand::Grant {
            pid,
            generation,
            token,
            role,
            thread,
        } => {
            w.u8(HCMD_GRANT);
            w.u32(*pid);
            w.u32(*generation);
            w.bytes(token);
            w.u8(*role as u8);
            w.bytes(thread);
        }
        HostCommand::Revoke { pid } => {
            w.u8(HCMD_REVOKE);
            w.u32(*pid);
        }
        HostCommand::Quarantine { pid } => {
            w.u8(HCMD_QUARANTINE);
            w.u32(*pid);
        }
        HostCommand::Synced => w.u8(HCMD_SYNCED),
    }
    w.0
}

pub fn decode_host_command(payload: &[u8]) -> Result<HostCommand, DecodeError> {
    decoded(Reader { buf: payload }, |r, kind| {
        Ok(match kind {
            HCMD_HELLO => HostCommand::Hello { version: r.u32()? },
            HCMD_GRANT => HostCommand::Grant {
                pid: r.u32()?,
                generation: r.u32()?,
                token: r.bytes()?,
                role: match r.u8()? {
                    0 => Role::Front,
                    1 => Role::Conversation,
                    2 => Role::Composition,
                    _ => return Err(DecodeError("不認得的角色")),
                },
                thread: r.bytes()?,
            },
            HCMD_REVOKE => HostCommand::Revoke { pid: r.u32()? },
            HCMD_QUARANTINE => HostCommand::Quarantine { pid: r.u32()? },
            HCMD_SYNCED => HostCommand::Synced,
            _ => return Err(DecodeError("不認得的種類")),
        })
    })
}

pub fn encode_host_report(report: &HostReport) -> Vec<u8> {
    let mut w = Writer(Vec::new());
    match report {
        HostReport::Hello { version } => {
            w.u8(HREP_HELLO);
            w.u32(*version);
        }
        HostReport::Ready => w.u8(HREP_READY),
        HostReport::Violation {
            pid,
            generation,
            reason,
        } => {
            w.u8(HREP_VIOLATION);
            w.u32(*pid);
            w.u32(*generation);
            w.bytes(reason);
        }
        HostReport::ConfigBroken { reason } => {
            w.u8(HREP_CONFIG_BROKEN);
            w.bytes(reason);
        }
        HostReport::Denied {
            pid,
            generation,
            service,
            method,
        } => {
            w.u8(HREP_DENIED);
            w.u32(*pid);
            w.u32(*generation);
            w.bytes(service);
            w.bytes(method);
        }
        HostReport::Unregistered { pid, conn, reason } => {
            w.u8(HREP_UNREGISTERED);
            w.u32(*pid);
            w.u32(*conn);
            w.bytes(reason);
        }
    }
    w.0
}

pub fn decode_host_report(payload: &[u8]) -> Result<HostReport, DecodeError> {
    decoded(Reader { buf: payload }, |r, kind| {
        Ok(match kind {
            HREP_HELLO => HostReport::Hello { version: r.u32()? },
            HREP_READY => HostReport::Ready,
            HREP_VIOLATION => HostReport::Violation {
                pid: r.u32()?,
                generation: r.u32()?,
                reason: r.bytes()?,
            },
            HREP_UNREGISTERED => HostReport::Unregistered {
                pid: r.u32()?,
                conn: r.u32()?,
                reason: r.bytes()?,
            },
            HREP_CONFIG_BROKEN => HostReport::ConfigBroken { reason: r.bytes()? },
            HREP_DENIED => HostReport::Denied {
                pid: r.u32()?,
                generation: r.u32()?,
                service: r.bytes()?,
                method: r.bytes()?,
            },
            _ => return Err(DecodeError("不認得的種類")),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = include_str!("../supervisor-vectors.json");

    /// `supervisor-vectors.json` 每一組依序的 `hex`，Node 端對同一份測。用字串切的：一組到縮排兩格的 `]` 為止，組內的值不能含 `"hex": "`。
    fn vectors(group: &str) -> Vec<Vec<u8>> {
        let start = VECTORS.find(&format!("\"{group}\"")).unwrap();
        let section = &VECTORS[start..];
        let section = &section[..section.find("\n  ]").unwrap()];
        crate::protocol::hex_values(section)
    }

    const T: &[u8] = b"0c4f1c8e-thread";
    const TOKEN: &[u8] = b"00112233445566778899aabbccddeeff";

    const QUESTION: &[u8] = b"00112233445566778899aabbccddeeff";

    /// 三個選擇各一筆；`seq` 有 0、超過 32 位元的與 JavaScript 的最大安全整數。
    fn every_choice() -> Answer {
        let answered = |log: &str, seq, choice| Answered {
            log: log.as_bytes().to_vec(),
            seq,
            choice,
        };
        Answer::UnknownOutcome {
            question: QUESTION.to_vec(),
            answers: vec![
                answered("log-é", 0, Choice::Done),
                answered("log-b", 0x1_0000_0002, Choice::Redo),
                answered("", (1 << 53) - 1, Choice::Stop),
            ],
        }
    }

    fn already() -> UnknownOutcome {
        UnknownOutcome::Answered {
            choices: vec![Choice::Stop, Choice::Redo, Choice::Done],
        }
    }

    fn outcome(result: UnknownOutcome) -> Receipt {
        Receipt::UnknownOutcome {
            question: QUESTION.to_vec(),
            result,
        }
    }

    fn commands() -> Vec<ConversationCommand> {
        vec![
            ConversationCommand::Hello {
                version: PROTOCOL_VERSION,
                token: TOKEN.to_vec(),
                model_requests: 0,
            },
            ConversationCommand::Hello {
                version: PROTOCOL_VERSION,
                token: TOKEN.to_vec(),
                model_requests: 8,
            },
            ConversationCommand::Bind {
                thread_id: T.to_vec(),
            },
            ConversationCommand::Bind {
                thread_id: "é\n\t".as_bytes().to_vec(),
            },
            ConversationCommand::Drain,
            ConversationCommand::Leaf { pid: 4242 },
            ConversationCommand::Approve {
                request: 7,
                interrupt_id: b"0123456789abcdef".to_vec(),
                answer: Answer::Approval,
            },
            ConversationCommand::Approve {
                request: 8,
                interrupt_id: b"i-1".to_vec(),
                answer: every_choice(),
            },
            ConversationCommand::Granted { request: u32::MAX },
            ConversationCommand::TimedOut {
                request: 3,
                waited_ms: 60_000,
                active: 8,
                waiting: 2,
                limit: 8,
            },
        ]
    }

    fn reports() -> Vec<ConversationReport> {
        vec![
            ConversationReport::Hello {
                version: PROTOCOL_VERSION,
                runs_loop: true,
            },
            ConversationReport::Hello {
                version: PROTOCOL_VERSION,
                runs_loop: false,
            },
            ConversationReport::Ready,
            ConversationReport::Bound {
                thread_id: T.to_vec(),
            },
            ConversationReport::Turn {
                phase: TurnPhase::Begin,
            },
            ConversationReport::Turn {
                phase: TurnPhase::End,
            },
            ConversationReport::Idle { idle_ms: 0 },
            ConversationReport::Idle { idle_ms: u32::MAX },
            ConversationReport::Busy,
            ConversationReport::Heartbeat,
            ConversationReport::Drained,
            ConversationReport::Approved {
                request: u32::MAX,
                receipt: Receipt::Approval,
            },
            ConversationReport::Approved {
                request: 8,
                receipt: outcome(UnknownOutcome::Recorded),
            },
            ConversationReport::Approved {
                request: 8,
                receipt: outcome(UnknownOutcome::Repeated),
            },
            ConversationReport::Approved {
                request: 8,
                receipt: outcome(already()),
            },
            ConversationReport::Approved {
                request: 8,
                receipt: outcome(UnknownOutcome::Stale),
            },
            ConversationReport::Acquire { request: 1 },
            ConversationReport::Release { request: 1 },
            ConversationReport::Cancel { request: u32::MAX },
        ]
    }

    fn requests() -> Vec<FrontRequest> {
        vec![
            FrontRequest::Hello {
                version: PROTOCOL_VERSION,
            },
            FrontRequest::Ready,
            FrontRequest::AdmissionStopped,
            FrontRequest::Ensure {
                thread_id: T.to_vec(),
                open: OpenMode::Run,
                shared_root: false,
            },
            FrontRequest::Ensure {
                thread_id: Vec::new(),
                open: OpenMode::ReadOnly,
                shared_root: true,
            },
            FrontRequest::Release {
                thread_id: T.to_vec(),
            },
            FrontRequest::Approve {
                request: 1,
                thread_id: b"t-1".to_vec(),
                interrupt_id: "é".as_bytes().to_vec(),
                answer: Answer::Approval,
            },
            FrontRequest::Approve {
                request: 2,
                thread_id: b"t-1".to_vec(),
                interrupt_id: b"i-1".to_vec(),
                answer: every_choice(),
            },
        ]
    }

    const CAUSES: [DeathCause; DEATH_CAUSES] = [
        DeathCause::Heap,
        DeathCause::Memory,
        DeathCause::HostOom,
        DeathCause::Stalled,
        DeathCause::Crash,
        DeathCause::Evicted,
        DeathCause::Shutdown,
        DeathCause::Protocol,
    ];

    fn events() -> Vec<FrontEvent> {
        let mut events = vec![
            FrontEvent::Hello {
                version: PROTOCOL_VERSION,
                token: TOKEN.to_vec(),
            },
            FrontEvent::StopAdmission,
            FrontEvent::Up {
                thread_id: T.to_vec(),
                socket: b"/run/nexus/s-0700/thread a.sock".to_vec(),
            },
        ];
        events.extend(CAUSES.map(|cause| FrontEvent::Down {
            thread_id: T.to_vec(),
            cause,
        }));
        events.push(FrontEvent::Capacity {
            thread_id: T.to_vec(),
            current: 156,
            limit: 155,
        });
        events.push(FrontEvent::Stats {
            live: 3,
            warm: 1,
            rss_kib: u32::MAX,
            deaths: [1, 2, 3, 4, 5, 6, 7, 8],
        });
        events.extend(
            [
                Receipt::Approval,
                Receipt::None,
                outcome(UnknownOutcome::Recorded),
                outcome(UnknownOutcome::Repeated),
                outcome(already()),
                outcome(UnknownOutcome::Stale),
            ]
            .map(|receipt| FrontEvent::Approved {
                request: 7,
                receipt,
            }),
        );
        events
    }

    fn host_commands() -> Vec<HostCommand> {
        vec![
            HostCommand::Hello {
                version: PROTOCOL_VERSION,
            },
            HostCommand::Grant {
                pid: 4242,
                generation: 1,
                token: TOKEN.to_vec(),
                role: Role::Front,
                thread: Vec::new(),
            },
            HostCommand::Grant {
                pid: u32::MAX,
                generation: u32::MAX,
                token: TOKEN.to_vec(),
                role: Role::Conversation,
                thread: T.to_vec(),
            },
            HostCommand::Grant {
                pid: 4243,
                generation: 2,
                token: TOKEN.to_vec(),
                role: Role::Composition,
                thread: T.to_vec(),
            },
            HostCommand::Revoke { pid: 4242 },
            HostCommand::Quarantine { pid: 4242 },
            HostCommand::Synced,
        ]
    }

    fn host_reports() -> Vec<HostReport> {
        vec![
            HostReport::Hello {
                version: PROTOCOL_VERSION,
            },
            HostReport::Ready,
            HostReport::Violation {
                pid: 4242,
                generation: 7,
                reason: "框太大".as_bytes().to_vec(),
            },
            HostReport::Unregistered {
                pid: 4242,
                conn: 7,
                reason: "沒有登記".as_bytes().to_vec(),
            },
            HostReport::ConfigBroken {
                reason: "清單壞了".as_bytes().to_vec(),
            },
            HostReport::Denied {
                pid: 4242,
                generation: 7,
                service: b"mcp/client".to_vec(),
                method: b"open".to_vec(),
            },
        ]
    }

    /// `cases` 要跟向量檔同一組同一順序，數量也要相等。
    fn check<T: PartialEq + std::fmt::Debug>(
        group: &str,
        cases: &[T],
        encode: fn(&T) -> Vec<u8>,
        decode: fn(&[u8]) -> Result<T, DecodeError>,
    ) {
        let vectors = vectors(group);
        assert_eq!(vectors.len(), cases.len(), "{group} 的向量數");
        for (case, bytes) in cases.iter().zip(&vectors) {
            assert_eq!(&encode(case), bytes, "{case:?}");
            assert_eq!(decode(bytes).as_ref(), Ok(case));
        }
    }

    #[test]
    fn the_shared_vectors_match_both_directions() {
        check(
            "conversationCommands",
            &commands(),
            encode_conversation_command,
            decode_conversation_command,
        );
        check(
            "conversationReports",
            &reports(),
            encode_conversation_report,
            decode_conversation_report,
        );
        check(
            "frontRequests",
            &requests(),
            encode_front_request,
            decode_front_request,
        );
        check(
            "frontEvents",
            &events(),
            encode_front_event,
            decode_front_event,
        );
        check(
            "hostCommands",
            &host_commands(),
            encode_host_command,
            decode_host_command,
        );
        check(
            "hostReports",
            &host_reports(),
            encode_host_report,
            decode_host_report,
        );
    }

    /// `Synced` 只有種類位元組：來回一致，種類後面多一個位元組就解不開。
    #[test]
    fn synced_is_a_bare_kind_byte() {
        assert_eq!(encode_host_command(&HostCommand::Synced), vec![HCMD_SYNCED]);
        assert_eq!(
            decode_host_command(&[HCMD_SYNCED]).unwrap(),
            HostCommand::Synced
        );
        assert!(decode_host_command(&[HCMD_SYNCED, 0]).is_err());
    }

    #[test]
    fn the_protocol_version_matches_the_vector_file() {
        let key = "\"protocolVersion\": ";
        let at = VECTORS.find(key).unwrap() + key.len();
        let digits: String = VECTORS[at..]
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        assert_eq!(digits.parse::<u32>().unwrap(), PROTOCOL_VERSION);
    }

    #[test]
    fn the_front_start_exit_code_matches_the_vector_file() {
        let key = "\"frontExitStart\": ";
        let at = VECTORS.find(key).unwrap() + key.len();
        let digits: String = VECTORS[at..]
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        assert_eq!(digits.parse::<i32>().unwrap(), FRONT_EXIT_START);
    }

    /// 這裡列出的每個種類 byte、每一類死因都要有向量。清單是手寫的，新增種類要同時加進來（TS 那一側由型別強制）。
    #[test]
    fn every_kind_and_cause_has_a_vector() {
        let kinds = |group: &str| {
            vectors(group)
                .iter()
                .map(|v| v[0])
                .collect::<std::collections::BTreeSet<u8>>()
        };
        let expect = |group: &str, all: &[u8]| {
            assert_eq!(kinds(group), all.iter().copied().collect(), "{group}")
        };
        expect(
            "conversationCommands",
            &[
                CMD_HELLO,
                CMD_BIND,
                CMD_DRAIN,
                CMD_LEAF,
                CMD_APPROVE,
                CMD_GRANTED,
                CMD_TIMED_OUT,
            ],
        );
        expect(
            "conversationReports",
            &[
                REP_HELLO,
                REP_READY,
                REP_BOUND,
                REP_TURN,
                REP_IDLE,
                REP_BUSY,
                REP_HEARTBEAT,
                REP_DRAINED,
                REP_APPROVED,
                REP_ACQUIRE,
                REP_RELEASE,
                REP_CANCEL,
            ],
        );
        expect(
            "frontRequests",
            &[
                REQ_HELLO,
                REQ_READY,
                REQ_ADMISSION_STOPPED,
                REQ_ENSURE,
                REQ_RELEASE,
                REQ_APPROVE,
            ],
        );
        expect(
            "frontEvents",
            &[
                EV_HELLO,
                EV_STOP_ADMISSION,
                EV_UP,
                EV_DOWN,
                EV_CAPACITY,
                EV_STATS,
                EV_APPROVED,
            ],
        );
        expect(
            "hostCommands",
            &[
                HCMD_HELLO,
                HCMD_GRANT,
                HCMD_REVOKE,
                HCMD_QUARANTINE,
                HCMD_SYNCED,
            ],
        );
        expect(
            "hostReports",
            &[
                HREP_HELLO,
                HREP_READY,
                HREP_VIOLATION,
                HREP_UNREGISTERED,
                HREP_CONFIG_BROKEN,
                HREP_DENIED,
            ],
        );
        let downs: Vec<DeathCause> = events()
            .into_iter()
            .filter_map(|e| match e {
                FrontEvent::Down { cause, .. } => Some(cause),
                _ => None,
            })
            .collect();
        assert_eq!(downs, CAUSES);
        for (code, cause) in (1u8..).zip(CAUSES) {
            assert_eq!(cause as u8, code);
            assert_eq!(DeathCause::from_u8(code), Some(cause));
        }
    }

    type Accepts = fn(&[u8]) -> bool;

    const DECODERS: [(&str, Accepts); 6] = [
        ("conversationCommands", |b| {
            decode_conversation_command(b).is_ok()
        }),
        ("conversationReports", |b| {
            decode_conversation_report(b).is_ok()
        }),
        ("frontRequests", |b| decode_front_request(b).is_ok()),
        ("frontEvents", |b| decode_front_event(b).is_ok()),
        ("hostCommands", |b| decode_host_command(b).is_ok()),
        ("hostReports", |b| decode_host_report(b).is_ok()),
    ];

    #[test]
    fn kind_bytes_do_not_repeat_across_directions() {
        let all = [
            CMD_HELLO,
            CMD_BIND,
            CMD_DRAIN,
            CMD_LEAF,
            CMD_GRANTED,
            CMD_TIMED_OUT,
            REP_HELLO,
            REP_READY,
            REP_BOUND,
            REP_TURN,
            REP_IDLE,
            REP_BUSY,
            REP_HEARTBEAT,
            REP_DRAINED,
            REP_ACQUIRE,
            REP_RELEASE,
            REP_CANCEL,
            REQ_HELLO,
            REQ_ADMISSION_STOPPED,
            REQ_ENSURE,
            REQ_RELEASE,
            EV_HELLO,
            EV_STOP_ADMISSION,
            EV_UP,
            EV_DOWN,
            EV_CAPACITY,
            EV_STATS,
            HCMD_HELLO,
            HCMD_GRANT,
            HCMD_REVOKE,
            HCMD_QUARANTINE,
            HCMD_SYNCED,
            HREP_HELLO,
            HREP_READY,
            HREP_VIOLATION,
            HREP_UNREGISTERED,
            HREP_CONFIG_BROKEN,
        ];
        assert_eq!(
            all.iter().collect::<std::collections::BTreeSet<_>>().len(),
            all.len()
        );
        // 送錯方向的框：每一組的每一則，其他五支解碼器都不收。
        for (group, _) in DECODERS {
            for bytes in vectors(group) {
                for (other, accepts) in DECODERS {
                    assert_eq!(
                        accepts(&bytes),
                        group == other,
                        "{group} 的 {bytes:02x?} 給 {other}"
                    );
                }
            }
        }
    }

    #[test]
    fn truncated_trailing_or_unknown_input_is_rejected() {
        for (group, accepts) in DECODERS {
            for bytes in vectors(group) {
                for cut in 0..bytes.len() {
                    assert!(!accepts(&bytes[..cut]), "{group} 截在 {cut}");
                }
                let mut extra = bytes.clone();
                extra.push(0);
                assert!(!accepts(&extra), "{group} 多一個 byte");
            }
            assert!(!accepts(b"Z"), "{group}");
        }
        let turn = encode_conversation_report(&ConversationReport::Turn {
            phase: TurnPhase::End,
        });
        assert_eq!(
            decode_conversation_report(&[turn[0], 2]),
            Err(DecodeError("不認得的一輪階段"))
        );
        let hello = encode_conversation_report(&ConversationReport::Hello {
            version: PROTOCOL_VERSION,
            runs_loop: true,
        });
        assert_eq!(
            decode_conversation_report(&[&hello[..5], &[2]].concat()),
            Err(DecodeError("不認得的 loop 宣告"))
        );
        let approved = encode_front_event(&FrontEvent::Approved {
            request: 1,
            receipt: Receipt::Approval,
        });
        assert_eq!(
            decode_front_event(&[&approved[..5], &[3]].concat()),
            Err(DecodeError("不認得的核准回條"))
        );
        let none = encode_conversation_report(&ConversationReport::Approved {
            request: 1,
            receipt: Receipt::None,
        });
        assert_eq!(
            decode_conversation_report(&none),
            Err(DecodeError("組合行程的回條不能是 none"))
        );
        let receipt = |tail: &[u8]| {
            let recorded = encode_front_event(&FrontEvent::Approved {
                request: 1,
                receipt: outcome(UnknownOutcome::Recorded),
            });
            decode_front_event(&[&recorded[..recorded.len() - 1], tail].concat())
        };
        assert_eq!(receipt(&[4]), Err(DecodeError("不認得的回答結果")));
        for choice in [0, 4] {
            assert_eq!(
                receipt(&[2, 1, 0, 0, 0, choice]),
                Err(DecodeError("不認得的選擇"))
            );
        }
        assert_eq!(
            receipt(&[2, 2, 0, 0, 0, 1]),
            Err(DecodeError("清單個數超過內容"))
        );
        let answer = |tail: &[u8]| {
            let approve = encode_front_request(&FrontRequest::Approve {
                request: 1,
                thread_id: Vec::new(),
                interrupt_id: Vec::new(),
                answer: Answer::Approval,
            });
            decode_front_request(&[&approve[..approve.len() - 1], tail].concat())
        };
        assert_eq!(answer(&[2]), Err(DecodeError("不認得的回答")));
        // 最短的一筆：`log` 是空字串。
        let shortest = [&[1, 0, 0, 0, 0, 1, 0, 0, 0][..], &[0; 12], &[3]].concat();
        assert!(answer(&shortest).is_ok());
        assert_eq!(
            answer(&[&[1, 0, 0, 0, 0, 255, 255, 255, 255][..], &[0; 64]].concat()),
            Err(DecodeError("清單個數超過內容"))
        );
        let mut ensure = encode_front_request(&FrontRequest::Ensure {
            thread_id: Vec::new(),
            open: OpenMode::Run,
            shared_root: false,
        });
        let open_at = ensure.len() - 2;
        ensure[open_at] = 2;
        assert_eq!(
            decode_front_request(&ensure),
            Err(DecodeError("不認得的打開方式"))
        );
        ensure[open_at] = 0;
        *ensure.last_mut().unwrap() = 2;
        assert_eq!(
            decode_front_request(&ensure),
            Err(DecodeError("不認得的可寫根種類"))
        );
        for code in [0, DEATH_CAUSES as u8 + 1, u8::MAX] {
            let mut down = encode_front_event(&FrontEvent::Down {
                thread_id: Vec::new(),
                cause: DeathCause::Heap,
            });
            *down.last_mut().unwrap() = code;
            assert_eq!(decode_front_event(&down), Err(DecodeError("不認得的死因")));
        }
        let mut grant = encode_host_command(&HostCommand::Grant {
            pid: 1,
            generation: 1,
            token: Vec::new(),
            role: Role::Front,
            thread: Vec::new(),
        });
        grant[13] = 3;
        assert_eq!(
            decode_host_command(&grant),
            Err(DecodeError("不認得的角色"))
        );
    }

    /// 每一個合法向量逐 byte 截斷、逐位元翻轉：解碼器只回 `Ok` 或 `Err`，不 panic（panic 會讓這條測試失敗）。
    /// 翻轉後解得開的，重新編碼要得回同一串 bytes：解碼器不會把兩種輸入讀成同一個值。
    #[test]
    fn every_truncation_and_bit_flip_decodes_without_panicking() {
        fn roundtrip<T>(
            bytes: &[u8],
            decode: fn(&[u8]) -> Result<T, DecodeError>,
            encode: fn(&T) -> Vec<u8>,
        ) {
            if let Ok(value) = decode(bytes) {
                assert_eq!(encode(&value), bytes, "{bytes:02x?}");
            }
        }
        type Run = fn(&[u8]);
        let codecs: [(&str, Run); 6] = [
            ("conversationCommands", |b| {
                roundtrip(b, decode_conversation_command, encode_conversation_command)
            }),
            ("conversationReports", |b| {
                roundtrip(b, decode_conversation_report, encode_conversation_report)
            }),
            ("frontRequests", |b| {
                roundtrip(b, decode_front_request, encode_front_request)
            }),
            ("frontEvents", |b| {
                roundtrip(b, decode_front_event, encode_front_event)
            }),
            ("hostCommands", |b| {
                roundtrip(b, decode_host_command, encode_host_command)
            }),
            ("hostReports", |b| {
                roundtrip(b, decode_host_report, encode_host_report)
            }),
        ];
        let mut tried = 0;
        for (group, run) in codecs {
            for bytes in vectors(group) {
                for cut in 0..=bytes.len() {
                    run(&bytes[..cut]);
                    tried += 1;
                }
                for bit in 0..bytes.len() * 8 {
                    let mut flipped = bytes.clone();
                    flipped[bit / 8] ^= 1 << (bit % 8);
                    run(&flipped);
                    tried += 1;
                }
            }
        }
        assert!(tried > 1000, "{tried}");
    }
}
