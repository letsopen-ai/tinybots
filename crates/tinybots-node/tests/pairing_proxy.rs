//! Pairing must still reach the Hub through `HTTP_PROXY`.
//!
//! This test mutates process-wide environment variables, so it lives in its own
//! integration-test binary. Unit tests inside the library run in parallel on
//! worker threads, and a test that temporarily sets `HTTP_PROXY` there races
//! every other test that builds a `reqwest::Client`: requests meant for a
//! loopback fake Hub could be sent to this test's proxy instead. Windows made
//! that worse because environment names are case-insensitive there, so
//! restoring `HTTP_PROXY`/`http_proxy` from a saved copy could resurrect the dead
//! proxy URL for later tests. A separate test binary gives the env-mutating
//! test a process of its own.

use std::ffi::OsString;
use std::sync::Arc;
use std::time::Duration;

use tinybots_node::clock::ManualClock;
use tinybots_node::identity::MemoryKeyStore;
use tinybots_node::pairing::PairingManager;
use tinybots_protocol::Platform;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

/// Accepts one HTTP request, hands its JSON body to the test, and replies with
/// `body` and `status`.
async fn spawn_fake_hub(
    status: u16,
    body: String,
) -> (
    String,
    oneshot::Receiver<serde_json::Value>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let port = listener.local_addr().expect("addr").port();
    let (tx, rx) = oneshot::channel();
    let task = tokio::spawn(async move {
        let (mut tcp, _) = listener.accept().await.expect("accept");
        let mut buf = Vec::new();
        let mut tmp = [0u8; 1024];
        let mut header_end = None;
        let mut content_length = 0usize;
        while header_end.is_none() {
            let n = tcp.read(&mut tmp).await.expect("read");
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = Some(pos + 4);
                let headers = String::from_utf8_lossy(&buf[..pos]).to_lowercase();
                for line in headers.lines() {
                    if let Some((k, v)) = line.split_once(':')
                        && k.trim() == "content-length"
                    {
                        content_length = v.trim().parse().unwrap_or(0);
                    }
                }
            }
        }
        let header_end = header_end.unwrap_or(buf.len());
        while buf.len() < header_end + content_length {
            let n = tcp.read(&mut tmp).await.expect("read body");
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        let body_bytes = &buf[header_end..buf.len().min(header_end + content_length)];
        let parsed: serde_json::Value = serde_json::from_slice(body_bytes).unwrap_or_default();
        let _ = tx.send(parsed);
        let reason = if status == 200 { "OK" } else { "Conflict" };
        let response = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = tcp.write_all(response.as_bytes()).await;
        let _ = tcp.shutdown().await;
    });
    (format!("http://127.0.0.1:{port}"), rx, task)
}

/// Windows resolves environment names without regard to case, so
/// `HTTP_PROXY` and `http_proxy` are one variable there.
fn env_key(key: &str) -> String {
    if cfg!(windows) {
        key.to_ascii_uppercase()
    } else {
        key.to_string()
    }
}

/// Sets environment variables for the test and puts every original value back.
struct EnvGuard {
    saved: Vec<(String, Option<OsString>)>,
}

impl EnvGuard {
    fn set(values: &[(&str, Option<&str>)]) -> Self {
        let mut saved: Vec<(String, Option<OsString>)> = Vec::with_capacity(values.len());
        for (key, value) in values {
            let canonical = env_key(key);
            // Save each underlying variable once, before its first change.
            if !saved.iter().any(|(existing, _)| *existing == canonical) {
                saved.push((canonical.clone(), std::env::var_os(&canonical)));
            }
            // SAFETY: this test binary contains only this test, so no other
            // thread reads or writes the environment while the guard is alive.
            unsafe {
                match value {
                    Some(value) => std::env::set_var(&canonical, value),
                    None => std::env::remove_var(&canonical),
                }
            }
        }
        Self { saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (key, value) in self.saved.drain(..) {
            // SAFETY: restoring the values saved by `set` in this same test.
            unsafe {
                match value {
                    Some(value) => std::env::set_var(&key, value),
                    None => std::env::remove_var(&key),
                }
            }
        }
    }
}

#[tokio::test]
async fn pairing_still_uses_the_http_proxy() {
    let (proxy_url, req_rx, server) = spawn_fake_hub(
        200,
        serde_json::json!({
            "machine_id": "m_proxy",
            "hub_id": "hub_main"
        })
        .to_string(),
    )
    .await;
    let _env = EnvGuard::set(&[
        ("HTTP_PROXY", Some(&proxy_url)),
        ("http_proxy", Some(&proxy_url)),
        ("HTTPS_PROXY", None),
        ("https_proxy", None),
        ("ALL_PROXY", None),
        ("all_proxy", None),
        ("NO_PROXY", Some("127.0.0.1,localhost")),
        ("no_proxy", Some("127.0.0.1,localhost")),
    ]);

    let dir = tempfile::tempdir().expect("tempdir");
    let key_store = Arc::new(MemoryKeyStore::new());
    let clock = Arc::new(ManualClock::new(1_800_000_000_000));
    let manager = PairingManager::new(
        "http://hub.example.test:1234",
        key_store.clone(),
        dir.path().join("credentials.json"),
        clock,
    );
    let creds = manager
        .pair_with_code("PR0XY1234567", Platform::Macos, "mbp.local")
        .await
        .expect("pair through proxy");
    assert_eq!(creds.machine_id, "m_proxy");
    let request = tokio::time::timeout(Duration::from_secs(2), req_rx)
        .await
        .expect("proxy request timeout")
        .expect("proxy request");
    assert_eq!(request["code"], "PR0XY1234567");
    server.await.expect("proxy server");
}
