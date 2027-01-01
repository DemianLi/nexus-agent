use std::fs;
use std::path::{Path, PathBuf};

use nexus_host::session_log::{
    format_version, interrupted_turn_closers, read_log, scan_body, tool_event, Layout, ReadError,
    ToolEvent, Writer, WriterError,
};
use serde_json::Value;

const VECTORS: &str = include_str!("../../session-log-vectors.json");

struct Root(PathBuf);

impl Root {
    fn new(name: &str) -> Self {
        let path = Path::new(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("session-log-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn layout(&self, id: &str) -> Layout {
        let store = self.0.join("store");
        let session_dir = store.join(id);
        Layout {
            log: session_dir.join("session.v57.jsonl"),
            tombstone: store.join(format!("{id}.header.json")),
            session_dir,
            store_dir: store,
        }
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn header(id: &str) -> Vec<u8> {
    format!("{{\"type\":\"session\",\"version\":57,\"id\":\"{id}\",\"createdAt\":1}}\n")
        .into_bytes()
}

fn event(seq: u64, kind: &str) -> Vec<u8> {
    format!("{{\"type\":\"{kind}\",\"seq\":{seq},\"time\":1,\"data\":{{}}}}\n").into_bytes()
}

fn nested(seq: u64, depth: usize) -> Vec<u8> {
    format!(
        "{{\"type\":\"turn/start\",\"seq\":{seq},\"time\":1,\"data\":{}{}}}\n",
        "[".repeat(depth),
        "]".repeat(depth)
    )
    .into_bytes()
}

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}

#[test]
fn read_verdicts_match_the_shared_vectors() {
    for case in vectors()["read"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let body = match case["bodyHex"].as_str() {
            Some(hex) => unhex(hex),
            None => case["body"].as_str().unwrap().as_bytes().to_vec(),
        };
        let got = scan_body(&body[..], 2);
        match case["error"].as_str() {
            Some("corrupt") => {
                assert!(
                    matches!(got, Err(ReadError::Corrupt { .. })),
                    "{name}: {got:?}"
                );
            }
            Some("unsupported") => {
                assert!(
                    matches!(got, Err(ReadError::Unsupported { .. })),
                    "{name}: {got:?}"
                );
            }
            Some(other) => panic!("{name}: 不認得的 error {other}"),
            None => {
                let prefix = got.unwrap_or_else(|error| panic!("{name}: {error}"));
                assert_eq!(Some(prefix.events), case["events"].as_u64(), "{name}");
                assert_eq!(
                    Some(prefix.valid_bytes),
                    case["validBytes"].as_u64(),
                    "{name}"
                );
            }
        }
    }
}

#[test]
fn writes_the_shared_vector_byte_for_byte_and_continues_a_prefix() {
    let vectors = vectors();
    let write = &vectors["write"];
    let id = write["header"]["id"].as_str().unwrap();
    let file = write["file"].as_str().unwrap();
    let lines: Vec<&str> = file.split_inclusive('\n').collect();
    let sizes: Vec<usize> = write["batches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|batch| batch.as_array().unwrap().len())
        .collect();
    let root = Root::new("vector");
    let layout = root.layout(id);

    let mut writer = Writer::create(layout.clone(), id, lines[0].as_bytes()).unwrap();
    assert!(!layout.store_dir.exists());
    writer
        .append(lines[1..1 + sizes[0]].concat().as_bytes())
        .unwrap();
    assert_eq!(
        fs::read_to_string(&layout.log).unwrap(),
        lines[..1 + sizes[0]].concat()
    );
    assert_eq!(fs::read_to_string(&layout.tombstone).unwrap(), lines[0]);
    drop(writer);

    let (mut writer, prefix) = Writer::open(layout.clone(), id).unwrap();
    assert_eq!(prefix.events, sizes[0] as u64);
    writer
        .append(lines[1 + sizes[0]..].concat().as_bytes())
        .unwrap();
    assert_eq!(fs::read_to_string(&layout.log).unwrap(), file);
    let names: Vec<_> = fs::read_dir(&layout.session_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.ends_with(".tmp"))
        .collect();
    assert_eq!(names, Vec::<String>::new());
}

#[test]
fn files_and_directories_are_private() {
    use std::os::unix::fs::PermissionsExt;
    let root = Root::new("mode");
    let layout = root.layout("s");
    Writer::create(layout.clone(), "s", &header("s"))
        .unwrap()
        .flush()
        .unwrap();
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&layout.session_dir), 0o700);
    assert_eq!(mode(&layout.store_dir), 0o700);
    assert_eq!(mode(&layout.log), 0o600);
    assert_eq!(mode(&layout.session_dir.join("session.lock")), 0o600);
    assert_eq!(fs::read(&layout.log).unwrap(), header("s"));
}

#[test]
fn reads_the_log_the_ts_writer_writes_today() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!(
        "../../../apps/harness/src/snapshot/scenarios/tool-round-trip/snapshot/session.v{}.jsonl",
        format_version()
    ));
    let bytes = fs::read(&path).unwrap();
    let first: Value =
        serde_json::from_slice(&bytes[..bytes.iter().position(|&b| b == b'\n').unwrap()]).unwrap();

    let (header_bytes, prefix) = read_log(&path, first["id"].as_str().unwrap()).unwrap();

    let lines = bytes.iter().filter(|&&b| b == b'\n').count() as u64;
    assert_eq!(prefix.events, lines - 1);
    assert_eq!(header_bytes + prefix.valid_bytes, bytes.len() as u64);
}

#[test]
fn an_older_format_is_refused_at_the_header() {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../apps/harness/src/fixtures/session-format/v56");
    let path = directory.join("cli/session.v56.jsonl");
    let bytes = fs::read(&path).unwrap();
    let first: Value =
        serde_json::from_slice(&bytes[..bytes.iter().position(|&b| b == b'\n').unwrap()]).unwrap();

    assert!(matches!(
        read_log(&path, first["id"].as_str().unwrap()),
        Err(ReadError::Header(_))
    ));
}

#[test]
fn a_torn_tail_is_truncated_on_open_and_a_corrupt_log_is_left_alone() {
    let root = Root::new("torn");
    let layout = root.layout("s");
    let mut writer = Writer::create(layout.clone(), "s", &header("s")).unwrap();
    writer.append(&event(0, "turn/start")).unwrap();
    drop(writer);
    let good = fs::read(&layout.log).unwrap();

    fs::write(&layout.log, [&good[..], b"{\"type\":\"tur"].concat()).unwrap();
    let (writer, prefix) = Writer::open(layout.clone(), "s").unwrap();
    assert_eq!(prefix.total_bytes - prefix.valid_bytes, 12);
    assert_eq!(writer.next_seq(), 1);
    assert_eq!(fs::read(&layout.log).unwrap(), good);
    drop(writer);

    let corrupt = [&good[..], b"x\n", &event(1, "turn/end")[..]].concat();
    fs::write(&layout.log, &corrupt).unwrap();
    assert!(matches!(
        Writer::open(layout.clone(), "s"),
        Err(WriterError::Read(ReadError::Corrupt { line: 3 }))
    ));
    assert_eq!(fs::read(&layout.log).unwrap(), corrupt);
}

#[test]
fn a_rejected_batch_writes_nothing() {
    let root = Root::new("reject");
    let layout = root.layout("s");
    let mut writer = Writer::create(layout.clone(), "s", &header("s")).unwrap();
    writer.append(&event(0, "turn/start")).unwrap();
    let before = fs::read(&layout.log).unwrap();

    let good = event(1, "turn/start");
    let bad: [Vec<u8>; 7] = [
        event(3, "turn/start"),
        b"{\"type\":\"turn/end\",\"seq\":2,\"seq\":2,\"time\":1,\"data\":{}}\n".to_vec(),
        b"{\"type\":\"turn/end\",\"seq\":2,\"time\":1,\"data\":{},\"x\":1}\n".to_vec(),
        b"{\"type\":\"turn/end\",\"seq\":2,\"time\":1,\"data\":\"\xff\"}\n".to_vec(),
        b"{\"type\":\"turn/end\",\"seq\":2,\"time\":1,\"data\":{}}".to_vec(),
        b"\n".to_vec(),
        nested(2, 601),
    ];
    for line in bad {
        let batch = [good.clone(), line.clone()].concat();
        let got = writer.append(&batch);
        assert!(
            matches!(got, Err(WriterError::Rejected { index: 1, .. })),
            "{}: {got:?}",
            String::from_utf8_lossy(&line)
        );
        assert_eq!(fs::read(&layout.log).unwrap(), before);
    }
}

#[test]
fn data_nested_exactly_at_the_limit_is_accepted() {
    let root = Root::new("depth");
    let mut writer = Writer::create(root.layout("s"), "s", &header("s")).unwrap();
    writer.append(&nested(0, 600)).unwrap();
}

#[test]
fn an_unknown_event_type_is_not_refused_on_write() {
    let root = Root::new("vocabulary");
    let mut writer = Writer::create(root.layout("s"), "s", &header("s")).unwrap();
    writer.append(&event(0, "never/declared")).unwrap();
}

#[test]
fn reading_has_no_depth_limit() {
    let body = nested(0, 200_000);
    assert_eq!(scan_body(&body[..], 2).unwrap().events, 1);
}

#[test]
fn only_one_writer_holds_a_session() {
    let root = Root::new("lease");
    let layout = root.layout("s");
    let mut writer = Writer::create(layout.clone(), "s", &header("s")).unwrap();
    writer.flush().unwrap();

    assert!(matches!(
        Writer::open(layout.clone(), "s"),
        Err(WriterError::Locked)
    ));
    let mut second = Writer::create(layout.clone(), "s", &header("s")).unwrap();
    assert!(matches!(second.flush(), Err(WriterError::Locked)));
    assert!(layout.session_dir.join("session.lock").exists());

    drop(writer);
    assert!(Writer::open(layout.clone(), "s").is_ok());
}

/// 從這裡起，這條執行緒的 `flock` 一律回 `ENOLCK`。
#[cfg(target_os = "linux")]
fn refuse_flock() {
    let op = |code: u32, jt, jf, k| libc::sock_filter {
        code: code as u16,
        jt,
        jf,
        k,
    };
    let mut filter = [
        // `seccomp_data` 的第一欄是系統呼叫的編號。
        op(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, 0, 0, 0),
        op(
            libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K,
            0,
            1,
            libc::SYS_flock as u32,
        ),
        op(
            libc::BPF_RET | libc::BPF_K,
            0,
            0,
            libc::SECCOMP_RET_ERRNO | libc::ENOLCK as u32,
        ),
        op(libc::BPF_RET | libc::BPF_K, 0, 0, libc::SECCOMP_RET_ALLOW),
    ];
    let program = libc::sock_fprog {
        len: filter.len() as libc::c_ushort,
        filter: filter.as_mut_ptr(),
    };
    // SAFETY: `PR_SET_NO_NEW_PRIVS` 只收整數；`program` 指著這個 frame 上的 `filter`，長度相符，核心在呼叫當下複製它。
    let installed = unsafe {
        libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0
            && libc::prctl(
                libc::PR_SET_SECCOMP,
                libc::SECCOMP_MODE_FILTER as libc::c_ulong,
                &program as *const libc::sock_fprog,
            ) == 0
    };
    assert!(installed, "{}", std::io::Error::last_os_error());
}

/// 鎖不了不等於被占用：檔案系統不給鎖時要照原樣回錯，不能當成拿到了。
#[cfg(target_os = "linux")]
#[test]
fn a_lock_the_system_refuses_is_an_io_error() {
    let root = Root::new("no-lock");
    let layout = root.layout("s");
    let mut writer = Writer::create(layout.clone(), "s", &header("s")).unwrap();
    writer.flush().unwrap();
    drop(writer);

    // 過濾器只管裝它的那條執行緒。
    let opened = std::thread::spawn(move || {
        refuse_flock();
        Writer::open(layout, "s").map(|_| ())
    })
    .join()
    .unwrap();
    match opened {
        Err(WriterError::Io(error)) => assert_eq!(error.raw_os_error(), Some(libc::ENOLCK)),
        other => panic!("{other:?}"),
    }
}

#[test]
fn an_existing_session_is_not_overwritten() {
    let root = Root::new("exists");
    let layout = root.layout("s");
    let mut writer = Writer::create(layout.clone(), "s", &header("s")).unwrap();
    writer.append(&event(0, "turn/start")).unwrap();
    drop(writer);
    let before = fs::read(&layout.log).unwrap();

    let mut second = Writer::create(layout.clone(), "s", &header("s")).unwrap();
    assert!(matches!(
        second.append(&event(0, "turn/end")),
        Err(WriterError::AlreadyExists)
    ));
    assert_eq!(fs::read(&layout.log).unwrap(), before);
    assert!(layout.session_dir.join("session.lock").exists());
}

#[test]
fn a_tombstone_that_cannot_be_published_is_retried_without_rewriting_events() {
    let root = Root::new("retry");
    let layout = root.layout("s");
    fs::create_dir_all(&layout.tombstone).unwrap();
    let mut writer = Writer::create(layout.clone(), "s", &header("s")).unwrap();
    let first = event(0, "turn/start");
    assert!(writer.append(&first).is_err());
    assert_eq!(writer.next_seq(), 0);
    assert!(writer.flush().is_err());

    fs::remove_dir(&layout.tombstone).unwrap();
    writer.flush().unwrap();
    // 重送的那批要從已經寫進檔案的那幾行開始，那幾行不重寫。
    assert!(matches!(
        writer.append(&event(0, "turn/end")),
        Err(WriterError::Rejected { index: 0, .. })
    ));
    writer
        .append(&[first, event(1, "turn/end")].concat())
        .unwrap();
    assert_eq!(writer.next_seq(), 2);
    assert_eq!(fs::read(&layout.tombstone).unwrap(), header("s"));
    assert_eq!(
        fs::read(&layout.log).unwrap(),
        [header("s"), event(0, "turn/start"), event(1, "turn/end")].concat()
    );
}

#[test]
fn the_header_line_is_checked_before_anything_is_written() {
    let root = Root::new("header");
    let layout = root.layout("s");
    for bad in [
        header("other"),
        b"{\"type\":\"session\",\"version\":55,\"id\":\"s\",\"createdAt\":1}\n".to_vec(),
        b"{\"type\":\"session\",\"version\":57,\"id\":\"s\",\"createdAt\":1,\"x\":1}\n".to_vec(),
        b"{\"version\":57,\"id\":\"s\",\"createdAt\":1}\n".to_vec(),
        b"{\"type\":\"session\",\"version\":57,\"id\":\"s\",\"createdAt\":1}".to_vec(),
    ] {
        assert!(matches!(
            Writer::create(layout.clone(), "s", &bad),
            Err(WriterError::Read(ReadError::Header(_)))
        ));
    }
    assert!(!layout.store_dir.exists());
}

const CLOSERS: &str = include_str!("../../session-log-closers-vectors.json");
const CLOSERS_TABLE: &str = include_str!("../../session-log-closers-table.json");
const SPEC: &str = include_str!("../../session-log-spec.json");

#[test]
fn closers_match_the_shared_vectors_byte_for_byte() {
    let vectors: Value = serde_json::from_str(CLOSERS).unwrap();
    for case in vectors["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let body = match case["bodyHex"].as_str() {
            Some(hex) => unhex(hex),
            None => case["body"].as_str().unwrap().as_bytes().to_vec(),
        };
        let accepted = scan_body(&body[..], 2).unwrap().valid_bytes as usize;
        let got = interrupted_turn_closers(&body[..accepted]).unwrap();
        assert_eq!(
            String::from_utf8(got).unwrap(),
            case["closers"].as_str().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn closers_match_the_generated_table() {
    let spec: Value = serde_json::from_str(SPEC).unwrap();
    let text = |key: &str| spec["closers"][key]["text"].as_str().unwrap();
    let table: Value = serde_json::from_str(CLOSERS_TABLE).unwrap();
    let mut wrong = Vec::new();
    for case in table["cases"].as_array().unwrap() {
        let body = case["body"].as_str().unwrap().as_bytes();
        let accepted = scan_body(body, 2).unwrap().valid_bytes as usize;
        let got = interrupted_turn_closers(&body[..accepted])
            .map(|out| String::from_utf8(out).unwrap())
            .map_err(|refused| refused.why);
        let expected = case["rustCloses"].as_str().or(case["closers"].as_str());
        let same = match (case["refuses"].as_str(), expected) {
            (Some(why), _) => got == Err(why),
            (None, Some(expected)) => {
                let expected = expected
                    .replace("@U", text("outcomeUnknown"))
                    .replace("@N", text("notStarted"));
                got == Ok(expected)
            }
            (None, None) => got.is_err(),
        };
        if !same {
            wrong.push(format!("{}: {got:?}", case["name"].as_str().unwrap()));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn closers_refuse_what_they_cannot_reproduce() {
    let cases = [
        ("tool/call 沒有 callId", r#""type":"tool/call","data":{}"#.to_owned(), 1, "tool/call 沒有 callId"),
        ("tool/call 的 data 不是物件", r#""type":"tool/call","data":1"#.to_owned(), 1, "data 不是物件"),
        ("tool/result 沒有 data", r#""type":"tool/result""#.to_owned(), 1, "data 不是物件"),
        ("待結呼叫沒有工具名", r#""type":"assistant/message","data":{"message":{"type":"ai","data":{"tool_calls":[{"id":"a"}]}}}"#.to_owned(), 1, "待結的呼叫沒有工具名"),
        ("本文有一行不是 JSON", "?".to_owned(), 1, "不是 JSON"),
        ("time 是字串", r#""type":"turn/end","time":"1","data":{}"#.to_owned(), 1, "沒有 time"),
        ("tool_calls 裡有 null", r#""type":"assistant/message","data":{"message":{"type":"ai","data":{"tool_calls":[null]}}}"#.to_owned(), 1, "tool_calls 裡有 null"),
        ("內容區塊裡有 null", r#""type":"assistant/message","data":{"message":{"type":"ai","data":{"contentBlocks":[null]}}}"#.to_owned(), 1, "內容區塊裡有 null"),
        ("message 沒有 data", r#""type":"assistant/message","data":{"message":{"type":"ai"}}"#.to_owned(), 1, "message 沒有 data"),
        ("沒有 message", r#""type":"assistant/message","data":{}"#.to_owned(), 1, "沒有 message"),
        ("function.arguments 是物件", r#""type":"assistant/message","data":{"message":{"type":"ai","data":{"additional_kwargs":{"tool_calls":[{"id":"a","function":{"name":"n","arguments":{}}}]}}}}"#.to_owned(), 1, "function.arguments 不是字串"),
        ("id 是溢位數字", r#""type":"assistant/message","data":{"message":{"type":"ai","data":{"tool_calls":[{"id":1e999,"name":"n"}]}}}"#.to_owned(), 1, "數字超出範圍"),
        ("名字是溢位數字", r#""type":"assistant/message","data":{"message":{"type":"ai","data":{"tool_calls":[{"id":"a","name":-1e999}]}}}"#.to_owned(), 1, "數字超出範圍"),
        ("名字是 -0", r#""type":"assistant/message","data":{"message":{"type":"ai","data":{"tool_calls":[{"id":"a","name":-0}]}}}"#.to_owned(), 1, "-0 寫不出"),
        ("id 裡有 -0", r#""type":"assistant/message","data":{"message":{"type":"ai","data":{"tool_calls":[{"id":{"a":[-0.0]},"name":"n"}]}}}"#.to_owned(), 1, "-0 寫不出"),
        ("id 裡有溢位數字", r#""type":"assistant/message","data":{"message":{"type":"ai","data":{"tool_calls":[{"id":[1e999],"name":"n"}]}}}"#.to_owned(), 1, "數字超出範圍"),
        (
            "id 巢狀超過寫入上限",
            format!(
                r#""type":"tool/call","data":{{"name":"n","callId":{}{}}}"#,
                "[".repeat(598),
                "]".repeat(598)
            ),
            1,
            "巢狀超過上限",
        ),
    ];
    for (name, event, seq, why) in cases {
        let body = format!(
            "{{\"type\":\"turn/start\",\"seq\":0,\"time\":1,\"data\":{{}}}}\n{{\"seq\":1,\"time\":1,{event}}}\n"
        );
        let got = interrupted_turn_closers(body.as_bytes()).unwrap_err();
        assert_eq!((got.seq, got.why), (seq, why), "{name}");
    }
}

#[test]
fn closers_do_not_read_what_a_closed_turn_left_behind() {
    let body = concat!(
        "{\"type\":\"turn/start\",\"seq\":0,\"time\":1,\"data\":{}}\n",
        "{\"type\":\"turn/end\",\"seq\":1,\"time\":1,\"data\":{}}\n",
        "{\"type\":\"model/end\",\"seq\":2,\"time\":1,\"data\":1}\n",
        "{\"type\":\"assistant/message\",\"seq\":3,\"time\":1,\"data\":1}\n",
        "{\"type\":\"tool/call\",\"seq\":4,\"time\":1,\"data\":1}\n",
    );
    assert_eq!(interrupted_turn_closers(body.as_bytes()).unwrap(), b"");
}

#[test]
fn only_a_tool_call_or_result_with_a_string_call_id_is_a_tool_event() {
    let call = br#"{"type":"tool/call","seq":1,"data":{"name":"x","callId":"c\"1"}}"#;
    assert_eq!(tool_event(call), Some(ToolEvent::Call(b"c\"1".to_vec())));
    let result = br#"{"type":"tool/result","seq":2,"data":{"callId":"c1"}}"#;
    assert_eq!(tool_event(result), Some(ToolEvent::Result(b"c1".to_vec())));
    for other in [
        "",
        "{",
        r#"{"seq":1,"data":{"callId":"c1"}}"#,
        r#"{"type":"turn/start","data":{"callId":"c1"}}"#,
        r#"{"type":"tool/call"}"#,
        r#"{"type":"tool/call","data":"c1"}"#,
        r#"{"type":"tool/call","data":{"name":"x"}}"#,
        r#"{"type":"tool/call","data":{"callId":1}}"#,
    ] {
        assert_eq!(tool_event(other.as_bytes()), None, "{other}");
    }
}
