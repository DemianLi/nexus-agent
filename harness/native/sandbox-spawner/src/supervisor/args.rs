//! 監督行程的命令列。

use super::cpu::Config;
use std::ffi::OsString;
use std::path::PathBuf;
use std::time::Duration;

pub const USAGE: &str = "nexus-supervisor --run-dir <目錄> --audit <檔> --front <程式> [--front-arg <參數>]... \
--conversation <程式> [--conversation-arg <參數>]... [--conversation-write <目錄>]... [--shared-write <目錄>] [--composition <程式> [--composition-arg <參數>]...] [--eof-grace-ms <毫秒>] [--term-grace-ms <毫秒>] [--front-restart-ms <毫秒>] \
[--rss-limit-mb <MiB>] [--rss-poll-ms <毫秒>] [--stall-ms <毫秒>] [--start-timeout-ms <毫秒>] [--capacity <條>] [--warm <個>] [--idle-ms <毫秒>] \
[--read-only-idle-ms <毫秒>] [--drain-timeout-ms <毫秒>] [--stats-ms <毫秒>] [--throttle-ms <毫秒>] [--throttle-run-ms <毫秒>] \
[--throttle-stop-ms <毫秒>] [--admission-timeout-ms <毫秒>] [--host <程式> [--host-arg <參數>]... [--host-backoff-ms <毫秒>] \
[--host-backoff-max-ms <毫秒>] [--host-start-failures <次>] [--host-stable-ms <毫秒>] [--host-ready-timeout-ms <毫秒>]] \
[--model-requests <個> [--model-request-wait-ms <毫秒>]]";

/// stdin EOF 之後等多久才送 SIGTERM。
pub const DEFAULT_EOF_GRACE: Duration = Duration::from_millis(6_000);
/// SIGTERM 之後等多久才送 SIGKILL。
pub const DEFAULT_TERM_GRACE: Duration = Duration::from_millis(3_000);
/// 前台結束後隔多久重起。
pub const DEFAULT_FRONT_RESTART: Duration = Duration::from_millis(1_000);
/// 多久讀一次對話行程的 RSS。
pub const DEFAULT_RSS_POLL: Duration = Duration::from_millis(250);
/// 送出 `bind` 之後多久沒聽到對話行程任何一則回報，就判 `stalled`。
pub const DEFAULT_STALL: Duration = Duration::from_millis(15_000);
/// 一對起了（或補了葉子）之後多久還沒讀到組合行程的 `ready`，就整對收掉。
pub const DEFAULT_START_TIMEOUT: Duration = Duration::from_millis(30_000);
/// 沉默多久才看要不要壓住吃滿 CPU 的對話行程（[`super::cpu`]）。
pub const DEFAULT_THROTTLE: Duration = Duration::from_millis(2_000);
/// 壓住時每一輪放它跑多久。
pub const DEFAULT_THROTTLE_RUN: Duration = Duration::from_millis(25);
/// 壓住時每一輪停它多久。
pub const DEFAULT_THROTTLE_STOP: Duration = Duration::from_millis(75);
/// 預熱池的大小。
pub const DEFAULT_WARM: u32 = 1;
/// 一般對話行程閒置多久就逐出。
pub const DEFAULT_IDLE: Duration = Duration::from_millis(2 * 60 * 60 * 1000);
/// 只讀開啟的對話行程閒置多久就逐出。
pub const DEFAULT_READ_ONLY_IDLE: Duration = Duration::from_millis(5 * 60 * 1000);
/// 送出 `drain` 之後等回答多久。
pub const DEFAULT_DRAIN_TIMEOUT: Duration = Duration::from_millis(5_000);
/// 多久給前台一次 `stats`。
pub const DEFAULT_STATS: Duration = Duration::from_millis(10_000);
/// 停機時等前台回「已停准入」多久。
pub const DEFAULT_ADMISSION_TIMEOUT: Duration = Duration::from_millis(5_000);
/// 預熱池補不起來（行程起不來、沒到 `ready` 就死、或沒活多久就死）時，下一次補之前最多等多久：從 [`backoff_start`] 起、每次失敗加倍到這裡為止。
/// 不開旗標：這是監督行程內部的節流，沒有理由讓營運者調。
pub const WARM_BACKOFF_MAX: Duration = Duration::from_millis(30_000);
/// 預熱失敗距上一次至少這麼久，或這個行程到過 `ready` 而且活過這麼久才死，下一次補的等待回到 [`backoff_start`]（[`super::Supervisor::warm_failed`]）。
pub const WARM_STABLE: Duration = Duration::from_millis(60_000);
/// 退避（預熱池補不起來、一條 thread 連續失敗）起點的下限。`--front-restart-ms` 設得比它小（含 0）時，退避的起點是它，不然 0 乘二還是 0，退避長不起來（[`backoff_start`]）。
/// 前台重起的間隔仍是旗標本身，不受這個下限影響。
pub const BACKOFF_FLOOR: Duration = Duration::from_millis(100);

/// 退避的起點：`--front-restart-ms` 與 [`BACKOFF_FLOOR`] 的較大者。預熱池與每條 thread 兩處共用這一個，起點才不會各走各的。
pub fn backoff_start(front_restart: Duration) -> Duration {
    front_restart.max(BACKOFF_FLOOR)
}

/// 一條 thread 的行程連續失敗時，下一次 `ensure` 之前最多等多久：第一次失敗不等，第二次起從 [`backoff_start`] 開始、每次加倍；實際上限是這個值與 `--front-restart-ms` 的較大者
/// （[`super::Supervisor::note_thread_failure`]）。不開旗標：這是監督行程內部的節流。
pub const THREAD_BACKOFF_MAX: Duration = Duration::from_millis(30_000);
/// 同一條 thread 距上一次失敗超過這麼久才再失敗，算第一次。要至少是實際上限的兩倍，不然退避長不到上限：那一筆會在兩次失敗之間過期，每次都變回第一次（`the_forget_time_is_at_least_twice_the_cap` 釘住預設的上限；
/// `--front-restart-ms` 大過 [`THREAD_BACKOFF_MAX`] 時用實際上限的兩倍，見 [`super::Supervisor::note_thread_failure`]）。
pub const THREAD_BACKOFF_FORGET: Duration = Duration::from_millis(60_000);
/// 每條 thread 的失敗紀錄最多留幾筆；滿了丟最舊的（那一條等於被原諒一次）。
pub const THREAD_BACKOFF_ENTRIES: usize = 4096;
/// 宿主結束後第一次重起前等多久；之後每次加倍，到 [`DEFAULT_HOST_BACKOFF_MAX`] 為止。
pub const DEFAULT_HOST_BACKOFF: Duration = Duration::from_millis(1_000);
pub const DEFAULT_HOST_BACKOFF_MAX: Duration = Duration::from_millis(30_000);
/// 宿主在 `ready` 之前連續失敗幾次，整台以非 0 結束。
pub const DEFAULT_HOST_START_FAILURES: u32 = 5;
/// 宿主活過這麼久才結束，下一次重起的等待回到 [`DEFAULT_HOST_BACKOFF`]。
pub const DEFAULT_HOST_STABLE: Duration = Duration::from_millis(60_000);
/// 宿主起了這麼久還沒 `ready`，當它起不來：殺掉，算一次 `ready` 之前的失敗。
pub const DEFAULT_HOST_READY_TIMEOUT: Duration = Duration::from_millis(30_000);

/// 模型請求排隊最多等多久（`--model-request-wait-ms` 沒給時）。跟 `live-model` 那一列 `maxWaitMs` 的預設一樣；serve 起監督行程時一律明給。
pub const DEFAULT_MODEL_REQUEST_WAIT: Duration = Duration::from_millis(60_000);

/// 全機的模型請求並行閘（[`super::gate`]）。
#[derive(Debug, PartialEq, Eq)]
pub struct ModelRequests {
    /// 同時最多幾個模型請求在跑，正整數。
    pub limit: u32,
    /// 排隊超過這麼久就回 `timed-out`。
    pub wait: Duration,
}

/// 宿主：第三種子行程，整台一個。argv 是 `<程式> <--host-arg>... --socket <--run-dir>/host.sock`。
#[derive(Debug, PartialEq, Eq)]
pub struct HostArgs {
    pub program: OsString,
    pub args: Vec<OsString>,
    pub backoff: Duration,
    pub backoff_max: Duration,
    /// `ready` 之前連續失敗到這個次數，整台結束。`ready` 之後的失敗不算，一律照退避重起。
    pub start_failures: u32,
    pub stable: Duration,
    pub ready_timeout: Duration,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Args {
    /// 對話行程的 socket 放這裡；監督行程建它（0700），已存在就要是自己的、0700；也不能長到 socket 路徑放不進 `sun_path`（108 bytes）。
    pub run_dir: PathBuf,
    /// 稽核紀錄（JSONL，只追加）。
    pub audit: PathBuf,
    pub front: OsString,
    pub front_args: Vec<OsString>,
    /// 對話行程的 argv 是 `<程式> <--conversation-arg>... --socket <路徑>`；有給 `--host` 時再加 `--host-socket <--run-dir>/host.sock`。
    pub conversation: OsString,
    pub conversation_args: Vec<OsString>,
    /// 對話行程的寫根（絕對路徑）。有給就在 exec 之前替每個對話行程上一份只管寫的 Landlock（[`crate::landlock::write_ruleset`]）：
    /// 寫只准落在這幾個目錄、`--run-dir` 底下只准建 socket、自己的暫存目錄（`TMPDIR`）與 `/dev/null`。沒給就不上。
    pub conversation_write: Vec<PathBuf>,
    /// `--workspace`（絕對路徑）。只有 `ensure` 標了 `shared_root`（可寫根就是它的舊 thread）的那條 thread，行程才多拿這一處的寫權；
    /// 預熱池的行程不知道自己要接哪一條，所以那種 thread 不拿預熱的，要起的時候才給。有給 `--conversation-write` 才有作用。
    pub shared_write: Option<PathBuf>,
    /// 有給就每條對話起一對：組合行程的 argv 是 `<程式> <--composition-arg>... --socket <前台連的> --pair-socket <橋> --leaf-socket <葉子的>`，
    /// 葉子（`--conversation`）的 `--socket` 換成 `--leaf-socket` 那個路徑，再加 `--pair-socket <橋>`。沒給就一條對話一個行程。
    pub composition: Option<OsString>,
    pub composition_args: Vec<OsString>,
    pub eof_grace: Duration,
    pub term_grace: Duration,
    pub front_restart: Duration,
    /// 對話行程（leader）的 RSS 超過這個值（kB）就 SIGKILL 它的群組，死因 `memory`（已經在收的照原本的理由）。沒給就不殺，只把最高值記進稽核。
    pub rss_limit_kb: Option<u64>,
    pub rss_poll: Duration,
    /// 送出 `bind` 之後多久沒聽到對話行程任何一則回報，就當場對它的群組送 SIGKILL（不走拆除梯度），死因 `stalled`。`None`（`--stall-ms 0`）是不判。
    pub stall: Option<Duration>,
    /// 一對從起組合行程（補葉子時從補的那一刻）到讀到它的 `ready` 最多這麼久，過了就當場對組合行程的群組送 SIGKILL，死因 `stalled`；
    /// 不成對的對話行程（含預熱池裡的）從 spawn 起到讀到它的 `ready` 同一個期限，過了殺它自己。
    /// `None`（`--start-timeout-ms 0`）是不判。
    pub start_timeout: Option<Duration>,
    /// 同時活著的對話行程（含預熱池、起動中與正在收的）最多幾個。沒給就照記憶體上限算（[`super::memory::auto_capacity`]）。
    pub capacity: Option<u32>,
    /// 預熱池的大小，可以是 0。池裡的算進容量。
    pub warm: u32,
    /// 一般對話行程閒置這麼久就送 `drain`。`None`（`--idle-ms 0`）是不照時間逐出。
    pub idle: Option<Duration>,
    /// 只讀開啟的對話行程閒置這麼久就送 `drain`。`None` 是不照時間逐出。
    pub read_only_idle: Option<Duration>,
    /// 送出 `drain` 之後這麼久沒回答，就當它不閒置、不收。
    pub drain_timeout: Duration,
    /// 每隔這麼久給前台一次 `stats`。`None` 是不送。
    pub stats: Option<Duration>,
    /// 壓住吃滿 CPU 的對話行程（[`super::cpu`]）。`None`（`--throttle-ms 0`）是不壓。
    pub throttle: Option<Config>,
    /// 停機時送前台 `stop-admission`，等它回答最多這麼久，才開始收對話行程。
    pub admission_timeout: Duration,
    /// 沒給 `--host` 就不起宿主。
    pub host: Option<HostArgs>,
    /// 沒給 `--model-requests` 就不限：`hello` 帶 0，對話行程不經監督行程取名額。
    pub model_requests: Option<ModelRequests>,
}

pub fn parse(args: &[OsString]) -> Result<Args, String> {
    let mut run_dir = None;
    let mut audit = None;
    let mut front = None;
    let mut front_args = Vec::new();
    let mut conversation = None;
    let mut conversation_args = Vec::new();
    let mut conversation_write = Vec::new();
    let mut shared_write = None;
    let mut composition = None;
    let mut composition_args = Vec::new();
    let mut eof_grace = DEFAULT_EOF_GRACE;
    let mut term_grace = DEFAULT_TERM_GRACE;
    let mut front_restart = DEFAULT_FRONT_RESTART;
    let mut rss_limit_kb = None;
    let mut rss_poll = DEFAULT_RSS_POLL;
    let mut stall = Some(DEFAULT_STALL);
    let mut start_timeout = Some(DEFAULT_START_TIMEOUT);
    let mut capacity = None;
    let mut warm = DEFAULT_WARM;
    let mut idle = Some(DEFAULT_IDLE);
    let mut read_only_idle = Some(DEFAULT_READ_ONLY_IDLE);
    let mut drain_timeout = DEFAULT_DRAIN_TIMEOUT;
    let mut stats = Some(DEFAULT_STATS);
    let mut throttle = Some(DEFAULT_THROTTLE);
    let mut throttle_run = DEFAULT_THROTTLE_RUN;
    let mut throttle_stop = DEFAULT_THROTTLE_STOP;
    let mut admission_timeout = DEFAULT_ADMISSION_TIMEOUT;
    let mut host = None;
    let mut host_args = Vec::new();
    let mut host_backoff = DEFAULT_HOST_BACKOFF;
    let mut host_backoff_max = DEFAULT_HOST_BACKOFF_MAX;
    let mut host_start_failures = DEFAULT_HOST_START_FAILURES;
    let mut host_stable = DEFAULT_HOST_STABLE;
    let mut host_ready_timeout = DEFAULT_HOST_READY_TIMEOUT;
    let mut model_requests = None;
    let mut model_request_wait = None;
    let mut it = args.iter();
    while let Some(flag) = it.next() {
        let flag = flag
            .to_str()
            .ok_or_else(|| format!("看不懂的參數 {flag:?}"))?;
        let mut value = || it.next().cloned().ok_or_else(|| format!("{flag} 少了值"));
        match flag {
            "--run-dir" => run_dir = Some(PathBuf::from(value()?)),
            "--audit" => audit = Some(PathBuf::from(value()?)),
            "--front" => front = Some(value()?),
            "--front-arg" => front_args.push(value()?),
            "--conversation" => conversation = Some(value()?),
            "--conversation-arg" => conversation_args.push(value()?),
            "--conversation-write" => {
                let dir = PathBuf::from(value()?);
                if !dir.is_absolute() {
                    return Err(format!("{flag} 要絕對路徑：{}", dir.display()));
                }
                conversation_write.push(dir);
            }
            "--shared-write" => {
                let dir = PathBuf::from(value()?);
                if !dir.is_absolute() {
                    return Err(format!("{flag} 要絕對路徑：{}", dir.display()));
                }
                shared_write = Some(dir);
            }
            "--composition" => composition = Some(value()?),
            "--composition-arg" => composition_args.push(value()?),
            "--eof-grace-ms" => eof_grace = millis(flag, value()?)?,
            "--term-grace-ms" => term_grace = millis(flag, value()?)?,
            "--front-restart-ms" => front_restart = millis(flag, value()?)?,
            "--rss-limit-mb" => rss_limit_kb = Some(positive(flag, value()?)?.saturating_mul(1024)),
            "--rss-poll-ms" => rss_poll = Duration::from_millis(positive(flag, value()?)?),
            "--stall-ms" => stall = Some(millis(flag, value()?)?).filter(|d| !d.is_zero()),
            "--start-timeout-ms" => {
                start_timeout = Some(millis(flag, value()?)?).filter(|d| !d.is_zero())
            }
            "--capacity" => {
                capacity = Some(
                    Some(count(flag, value()?)?)
                        .filter(|&n| n > 0)
                        .ok_or(format!("{flag} 要正整數"))?,
                )
            }
            "--warm" => warm = count(flag, value()?)?,
            "--idle-ms" => idle = Some(millis(flag, value()?)?).filter(|d| !d.is_zero()),
            "--read-only-idle-ms" => {
                read_only_idle = Some(millis(flag, value()?)?).filter(|d| !d.is_zero())
            }
            "--drain-timeout-ms" => {
                drain_timeout = Duration::from_millis(positive(flag, value()?)?)
            }
            "--stats-ms" => stats = Some(millis(flag, value()?)?).filter(|d| !d.is_zero()),
            "--throttle-ms" => throttle = Some(millis(flag, value()?)?).filter(|d| !d.is_zero()),
            "--throttle-run-ms" => throttle_run = Duration::from_millis(positive(flag, value()?)?),
            "--throttle-stop-ms" => {
                throttle_stop = Duration::from_millis(positive(flag, value()?)?)
            }
            "--admission-timeout-ms" => admission_timeout = millis(flag, value()?)?,
            "--host" => host = Some(value()?),
            "--host-arg" => host_args.push(value()?),
            "--host-backoff-ms" => host_backoff = Duration::from_millis(positive(flag, value()?)?),
            "--host-backoff-max-ms" => {
                host_backoff_max = Duration::from_millis(positive(flag, value()?)?)
            }
            "--host-start-failures" => {
                host_start_failures = Some(count(flag, value()?)?)
                    .filter(|&n| n > 0)
                    .ok_or(format!("{flag} 要正整數"))?
            }
            "--host-stable-ms" => host_stable = Duration::from_millis(positive(flag, value()?)?),
            "--host-ready-timeout-ms" => {
                host_ready_timeout = Duration::from_millis(positive(flag, value()?)?)
            }
            "--model-requests" => {
                model_requests = Some(
                    Some(count(flag, value()?)?)
                        .filter(|&n| n > 0)
                        .ok_or(format!("{flag} 要正整數"))?,
                )
            }
            "--model-request-wait-ms" => {
                model_request_wait = Some(Duration::from_millis(positive(flag, value()?)?))
            }
            _ => return Err(format!("不認得的參數 {flag}")),
        }
    }
    if model_requests.is_none() && model_request_wait.is_some() {
        return Err("--model-request-wait-ms 要配 --model-requests".into());
    }
    if composition.is_none() && !composition_args.is_empty() {
        return Err("--composition-arg 要配 --composition".into());
    }
    Ok(Args {
        run_dir: run_dir.ok_or("缺 --run-dir")?,
        audit: audit.ok_or("缺 --audit")?,
        front: front.ok_or("缺 --front")?,
        front_args,
        conversation: conversation.ok_or("缺 --conversation")?,
        conversation_args,
        conversation_write,
        shared_write,
        composition,
        composition_args,
        eof_grace,
        term_grace,
        front_restart,
        rss_limit_kb,
        rss_poll,
        stall,
        start_timeout,
        capacity,
        warm,
        idle,
        read_only_idle,
        drain_timeout,
        stats,
        throttle: throttle.map(|after| Config {
            after,
            run: throttle_run,
            stop: throttle_stop,
        }),
        admission_timeout,
        host: match host {
            Some(program) => Some(HostArgs {
                program,
                args: host_args,
                backoff: host_backoff,
                backoff_max: host_backoff_max.max(host_backoff),
                start_failures: host_start_failures,
                stable: host_stable,
                ready_timeout: host_ready_timeout,
            }),
            None if !host_args.is_empty() => return Err("--host-arg 要配 --host".into()),
            None => None,
        },
        model_requests: model_requests.map(|limit| ModelRequests {
            limit,
            wait: model_request_wait.unwrap_or(DEFAULT_MODEL_REQUEST_WAIT),
        }),
    })
}

fn positive(flag: &str, value: OsString) -> Result<u64, String> {
    value
        .to_str()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .ok_or_else(|| format!("{flag} 要正整數，拿到 {value:?}"))
}

fn count(flag: &str, value: OsString) -> Result<u32, String> {
    value
        .to_str()
        .and_then(|v| v.parse::<u32>().ok())
        .ok_or_else(|| format!("{flag} 要整數，拿到 {value:?}"))
}

/// `--stall-ms` 超過這個值才不警告（README 寫「要超過 4000」）。
const STALL_WARN_AT_OR_BELOW: Duration = Duration::from_millis(4000);

/// 啟動時要不要對 `--stall-ms` 警告：值不是 0（`None` 是不判）又不超過 4000 就警告，回要印的那一行。
/// 對話行程與組合行程的心跳間隔寫死 1 秒、監督行程不知道，值小於約 1 秒時行程一綁定就被判 `stalled`。
/// 只警告不擋：整合測試用小值配 50 毫秒心跳的假對話行程，是合理的用法。文字照 README 寫，不比已知的多。
pub fn stall_warning(stall: Option<Duration>) -> Option<String> {
    let stall = stall.filter(|stall| *stall <= STALL_WARN_AT_OR_BELOW)?;
    Some(format!(
        "--stall-ms {} 不超過 4000：真的對話行程與組合行程的心跳是 1 秒一次，值小於約 1 秒時行程一綁定就會被判 stalled；\
         見 harness/native/sandbox-spawner/README.md 的 --stall-ms",
        stall.as_millis()
    ))
}

fn millis(flag: &str, value: OsString) -> Result<Duration, String> {
    value
        .to_str()
        .and_then(|v| v.parse::<u64>().ok())
        .map(Duration::from_millis)
        .ok_or_else(|| format!("{flag} 要毫秒數，拿到 {value:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 警告寫出值與 README 的位置。
    #[test]
    fn u1_warns_only_for_a_nonzero_stall_at_or_below_4000() {
        let ms = |n| Some(Duration::from_millis(n));
        assert_eq!(stall_warning(None), None);
        assert_eq!(stall_warning(Some(DEFAULT_STALL)), None);
        assert_eq!(stall_warning(ms(4001)), None);
        for n in [1, 300, 1000, 3999, 4000] {
            let line = stall_warning(ms(n)).unwrap_or_else(|| panic!("{n} 該警告"));
            assert!(line.contains(&format!("--stall-ms {n} ")), "{line}");
            assert!(line.contains("README.md"), "{line}");
        }
    }

    fn os(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_required_and_repeated_flags() {
        let args = parse(&os(&[
            "--run-dir",
            "/r",
            "--audit",
            "/a.jsonl",
            "--front",
            "node",
            "--front-arg",
            "front.js",
            "--front-arg",
            "--x",
            "--conversation",
            "node",
            "--conversation-arg",
            "conv.js",
            "--term-grace-ms",
            "50",
        ]))
        .unwrap();
        assert_eq!(args.run_dir, PathBuf::from("/r"));
        assert_eq!(args.front_args, os(&["front.js", "--x"]));
        assert_eq!(args.conversation_args, os(&["conv.js"]));
        assert_eq!(args.eof_grace, DEFAULT_EOF_GRACE);
        assert_eq!(args.term_grace, Duration::from_millis(50));
        assert_eq!(args.front_restart, DEFAULT_FRONT_RESTART);
        assert_eq!(args.rss_limit_kb, None);
        assert_eq!(args.rss_poll, DEFAULT_RSS_POLL);
        assert_eq!(args.stall, Some(DEFAULT_STALL));
        assert_eq!(args.start_timeout, Some(DEFAULT_START_TIMEOUT));
        assert_eq!(args.capacity, None);
        assert_eq!(args.warm, DEFAULT_WARM);
        assert_eq!(args.idle, Some(DEFAULT_IDLE));
        assert_eq!(args.read_only_idle, Some(DEFAULT_READ_ONLY_IDLE));
        assert_eq!(args.drain_timeout, DEFAULT_DRAIN_TIMEOUT);
        assert_eq!(args.stats, Some(DEFAULT_STATS));
        assert_eq!(
            args.throttle,
            Some(Config {
                after: DEFAULT_THROTTLE,
                run: DEFAULT_THROTTLE_RUN,
                stop: DEFAULT_THROTTLE_STOP
            })
        );
    }

    #[test]
    fn conversation_write_roots_are_absolute_and_repeatable() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        assert!(parse(&os(&base)).unwrap().conversation_write.is_empty());
        let mut items = base.to_vec();
        items.extend(["--conversation-write", "/w1", "--conversation-write", "/w2"]);
        assert_eq!(
            parse(&os(&items)).unwrap().conversation_write,
            vec![PathBuf::from("/w1"), PathBuf::from("/w2")]
        );
        let mut items = base.to_vec();
        items.extend(["--conversation-write", "rel"]);
        assert!(parse(&os(&items)).unwrap_err().contains("絕對路徑"));
        assert_eq!(parse(&os(&base)).unwrap().shared_write, None);
        let mut items = base.to_vec();
        items.extend(["--shared-write", "/ws"]);
        assert_eq!(
            parse(&os(&items)).unwrap().shared_write,
            Some(PathBuf::from("/ws"))
        );
        let mut items = base.to_vec();
        items.extend(["--shared-write", "rel"]);
        assert!(parse(&os(&items)).unwrap_err().contains("絕對路徑"));
    }

    #[test]
    fn throttle_flags() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        let mut items = base.to_vec();
        items.extend([
            "--throttle-ms",
            "300",
            "--throttle-run-ms",
            "10",
            "--throttle-stop-ms",
            "40",
        ]);
        let args = parse(&os(&items)).unwrap();
        assert_eq!(
            args.throttle,
            Some(Config {
                after: Duration::from_millis(300),
                run: Duration::from_millis(10),
                stop: Duration::from_millis(40)
            })
        );
        let mut items = base.to_vec();
        items.extend(["--throttle-ms", "0"]);
        assert_eq!(parse(&os(&items)).unwrap().throttle, None);
        for bad in [
            ["--throttle-run-ms", "0"],
            ["--throttle-stop-ms", "0"],
            ["--throttle-ms", "x"],
        ] {
            let mut items = base.to_vec();
            items.extend(bad);
            assert!(parse(&os(&items)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn capacity_warm_and_eviction_flags() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        let mut items = base.to_vec();
        items.extend([
            "--capacity",
            "3",
            "--warm",
            "0",
            "--idle-ms",
            "0",
            "--read-only-idle-ms",
            "40",
            "--drain-timeout-ms",
            "70",
            "--stats-ms",
            "0",
        ]);
        let args = parse(&os(&items)).unwrap();
        assert_eq!(args.capacity, Some(3));
        assert_eq!(args.warm, 0);
        assert_eq!(args.idle, None);
        assert_eq!(args.read_only_idle, Some(Duration::from_millis(40)));
        assert_eq!(args.drain_timeout, Duration::from_millis(70));
        assert_eq!(args.stats, None);
        for bad in [
            ["--capacity", "0"],
            ["--capacity", "-1"],
            ["--warm", "x"],
            ["--drain-timeout-ms", "0"],
        ] {
            let mut items = base.to_vec();
            items.extend(bad);
            assert!(parse(&os(&items)).is_err(), "{bad:?}");
        }
    }

    /// 沒給 `--model-requests` 就不限（出廠的樣子）；等待沒給用預設；等待單給、零與非數字都拒。
    #[test]
    fn model_request_flags() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        assert_eq!(parse(&os(&base)).unwrap().model_requests, None);
        let mut items = base.to_vec();
        items.extend(["--model-requests", "8"]);
        assert_eq!(
            parse(&os(&items)).unwrap().model_requests,
            Some(ModelRequests {
                limit: 8,
                wait: DEFAULT_MODEL_REQUEST_WAIT
            })
        );
        items.extend(["--model-request-wait-ms", "250"]);
        assert_eq!(
            parse(&os(&items)).unwrap().model_requests,
            Some(ModelRequests {
                limit: 8,
                wait: Duration::from_millis(250)
            })
        );
        for bad in [
            &["--model-requests", "0"][..],
            &["--model-requests", "x"],
            &["--model-requests", "1", "--model-request-wait-ms", "0"],
            &["--model-request-wait-ms", "100"],
        ] {
            let mut items = base.to_vec();
            items.extend(bad);
            assert!(parse(&os(&items)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn host_flags() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        let args = parse(&os(&base)).unwrap();
        assert_eq!(args.host, None);
        assert_eq!(args.admission_timeout, DEFAULT_ADMISSION_TIMEOUT);
        let mut items = base.to_vec();
        items.extend(["--host", "h", "--host-arg", "x"]);
        let host = parse(&os(&items)).unwrap().host.unwrap();
        assert_eq!(
            host,
            HostArgs {
                program: "h".into(),
                args: os(&["x"]),
                backoff: DEFAULT_HOST_BACKOFF,
                backoff_max: DEFAULT_HOST_BACKOFF_MAX,
                start_failures: DEFAULT_HOST_START_FAILURES,
                stable: DEFAULT_HOST_STABLE,
                ready_timeout: DEFAULT_HOST_READY_TIMEOUT,
            }
        );
        let mut items = base.to_vec();
        items.extend([
            "--host",
            "h",
            "--host-backoff-ms",
            "50",
            "--host-backoff-max-ms",
            "20",
            "--host-start-failures",
            "2",
            "--host-stable-ms",
            "300",
            "--host-ready-timeout-ms",
            "400",
            "--admission-timeout-ms",
            "0",
        ]);
        let args = parse(&os(&items)).unwrap();
        assert_eq!(args.admission_timeout, Duration::ZERO);
        let host = args.host.unwrap();
        assert_eq!(host.backoff, Duration::from_millis(50));
        // 上限比起始小時取起始。
        assert_eq!(host.backoff_max, Duration::from_millis(50));
        assert_eq!(host.start_failures, 2);
        assert_eq!(host.stable, Duration::from_millis(300));
        assert_eq!(host.ready_timeout, Duration::from_millis(400));
        for bad in [
            ["--host-start-failures", "0"],
            ["--host-backoff-ms", "0"],
            ["--host-arg", "x"],
        ] {
            let mut items = base.to_vec();
            items.extend(bad);
            assert!(parse(&os(&items)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn composition_flags() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        let args = parse(&os(&base)).unwrap();
        assert_eq!(args.composition, None);
        let mut items = base.to_vec();
        items.extend(["--composition", "p", "--composition-arg", "x"]);
        let args = parse(&os(&items)).unwrap();
        assert_eq!(args.composition, Some("p".into()));
        assert_eq!(args.composition_args, os(&["x"]));
        let mut items = base.to_vec();
        items.extend(["--composition-arg", "x"]);
        assert!(parse(&os(&items)).is_err());
    }

    #[test]
    fn zero_turns_stall_off() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        let mut items = base.to_vec();
        items.extend(["--stall-ms", "0"]);
        assert_eq!(parse(&os(&items)).unwrap().stall, None);
        let mut items = base.to_vec();
        items.extend(["--stall-ms", "300"]);
        assert_eq!(
            parse(&os(&items)).unwrap().stall,
            Some(Duration::from_millis(300))
        );
    }

    #[test]
    fn zero_turns_the_start_deadline_off() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        let mut items = base.to_vec();
        items.extend(["--start-timeout-ms", "0"]);
        assert_eq!(parse(&os(&items)).unwrap().start_timeout, None);
        let mut items = base.to_vec();
        items.extend(["--start-timeout-ms", "300"]);
        assert_eq!(
            parse(&os(&items)).unwrap().start_timeout,
            Some(Duration::from_millis(300))
        );
        let mut items = base.to_vec();
        items.extend(["--start-timeout-ms", "soon"]);
        assert!(parse(&os(&items)).is_err());
    }

    #[test]
    fn rss_limit_is_mib_and_must_be_positive() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        let mut items = base.to_vec();
        items.extend(["--rss-limit-mb", "512", "--rss-poll-ms", "100"]);
        let args = parse(&os(&items)).unwrap();
        assert_eq!(args.rss_limit_kb, Some(512 * 1024));
        assert_eq!(args.rss_poll, Duration::from_millis(100));
        for bad in [
            ["--rss-limit-mb", "0"],
            ["--rss-poll-ms", "0"],
            ["--rss-limit-mb", "big"],
        ] {
            let mut items = base.to_vec();
            items.extend(bad);
            assert!(parse(&os(&items)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn rejects_missing_unknown_and_bad_values() {
        let base = [
            "--run-dir",
            "/r",
            "--audit",
            "/a",
            "--front",
            "f",
            "--conversation",
            "c",
        ];
        assert!(parse(&os(&base)).is_ok());
        for drop in [0, 2, 4, 6] {
            let mut items = base.to_vec();
            items.drain(drop..drop + 2);
            assert!(parse(&os(&items)).is_err(), "少了 {}", base[drop]);
        }
        let mut unknown = base.to_vec();
        unknown.push("--nope");
        assert!(parse(&os(&unknown)).unwrap_err().contains("--nope"));
        let mut bad = base.to_vec();
        bad.extend(["--eof-grace-ms", "soon"]);
        assert!(parse(&os(&bad)).is_err());
        let mut dangling = base.to_vec();
        dangling.push("--front-arg");
        assert!(parse(&os(&dangling)).unwrap_err().contains("少了值"));
    }
}
