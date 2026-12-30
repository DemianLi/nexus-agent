//! 量測用的拋棄式探針（#4375），不出貨。環境變數 `NEXUS_MEASURE_4375` 指到一個目錄時才啟用，沒設就什麼都不做。
//!
//! - 自己的 OS 執行緒，不碰橋的 runtime。平常只讀整體用量，剩餘低於保留量才掃 `/proc` 加總各組。
//! - 驅動程式改寫 `<目錄>/control`（`鍵=值`，一行一個，`seq` 變了才算新命令），探針把結果一行一筆 JSON 接在 `<目錄>/probe.jsonl`。
//! - 整體用量＝`memory.current` 減 `active_file` 與 `inactive_file`，看路徑上 `memory.max` 最小的那一層；主機總量更小或沒有上限時看 `MemAvailable`。

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::Write;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::sync::Notify;

const ENV: &str = "NEXUS_MEASURE_4375";
const MIB: u64 = 1 << 20;
const RING: usize = 600;
const DIRECT_WINDOW: Duration = Duration::from_secs(1);
/// 現有收法最多 4 秒才 SIGKILL。
const LADDER_WINDOW: Duration = Duration::from_secs(6);

#[derive(Default)]
struct Registry {
    /// 還沒收屍的 stdio server 領頭（也是組號）。
    groups: HashMap<u32, Arc<Notify>>,
    conversations: HashSet<u32>,
}

static REGISTRY: Mutex<Option<Registry>> = Mutex::new(None);

fn registry() -> MutexGuard<'static, Option<Registry>> {
    REGISTRY.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn server_started(pid: u32) {
    if let Some(registry) = registry().as_mut() {
        registry.groups.insert(pid, Arc::default());
    }
}

/// 收屍之前叫：之後這個號碼可能被別人拿去用。
pub fn server_reaping(pid: u32) {
    if let Some(registry) = registry().as_mut() {
        registry.groups.remove(&pid);
    }
}

pub fn conversation(pid: u32, alive: bool) {
    if let Some(registry) = registry().as_mut() {
        if alive {
            registry.conversations.insert(pid);
        } else {
            registry.conversations.remove(&pid);
        }
    }
}

/// 探針決定用現有的收法收這一台時才回來。
pub async fn evicted(pid: Option<u32>) {
    let notify = pid.and_then(|pid| registry().as_ref()?.groups.get(&pid).cloned());
    match notify {
        Some(notify) => notify.notified().await,
        None => std::future::pending().await,
    }
}

pub fn start() {
    let Some(dir) = std::env::var_os(ENV).map(PathBuf::from) else {
        return;
    };
    *registry() = Some(Registry::default());
    let spawned = std::thread::Builder::new()
        .name("oom-probe".into())
        .spawn(move || Probe::new(dir).run());
    if let Err(err) = spawned {
        errln!("nexus-host: 量測探針起不來：{err}");
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Off,
    Watch,
    Bench,
}

#[derive(Clone, Copy, PartialEq)]
enum Kill {
    Direct,
    Ladder,
    None,
}

#[derive(Clone, Copy)]
struct Control {
    seq: u64,
    mode: Mode,
    kill: Kill,
    interval: Duration,
    reserve: u64,
}

fn parse_control(text: &str) -> Control {
    let get = |key: &str| {
        text.lines()
            .find_map(|line| line.strip_prefix(key)?.strip_prefix('='))
            .unwrap_or("")
    };
    let number = |key: &str| get(key).parse::<u64>().unwrap_or(0);
    Control {
        seq: number("seq"),
        mode: match get("mode") {
            "watch" => Mode::Watch,
            "bench" => Mode::Bench,
            _ => Mode::Off,
        },
        kill: match get("kill") {
            "direct" => Kill::Direct,
            "ladder" => Kill::Ladder,
            _ => Kill::None,
        },
        interval: Duration::from_millis(number("interval_ms").max(1)),
        reserve: number("reserve_mib") * MIB,
    }
}

fn read_text(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

fn epoch_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64() * 1e3)
}

fn thread_cpu() -> Duration {
    // SAFETY：`ts` 是純資料，全零合法，由 `clock_gettime` 填。
    let ts = unsafe {
        let mut ts: libc::timespec = std::mem::zeroed();
        libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts);
        ts
    };
    Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32)
}

fn us(d: Duration) -> f64 {
    (d.as_secs_f64() * 1e7).round() / 10.0
}

fn mib(bytes: u64) -> f64 {
    (bytes as f64 / MIB as f64 * 10.0).round() / 10.0
}

fn summary(values: &mut [f64]) -> Value {
    values.sort_by(f64::total_cmp);
    let at = |p: usize| values.get((values.len() * p / 100).min(values.len().max(1) - 1));
    json!({ "n": values.len(), "p50": at(50), "p99": at(99), "max": values.last() })
}

enum Source {
    Cgroup { current: File, stat: File },
    Host { meminfo: File },
}

/// 量用量的那一層；檔案開著重複讀，不重開。
struct Gauge {
    source: Source,
    limit: u64,
    layer: String,
    buffer: Vec<u8>,
}

#[derive(Clone, Copy, Default)]
struct Sample {
    current: u64,
    used: u64,
    file: u64,
    inactive_file: u64,
    /// `memory.current` 減 `memory.stat` 裡 anon、file、kernel、sock 的和：`memory.stat` 落後多少。
    lag: i64,
}

fn field(text: &str, name: &str) -> u64 {
    text.lines()
        .find_map(|line| line.strip_prefix(name)?.strip_prefix([' ', ':']))
        .and_then(|rest| rest.split_whitespace().next()?.parse().ok())
        .unwrap_or(0)
}

fn pread(file: &File, buffer: &mut Vec<u8>) -> String {
    buffer.resize(16 * 1024, 0);
    let n = file.read_at(buffer, 0).unwrap_or(0);
    String::from_utf8_lossy(&buffer[..n]).into_owned()
}

impl Gauge {
    fn open() -> Option<Gauge> {
        let root = Path::new("/sys/fs/cgroup");
        let meminfo = File::open("/proc/meminfo").ok()?;
        let mut buffer = Vec::new();
        let total = field(&pread(&meminfo, &mut buffer), "MemTotal") * 1024;
        let own = read_text(Path::new("/proc/self/cgroup"));
        let mut best: Option<(u64, PathBuf)> = None;
        if let Some(relative) = own.lines().find_map(|line| line.strip_prefix("0::")) {
            let mut dir = root.join(relative.trim().trim_start_matches('/'));
            loop {
                if let Ok(max) = read_text(&dir.join("memory.max")).trim().parse::<u64>() {
                    if max < total && best.as_ref().is_none_or(|(limit, _)| max < *limit) {
                        best = Some((max, dir.clone()));
                    }
                }
                if dir == root || !dir.pop() || !dir.starts_with(root) {
                    break;
                }
            }
        }
        let Some((limit, dir)) = best else {
            return Some(Gauge {
                source: Source::Host { meminfo },
                limit: total,
                layer: "MemAvailable".into(),
                buffer,
            });
        };
        Some(Gauge {
            source: Source::Cgroup {
                current: File::open(dir.join("memory.current")).ok()?,
                stat: File::open(dir.join("memory.stat")).ok()?,
            },
            limit,
            layer: dir.display().to_string(),
            buffer,
        })
    }

    fn sample(&mut self) -> Sample {
        match &self.source {
            Source::Host { meminfo } => {
                let text = pread(meminfo, &mut self.buffer);
                let used = self
                    .limit
                    .saturating_sub(field(&text, "MemAvailable") * 1024);
                Sample {
                    current: used,
                    used,
                    ..Sample::default()
                }
            }
            Source::Cgroup { current, stat } => {
                let current = pread(current, &mut self.buffer).trim().parse().unwrap_or(0);
                let stat = pread(stat, &mut self.buffer);
                let inactive_file = field(&stat, "inactive_file");
                let cache = inactive_file + field(&stat, "active_file");
                let file = field(&stat, "file");
                let counted =
                    field(&stat, "anon") + file + field(&stat, "kernel") + field(&stat, "sock");
                Sample {
                    current,
                    used: current.saturating_sub(cache),
                    file,
                    inactive_file,
                    lag: current as i64 - counted as i64,
                }
            }
        }
    }

    fn free(&self, sample: &Sample) -> u64 {
        self.limit.saturating_sub(sample.used)
    }
}

#[derive(Default)]
struct Scan {
    processes: usize,
    victim: Option<(u32, u64, usize)>,
    largest_conversation: u64,
    groups: Vec<Value>,
}

fn scan() -> Scan {
    let (groups, conversations) = {
        let registry = registry();
        let Some(registry) = registry.as_ref() else {
            return Scan::default();
        };
        (
            registry.groups.keys().copied().collect::<Vec<_>>(),
            registry.conversations.clone(),
        )
    };
    let mut sums: HashMap<u32, (u64, usize)> = groups.iter().map(|pid| (*pid, (0, 0))).collect();
    let mut out = Scan::default();
    // SAFETY：沒有指標參數。
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as u64;
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return out;
    };
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        let Ok(stat) = std::fs::read(format!("/proc/{pid}/stat")) else {
            continue;
        };
        let stat = String::from_utf8_lossy(&stat);
        let Some((_, rest)) = stat.rsplit_once(')') else {
            continue;
        };
        let fields: Vec<&str> = rest.split_whitespace().collect();
        let number = |at: usize| fields.get(at).and_then(|v| v.parse::<u64>().ok());
        let (Some(group), Some(rss)) = (number(2), number(21)) else {
            continue;
        };
        out.processes += 1;
        if let Some(sum) = sums.get_mut(&(group as u32)) {
            sum.0 += rss * page;
            sum.1 += 1;
        }
        if conversations.contains(&pid) {
            out.largest_conversation = out.largest_conversation.max(rss * page);
        }
    }
    out.victim = sums
        .iter()
        .max_by_key(|(_, (rss, _))| *rss)
        .map(|(pid, (rss, count))| (*pid, *rss, *count));
    out.groups = sums
        .iter()
        .map(|(pid, (rss, count))| json!({ "pgid": pid, "mib": mib(*rss), "procs": count }))
        .collect();
    out
}

struct Point {
    at: f64,
    sample: Sample,
    read_us: f64,
    gap_us: f64,
}

struct Probe {
    dir: PathBuf,
    log: Option<File>,
    control: Control,
    checked: Instant,
}

impl Probe {
    fn new(dir: PathBuf) -> Probe {
        let log = File::options()
            .create(true)
            .append(true)
            .open(dir.join("probe.jsonl"))
            .ok();
        Probe {
            dir,
            log,
            control: parse_control(""),
            checked: Instant::now(),
        }
    }

    fn write(&mut self, value: &Value) {
        if let Some(log) = self.log.as_mut() {
            let _ = log.write_all(format!("{value}\n").as_bytes());
        }
    }

    /// 有新命令回 `true`。每 100 ms 才讀一次檔，免得算進平常那條路的 CPU。
    fn refresh(&mut self) -> bool {
        if self.checked.elapsed() < Duration::from_millis(100) {
            return false;
        }
        self.checked = Instant::now();
        let next = parse_control(&read_text(&self.dir.join("control")));
        let changed = next.seq != self.control.seq;
        if changed {
            self.control = next;
        }
        changed
    }

    fn run(mut self) {
        let Some(mut gauge) = Gauge::open() else {
            self.write(&json!({ "ev": "disabled", "why": "讀不到整體用量" }));
            return;
        };
        let first = gauge.sample();
        self.write(&json!({
            "ev": "start", "at": epoch_ms(), "layer": gauge.layer.as_str(),
            "limit_mib": mib(gauge.limit), "used_mib": mib(first.used),
        }));
        loop {
            match self.control.mode {
                Mode::Watch => self.watch(&mut gauge),
                Mode::Bench => self.bench(&mut gauge),
                Mode::Off => {}
            }
            while !self.refresh() {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    /// 看到下一個命令來為止。
    fn watch(&mut self, gauge: &mut Gauge) {
        let control = self.control;
        let mut ring: VecDeque<Point> = VecDeque::with_capacity(RING);
        let mut reads: Vec<f64> = Vec::with_capacity(60_000);
        let mut gaps: Vec<f64> = Vec::with_capacity(60_000);
        let (began, cpu) = (Instant::now(), thread_cpu());
        let (mut below, mut skipped, mut evictions) = (0u64, 0u64, 0u64);
        let mut lowest_free = u64::MAX;
        let mut largest_current = 0;
        let mut last = Instant::now();
        while !self.refresh() {
            let started = Instant::now();
            let gap_us = us(started - last);
            last = started;
            let sample = gauge.sample();
            let read_us = us(started.elapsed());
            reads.push(read_us);
            gaps.push(gap_us);
            if ring.len() == RING {
                ring.pop_front();
            }
            ring.push_back(Point {
                at: epoch_ms(),
                sample,
                read_us,
                gap_us,
            });
            let free = gauge.free(&sample);
            lowest_free = lowest_free.min(free);
            largest_current = largest_current.max(sample.current);
            if free < control.reserve {
                below += 1;
                if control.kill != Kill::None {
                    if self.evict(gauge, &control, &sample, started) {
                        evictions += 1;
                        self.write_ring(&ring);
                        ring.clear();
                        last = Instant::now();
                    } else {
                        skipped += 1;
                    }
                }
            }
            std::thread::sleep(control.interval);
        }
        let wall = began.elapsed();
        self.write(&json!({
            "ev": "watched", "seq": control.seq, "at": epoch_ms(), "wall_ms": us(wall) / 1e3,
            "cpu_percent": (thread_cpu() - cpu).as_secs_f64() / wall.as_secs_f64() * 100.0,
            "read_us": summary(&mut reads), "gap_us": summary(&mut gaps),
            "below": below, "skipped": skipped, "evictions": evictions,
            "lowest_free_mib": if lowest_free == u64::MAX { 0.0 } else { mib(lowest_free) },
            "largest_current_mib": mib(largest_current),
        }));
    }

    fn evict(
        &mut self,
        gauge: &mut Gauge,
        control: &Control,
        sample: &Sample,
        seen: Instant,
    ) -> bool {
        let seen_at = epoch_ms();
        let scanning = Instant::now();
        let scan = scan();
        let scan_us = us(scanning.elapsed());
        let Some((pgid, rss, procs)) = scan.victim else {
            return false;
        };
        if rss <= scan.largest_conversation || pgid <= 1 {
            return false;
        }
        let decided = Instant::now();
        if control.kill == Kill::Direct {
            // SAFETY：`pgid` 是登記中、還沒收屍的領頭，自成一組，大於 1。
            unsafe { libc::kill(-(pgid as i32), libc::SIGKILL) };
        } else if let Some(notify) = registry().as_ref().and_then(|r| r.groups.get(&pgid)) {
            notify.notify_one();
        }
        let sent = Instant::now();
        let sent_at = epoch_ms();
        let before = gauge.sample();
        let mut lowest = gauge.free(&before);
        let mut largest_current = before.current;
        let mut safe = None;
        let mut curve = vec![(0.0, before.used)];
        let window = match control.kill {
            Kill::Ladder => LADDER_WINDOW,
            _ => DIRECT_WINDOW,
        };
        while sent.elapsed() < window {
            std::thread::sleep(Duration::from_millis(1));
            let after = gauge.sample();
            let ms = us(sent.elapsed()).round() / 1e3;
            lowest = lowest.min(gauge.free(&after));
            largest_current = largest_current.max(after.current);
            if safe.is_none() && gauge.free(&after) >= control.reserve {
                safe = Some(ms);
            }
            curve.push((ms, after.used));
        }
        // 從送出當下到窗內最低點，降了一半、九成各花多久；收尾時重連的 server 會再長一點，不影響最低點。
        let floor = curve.iter().map(|(_, used)| *used).min().unwrap_or(0);
        let fell = |part: f64| {
            let target = before.used as f64 - (before.used - floor) as f64 * part;
            (before.used > floor)
                .then(|| curve.iter().find(|(_, used)| *used as f64 <= target))
                .flatten()
                .map(|(ms, _)| *ms)
        };
        self.write(&json!({
            "ev": "evict", "seq": control.seq, "at": seen_at, "sent_at": sent_at, "pgid": pgid,
            "victim_mib": mib(rss), "victim_procs": procs,
            "conversation_mib": mib(scan.largest_conversation), "groups": scan.groups,
            "scanned": scan.processes, "scan_us": scan_us,
            "used_mib": mib(sample.used), "current_mib": mib(sample.current),
            "file_mib": mib(sample.file), "free_mib": mib(gauge.free(sample)),
            "free_at_sent_mib": mib(gauge.free(&before)),
            "seen_to_sent_us": us(sent - seen), "decided_to_sent_us": us(sent - decided),
            "sent_to_half_ms": fell(0.5), "sent_to_dropped_ms": fell(0.9), "sent_to_safe_ms": safe, "lowest_free_mib": mib(lowest),
            "largest_current_mib": mib(largest_current), "released_mib": mib(before.used - floor),
        }));
        true
    }

    /// 觸發前最後 20 點，每點 `[距觸發 ms, current, used, file, inactive_file, 落後, 讀取 us, 距上一次 us]`；落後的極值看整個 ring。
    fn write_ring(&mut self, ring: &VecDeque<Point>) {
        let end = ring.back().map_or(0.0, |point| point.at);
        let lag = |p: &Point| p.sample.lag as f64 / MIB as f64;
        let points: Vec<Value> = ring
            .iter()
            .skip(ring.len().saturating_sub(20))
            .map(|p| {
                json!([
                    (p.at - end).round(),
                    mib(p.sample.current),
                    mib(p.sample.used),
                    mib(p.sample.file),
                    mib(p.sample.inactive_file),
                    (lag(p) * 10.0).round() / 10.0,
                    p.read_us,
                    p.gap_us
                ])
            })
            .collect();
        let max = ring.iter().map(lag).fold(f64::MIN, f64::max);
        let min = ring.iter().map(lag).fold(f64::MAX, f64::min);
        self.write(&json!({
            "ev": "ring", "lag_max_mib": max, "lag_min_mib": min, "lag_first_mib": ring.front().map(lag), "points": points,
        }));
    }

    /// 讀整體用量 1500 次、掃 `/proc` 200 次的時間；用量與保留量不管。
    fn bench(&mut self, gauge: &mut Gauge) {
        let seq = self.control.seq;
        let mut reads = Vec::with_capacity(1500);
        for _ in 0..1500 {
            let t = Instant::now();
            std::hint::black_box(gauge.sample());
            reads.push(us(t.elapsed()));
            std::thread::sleep(Duration::from_millis(1));
        }
        let mut scans = Vec::with_capacity(200);
        let mut processes = 0;
        for _ in 0..200 {
            let t = Instant::now();
            processes = scan().processes;
            scans.push(us(t.elapsed()));
            std::thread::sleep(Duration::from_millis(5));
        }
        let sample = gauge.sample();
        self.write(&json!({
            "ev": "bench", "seq": seq, "at": epoch_ms(), "free_mib": mib(gauge.free(&sample)),
            "read_us": summary(&mut reads), "scan_us": summary(&mut scans), "scanned": processes,
        }));
    }
}
