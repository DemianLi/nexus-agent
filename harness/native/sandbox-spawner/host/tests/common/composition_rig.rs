use nexus_host::pair_protocol::{
    decode, encode, PairMessage, RejectCode, MAX_FRAME, PAIR_PROTOCOL_VERSION, RETRY_BACKOFF_MIN,
};
use nexus_sandbox_spawner::protocol::{frame, take_frame, take_frame_within};
use nexus_sandbox_spawner::supervisor_protocol::{
    decode_conversation_report, encode_conversation_command, ConversationCommand,
    ConversationReport,
};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

/// 等一件一定會發生的事最多等這麼久。正常幾毫秒就到；到了這個時限就是壞了，測試紅。
pub const GUARD: Duration = Duration::from_secs(30);

pub fn me() -> u32 {
    std::process::id()
}

pub struct Rig {
    pub child: Child,
    pub stdin: Option<ChildStdin>,
    pub reports: Receiver<ConversationReport>,
    pub dir: PathBuf,
    pub leaf_listener: Option<UnixListener>,
}

impl Rig {
    pub fn launch(
        prefix: &str,
        tag: &str,
        front: &str,
        configure: impl FnOnce(&Path, &mut Command),
    ) -> Rig {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("{prefix}-{tag}-{}-{n}", me()));
        std::fs::create_dir_all(&dir).unwrap();
        let leaf_listener = UnixListener::bind(dir.join("leaf.sock")).unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_nexus-composition"));
        configure(&dir, &mut command);
        let mut child = command
            .arg("--socket")
            .arg(dir.join(front))
            .arg("--pair-socket")
            .arg(dir.join("pair.sock"))
            .arg("--leaf-socket")
            .arg(dir.join("leaf.sock"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(
                std::fs::File::create(dir.join("stderr.log")).unwrap(),
            ))
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let mut stdout = child.stdout.take().unwrap();
        let (tx, reports) = channel();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                while let Some(payload) = take_frame(&mut buf).unwrap() {
                    if tx
                        .send(decode_conversation_report(&payload).unwrap())
                        .is_err()
                    {
                        return;
                    }
                }
                match stdout.read(&mut chunk) {
                    Ok(0) | Err(_) => return,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
            }
        });
        Rig {
            child,
            stdin,
            reports,
            dir,
            leaf_listener: Some(leaf_listener),
        }
    }

    /// 組合行程到現在寫在標準錯誤的字（內核事件也印在這裡，稽核看它）。
    pub fn stderr_text(&self) -> String {
        std::fs::read_to_string(self.dir.join("stderr.log")).unwrap_or_default()
    }

    /// 等標準錯誤出現 `needle`，最多等 [`GUARD`]。
    pub fn wait_stderr(&self, needle: &str) -> bool {
        let until = Instant::now() + GUARD;
        while Instant::now() < until {
            if self.stderr_text().contains(needle) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    }

    pub fn write(&mut self, bytes: &[u8]) {
        let stdin = self.stdin.as_mut().unwrap();
        stdin.write_all(bytes).unwrap();
        stdin.flush().unwrap();
    }

    pub fn command(&mut self, command: &ConversationCommand) {
        self.write(&frame(&encode_conversation_command(command)));
    }

    /// 下一則回報。
    pub fn next(&mut self) -> ConversationReport {
        self.reports
            .recv_timeout(GUARD)
            .expect("等不到組合行程的下一則回報")
    }

    /// 下一則不是心跳的回報。
    pub fn next_but_heartbeats(&mut self) -> ConversationReport {
        let deadline = Instant::now() + GUARD;
        loop {
            let report = self.next();
            if report != ConversationReport::Heartbeat {
                return report;
            }
            assert!(Instant::now() < deadline, "只等到心跳，等不到別的回報");
        }
    }

    /// 等它結束，回結束碼。
    pub fn exit(&mut self) -> Option<i32> {
        let until = Instant::now() + GUARD;
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status.code();
            }
            assert!(Instant::now() < until, "組合行程一直不結束");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// 橋上的葉子。
#[derive(Clone, Copy, PartialEq)]
pub enum Accept {
    SameVersionOrRetryLater,
    Anything,
}

pub struct Leaf {
    pub stream: UnixStream,
    pub buf: Vec<u8>,
    pub next_call: u64,
}

impl Leaf {
    /// 連上、送 `hello`、讀到組合行程的 `hello`。被要求稍後再試就照協定的下限等了再連。
    pub fn join_with(rig: &Rig, accept: Accept) -> Leaf {
        let until = Instant::now() + GUARD;
        loop {
            let stream = UnixStream::connect(rig.dir.join("pair.sock")).unwrap();
            stream.set_read_timeout(Some(GUARD)).unwrap();
            let mut leaf = Leaf {
                stream,
                buf: Vec::new(),
                next_call: 1,
            };
            leaf.send(&PairMessage::Hello {
                version: PAIR_PROTOCOL_VERSION,
            });
            match leaf.read() {
                Some(PairMessage::Hello { version })
                    if accept == Accept::Anything || version == PAIR_PROTOCOL_VERSION =>
                {
                    return leaf
                }
                Some(PairMessage::Rejected { code, .. })
                    if accept == Accept::Anything || code == RejectCode::RetryLater =>
                {
                    assert!(Instant::now() < until, "橋一直要葉子稍後再試");
                    std::thread::sleep(RETRY_BACKOFF_MIN);
                }
                other => panic!("橋沒收葉子：{other:?}"),
            }
        }
    }

    pub fn send(&mut self, message: &PairMessage) {
        // 橋被對方斷掉之後寫不出去；讀那一側會看到 EOF。
        if let Err(err) = self.stream.write_all(&frame(&encode(message))) {
            assert!(
                matches!(
                    err.kind(),
                    ErrorKind::BrokenPipe | ErrorKind::ConnectionReset
                ),
                "寫橋失敗：{err}"
            );
        }
    }

    /// 下一框；連線關了是 `None`。
    pub fn read(&mut self) -> Option<PairMessage> {
        let mut chunk = [0u8; 4096];
        loop {
            if let Some(payload) = take_frame_within(&mut self.buf, MAX_FRAME).unwrap() {
                return Some(decode(&payload).unwrap());
            }
            match self.stream.read(&mut chunk) {
                Ok(0) => return None,
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                Err(err) if err.kind() == ErrorKind::ConnectionReset => return None,
                Err(err) => panic!("讀橋失敗：{err}"),
            }
        }
    }
}
