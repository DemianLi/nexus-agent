//! `nexus_host::tls::http_client` 不重用閒置連線：server 收掉閒置連線時，下一個 `tools/call` 不能剛好送在那條上。
//! 假 server 在重用的連線上收到 `tools/call` 就收線、不回，所以不靠時間就能重現。

mod common;

use std::io::{BufReader, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use common::fake_mcp::{handler, FakeMcp};
use common::{client, read_request, Handler};
use nexus_host::mcp::config::Server;
use nexus_host::mcp::connection::connect;
use nexus_host::mcp::pool::Log;
use rmcp::model::CallToolRequestParams;
use serde_json::{json, Value};

/// 每個 `tools/call` 到達時，它是那條連線上的第幾個請求（0 起算）。
type Calls = Arc<Mutex<Vec<usize>>>;

fn serve(inner: Handler, calls: Calls) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("綁埠");
    let port = listener.local_addr().expect("位址").port();
    thread::spawn(move || {
        for mut out in listener.incoming().flatten() {
            let (inner, calls) = (Arc::clone(&inner), Arc::clone(&calls));
            thread::spawn(move || {
                let mut reader = BufReader::new(out.try_clone().expect("複製 socket"));
                for nth in 0.. {
                    let Some(request) = read_request(&mut reader) else {
                        return;
                    };
                    let call = serde_json::from_slice::<Value>(&request.body)
                        .is_ok_and(|message| message["method"] == "tools/call");
                    if call {
                        calls.lock().expect("鎖").push(nth);
                        if nth > 0 {
                            return;
                        }
                    }
                    let response = inner(&request);
                    let mut head = format!("HTTP/1.1 {} X\r\n", response.status);
                    for (name, value) in &response.headers {
                        head.push_str(&format!("{name}: {value}\r\n"));
                    }
                    head.push_str(&format!("Content-Length: {}\r\n\r\n", response.body.len()));
                    let mut bytes = head.into_bytes();
                    bytes.extend_from_slice(&response.body);
                    if out.write_all(&bytes).is_err() {
                        return;
                    }
                }
            });
        }
    });
    port
}

#[tokio::test]
async fn tools_call_不送在重用的連線上() {
    let calls: Calls = Arc::default();
    let fake = FakeMcp::with_tools(true, &["a"]);
    let port = serve(handler(fake, Arc::default()), Arc::clone(&calls));
    let server = Server::parse(&json!({
        "serverName": "fake",
        "connection": { "transport": "http", "url": format!("http://127.0.0.1:{port}/mcp") },
    }))
    .expect("設定");
    let quiet = Log {
        info: Arc::new(|_: &str| {}),
        error: Arc::new(|_: &str| {}),
    };
    let generation = connect(&server, &client(), &server.secrets(), &quiet)
        .await
        .expect("連得上");

    let result = generation
        .caller
        .peer
        .call_tool_once(CallToolRequestParams::new("a"))
        .await;

    assert!(result.is_ok(), "{result:?}");
    assert_eq!(*calls.lock().expect("鎖"), [0]);
}
