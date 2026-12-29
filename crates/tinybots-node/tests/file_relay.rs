//! Integration tests for `share_file`, live re-authorization, persistent
//! `file_id` registry, origin-pinned outbound HTTP streaming, `Range`,
//! `file_error`, and mid-stream `file_cancel`.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tinybots_node::audit::AuditLog;
use tinybots_node::client::{NodeConfig, spawn_node};
use tinybots_node::clock::ManualClock;
use tinybots_node::executor::{ExecutionRequest, ToolExecutor};
use tinybots_node::executors::LocalExecutor;
use tinybots_node::file_registry::{FileRegistry, SharedFileMeta};
use tinybots_node::identity::{FileKeyStore, NodeIdentity};
use tinybots_node::notify::{ActivityNotifier, NoopNotifier};
use tinybots_node::permissions::{EngineOptions, PermissionEngine};
use tinybots_node::policy::{Decision, LocalPolicy};
use tinybots_protocol::{
    FileErrorCode, FileRange, Frame, JsonRpcId, McpToolsCallParams, McpToolsCallRequest,
    NODE_CAP_FILE_RELAY, NODE_CAPS_HEADER, Origin, Platform, ResultStatus, ToolKind,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, mpsc};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

struct CapturedUpload {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_head(stream: &mut TcpStream) -> Option<(String, String, HashMap<String, String>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 2048];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    };
    let head_str = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = head_str.lines();
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let leftover = buf[header_end + 4..].to_vec();
    Some((method, path, headers, leftover))
}

async fn send_ws(ws: &mut tokio_tungstenite::WebSocketStream<TcpStream>, frame: &Frame) {
    let json = frame.to_json_string().expect("serialize frame");
    ws.send(Message::Text(json.into())).await.expect("ws send");
}

async fn recv_ws(ws: &mut tokio_tungstenite::WebSocketStream<TcpStream>) -> Frame {
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("ws frame timeout")
            .expect("ws stream open")
            .expect("ws frame ok");
        if let Message::Text(text) = msg {
            let frame = Frame::from_json_str(&text).expect("parse frame");
            if matches!(frame, Frame::Ping { ts: None }) {
                continue;
            }
            return frame;
        }
    }
}

fn call_frame(machine_id: &str, id: &str, tool: &str, arguments: Value) -> Frame {
    let args_map = arguments.as_object().cloned();
    Frame::Call {
        m: machine_id.to_string(),
        id: id.to_string(),
        bot: "bot_1".to_string(),
        bot_name: Some("Tester".to_string()),
        bot_avatar: None,
        origin: Origin::Chat,
        deadline_ms: None,
        mcp: McpToolsCallRequest {
            jsonrpc: "2.0".to_string(),
            id: JsonRpcId::String(id.to_string()),
            method: "tools/call".to_string(),
            params: McpToolsCallParams {
                name: tool.to_string(),
                arguments: args_map,
                extra: Default::default(),
            },
            extra: Default::default(),
        },
    }
}

fn parse_share_file_result(frame: &Frame) -> SharedFileMeta {
    let Frame::Result {
        status: ResultStatus::Ok,
        mcp: Some(resp),
        ..
    } = frame
    else {
        panic!("expected ok result frame, got {frame:?}");
    };
    let result = resp.result.as_ref().expect("mcp result");
    assert_eq!(result.get("isError"), Some(&Value::Bool(false)), "{result:?}");
    let text = result["content"][0]["text"].as_str().expect("result text");
    let raw: Value = serde_json::from_str(text).expect("metadata json");
    assert!(raw.get("path").is_none(), "must never leak path: {raw}");
    assert!(raw.get("content").is_none(), "must never include bytes: {raw}");
    serde_json::from_value(raw).expect("SharedFileMeta")
}

fn write_settings(path: &PathBuf, files_enabled: bool, deny: &[PathBuf]) {
    let deny_toml = deny
        .iter()
        .map(|p| format!("{:?}", p.to_string_lossy()))
        .collect::<Vec<_>>()
        .join(", ");
    let content = format!(
        "version = 1\n\n[files]\nenabled = {files_enabled}\ndeny = [{deny_toml}]\n"
    );
    fs::write(path, content).expect("write settings.toml");
}

#[tokio::test]
async fn share_file_enforces_live_policy_deny_list_and_data_dir_refusal() {
    let temp = tempfile::tempdir().expect("tempdir");
    let config_dir = temp.path().join("config");
    let home_dir = temp.path().join("home");
    let public_dir = home_dir.join("public");
    let secret_dir = home_dir.join("secret");
    fs::create_dir_all(&config_dir).unwrap();
    fs::create_dir_all(&public_dir).unwrap();
    fs::create_dir_all(&secret_dir).unwrap();

    let settings_path = config_dir.join("settings.toml");
    write_settings(&settings_path, true, &[secret_dir.clone()]);

    let audio_path = public_dir.join("track.bin");
    let mut audio_bytes = b"ID3\x04\x00\x00\x00\x00\x00\x00".to_vec();
    audio_bytes.extend(vec![0xAB; 256]);
    fs::write(&audio_path, &audio_bytes).unwrap();

    let secret_file = secret_dir.join("private.mp3");
    fs::write(&secret_file, b"ID3\x04secret").unwrap();

    #[cfg(unix)]
    let symlink_escape = {
        let link = public_dir.join("escape.mp3");
        std::os::unix::fs::symlink(&secret_file, &link).unwrap();
        link
    };

    let engine = Arc::new(PermissionEngine::with_options(
        EngineOptions::new(&settings_path)
            .with_home_dir(Some(home_dir.clone()))
            .without_watcher(),
    ));
    let registry = Arc::new(FileRegistry::in_dir(&config_dir));
    let executor = LocalExecutor::from_engine(&engine).with_file_registry(Arc::clone(&registry));

    // Snapshot advertises share_file as Fs + readonly.
    let snapshot = engine.snapshot();
    let share_desc = snapshot
        .tools
        .iter()
        .find(|t| t.def.name == "share_file")
        .expect("share_file advertised");
    assert_eq!(share_desc.kind, ToolKind::Fs);
    assert!(share_desc.readonly);

    // Policy allows valid regular file and rejects directory, denied, data dir, symlink escape.
    let ok_args = json!({"path": audio_path.to_string_lossy(), "title": "/abs/dir/My Song.mp3"})
        .as_object()
        .unwrap()
        .clone();
    assert_eq!(engine.evaluate("share_file", Some(&ok_args)), Decision::Allow);

    assert!(matches!(
        engine.evaluate(
            "share_file",
            Some(json!({"path": public_dir.to_string_lossy()}).as_object().unwrap()),
        ),
        Decision::Reject { .. }
    ));
    assert!(matches!(
        engine.evaluate(
            "share_file",
            Some(json!({"path": secret_file.to_string_lossy()}).as_object().unwrap()),
        ),
        Decision::Reject { .. }
    ));
    assert!(matches!(
        engine.evaluate(
            "share_file",
            Some(json!({"path": settings_path.to_string_lossy()}).as_object().unwrap()),
        ),
        Decision::Reject { .. }
    ));
    #[cfg(unix)]
    assert!(matches!(
        engine.evaluate(
            "share_file",
            Some(json!({"path": symlink_escape.to_string_lossy()}).as_object().unwrap()),
        ),
        Decision::Reject { .. }
    ));

    // Execute share_file and verify metadata shape & MIME sniffing & title sanitization.
    let req = ExecutionRequest {
        call_id: "c:1".to_string(),
        bot: "b1".to_string(),
        bot_name: "Bot".to_string(),
        origin: Origin::Chat,
        tool_name: "share_file".to_string(),
        arguments: Some(ok_args.clone()),
        mcp: McpToolsCallRequest {
            jsonrpc: "2.0".to_string(),
            id: JsonRpcId::Number(1),
            method: "tools/call".to_string(),
            params: McpToolsCallParams {
                name: "share_file".to_string(),
                arguments: Some(ok_args),
                extra: Default::default(),
            },
            extra: Default::default(),
        },
        cancel: Default::default(),
    };
    let outcome = executor.execute(req).await;
    assert_eq!(outcome.status, ResultStatus::Ok);
    let text = outcome
        .mcp
        .unwrap()
        .result
        .unwrap()["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_string();
    let val: Value = serde_json::from_str(&text).unwrap();
    assert!(val.get("path").is_none());
    assert_eq!(val["name"], "My Song.mp3");
    assert_eq!(val["mime"], "audio/mpeg");
    assert_eq!(val["kind"], "audio");
    assert_eq!(val["size"], audio_bytes.len());

    // Live reload: turning files off immediately removes share_file and rejects evaluation.
    write_settings(&settings_path, false, &[]);
    assert!(
        !engine
            .snapshot()
            .tools
            .iter()
            .any(|t| t.def.name == "share_file")
    );
    assert!(matches!(
        engine.evaluate(
            "share_file",
            Some(json!({"path": audio_path.to_string_lossy()}).as_object().unwrap()),
        ),
        Decision::Reject { .. }
    ));
}

#[tokio::test]
async fn file_relay_end_to_end_loopback_full_range_errors_and_cancel() {
    let temp = tempfile::tempdir().expect("tempdir");
    let config_dir = temp.path().join("config");
    let home_dir = temp.path().join("home");
    let media_dir = home_dir.join("media");
    fs::create_dir_all(&config_dir).unwrap();
    fs::create_dir_all(&media_dir).unwrap();

    let settings_path = config_dir.join("settings.toml");
    write_settings(&settings_path, true, &[]);

    // 200 KiB deterministic payload (> 3 × 64 KiB stream chunks).
    let file_path = media_dir.join("podcast episode.mp3");
    let mut payload = b"ID3\x04\x00\x00\x00\x00\x00\x00".to_vec();
    for i in payload.len()..(200 * 1024) {
        payload.push((i % 251) as u8);
    }
    fs::write(&file_path, &payload).unwrap();

    // Ephemeral file for delete-after-share test.
    let temp_file = media_dir.join("gone.txt");
    fs::write(&temp_file, b"bye").unwrap();

    // Large file (8 MiB) for mid-stream cancel test.
    let big_file = media_dir.join("big.bin");
    fs::write(&big_file, vec![0x55u8; 8 * 1024 * 1024]).unwrap();

    // Single loopback listener handling WS upgrade on /ws and HTTP POST on /upload/*
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let ws_url = format!("ws://127.0.0.1:{port}/ws");
    let hub_url = format!("http://127.0.0.1:{port}");

    let (upload_tx, mut upload_rx) = mpsc::unbounded_channel::<CapturedUpload>();
    let (slow_started_tx, mut slow_started_rx) = mpsc::unbounded_channel::<()>();
    let slow_aborted = Arc::new(AtomicBool::new(false));
    let slow_release = Arc::new(Notify::new());
    let caps_header = Arc::new(Mutex::new(None::<String>));

    let upload_tx_srv = upload_tx.clone();
    let slow_started_srv = slow_started_tx.clone();
    let slow_aborted_srv = Arc::clone(&slow_aborted);
    let slow_release_srv = Arc::clone(&slow_release);
    let caps_srv = Arc::clone(&caps_header);
    let (ws_ready_tx, ws_ready_rx) = tokio::sync::oneshot::channel();
    let ws_ready_tx = Arc::new(Mutex::new(Some(ws_ready_tx)));

    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let upload_tx = upload_tx_srv.clone();
            let slow_started = slow_started_srv.clone();
            let slow_aborted = Arc::clone(&slow_aborted_srv);
            let slow_release = Arc::clone(&slow_release_srv);
            let caps = Arc::clone(&caps_srv);
            let ws_ready_tx = Arc::clone(&ws_ready_tx);
            tokio::spawn(async move {
                let mut peek = [0u8; 4];
                let Ok(n) = stream.peek(&mut peek).await else {
                    return;
                };
                if n >= 3 && &peek[..3] == b"GET" {
                    let caps_inner = Arc::clone(&caps);
                    let callback = move |req: &Request, resp: Response| {
                        let value = req
                            .headers()
                            .get(NODE_CAPS_HEADER)
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string);
                        *caps_inner.lock().unwrap() = value;
                        Ok(resp)
                    };
                    if let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, callback).await
                        && let Some(tx) = ws_ready_tx.lock().unwrap().take()
                    {
                        let _ = tx.send(ws);
                    }
                    return;
                }
                let Some((method, path, headers, mut body)) = read_http_head(&mut stream).await
                else {
                    return;
                };
                if path.starts_with("/upload/slow") {
                    let _ = slow_started.send(());
                    // Wait until cancelled or peer closes instead of replying quickly.
                    let content_len = headers
                        .get("content-length")
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(0);
                    let mut got = body.len();
                    let mut buf = [0u8; 8192];
                    let res = tokio::time::timeout(Duration::from_secs(3), async {
                        while got < content_len {
                            match stream.read(&mut buf).await {
                                Ok(0) => {
                                    slow_aborted.store(true, Ordering::SeqCst);
                                    break;
                                }
                                Ok(n) => {
                                    got += n;
                                    // Slow down so cancel reliably arrives mid-stream.
                                    tokio::time::sleep(Duration::from_millis(25)).await;
                                }
                                Err(_) => {
                                    slow_aborted.store(true, Ordering::SeqCst);
                                    break;
                                }
                            }
                        }
                    })
                    .await;
                    if res.is_err() || got < content_len {
                        slow_aborted.store(true, Ordering::SeqCst);
                    }
                    slow_release.notify_waiters();
                    let _ = stream
                        .write_all(b"HTTP/1.1 499 Cancelled\r\nContent-Length: 0\r\n\r\n")
                        .await;
                    return;
                }
                let content_len = headers
                    .get("content-length")
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(0);
                while body.len() < content_len {
                    let mut chunk = [0u8; 16384];
                    match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => body.extend_from_slice(&chunk[..n]),
                    }
                }
                let _ = upload_tx.send(CapturedUpload {
                    method,
                    path,
                    headers,
                    body,
                });
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                    .await;
            });
        }
    });

    // Spin up node.
    let identity = NodeIdentity::generate();
    let key_store = Arc::new(FileKeyStore::new(config_dir.join("node.key")));
    let audit_path = config_dir.join("audit.jsonl");
    let audit = Arc::new(AuditLog::new(&audit_path, Arc::new(ManualClock::new(1_700_000_000_000))));
    let engine = Arc::new(PermissionEngine::with_options(
        EngineOptions::new(&settings_path)
            .with_home_dir(Some(home_dir.clone()))
            .without_watcher(),
    ));
    let registry = Arc::new(FileRegistry::in_dir(&config_dir));
    let executor = Arc::new(
        LocalExecutor::from_engine(&engine).with_file_registry(Arc::clone(&registry)),
    );
    let notices = Arc::new(ActivityNotifier::new(
        Arc::new(ManualClock::new(1_700_000_000_000)),
        Arc::new(NoopNotifier),
    ));

    let mut cfg = NodeConfig::new("m_relay", "hub_1", Platform::Macos, ws_url);
    cfg.hub_url = Some(hub_url.clone());
    cfg.file_registry = Some(Arc::clone(&registry));
    cfg.settings_path = Some(settings_path.clone());
    cfg.home_dir = Some(home_dir.clone());
    cfg.idle_heartbeat = Duration::from_secs(60);

    let handle = spawn_node(
        cfg,
        identity,
        engine,
        executor,
        audit,
        key_store,
        notices,
    );

    let mut ws = tokio::time::timeout(Duration::from_secs(5), ws_ready_rx)
        .await
        .expect("ws accepted timeout")
        .expect("ws accepted");

    // Verify `file-relay` advertised in upgrade header.
    let caps = caps_header.lock().unwrap().clone().expect("caps header");
    assert!(
        caps.split(',').any(|c| c.trim() == NODE_CAP_FILE_RELAY),
        "expected {NODE_CAP_FILE_RELAY} in {caps}"
    );

    // Handshake.
    assert!(matches!(recv_ws(&mut ws).await, Frame::Hello { .. }));
    send_ws(
        &mut ws,
        &Frame::Challenge {
            nonce: "nonce_relay".to_string(),
        },
    )
    .await;
    assert!(matches!(recv_ws(&mut ws).await, Frame::Auth { .. }));
    let status = recv_ws(&mut ws).await;
    assert!(matches!(status, Frame::Status { .. }));
    send_ws(
        &mut ws,
        &Frame::HubFeatures {
            remote_update: false,
            agent_usage: None,
            open_calls: None,
            file_relay: Some(true),
        },
    )
    .await;

    // 1. Register files via share_file tool.
    send_ws(
        &mut ws,
        &call_frame(
            "m_relay",
            "c:share1",
            "share_file",
            json!({"path": file_path.to_string_lossy()}),
        ),
    )
    .await;
    let meta = parse_share_file_result(&recv_ws(&mut ws).await);
    assert_eq!(meta.name, "podcast episode.mp3");
    assert_eq!(meta.mime, "audio/mpeg");
    assert_eq!(meta.size, payload.len() as u64);

    send_ws(
        &mut ws,
        &call_frame(
            "m_relay",
            "c:share_tmp",
            "share_file",
            json!({"path": temp_file.to_string_lossy()}),
        ),
    )
    .await;
    let temp_meta = parse_share_file_result(&recv_ws(&mut ws).await);

    send_ws(
        &mut ws,
        &call_frame(
            "m_relay",
            "c:share_big",
            "share_file",
            json!({"path": big_file.to_string_lossy()}),
        ),
    )
    .await;
    let big_meta = parse_share_file_result(&recv_ws(&mut ws).await);

    // 2. Full file fetch (200 KiB streamed across multiple 64 KiB chunks).
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_full".to_string(),
            file_id: meta.file_id.clone(),
            upload_url: format!("{hub_url}/upload/req_full"),
            token: "secret_tok_full".to_string(),
            range: None,
        },
    )
    .await;
    let full = tokio::time::timeout(Duration::from_secs(5), upload_rx.recv())
        .await
        .expect("full upload timeout")
        .expect("full upload");
    assert_eq!(full.method, "POST");
    assert_eq!(full.path, "/upload/req_full");
    assert_eq!(full.headers.get("authorization").map(String::as_str), Some("Bearer secret_tok_full"));
    assert_eq!(full.headers.get("content-type").map(String::as_str), Some("audio/mpeg"));
    assert_eq!(full.headers.get("content-length").map(String::as_str), Some(payload.len().to_string().as_str()));
    assert_eq!(full.headers.get("x-file-size").map(String::as_str), Some(payload.len().to_string().as_str()));
    assert_eq!(full.headers.get("x-file-name").map(String::as_str), Some("podcast%20episode.mp3"));
    assert_eq!(full.headers.get("x-file-status").map(String::as_str), Some("200"));
    assert!(!full.headers.contains_key("x-content-range"));
    assert_eq!(full.body, payload);

    // 3. Closed Range fetch.
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_range".to_string(),
            file_id: meta.file_id.clone(),
            upload_url: format!("{hub_url}/upload/req_range"),
            token: "tok_r1".to_string(),
            range: Some(FileRange {
                start: 100,
                end: Some(5000),
            }),
        },
    )
    .await;
    let ranged = tokio::time::timeout(Duration::from_secs(5), upload_rx.recv())
        .await
        .expect("range upload timeout")
        .expect("range upload");
    assert_eq!(ranged.headers.get("x-file-status").map(String::as_str), Some("206"));
    assert_eq!(
        ranged.headers.get("x-content-range").map(String::as_str),
        Some(format!("bytes 100-5000/{}", payload.len()).as_str())
    );
    assert_eq!(ranged.headers.get("content-length").map(String::as_str), Some("4901"));
    assert_eq!(ranged.body, payload[100..=5000]);

    // 4. Open-ended Range fetch.
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_open".to_string(),
            file_id: meta.file_id.clone(),
            upload_url: format!("{hub_url}/upload/req_open"),
            token: "tok_r2".to_string(),
            range: Some(FileRange {
                start: 200_000,
                end: None,
            }),
        },
    )
    .await;
    let open = tokio::time::timeout(Duration::from_secs(5), upload_rx.recv())
        .await
        .expect("open upload timeout")
        .expect("open upload");
    let expected_end = payload.len() - 1;
    assert_eq!(open.headers.get("x-file-status").map(String::as_str), Some("206"));
    assert_eq!(
        open.headers.get("x-content-range").map(String::as_str),
        Some(format!("bytes 200000-{expected_end}/{}", payload.len()).as_str())
    );
    assert_eq!(open.body, payload[200_000..]);

    // 5. Out-of-bounds Range -> file_error(range_not_satisfiable).
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_oob".to_string(),
            file_id: meta.file_id.clone(),
            upload_url: format!("{hub_url}/upload/req_oob"),
            token: "tok_oob".to_string(),
            range: Some(FileRange {
                start: payload.len() as u64,
                end: None,
            }),
        },
    )
    .await;
    assert!(matches!(
        recv_ws(&mut ws).await,
        Frame::FileError { ref req_id, code: FileErrorCode::RangeNotSatisfiable, .. } if req_id == "req_oob"
    ));

    // 6. Wrong origin upload_url -> file_error(invalid_url), never connects.
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_ssrf".to_string(),
            file_id: meta.file_id.clone(),
            upload_url: "https://evil.example/exfil".to_string(),
            token: "tok_ssrf".to_string(),
            range: None,
        },
    )
    .await;
    assert!(matches!(
        recv_ws(&mut ws).await,
        Frame::FileError { ref req_id, code: FileErrorCode::InvalidUrl, .. } if req_id == "req_ssrf"
    ));

    // 7. Unknown file_id -> file_error(not_found).
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_missing".to_string(),
            file_id: "fl_doesnotexist".to_string(),
            upload_url: format!("{hub_url}/upload/req_missing"),
            token: "tok_m".to_string(),
            range: None,
        },
    )
    .await;
    assert!(matches!(
        recv_ws(&mut ws).await,
        Frame::FileError { ref req_id, code: FileErrorCode::NotFound, .. } if req_id == "req_missing"
    ));

    // 8. Deleted file -> file_error(not_found).
    fs::remove_file(&temp_file).unwrap();
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_deleted".to_string(),
            file_id: temp_meta.file_id.clone(),
            upload_url: format!("{hub_url}/upload/req_deleted"),
            token: "tok_del".to_string(),
            range: None,
        },
    )
    .await;
    assert!(matches!(
        recv_ws(&mut ws).await,
        Frame::FileError { ref req_id, code: FileErrorCode::NotFound, .. } if req_id == "req_deleted"
    ));

    // 9. Live deny-list update blocks subsequent file_fetch -> file_error(forbidden).
    write_settings(&settings_path, true, &[media_dir.clone()]);
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_denied".to_string(),
            file_id: meta.file_id.clone(),
            upload_url: format!("{hub_url}/upload/req_denied"),
            token: "tok_deny".to_string(),
            range: None,
        },
    )
    .await;
    assert!(matches!(
        recv_ws(&mut ws).await,
        Frame::FileError { ref req_id, code: FileErrorCode::Forbidden, .. } if req_id == "req_denied"
    ));
    write_settings(&settings_path, true, &[]);

    // 10. Revoked file -> file_error(revoked).
    assert!(registry.revoke(&meta.file_id).expect("revoke"));
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_revoked".to_string(),
            file_id: meta.file_id.clone(),
            upload_url: format!("{hub_url}/upload/req_revoked"),
            token: "tok_rev".to_string(),
            range: None,
        },
    )
    .await;
    assert!(matches!(
        recv_ws(&mut ws).await,
        Frame::FileError { ref req_id, code: FileErrorCode::Revoked, .. } if req_id == "req_revoked"
    ));

    // 11. Mid-stream file_cancel aborts upload promptly while WS stays responsive.
    send_ws(
        &mut ws,
        &Frame::FileFetch {
            req_id: "req_slow".to_string(),
            file_id: big_meta.file_id.clone(),
            upload_url: format!("{hub_url}/upload/slow"),
            token: "tok_slow".to_string(),
            range: None,
        },
    )
    .await;
    tokio::time::timeout(Duration::from_secs(5), slow_started_rx.recv())
        .await
        .expect("slow upload started timeout")
        .expect("slow upload started");
    send_ws(
        &mut ws,
        &Frame::FileCancel {
            req_id: "req_slow".to_string(),
        },
    )
    .await;
    // WS stays responsive while/after cancelling.
    send_ws(&mut ws, &Frame::Ping { ts: Some(42) }).await;
    assert!(matches!(recv_ws(&mut ws).await, Frame::Pong { ts: Some(42) }));

    tokio::time::timeout(Duration::from_secs(5), slow_release.notified())
        .await
        .expect("slow server should see abort promptly");
    assert!(
        slow_aborted.load(Ordering::SeqCst),
        "mid-stream cancel must abort outbound upload before completion"
    );

    // Ensure no stray unexpected uploads were sent for error cases.
    assert!(upload_rx.try_recv().is_err(), "no unexpected uploads");

    handle.shutdown().await;
    server_task.abort();

    // Verify audit.jsonl records safe file_relay metadata and NEVER leaks token or full path.
    let audit_text = fs::read_to_string(&audit_path).expect("read audit.jsonl");
    assert!(audit_text.contains("\"tool\":\"file_relay\""));
    assert!(audit_text.contains(&meta.file_id));
    assert!(!audit_text.contains("secret_tok_full"));
    for line in audit_text.lines() {
        let rec: Value = serde_json::from_str(line).expect("audit json");
        if rec.get("tool") == Some(&Value::String("file_relay".to_string())) {
            let summary = rec["argument_summary"].as_str().unwrap_or("");
            assert!(
                !summary.contains(&file_path.to_string_lossy().to_string()),
                "file_relay audit summary must never leak local path: {summary}"
            );
        }
    }
}
