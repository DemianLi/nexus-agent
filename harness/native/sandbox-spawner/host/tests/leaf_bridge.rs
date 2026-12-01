//! 葉子執行器協定過真的橋：組合行程那一端是真的 [`nexus_host::pair::Pair`] 加 [`nexus_host::composition::leaf_exec::LeafPort`]，
//! 葉子是測試行程自己連進來的 socket；內核是真的 [`nexus_host::kernel::Kernel`]。種子與故障注入跟 `kernel_leaf.rs` 的模擬同一套
//! （[`common::leaf_sim`]），傳輸換成橋：指令是橋上的 `apply`／`dispose` 呼叫，回報是葉子發的 `report` 呼叫，世代與憑證在 `begin`。
//!
//! 這支只有一個 `#[test]`：TMPDIR 很長時 socket 路徑放不下，測試會改用工作目錄裡的相對路徑，工作目錄是整個行程共用的。

mod common;

use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use common::leaf_sim::run_bridge;
use nexus_host::composition::leaf_exec::{
    decode_report, encode_report, LeafPort, PortEvent, LEAF_METHODS, METHOD_APPLY, METHOD_BEGIN,
    METHOD_REPORT,
};
use nexus_host::host_protocol::ErrorCode;
use nexus_host::json::Value;
use nexus_host::kernel::leaf::{LeafLink, LeafRow, Outcome, Report};
use nexus_host::kernel::{Build, Kernel, Limits, Spec};
use nexus_host::pair::Pair;
use nexus_host::pair_protocol::{
    decode, encode, CallRef, PairMessage, Side, MAX_FRAME, PAIR_PROTOCOL_VERSION,
};
use nexus_sandbox_spawner::protocol::{frame, take_frame_within};
use serde_json::json;
use std::sync::Arc;

#[test]
fn the_bridge_carries_the_protocol_and_the_invariants_hold() {
    let correct = run_bridge(60, 250, true, |_| {});
    assert_eq!(correct.first_violation, None, "{correct:?}");
    assert_eq!(correct.seeds_with_violation, 0, "{correct:?}");
    assert_eq!(correct.seeds_not_converged, 0, "{correct:?}");
    assert!(correct.restarts > 100, "{correct:?}");
    assert!(correct.stale_dropped > 50, "{correct:?}");

    mutations();
    port_rejects_what_it_must();
    report_codec();
}

struct Port {
    pair: Pair,
    port: LeafPort,
    link: LeafLink,
    kernel: Kernel,
    stream: UnixStream,
    buf: Vec<u8>,
    start: Instant,
    ticks: u64,
    events: Vec<PortEvent>,
    /// 連上之後葉子頭一輪收到的框。
    first: Vec<PairMessage>,
}

impl Port {
    fn new(tag: &str) -> Port {
        let dir = std::env::temp_dir().join(format!("nport-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut socket = dir.join("pair.sock");
        if socket.as_os_str().len() >= 100 {
            std::env::set_current_dir(&dir).unwrap();
            socket = PathBuf::from("pair.sock");
        }
        let listener = UnixListener::bind(&socket).unwrap();
        let mut pair = Pair::new(listener, &LEAF_METHODS).unwrap();
        pair.set_leaf(std::process::id());
        let stream = UnixStream::connect(&socket).unwrap();
        stream.set_nonblocking(true).unwrap();
        let link = LeafLink::new();
        let now = Instant::now();
        let mut kernel = Kernel::new(Limits::default(), now);
        kernel.set_log(|_| {});
        let link2 = link.clone();
        let spec = Spec {
            name: "row".into(),
            inject: Vec::new().into(),
            required: false,
            build: Build::Dyn(Arc::new(move |_| Ok(Box::new(LeafRow::new(&link2, 7))))),
        };
        let root = kernel.root();
        kernel.mount(root, &spec, Value::Null).unwrap();
        kernel.run(now);
        let mut port = Port {
            pair,
            port: LeafPort::new(&link),
            link,
            kernel,
            stream,
            buf: Vec::new(),
            start: now,
            ticks: 0,
            events: Vec::new(),
            first: Vec::new(),
        };
        port.send(&PairMessage::Hello {
            version: PAIR_PROTOCOL_VERSION,
        });
        port.first = port.flow();
        port
    }

    fn send(&mut self, message: &PairMessage) {
        let bytes = frame(&encode(message));
        self.stream.write_all(&bytes).unwrap();
    }

    fn flow(&mut self) -> Vec<PairMessage> {
        let mut seen = Vec::new();
        for _ in 0..4 {
            self.ticks += 1;
            let now = self.start + Duration::from_millis(self.ticks);
            for event in self.pair.step(now) {
                let out = self.port.on_event(&mut self.pair, event);
                self.events.extend(out);
            }
            self.port.pump(&mut self.pair);
            self.ticks += 1;
            self.pair
                .step(self.start + Duration::from_millis(self.ticks));
            let mut chunk = [0u8; 4096];
            loop {
                match self.stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                    Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                    Err(err) => panic!("{err}"),
                }
            }
            while let Some(payload) = take_frame_within(&mut self.buf, MAX_FRAME).unwrap() {
                seen.push(decode(&payload).unwrap());
            }
        }
        seen
    }
}

fn leaf_call(id: u64, method: &str, payload: Value) -> PairMessage {
    PairMessage::Call {
        call: CallRef {
            side: Side::Leaf,
            id,
        },
        parent: None,
        method: method.to_string(),
        payload,
    }
}

fn report_payload(row: u32, era: u64, seq: u64) -> Value {
    encode_report(&Report {
        row,
        era,
        seq,
        outcome: Outcome::Applied,
    })
}

fn port_rejects_what_it_must() {
    let mut port = Port::new("rejects");
    // 握手之前只有 `begin`：內核排著的 apply 還沒送。
    let first = port.first.clone();
    let methods: Vec<&str> = first
        .iter()
        .filter_map(|m| match m {
            PairMessage::Call { method, .. } => Some(method.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(methods, [METHOD_BEGIN], "{first:?}");
    assert_eq!(port.link.queued(), 1);
    let PairMessage::Call { call, payload, .. } = first
        .iter()
        .find(|m| matches!(m, PairMessage::Call { .. }))
        .unwrap()
        .clone()
    else {
        unreachable!()
    };

    // 帶回的憑證不對：不算握手成功，指令照樣不送。
    port.send(&PairMessage::Result {
        call,
        outcome: Ok(json!({"era": 1, "credential": "不是那一把"})),
    });
    let after = port.flow();
    assert!(
        port.events
            .iter()
            .any(|e| matches!(e, PortEvent::Refused { .. })),
        "{:?}",
        port.events
    );
    assert!(!port.link.alive());
    assert!(
        !after
            .iter()
            .any(|m| matches!(m, PairMessage::Call { method, .. } if method == METHOD_APPLY)),
        "{after:?}"
    );
    let _ = payload;
    assert_eq!(port.link.stale_dropped(), 0);

    // 葉子發 `report`：對不上期望的回 null 並計數，欄位不對的回 `bad_payload`。
    port.send(&leaf_call(1, METHOD_REPORT, report_payload(7, 99, 1)));
    let replies = port.flow();
    assert!(
        replies.iter().any(|m| matches!(
            m,
            PairMessage::Result { call, outcome: Ok(Value::Null) } if call.id == 1
        )),
        "{replies:?}"
    );
    assert_eq!(port.link.stale_dropped(), 1);

    port.send(&leaf_call(2, METHOD_REPORT, json!({"row": 7})));
    let replies = port.flow();
    assert!(
        replies.iter().any(|m| matches!(
            m,
            PairMessage::Result { call, outcome: Err(err) }
                if call.id == 2 && err.code == ErrorCode::BadPayload
        )),
        "{replies:?}"
    );
    assert_eq!(port.link.stale_dropped(), 1, "壞的框不算一則回報");

    // 葉子斷線：橋回報、協定那一側不再送指令。
    drop(std::mem::replace(
        &mut port.stream,
        UnixStream::pair().unwrap().0,
    ));
    port.flow();
    assert!(port.events.contains(&PortEvent::LeafLost));
    assert!(!port.link.alive());
    let _ = &port.kernel;
}

fn report_codec() {
    for outcome in [
        Outcome::Applied,
        Outcome::Disposed,
        Outcome::Failed("原因".to_string()),
    ] {
        let report = Report {
            row: 3,
            era: 4,
            seq: 5,
            outcome,
        };
        assert_eq!(decode_report(&encode_report(&report)), Ok(report));
    }
    for bad in [
        json!(null),
        json!({"row": 1, "era": 1, "seq": 1}),
        json!({"row": 1, "era": 1, "seq": 1, "outcome": "applied", "extra": 1}),
        json!({"row": 1, "era": 1, "seq": 1, "outcome": "終於"}),
        json!({"row": -1, "era": 1, "seq": 1, "outcome": "applied"}),
        json!({"row": 1, "era": "1", "seq": 1, "outcome": "applied"}),
        json!({"row": 4294967296u64, "era": 1, "seq": 1, "outcome": "applied"}),
    ] {
        assert!(decode_report(&bad).is_err(), "{bad}");
    }
}

#[cfg(feature = "test-hooks")]
fn mutations() {
    use nexus_host::kernel::leaf::Mutation;

    let no_stale_drop = run_bridge(60, 250, true, |link| {
        link.set_mutation(Mutation {
            drop_stale: false,
            atomic_revoke: true,
        });
    });
    assert!(no_stale_drop.seeds_with_violation > 0, "{no_stale_drop:?}");

    let no_atomic_revoke = run_bridge(60, 250, true, |link| {
        link.set_mutation(Mutation {
            drop_stale: true,
            atomic_revoke: false,
        });
    });
    assert!(
        no_atomic_revoke.seeds_with_violation > 0,
        "{no_atomic_revoke:?}"
    );

    let kernel_does_not_order = run_bridge(60, 250, false, |_| {});
    assert!(
        kernel_does_not_order.seeds_with_violation > 0,
        "{kernel_does_not_order:?}"
    );
}

#[cfg(not(feature = "test-hooks"))]
fn mutations() {}
