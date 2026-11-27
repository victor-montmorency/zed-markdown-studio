//! The local web server behind the browser editor.
//!
//! The browser can change the user's buffer, so every route needs the random
//! session token, the `Host` header must name this loopback server (blocks DNS
//! rebinding) and WebSockets must come from our own pages (`Origin`).

mod images;

use std::collections::HashSet;
use std::io;
use std::net::Ipv4Addr;
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket};
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State, WebSocketUpgrade};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rust_embed::RustEmbed;
use serde::Deserialize;
use tokio::net::TcpListener;
use tokio::sync::mpsc::unbounded_channel;
use tower_lsp::lsp_types::{MessageType, Url};
use tower_lsp::Client;

use crate::config::Config;
use crate::paths::{locate, percent_decode};
use crate::sync::{Action, ClientMessage, DocId, Hub};
use crate::zed;

/// The built editor (`make web`), embedded so it works offline.
#[derive(RustEmbed)]
#[folder = "../web/dist"]
struct Editor;

#[derive(Clone)]
struct App {
    hub: Arc<Mutex<Hub>>,
    config: Arc<Mutex<Config>>,
    /// The workspace folders open in Zed.
    roots: Arc<[PathBuf]>,
    client: Client,
    token: Arc<str>,
    port: u16,
}

pub struct WebServer {
    port: u16,
    token: Arc<str>,
}

impl WebServer {
    pub async fn start(
        hub: Arc<Mutex<Hub>>,
        config: Arc<Mutex<Config>>,
        roots: Arc<[PathBuf]>,
        client: Client,
    ) -> io::Result<Self> {
        let port = config.lock().unwrap().preview.port;
        let listener = bind(port).await?;
        let port = listener.local_addr()?.port();
        let token: Arc<str> = saved_token()?.into();
        let app = App {
            hub,
            config,
            roots,
            client,
            token: token.clone(),
            port,
        };
        let router = Router::new()
            .route("/", get(index))
            .route("/doc/{id}", get(page))
            .route("/s/{token}/{*path}", get(asset))
            .route("/s/{token}/file", get(file))
            .route("/s/{token}/docs", get(documents))
            .route(
                "/s/{token}/open",
                post(open_document).layer(DefaultBodyLimit::max(4 * 1024)),
            )
            // Lets the page check its token before opening a WebSocket.
            .route("/s/{token}/ping", get(|| async { StatusCode::NO_CONTENT }))
            .route(
                "/s/{token}/log",
                post(browser_log).layer(DefaultBodyLimit::max(8 * 1024)),
            )
            .route(
                "/s/{token}/upload",
                post(upload).layer(DefaultBodyLimit::max(images::MAX_UPLOAD)),
            )
            .route("/ws", get(websocket))
            .layer(middleware::from_fn_with_state(app.clone(), guard))
            .with_state(app);
        tokio::spawn(async move { axum::serve(listener, router).await });
        Ok(Self { port, token })
    }

    pub fn url(&self, doc: DocId) -> String {
        format!(
            "http://127.0.0.1:{}/doc/{doc}?token={}",
            self.port, self.token
        )
    }
}

/// Binds to loopback only, trying `port` and the ten ports after it.
async fn bind(port: u16) -> io::Result<TcpListener> {
    let last = if port == 0 {
        0
    } else {
        port.saturating_add(10)
    };
    let mut candidate = port;
    loop {
        match TcpListener::bind((Ipv4Addr::LOCALHOST, candidate)).await {
            Ok(listener) => return Ok(listener),
            Err(e) if candidate >= last => return Err(e),
            Err(_) => candidate += 1,
        }
    }
}

/// The directory for files that may be lost: `$XDG_CACHE_HOME` if set, else
/// the platform's cache directory.
fn cache_dir() -> Option<PathBuf> {
    let var = |name| {
        std::env::var_os(name)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    let base = var("XDG_CACHE_HOME").or_else(|| {
        if cfg!(windows) {
            var("LOCALAPPDATA")
        } else if cfg!(target_os = "macos") {
            var("HOME").map(|h| h.join("Library/Caches"))
        } else {
            var("HOME").map(|h| h.join(".cache"))
        }
    })?;
    Some(base.join("markdown-studio"))
}

/// A token kept across restarts, so that open editor tabs can reconnect. It is
/// stored where only the user can read it; a new one is made if it cannot be.
fn saved_token() -> io::Result<String> {
    let Some(dir) = cache_dir() else {
        return random_token();
    };
    let path = dir.join("token");
    if let Ok(saved) = std::fs::read_to_string(&path) {
        let saved = saved.trim();
        if saved.len() == 64 && saved.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(saved.to_owned());
        }
    }
    let token = random_token()?;
    let written = std::fs::create_dir_all(&dir).and_then(|()| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        io::Write::write_all(&mut options.open(&path)?, token.as_bytes())
    });
    // If it could not be saved it still works, only not across restarts.
    let _ = written;
    Ok(token)
}

fn random_token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

#[derive(Deserialize)]
struct Auth {
    #[serde(default)]
    token: String,
}

/// The token of a request: `/s/<token>/…` for assets, so that the relative
/// URLs inside them stay authorized, and `?token=` elsewhere.
fn token_of<'a>(path: &'a str, query: &'a Auth) -> &'a str {
    match path.strip_prefix("/s/") {
        Some(rest) => rest.split('/').next().unwrap_or_default(),
        None => &query.token,
    }
}

/// Compares in time independent of where the strings differ.
fn same_token(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

fn is_local_host(host: &str, port: u16) -> bool {
    host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}")
}

fn header_str(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

async fn guard(
    State(app): State<App>,
    Query(auth): Query<Auth>,
    request: Request,
    next: Next,
) -> Response {
    let host = header_str(request.headers(), header::HOST).unwrap_or_default();
    let token = token_of(request.uri().path(), &auth);
    if !is_local_host(host, app.port) || !same_token(token, &app.token) {
        let message = "This editor link has expired. Open the editor again from Zed \
                       (code actions: Markdown Studio: Open editor in browser).";
        return (StatusCode::FORBIDDEN, message).into_response();
    }
    let csp = format!(
        // The editor styles elements from script. Images may be remote, as in
        // other Markdown previews.
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' ws://{host}; \
         base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    );
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    if let Ok(csp) = HeaderValue::from_str(&csp) {
        // A route may have set a stricter policy of its own.
        headers
            .entry(header::CONTENT_SECURITY_POLICY)
            .or_insert(csp);
    }
    for (name, value) in [
        (header::REFERRER_POLICY, "no-referrer"),
        (header::CACHE_CONTROL, "no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ] {
        headers.insert(name, HeaderValue::from_static(value));
    }
    response
}

async fn index(State(app): State<App>) -> Response {
    let active = app.hub.lock().unwrap().active();
    match active {
        Some(id) => Redirect::temporary(&format!("/doc/{id}?token={}", app.token)).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            "No Markdown document is open in Zed.",
        )
            .into_response(),
    }
}

async fn page(State(app): State<App>, Path(id): Path<DocId>) -> Response {
    if app.hub.lock().unwrap().uri(id).is_none() {
        return (StatusCode::NOT_FOUND, "This document is not open in Zed.").into_response();
    }
    let Some(file) = Editor::get("index.html") else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    // The token is hex, so it needs no escaping.
    let html = String::from_utf8_lossy(&file.data).replace("\"./", &format!("\"/s/{}/", app.token));
    Html(html).into_response()
}

async fn asset(Path((_, path)): Path<(String, String)>) -> Response {
    match Editor::get(&path) {
        Some(file) => {
            let mime = file.metadata.mimetype().to_owned();
            ([(header::CONTENT_TYPE, mime)], file.data).into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Whether a request comes from our own page.
fn own_origin(headers: &HeaderMap, port: u16) -> bool {
    header_str(headers, header::ORIGIN)
        .and_then(|o| o.strip_prefix("http://"))
        .is_some_and(|host| is_local_host(host, port))
}

/// The file behind an open document.
fn document_path(app: &App, doc: DocId) -> Option<PathBuf> {
    app.hub.lock().unwrap().uri(doc)?.to_file_path().ok()
}

/// Maximum workspace Markdown files returned for the switcher.
const MAX_WORKSPACE_FILES: usize = 500;
const MAX_WALK_DEPTH: usize = 12;

fn is_markdown(path: &FsPath) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| {
        matches!(
            e.to_ascii_lowercase().as_str(),
            "md" | "markdown" | "mdown" | "mkd" | "mdx"
        )
    })
}

fn skip_dir(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "node_modules" | "target" | "dist" | "build" | "vendor" | "venv" | "__pycache__"
        )
}

fn collect_markdown_files(
    root: &FsPath,
    canonical_root: &FsPath,
    dir: &FsPath,
    depth: usize,
    open_paths: &HashSet<PathBuf>,
    seen: &mut HashSet<PathBuf>,
    out: &mut Vec<serde_json::Value>,
) {
    if depth > MAX_WALK_DEPTH || out.len() >= MAX_WORKSPACE_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .collect();
    children.sort();
    for path in children {
        if out.len() >= MAX_WORKSPACE_FILES {
            return;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !skip_dir(name) {
                collect_markdown_files(
                    root,
                    canonical_root,
                    &path,
                    depth + 1,
                    open_paths,
                    seen,
                    out,
                );
            }
        } else if meta.is_file() && is_markdown(&path) {
            let Ok(canonical) = path.canonicalize() else {
                continue;
            };
            if !canonical.starts_with(canonical_root)
                || open_paths.contains(&canonical)
                || !seen.insert(canonical)
            {
                continue;
            }
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let name = path
                .file_name()
                .map_or_else(|| rel.clone(), |n| n.to_string_lossy().into_owned());
            out.push(serde_json::json!({ "name": name, "path": rel }));
        }
    }
}

fn workspace_markdown_files(
    roots: &[PathBuf],
    open_paths: &HashSet<PathBuf>,
) -> Vec<serde_json::Value> {
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for root in roots {
        if let Ok(canonical_root) = root.canonicalize() {
            collect_markdown_files(
                root,
                &canonical_root,
                root,
                0,
                open_paths,
                &mut seen,
                &mut found,
            );
        }
    }
    found.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    found
}

/// Resolves a Markdown link or workspace path safely within workspace roots or
/// the current document's directory.
fn resolve_markdown(
    document: Option<&FsPath>,
    roots: &[PathBuf],
    raw: &str,
    from_root: bool,
) -> Option<PathBuf> {
    let decoded = percent_decode(raw);
    let candidate = if from_root {
        let rel = decoded.strip_prefix('/').unwrap_or(&decoded);
        roots
            .iter()
            .map(|r| r.join(rel))
            .find(|p| p.is_file())
            .or_else(|| document.and_then(|d| locate(d, roots, &decoded)))?
    } else {
        locate(document?, roots, &decoded)?
    };
    let target = candidate.canonicalize().ok()?;
    let allowed = roots
        .iter()
        .map(PathBuf::as_path)
        .chain(document.and_then(FsPath::parent))
        .filter_map(|dir| dir.canonicalize().ok())
        .any(|dir| target.starts_with(dir));
    (allowed && target.is_file() && is_markdown(&target)).then_some(target)
}

/// The documents open in Zed, plus other Markdown files in the workspace.
async fn documents(State(app): State<App>) -> Response {
    let open = app.hub.lock().unwrap().documents();
    let mut open_paths = HashSet::new();
    let mut listed: Vec<serde_json::Value> = open
        .into_iter()
        .map(|(id, uri)| {
            let path = uri.to_file_path().ok();
            if let Some(canonical) = path.as_ref().and_then(|p| p.canonicalize().ok()) {
                open_paths.insert(canonical);
            }
            // Shown relative to its workspace folder, when it is in one.
            let shown = path.as_ref().map_or_else(
                || uri.to_string(),
                |path| {
                    app.roots
                        .iter()
                        .find_map(|root| path.strip_prefix(root).ok())
                        .unwrap_or(path)
                        .to_string_lossy()
                        .into_owned()
                },
            );
            let name = path
                .as_ref()
                .and_then(|p| p.file_name())
                .map_or_else(|| shown.clone(), |n| n.to_string_lossy().into_owned());
            serde_json::json!({ "id": id.to_string(), "name": name, "path": shown })
        })
        .collect();
    listed.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    let roots = app.roots.clone();
    let workspace =
        tokio::task::spawn_blocking(move || workspace_markdown_files(&roots, &open_paths))
            .await
            .unwrap_or_default();
    Json(serde_json::json!({ "documents": listed, "workspace": workspace })).into_response()
}

#[derive(Deserialize)]
struct OpenRequest {
    doc: DocId,
    path: String,
    #[serde(default)]
    from_root: bool,
}

/// Opens a workspace or linked Markdown file in Zed and returns its document id.
async fn open_document(
    State(app): State<App>,
    headers: HeaderMap,
    Json(body): Json<OpenRequest>,
) -> Response {
    if !own_origin(&headers, app.port) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let document = document_path(&app, body.doc);
    let Some(target) =
        resolve_markdown(document.as_deref(), &app.roots, &body.path, body.from_root)
    else {
        return (
            StatusCode::NOT_FOUND,
            "Markdown file not found in workspace.",
        )
            .into_response();
    };
    let Ok(uri) = Url::from_file_path(&target) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if let Some(id) = app.hub.lock().unwrap().id_of(&uri) {
        return Json(serde_json::json!({ "id": id.to_string() })).into_response();
    }
    if !zed::open_file(app.client.clone(), uri.clone()).await {
        return (StatusCode::BAD_GATEWAY, "Zed could not open the file.").into_response();
    }
    for _ in 0..100 {
        if let Some(id) = app.hub.lock().unwrap().id_of(&uri) {
            return Json(serde_json::json!({ "id": id.to_string() })).into_response();
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    (
        StatusCode::GATEWAY_TIMEOUT,
        "Timed out waiting for Zed to open the file.",
    )
        .into_response()
}

#[derive(Deserialize)]
struct FileQuery {
    doc: DocId,
    path: String,
}

/// An image the document refers to.
async fn file(State(app): State<App>, Query(query): Query<FileQuery>) -> Response {
    let found = document_path(&app, query.doc)
        .and_then(|document| images::resolve(&document, &app.roots, &query.path));
    let Some(path) = found else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match (images::content_type(&path), tokio::fs::read(&path).await) {
        (Some(mime), Ok(data)) => (
            [
                (header::CONTENT_TYPE, mime),
                // An SVG opened on its own must not run anything.
                (
                    header::CONTENT_SECURITY_POLICY,
                    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                ),
            ],
            data,
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// An error from the editor page, for Zed's log and a file next to the token.
async fn browser_log(State(app): State<App>, headers: HeaderMap, body: String) -> Response {
    if !own_origin(&headers, app.port) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let message = format!("Browser error: {body}");
    if let Some(dir) = cache_dir() {
        let line = format!("{message}\n\n");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("browser.log"));
        if let Ok(mut file) = file {
            io::Write::write_all(&mut file, line.as_bytes()).ok();
        }
    }
    app.client.log_message(MessageType::ERROR, message).await;
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize)]
struct UploadQuery {
    doc: DocId,
    #[serde(default)]
    name: String,
}

/// Saves a pasted or dropped image next to the document.
async fn upload(
    State(app): State<App>,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    data: Bytes,
) -> Response {
    if !own_origin(&headers, app.port) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(document) = document_path(&app, query.doc) else {
        return (
            StatusCode::NOT_FOUND,
            "The document is not a file open in Zed.",
        )
            .into_response();
    };
    let image_dir = app.config.lock().unwrap().preview.image_dir.clone();
    let saved = tokio::task::spawn_blocking(move || {
        images::save(&document, &image_dir, &query.name, &data)
    })
    .await;
    match saved {
        Ok(Ok(path)) => Json(serde_json::json!({ "path": path })).into_response(),
        Ok(Err(images::SaveError::NotAnImage)) => (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Only PNG, JPEG, GIF, WebP, AVIF and BMP images can be saved.",
        )
            .into_response(),
        Ok(Err(images::SaveError::BadDirectory)) => (
            StatusCode::BAD_REQUEST,
            "The preview.image_dir setting must be a path inside the document's directory.",
        )
            .into_response(),
        Ok(Err(images::SaveError::Io(e))) => {
            (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
struct Subscribe {
    doc: DocId,
}

async fn websocket(
    State(app): State<App>,
    Query(subscribe): Query<Subscribe>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !own_origin(&headers, app.port) {
        return StatusCode::FORBIDDEN.into_response();
    }
    upgrade.on_upgrade(move |socket| session(app, subscribe.doc, socket))
}

async fn session(app: App, doc: DocId, mut socket: WebSocket) {
    let (tx, mut rx) = unbounded_channel();
    let id = app.hub.lock().unwrap().connect(doc, tx);
    loop {
        tokio::select! {
            outgoing = rx.recv() => {
                let Some(message) = outgoing else { break };
                let Ok(json) = serde_json::to_string(&message) else { break };
                if socket.send(Message::Text(json.into())).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => {
                let text = match incoming {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                };
                let Ok(message) = serde_json::from_str::<ClientMessage>(&text) else { break };
                let action = app.hub.lock().unwrap().handle(id, message);
                match action {
                    Some(Action::Edit(edit)) => {
                        tokio::spawn(zed::apply(app.client.clone(), app.hub.clone(), edit));
                    }
                    Some(Action::Reveal { uri, position }) => {
                        tokio::spawn(zed::reveal(app.client.clone(), uri, position));
                    }
                    None => {}
                }
            }
        }
    }
    app.hub.lock().unwrap().disconnect(id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("mds-web-{label}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn lists_workspace_markdown_and_skips_ignored_and_open() {
        let root = temp_dir("walk");
        fs::create_dir_all(root.join("notes")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("a.md"), "# A").unwrap();
        fs::write(root.join("notes/b.markdown"), "# B").unwrap();
        fs::write(root.join("notes/c.txt"), "not md").unwrap();
        fs::write(root.join(".git/secret.md"), "# hidden").unwrap();
        fs::write(root.join("node_modules/pkg/readme.md"), "# dep").unwrap();

        let open = HashSet::from([root.join("a.md").canonicalize().unwrap()]);
        let found = workspace_markdown_files(std::slice::from_ref(&root), &open);
        let paths: Vec<&str> = found.iter().filter_map(|v| v["path"].as_str()).collect();
        assert_eq!(paths, vec!["notes/b.markdown"]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_only_markdown_inside_workspace() {
        let outer = temp_dir("outer");
        let root = outer.join("ws");
        fs::create_dir_all(root.join("sub")).unwrap();
        let doc = root.join("sub/doc.md");
        let target = root.join("other.md");
        let secret = outer.join("outside.md");
        let non_md = root.join("data.txt");
        fs::write(&doc, "# Doc").unwrap();
        fs::write(&target, "# Other").unwrap();
        fs::write(&secret, "# Outside").unwrap();
        fs::write(&non_md, "hi").unwrap();

        let roots = vec![root.clone()];
        assert_eq!(
            resolve_markdown(Some(&doc), &roots, "../other.md", false),
            Some(target.canonicalize().unwrap())
        );
        assert_eq!(
            resolve_markdown(Some(&doc), &roots, "other.md", true),
            Some(target.canonicalize().unwrap())
        );
        assert_eq!(
            resolve_markdown(Some(&doc), &roots, "../../outside.md", false),
            None
        );
        assert_eq!(
            resolve_markdown(Some(&doc), &roots, "../data.txt", false),
            None
        );

        let _ = fs::remove_dir_all(&outer);
    }
}
