//! The local web server behind the browser editor.
//!
//! The browser can change the user's buffer, so every route needs the random
//! session token, the `Host` header must name this loopback server (blocks DNS
//! rebinding) and WebSockets must come from our own pages (`Origin`).

use std::io;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};

use axum::extract::ws::{Message, WebSocket};
use axum::extract::{Path, Query, Request, State, WebSocketUpgrade};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::get;
use axum::Router;
use serde::Deserialize;
use tokio::net::TcpListener;
use tokio::sync::mpsc::unbounded_channel;
use tower_lsp::Client;

use crate::sync::{ClientMessage, DocId, Hub};
use crate::zed;

const PAGE: &str = include_str!("static/index.html");
const SCRIPT: &str = include_str!("static/app.js");
const STYLE: &str = include_str!("static/app.css");

#[derive(Clone)]
struct App {
    hub: Arc<Mutex<Hub>>,
    client: Client,
    token: Arc<str>,
    port: u16,
}

pub struct WebServer {
    port: u16,
    token: Arc<str>,
}

impl WebServer {
    pub async fn start(port: u16, hub: Arc<Mutex<Hub>>, client: Client) -> io::Result<Self> {
        let listener = bind(port).await?;
        let port = listener.local_addr()?.port();
        let token: Arc<str> = random_token()?.into();
        let app = App {
            hub,
            client,
            token: token.clone(),
            port,
        };
        let router = Router::new()
            .route("/", get(index))
            .route("/doc/{id}", get(page))
            .route("/static/app.js", get(script))
            .route("/static/app.css", get(style))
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
    if !is_local_host(host, app.port) || !same_token(&auth.token, &app.token) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let csp = format!(
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ws://{host}; \
         base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    );
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    if let Ok(csp) = HeaderValue::from_str(&csp) {
        headers.insert(header::CONTENT_SECURITY_POLICY, csp);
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
    // The token is hex, so it needs no escaping.
    Html(PAGE.replace("{{token}}", &app.token)).into_response()
}

async fn script() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        SCRIPT,
    )
}

async fn style() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], STYLE)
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
    let own_origin = header_str(&headers, header::ORIGIN)
        .and_then(|o| o.strip_prefix("http://"))
        .is_some_and(|host| is_local_host(host, app.port));
    if !own_origin {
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
                let edit = app.hub.lock().unwrap().handle(id, message);
                if let Some(edit) = edit {
                    tokio::spawn(zed::apply(app.client.clone(), app.hub.clone(), edit));
                }
            }
        }
    }
    app.hub.lock().unwrap().disconnect(id);
}
