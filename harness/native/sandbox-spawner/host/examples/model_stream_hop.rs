//! 量模型串流多經過橋一跳的延遲（#4166，#2573 決定 2）：這支是組合行程那一端，葉子那一端與統計在
//! `harness/apps/harness/src/measure/model-stream-hop.ts`，由它起這支、讀這支的 stdout。
//!
//! ```text
//! model_stream_hop <socket> <runs> <warmup> <chunks> <interval_us>
//! ```
//!
//! 連上 `<socket>`，跳過 `hello`（握手只在連線開頭一次，不在每一塊的路上），之後每一輪對同一個葉子各叫一次：
//!
//! - `model_stream`：葉子把假串流的每一塊照 `chunk` 框送過來；這一端從送出 `call` 起算，記第一塊到達與每兩塊之間的間隔。
//! - `model_stream_direct`：葉子在自己行程裡讀同一支假串流，用它自己的時鐘量同樣兩項，放在 `result` 裡回。
//!
//! 兩臂各自只用一個時鐘（消費串流的那一方），不跨行程比時間。單數輪先叫 `direct`，雙數輪先叫 `model_stream`。
//! 每輪印一行 JSON：`{"arm","run","firstUs","gapsUs"}`；前 `<warmup>` 輪不印。編解碼與切框用的是組合行程那份
//! （[`nexus_host::pair_protocol`]、[`nexus_sandbox_spawner::protocol::take_frame_within`]）。

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::time::Instant;

use nexus_host::pair_protocol::{decode, encode, CallRef, PairMessage, Side, MAX_FRAME};
use nexus_sandbox_spawner::protocol::{frame, take_frame_within};
use serde_json::{json, Value};

struct Peer {
    stream: UnixStream,
    buf: Vec<u8>,
    next_id: u64,
}

impl Peer {
    fn next(&mut self) -> PairMessage {
        loop {
            if let Some(payload) = take_frame_within(&mut self.buf, MAX_FRAME).unwrap() {
                return decode(&payload).unwrap();
            }
            let mut tmp = [0u8; 64 * 1024];
            let n = self.stream.read(&mut tmp).unwrap();
            assert!(n > 0, "葉子關了連線");
            self.buf.extend_from_slice(&tmp[..n]);
        }
    }

    fn call(&mut self, method: &str, payload: Value) -> (Instant, Vec<Instant>, Value) {
        self.next_id += 1;
        let call = CallRef {
            side: Side::Composition,
            id: self.next_id,
        };
        let request = frame(&encode(&PairMessage::Call {
            call,
            parent: None,
            method: method.to_owned(),
            payload,
        }));
        let started = Instant::now();
        self.stream.write_all(&request).unwrap();
        let mut arrivals = Vec::new();
        loop {
            match self.next() {
                PairMessage::Chunk { call: of, .. } if of == call => arrivals.push(Instant::now()),
                PairMessage::Result {
                    call: of,
                    outcome: Ok(ok),
                } if of == call => return (started, arrivals, ok),
                other => panic!("不該收到：{other:?}"),
            }
        }
    }
}

fn micros(from: Instant, to: Instant) -> f64 {
    to.duration_since(from).as_secs_f64() * 1e6
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [socket, runs, warmup, chunks, interval_us] = &args[..] else {
        panic!("用法：model_stream_hop <socket> <runs> <warmup> <chunks> <interval_us>");
    };
    let runs: u64 = runs.parse().unwrap();
    let warmup: u64 = warmup.parse().unwrap();
    let request = json!({
        "chunks": chunks.parse::<u64>().unwrap(),
        "intervalUs": interval_us.parse::<u64>().unwrap(),
    });
    let mut peer = Peer {
        stream: UnixStream::connect(socket).unwrap(),
        buf: Vec::new(),
        next_id: 0,
    };
    let mut out = std::io::stdout().lock();
    for run in 0..warmup + runs {
        let arms = if run % 2 == 0 {
            ["model_stream", "model_stream_direct"]
        } else {
            ["model_stream_direct", "model_stream"]
        };
        for method in arms {
            let (started, arrivals, ok) = peer.call(method, request.clone());
            let (first_us, gaps_us) = if method == "model_stream" {
                let gaps: Vec<f64> = arrivals.windows(2).map(|w| micros(w[0], w[1])).collect();
                (json!(micros(started, arrivals[0])), json!(gaps))
            } else {
                (ok["firstUs"].clone(), ok["gapsUs"].clone())
            };
            if run >= warmup {
                let arm = if method == "model_stream" {
                    "hop"
                } else {
                    "direct"
                };
                let line = json!({"arm": arm, "run": run - warmup, "firstUs": first_us, "gapsUs": gaps_us});
                writeln!(out, "{line}").unwrap();
            }
        }
    }
}
