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
            // Keep the saved token away from the user's own.
            .env("XDG_CACHE_HOME", std::env::temp_dir().join("mds-e2e-cache"))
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

    async fn change(&mut self, uri: &str, text: &str, version: i32) {
        self.send(json!({"method": "textDocument/didChange", "params": {
            "textDocument": {"uri": uri, "version": version},
            "contentChanges": [{"text": text}]
        }}))
        .await;
    }
}

/// A raw HTTP GET, so the `Host` header can be forged.
async fn get(port: u16, path: &str, host: &str) -> String {
    let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    exchange(port, request.as_bytes()).await
}

async fn post(port: u16, path: &str, origin: &str, body: &[u8]) -> String {
    let mut request = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .into_bytes();
    request.extend_from_slice(body);
    exchange(port, &request).await
}

async fn exchange(port: u16, request: &[u8]) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(request).await.unwrap();
    let mut response = Vec::new();
    stream.read_to_end(&mut response).await.unwrap();
    String::from_utf8_lossy(&response).into_owned()
}

#[tokio::test]
async fn browser_and_zed_stay_in_sync() {
    // A real directory, for the image routes.
    let dir = std::env::temp_dir().join(format!("mds-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let uri = tower_lsp::lsp_types::Url::from_file_path(dir.join("e2e.md")).unwrap();
    let uri = uri.as_str();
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
            "uri": uri, "languageId": "markdown", "version": 0, "text": "# Hi 😀\n"
        }}}),
    )
    .await;
    zed.send(
        json!({"id": 2, "method": "workspace/executeCommand", "params": {
            "command": "markdownStudio.openEditor", "arguments": [uri]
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
    let doc_path = path.split('?').next().unwrap().to_owned();
    let doc = doc_path.rsplit('/').next().unwrap().to_owned();
    let wrong = format!("{doc_path}?token=wrong");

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
    let listed = get(port, &format!("/s/{token}/docs"), &host).await;
    assert!(
        listed.contains(&format!(r#"{{"id":"{doc}","name":"e2e.md""#)),
        "{listed}"
    );
    let ping = get(port, &format!("/s/{token}/ping"), &host).await;
    assert!(ping.starts_with("HTTP/1.1 204"), "{ping}");
    let missing = format!("{prefix}missing.js");
    assert!(get(port, &missing, &host).await.starts_with("HTTP/1.1 404"));
    for (path, host) in [
        (doc_path.as_str(), host.as_str()),
        (wrong.as_str(), host.as_str()),
        (forged.as_str(), host.as_str()),
        (script, "evil.example"),
        (path, "evil.example"),
    ] {
        let response = get(port, path, host).await;
        assert!(response.starts_with("HTTP/1.1 403"), "{path} {host}");
    }

    // WebSocket access control.
    let ws_url = format!("ws://{host}/ws?doc={doc}&token={token}");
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
    zed.change(uri, "# Hi 😀!\n", 1).await;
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
    zed.change(uri, "# Hi 😀?\n", 2).await;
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

    // Editing tools.
    zed.change(uri, "[x](#nope)\n\n|a|\n|-|\n", 3).await;
    let found = zed
        .expect(|m| m["method"] == "textDocument/publishDiagnostics" && m["params"]["version"] == 3)
        .await;
    assert_eq!(
        found["params"]["diagnostics"][0]["message"],
        "No heading matches #nope"
    );
    zed.send(
        json!({"id": 4, "method": "textDocument/codeAction", "params": {
            "textDocument": {"uri": uri}, "context": {"diagnostics": []},
            "range": {"start": {"line": 2, "character": 0}, "end": {"line": 2, "character": 0}}
        }}),
    )
    .await;
    let actions = zed.expect(|m| m["id"] == 4).await;
    assert_eq!(
        actions["result"][1]["title"],
        "Markdown Studio: Format table"
    );
    zed.send(
        json!({"id": 5, "method": "textDocument/completion", "params": {
            "textDocument": {"uri": uri}, "position": {"line": 0, "character": 4}
        }}),
    )
    .await;
    let completions = zed.expect(|m| m["id"] == 5).await;
    assert!(completions["result"].is_array(), "{completions}");
    assert_eq!(browser_receives!()["version"], 3);
    zed.change(uri, "# Hi 😀?\n", 4).await;
    assert_eq!(browser_receives!()["version"], 4);

    // Cursor follow, both ways.
    zed.send(
        json!({"id": 3, "method": "textDocument/documentHighlight", "params": {
            "textDocument": {"uri": uri}, "position": {"line": 0, "character": 2}
        }}),
    )
    .await;
    assert_eq!(browser_receives!(), json!({"type": "cursor", "offset": 2}));
    let reveal = json!({"type": "reveal", "offset": 2});
    ws.send(Message::text(reveal.to_string())).await.unwrap();
    let shown = zed.expect(|m| m["method"] == "window/showDocument").await;
    assert_eq!(
        shown["params"]["selection"]["start"],
        json!({"line": 0, "character": 2})
    );
    zed.send(json!({"id": shown["id"], "result": {"success": true}}))
        .await;

    // Uploads need our origin and image data; the image can then be shown.
    let png = b"\x89PNG\r\n\x1a\n";
    let upload = format!(
        "/s/{token}/upload?doc={doc}&name=e2e-{}.png",
        std::process::id()
    );
    let refused = post(port, &upload, "http://evil.example", png).await;
    assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
    let origin = format!("http://{host}");
    let refused = post(port, &upload, &origin, b"<svg/>").await;
    assert!(refused.starts_with("HTTP/1.1 415"), "{refused}");
    let saved = post(port, &upload, &origin, png).await;
    assert!(saved.starts_with("HTTP/1.1 200"), "{saved}");
    let body: Value = serde_json::from_str(saved.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    let path = body["path"].as_str().unwrap();
    assert!(dir.join(path).is_file());
    let shown = get(
        port,
        &format!("/s/{token}/file?doc={doc}&path={path}"),
        &host,
    )
    .await;
    assert!(shown.contains("content-type: image/png"), "{shown}");
    assert!(shown.contains("sandbox"));
    let outside = format!("/s/{token}/file?doc={doc}&path=../../etc/hostname");
    assert!(get(port, &outside, &host).await.starts_with("HTTP/1.1 404"));
    std::fs::remove_dir_all(&dir).ok();

    zed.send(json!({"method": "textDocument/didClose",
        "params": {"textDocument": {"uri": uri}}}))
        .await;
    assert_eq!(browser_receives!(), json!({"type": "closed"}));
}
