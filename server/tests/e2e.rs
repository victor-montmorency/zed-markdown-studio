//! Drives the real binary: a fake Zed over stdio and a fake browser over HTTP
//! and WebSocket.

use std::process::Stdio;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

const URI: &str = "file:///tmp/e2e.md";
const WAIT: Duration = Duration::from_secs(10);

struct Zed {
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl Zed {
    fn spawn() -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_markdown-studio-lsp"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        Self {
            stdin: child.stdin.take().unwrap(),
            stdout: BufReader::new(child.stdout.take().unwrap()),
            _child: child,
        }
    }

    async fn send(&mut self, mut message: Value) {
        message["jsonrpc"] = "2.0".into();
        let body = message.to_string();
        let frame = format!("Content-Length: {}\r\n\r\n{body}", body.len());
        self.stdin.write_all(frame.as_bytes()).await.unwrap();
    }

    async fn read(&mut self) -> Value {
        let mut length = 0;
        loop {
            let mut line = String::new();
            self.stdout.read_line(&mut line).await.unwrap();
            if let Some(n) = line.strip_prefix("Content-Length: ") {
                length = n.trim().parse().unwrap();
            }
            if line == "\r\n" {
                break;
            }
        }
        let mut body = vec![0; length];
        self.stdout.read_exact(&mut body).await.unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    /// Skips messages until one matches.
    async fn expect(&mut self, matches: impl Fn(&Value) -> bool) -> Value {
        timeout(WAIT, async {
            loop {
                let message = self.read().await;
                if matches(&message) {
                    return message;
                }
            }
        })
        .await
        .expect("no matching LSP message")
    }

    async fn change(&mut self, text: &str, version: i32) {
        self.send(json!({"method": "textDocument/didChange", "params": {
            "textDocument": {"uri": URI, "version": version},
            "contentChanges": [{"text": text}]
        }}))
        .await;
    }
}

/// A raw HTTP GET, so the `Host` header can be forged.
async fn get(port: u16, path: &str, host: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    response
}

#[tokio::test]
async fn browser_and_zed_stay_in_sync() {
    let mut zed = Zed::spawn();
    zed.send(json!({"id": 1, "method": "initialize", "params": {
        "capabilities": {},
        "initializationOptions": {"preview": {"port": 0, "open_browser": false}}
    }}))
    .await;
    zed.expect(|m| m["id"] == 1).await;
    zed.send(json!({"method": "initialized", "params": {}}))
        .await;
    zed.send(
        json!({"method": "textDocument/didOpen", "params": {"textDocument": {
            "uri": URI, "languageId": "markdown", "version": 0, "text": "# Hi 😀\n"
        }}}),
    )
    .await;
    zed.send(
        json!({"id": 2, "method": "workspace/executeCommand", "params": {
            "command": "markdownStudio.openEditor", "arguments": [URI]
        }}),
    )
    .await;
    let log = zed
        .expect(|m| {
            m["params"]["message"]
                .as_str()
                .is_some_and(|s| s.starts_with("Editor: "))
        })
        .await;
    let url = log["params"]["message"].as_str().unwrap()["Editor: ".len()..].to_owned();
    let rest = url.strip_prefix("http://127.0.0.1:").unwrap();
    let (port, path) = rest.split_at(rest.find('/').unwrap());
    let port: u16 = port.parse().unwrap();
    let token = path.split("token=").nth(1).unwrap();
    let host = format!("127.0.0.1:{port}");

    // HTTP access control.
    let page = get(port, path, &host).await;
    assert!(page.starts_with("HTTP/1.1 200"), "{page}");
    assert!(page.to_lowercase().contains("content-security-policy"));
    let prefix = format!("/s/{token}/assets/");
    let start = page.find(&format!("src=\"{prefix}")).expect("script tag") + 5;
    let script = &page[start..start + page[start..].find('"').unwrap()];
    let response = get(port, script, &host).await;
    assert!(response.starts_with("HTTP/1.1 200"), "{script}");
    assert!(response.contains("content-type: text/javascript"));
    let forged = script.replace(token, "wrong");
    let missing = format!("{prefix}missing.js");
    assert!(get(port, &missing, &host).await.starts_with("HTTP/1.1 404"));
    for (path, host) in [
        ("/doc/1", host.as_str()),
        ("/doc/1?token=wrong", host.as_str()),
        (forged.as_str(), host.as_str()),
        (script, "evil.example"),
        (path, "evil.example"),
    ] {
        let response = get(port, path, host).await;
        assert!(response.starts_with("HTTP/1.1 403"), "{path} {host}");
    }

    // WebSocket access control.
    let ws_url = format!("ws://{host}/ws?doc=1&token={token}");
    for origin in [Some("http://evil.example"), None] {
        let mut request = ws_url.clone().into_client_request().unwrap();
        if let Some(origin) = origin {
            request
                .headers_mut()
                .insert("Origin", origin.parse().unwrap());
        }
        assert!(tokio_tungstenite::connect_async(request).await.is_err());
    }
    let mut request = ws_url.into_client_request().unwrap();
    let origin = format!("http://{host}").parse().unwrap();
    request.headers_mut().insert("Origin", origin);
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    macro_rules! browser_receives {
        () => {{
            let message = timeout(WAIT, ws.next()).await.unwrap().unwrap().unwrap();
            serde_json::from_str::<Value>(message.to_text().unwrap()).unwrap()
        }};
    }
    assert_eq!(
        browser_receives!(),
        json!({"type": "doc", "text": "# Hi 😀\n", "version": 0})
    );

    // Zed -> browser.
    zed.change("# Hi 😀!\n", 1).await;
    assert_eq!(browser_receives!()["text"], "# Hi 😀!\n");

    // Browser -> Zed.
    let edit = json!({"type": "edit", "op_id": 1, "base_version": 1,
        "edits": [{"start": 7, "end": 8, "text": "?"}]});
    ws.send(Message::text(edit.to_string())).await.unwrap();
    let apply = zed.expect(|m| m["method"] == "workspace/applyEdit").await;
    let change = &apply["params"]["edit"]["documentChanges"][0];
    assert_eq!(change["textDocument"]["version"], 1);
    assert_eq!(
        change["edits"],
        json!([{"range": {"start": {"line": 0, "character": 7},
                          "end": {"line": 0, "character": 8}}, "newText": "?"}])
    );
    zed.change("# Hi 😀?\n", 2).await;
    zed.send(json!({"id": apply["id"], "result": {"applied": true}}))
        .await;
    assert_eq!(
        browser_receives!(),
        json!({"type": "ack", "op_id": 1, "version": 2})
    );

    // A refused edit is reported with the current text.
    let edit = json!({"type": "edit", "op_id": 2, "base_version": 2,
        "edits": [{"start": 0, "end": 0, "text": "x"}]});
    ws.send(Message::text(edit.to_string())).await.unwrap();
    let apply = zed.expect(|m| m["method"] == "workspace/applyEdit").await;
    zed.send(json!({"id": apply["id"], "result": {"applied": false}}))
        .await;
    let reply = browser_receives!();
    assert_eq!(reply["type"], "resync");
    assert_eq!(reply["applied"], false);

    zed.send(json!({"method": "textDocument/didClose",
        "params": {"textDocument": {"uri": URI}}}))
        .await;
    assert_eq!(browser_receives!(), json!({"type": "closed"}));
}
