use std::fs::{self, DirBuilder, File, OpenOptions, TryLockError};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::spec::{format_version, spec};
use super::verdict::{check_header, check_new_line, is_child_header, scan_body, Prefix, ReadError};

pub const LOCK_FILE: &str = "session.lock";
const DIR_MODE: u32 = 0o700;
const FILE_MODE: u32 = 0o600;
const LOCK_ATTEMPTS: usize = 3;

/// 一份會話的路徑，由呼叫方照它的命名規則組好。
#[derive(Debug, Clone)]
pub struct Layout {
    pub store_dir: PathBuf,
    /// 世代檔與鎖檔所在，`store_dir` 的直接子目錄。
    pub session_dir: PathBuf,
    /// `session_dir` 裡的世代檔。
    pub log: PathBuf,
    /// `store_dir` 裡舊路徑的墓碑（`<base>.header.json`）。
    pub tombstone: PathBuf,
}

#[derive(Debug)]
pub enum WriterError {
    Io(io::Error),
    Locked,
    AlreadyExists,
    /// 這一批第幾行不收，整批沒寫。
    Rejected {
        index: usize,
        reason: &'static str,
    },
    Read(ReadError),
    /// 追加失敗又截不回去，檔尾可能留著半批；這個寫入器不再寫。
    Broken,
}

impl From<io::Error> for WriterError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<ReadError> for WriterError {
    fn from(error: ReadError) -> Self {
        Self::Read(error)
    }
}

impl std::fmt::Display for WriterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => write!(f, "寫日誌失敗：{error}"),
            Self::Locked => write!(f, "這份會話的寫租約在別的行程手上"),
            Self::AlreadyExists => write!(f, "同一個 id 的會話已經在"),
            Self::Rejected { index, reason } => write!(f, "這一批第 {index} 行不收：{reason}"),
            Self::Read(error) => error.fmt(f),
            Self::Broken => write!(f, "追加失敗之後截不回去，這份不再寫"),
        }
    }
}

impl std::error::Error for WriterError {}

enum State {
    Fresh { header_line: Vec<u8> },
    Linked { temp: PathBuf, header_line: Vec<u8> },
    Ready,
    Broken,
}

type WriteSynced = fn(&mut File, &[u8]) -> io::Result<()>;

fn write_synced(file: &mut File, bytes: &[u8]) -> io::Result<()> {
    file.write_all(bytes)?;
    file.sync_all()
}

/// 一份會話的唯一寫入者。放掉它就放租約；鎖檔不刪。
pub struct Writer {
    layout: Layout,
    id: String,
    state: State,
    child: bool,
    next_seq: u64,
    lease: Option<File>,
    /// 發佈時已經寫進世代檔、`append` 還沒回過 `Ok` 的行。
    unacknowledged: Vec<u8>,
    write: WriteSynced,
}

impl Writer {
    /// 新會話。第一次 [`append`](Self::append) 或 [`flush`](Self::flush) 才在磁碟上留東西。
    /// `header_line` 含換行。
    pub fn create(layout: Layout, id: &str, header_line: &[u8]) -> Result<Self, WriterError> {
        match header_line.split_last() {
            Some((b'\n', body)) if !body.contains(&b'\n') => {
                check_header(body, id, format_version())?;
            }
            _ => return Err(ReadError::Header("不是以換行結尾的一行").into()),
        }
        Ok(Self {
            layout,
            id: id.to_owned(),
            state: State::Fresh {
                header_line: header_line.to_vec(),
            },
            child: is_child_header(header_line),
            next_seq: 0,
            lease: None,
            unacknowledged: Vec::new(),
            write: write_synced,
        })
    }

    /// 接著寫一份已經在的世代檔：拿租約、驗、有撕裂的尾巴就截掉。壞檔原樣不動。
    /// 回傳的 [`Prefix`] 是截之前掃到的。
    pub fn open(layout: Layout, id: &str) -> Result<(Self, Prefix), WriterError> {
        let lease = lock(&layout.session_dir.join(LOCK_FILE))?;
        let (header, prefix) = read_header_and_body(&layout.log, id, format_version())?;
        if prefix.valid_bytes < prefix.total_bytes {
            let file = OpenOptions::new().write(true).open(&layout.log)?;
            file.set_len(header.len() as u64 + prefix.valid_bytes)?;
            file.sync_all()?;
        }
        let writer = Self {
            layout,
            id: id.to_owned(),
            state: State::Ready,
            child: is_child_header(&header),
            next_seq: prefix.events,
            lease: Some(lease),
            unacknowledged: Vec::new(),
            write: write_synced,
        };
        Ok((writer, prefix))
    }

    pub fn next_seq(&self) -> u64 {
        self.next_seq
    }

    /// 這份是子代理的日誌，不是一條對話自己的。
    pub fn is_child_log(&self) -> bool {
        self.child
    }

    /// 追加幾行（每行含換行）。回 `Ok` 就是落盤了。整批先驗完才寫；回 `Err` 時 `next_seq` 不動，重送要從同一顆起（後面可以多帶）。
    /// 寫失敗就截回寫前大小。新會話的世代檔已經連上、之後的步驟才失敗的話，那幾行留在檔案裡，重送時不再寫。
    pub fn append(&mut self, lines: &[u8]) -> Result<(), WriterError> {
        if matches!(self.state, State::Broken) {
            return Err(WriterError::Broken);
        }
        if lines.is_empty() {
            return Ok(());
        }
        let count = self.check(lines)?;
        if !lines.starts_with(&self.unacknowledged) {
            return Err(WriterError::Rejected {
                index: 0,
                reason: "和已經寫進檔案的那幾行不同",
            });
        }
        if let State::Fresh { header_line } = &self.state {
            let header_line = header_line.clone();
            self.link(header_line, lines)?;
            self.unacknowledged = lines.to_vec();
        }
        self.finish_publish()?;
        let rest = &lines[self.unacknowledged.len()..];
        if !rest.is_empty() {
            self.persist(rest)?;
        }
        self.unacknowledged.clear();
        self.next_seq += count;
        Ok(())
    }

    /// 把還沒做完的發佈做完；沒寫過事件的新會話在這裡才出現在磁碟上。
    pub fn flush(&mut self) -> Result<(), WriterError> {
        match &self.state {
            State::Broken => return Err(WriterError::Broken),
            State::Fresh { header_line } => {
                let header_line = header_line.clone();
                self.link(header_line, &[])?;
            }
            State::Linked { .. } | State::Ready => {}
        }
        self.finish_publish()
    }

    fn check(&self, lines: &[u8]) -> Result<u64, WriterError> {
        let mut count = 0;
        for (index, line) in lines.split_inclusive(|&byte| byte == b'\n').enumerate() {
            let reject = |reason| WriterError::Rejected { index, reason };
            let body = line
                .strip_suffix(b"\n")
                .ok_or_else(|| reject("沒有換行結尾"))?;
            check_new_line(body, self.next_seq + index as u64).map_err(reject)?;
            count += 1;
        }
        Ok(count)
    }

    fn link(&mut self, header_line: Vec<u8>, first: &[u8]) -> Result<(), WriterError> {
        let result = self.try_link(&header_line, first);
        match result {
            Ok(temp) => {
                self.state = State::Linked { temp, header_line };
                Ok(())
            }
            Err(error) => {
                if !belongs_to_another_writer(&error) {
                    if self.lease.is_some() {
                        let _ = fs::remove_file(self.layout.session_dir.join(LOCK_FILE));
                    }
                    self.lease = None;
                    let _ = fs::remove_dir(&self.layout.session_dir);
                }
                self.lease = None;
                Err(error)
            }
        }
    }

    fn try_link(&mut self, header_line: &[u8], first: &[u8]) -> Result<PathBuf, WriterError> {
        let store = &self.layout.store_dir;
        for directory in [parent(store), store, &self.layout.session_dir] {
            DirBuilder::new()
                .recursive(true)
                .mode(DIR_MODE)
                .create(directory)?;
            sync_directory(parent(directory))?;
        }
        if self.lease.is_none() {
            self.lease = Some(lock(&self.layout.session_dir.join(LOCK_FILE))?);
        }
        let temp = write_temp(&self.layout.log, &[header_line, first])?;
        if let Err(error) = fs::hard_link(&temp, &self.layout.log) {
            let _ = fs::remove_file(&temp);
            return Err(collision(error));
        }
        Ok(temp)
    }

    fn finish_publish(&mut self) -> Result<(), WriterError> {
        let State::Linked { temp, header_line } = &self.state else {
            return Ok(());
        };
        sync_directory(&self.layout.session_dir)?;
        let _ = fs::remove_file(temp);
        publish_tombstone(&self.layout, &self.id, header_line)?;
        self.state = State::Ready;
        Ok(())
    }

    fn persist(&mut self, lines: &[u8]) -> Result<(), WriterError> {
        let mut file = OpenOptions::new().append(true).open(&self.layout.log)?;
        let before = file.metadata()?.len();
        let Err(error) = (self.write)(&mut file, lines) else {
            return Ok(());
        };
        if file.set_len(before).and_then(|()| file.sync_all()).is_err() {
            self.state = State::Broken;
            return Err(WriterError::Broken);
        }
        Err(error.into())
    }
}

/// 讀一份這一版的世代檔：驗 header 行，掃本文。回 header 行的位元組數與本文的前綴。不寫任何東西。
pub fn read_log(path: &Path, id: &str) -> Result<(u64, Prefix), ReadError> {
    read_log_of(path, id, format_version())
}

/// 同 [`read_log`]，讀 header 記著 `version` 的那一份。
pub fn read_log_of(path: &Path, id: &str, version: u64) -> Result<(u64, Prefix), ReadError> {
    let (header, prefix) = read_header_and_body(path, id, version)?;
    Ok((header.len() as u64, prefix))
}

/// 目錄裡比這一版舊、版號最大的世代檔 `session.v<N>.jsonl` 與它的 N。升版的邊都是 additive，所以舊版的事件行照讀；
/// 有 breaking 的邊時下限要跟著調。
pub fn latest_older_log(directory: &Path) -> io::Result<Option<(PathBuf, u64)>> {
    let oldest = spec().first_generation_format_version as u64;
    let mut latest = None;
    for entry in fs::read_dir(directory)? {
        let name = entry?.file_name();
        let version =
            (oldest..format_version()).find(|version| name == *format!("session.v{version}.jsonl"));
        latest = latest.max(version);
    }
    Ok(latest.map(|version| {
        let name = format!("session.v{version}.jsonl");
        (directory.join(name), version)
    }))
}

fn read_header_and_body(
    path: &Path,
    id: &str,
    version: u64,
) -> Result<(Vec<u8>, Prefix), ReadError> {
    let mut reader = BufReader::new(File::open(path)?);
    let mut header = Vec::new();
    reader.read_until(b'\n', &mut header)?;
    let Some(body) = header.strip_suffix(b"\n") else {
        return Err(ReadError::Header("沒有完整的第一行"));
    };
    check_header(body, id, version)?;
    let prefix = scan_body(reader, 2)?;
    Ok((header, prefix))
}

fn parent(path: &Path) -> &Path {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    }
}

fn sync_directory(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

fn belongs_to_another_writer(error: &WriterError) -> bool {
    matches!(error, WriterError::AlreadyExists | WriterError::Locked)
}

fn collision(error: io::Error) -> WriterError {
    if error.kind() == io::ErrorKind::AlreadyExists {
        WriterError::AlreadyExists
    } else {
        WriterError::Io(error)
    }
}

/// 寫好並 fsync 的暫存檔，命名同 TS 的 `writeSyncedTemp`（讀方認得出是殘留）。
fn write_temp(target: &Path, chunks: &[&[u8]]) -> io::Result<PathBuf> {
    let mut random = [0u8; 6];
    File::open("/dev/urandom")?.read_exact(&mut random)?;
    let mut name = target.as_os_str().to_owned();
    name.push(".");
    for byte in random {
        name.push(format!("{byte:02x}"));
    }
    name.push(".tmp");
    let temp = PathBuf::from(name);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(FILE_MODE)
        .open(&temp)?;
    let written = chunks
        .iter()
        .try_for_each(|chunk| file.write_all(chunk))
        .and_then(|()| file.sync_all());
    if let Err(error) = written {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    Ok(temp)
}

fn publish_tombstone(layout: &Layout, id: &str, header_line: &[u8]) -> Result<(), WriterError> {
    let temp = write_temp(&layout.tombstone, &[header_line])?;
    let linked = match fs::hard_link(&temp, &layout.tombstone) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if is_tombstone_of(&layout.tombstone, id) {
                Ok(())
            } else {
                Err(WriterError::AlreadyExists)
            }
        }
        Err(error) => Err(error.into()),
    };
    let synced = linked.and_then(|()| Ok(sync_directory(&layout.store_dir)?));
    let _ = fs::remove_file(&temp);
    synced
}

fn is_tombstone_of(path: &Path, id: &str) -> bool {
    let Ok(text) = fs::read(path) else {
        return false;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&text) else {
        return false;
    };
    value["version"]
        .as_f64()
        .is_some_and(|version| version >= spec().first_generation_format_version)
        && value["id"] == id
}

/// 標準函式庫的 `try_lock` 是 `flock(LOCK_EX | LOCK_NB)`，和 TS 的 `lockFileExclusive` 互斥。鎖到之後驗路徑還指著握著的那個檔。
fn lock(path: &Path) -> Result<File, WriterError> {
    for _ in 0..LOCK_ATTEMPTS {
        let file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(FILE_MODE)
            .open(path)?;
        match file.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Err(WriterError::Locked),
            Err(TryLockError::Error(error)) => return Err(error.into()),
        }
        let held = file.metadata()?;
        if fs::metadata(path).is_ok_and(|seen| seen.dev() == held.dev() && seen.ino() == held.ino())
        {
            return Ok(file);
        }
    }
    Err(WriterError::Locked)
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::*;

    const RELOCK_TIMEOUT: Duration = Duration::from_secs(10);
    const HEADER: &[u8] = b"{\"type\":\"session\",\"version\":58,\"id\":\"s\",\"createdAt\":1}\n";

    fn event(seq: u64) -> Vec<u8> {
        format!("{{\"type\":\"turn/end\",\"seq\":{seq},\"time\":1,\"data\":{{}}}}\n").into_bytes()
    }

    fn test_root(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join(format!(
            "../target/tmp/session-log-{}-{name}",
            std::process::id()
        ))
    }

    fn layout_in(root: &Path) -> Layout {
        let store = root.join("store");
        Layout {
            session_dir: store.join("s"),
            log: store.join("s/session.v58.jsonl"),
            tombstone: store.join("s.header.json"),
            store_dir: store,
        }
    }

    /// 別條執行緒起的子行程在 `exec` 之前還握著鎖檔的 fd，所以剛放掉的租約可能晚一點才鎖得到。
    fn relock(path: &Path) -> Result<File, WriterError> {
        let deadline = Instant::now() + RELOCK_TIMEOUT;
        loop {
            match lock(path) {
                Err(WriterError::Locked) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(1));
                }
                result => return result,
            }
        }
    }

    #[test]
    fn a_failed_append_is_truncated_back_and_can_be_resent() {
        let root = test_root("fail");
        let layout = layout_in(&root);
        let mut writer = Writer::create(layout.clone(), "s", HEADER).unwrap();
        writer.append(&event(0)).unwrap();
        let before = fs::read(&layout.log).unwrap();

        writer.write = |file, bytes| {
            file.write_all(&bytes[..bytes.len() / 2])?;
            Err(io::Error::other("disk full"))
        };
        assert!(matches!(writer.append(&event(1)), Err(WriterError::Io(_))));
        assert_eq!(fs::read(&layout.log).unwrap(), before);
        assert_eq!(writer.next_seq(), 1);

        writer.write = write_synced;
        writer.append(&event(1)).unwrap();
        assert_eq!(fs::read(&layout.log).unwrap(), [before, event(1)].concat());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_failed_append_that_cannot_be_truncated_back_stops_the_writer() {
        let root = test_root("stuck");
        let layout = layout_in(&root);
        let mut writer = Writer::create(layout.clone(), "s", HEADER).unwrap();
        writer.append(&event(0)).unwrap();
        let before = fs::read(&layout.log).unwrap();

        // 唯讀的 fd 不能 `set_len`，跟檔案權限無關，所以 root 底下也一樣失敗。
        writer.write = |file, bytes| {
            file.write_all(&bytes[..bytes.len() / 2])?;
            *file = File::open(layout_in(&test_root("stuck")).log)?;
            Err(io::Error::other("disk full"))
        };
        let next = event(1);
        assert!(matches!(writer.append(&next), Err(WriterError::Broken)));
        let broken = [&before[..], &next[..next.len() / 2]].concat();
        assert_eq!(fs::read(&layout.log).unwrap(), broken);

        writer.write = write_synced;
        assert!(matches!(writer.append(&next), Err(WriterError::Broken)));
        assert!(matches!(writer.append(&[]), Err(WriterError::Broken)));
        assert!(matches!(writer.flush(), Err(WriterError::Broken)));
        assert_eq!(writer.next_seq(), 1);
        assert_eq!(fs::read(&layout.log).unwrap(), broken);

        let lock_path = layout.session_dir.join(LOCK_FILE);
        assert!(matches!(lock(&lock_path), Err(WriterError::Locked)));
        drop(writer);
        relock(&lock_path).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    /// 只有 Linux 有 `/proc/self/comm`：它的 `set_len` 會成功、`sync_all` 會失敗。
    #[cfg(target_os = "linux")]
    #[test]
    fn a_truncation_that_cannot_be_synced_stops_the_writer() {
        let root = test_root("unsynced");
        let layout = layout_in(&root);
        let mut writer = Writer::create(layout, "s", HEADER).unwrap();
        writer.append(&event(0)).unwrap();

        writer.write = |file, _| {
            *file = OpenOptions::new().write(true).open("/proc/self/comm")?;
            assert!(file.set_len(0).is_ok() && file.sync_all().is_err());
            Err(io::Error::other("disk full"))
        };
        assert!(matches!(writer.append(&event(1)), Err(WriterError::Broken)));

        writer.write = write_synced;
        assert!(matches!(writer.append(&event(1)), Err(WriterError::Broken)));
        assert_eq!(writer.next_seq(), 1);
        fs::remove_dir_all(root).unwrap();
    }
}
