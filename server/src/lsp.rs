//! The language server side: tracks Zed's buffers and offers the code action
//! that opens the browser editor.
//!
//! Messages are handled one at a time (see `main`) so that document changes
//! keep their order. No handler may therefore wait for a request to the client.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tower_lsp::jsonrpc::Result;
use tower_lsp::lsp_types::*;
use tower_lsp::{Client, LanguageServer};

use crate::config::Config;
use crate::sync::Hub;
use crate::web::WebServer;

const CMD_OPEN_EDITOR: &str = "markdownStudio.openEditor";
const OPEN_EDITOR_TITLE: &str = "Markdown Studio: Open editor in browser";

pub struct Backend {
    client: Client,
    hub: Arc<Mutex<Hub>>,
    config: Mutex<Config>,
    /// Started on first use.
    web: Arc<tokio::sync::Mutex<Option<WebServer>>>,
    opened_on_start: AtomicBool,
}

impl Backend {
    pub fn new(client: Client) -> Self {
        Self {
            client,
            hub: Arc::default(),
            config: Mutex::default(),
            web: Arc::default(),
            opened_on_start: AtomicBool::new(false),
        }
    }

    fn configure(&self, settings: Value) {
        if let Some(config) = Config::parse(settings) {
            *self.config.lock().unwrap() = config;
        }
    }

    fn open_editor(&self, uri: Url) {
        let client = self.client.clone();
        let hub = self.hub.clone();
        let web = self.web.clone();
        let config = self.config.lock().unwrap().preview.clone();
        tokio::spawn(async move {
            let Some(doc) = hub.lock().unwrap().id_of(&uri) else {
                return;
            };
            let mut web = web.lock().await;
            if web.is_none() {
                match WebServer::start(config.port, hub, client.clone()).await {
                    Ok(server) => *web = Some(server),
                    Err(e) => {
                        let message = format!("Markdown Studio could not start its server: {e}");
                        client.show_message(MessageType::ERROR, message).await;
                        return;
                    }
                }
            }
            let Some(url) = web.as_ref().map(|w| w.url(doc)) else {
                return;
            };
            client
                .log_message(MessageType::INFO, format!("Editor: {url}"))
                .await;
            if config.open_browser {
                if let Err(e) = open::that_detached(&url) {
                    let message = format!("Could not open a browser ({e}). Open {url}");
                    client.show_message(MessageType::WARNING, message).await;
                }
            }
        });
    }
}

#[tower_lsp::async_trait]
impl LanguageServer for Backend {
    async fn initialize(&self, params: InitializeParams) -> Result<InitializeResult> {
        if let Some(options) = params.initialization_options {
            self.configure(options);
        }
        Ok(InitializeResult {
            capabilities: ServerCapabilities {
                text_document_sync: Some(TextDocumentSyncCapability::Kind(
                    TextDocumentSyncKind::FULL,
                )),
                code_action_provider: Some(CodeActionProviderCapability::Simple(true)),
                execute_command_provider: Some(ExecuteCommandOptions {
                    commands: vec![CMD_OPEN_EDITOR.into()],
                    ..Default::default()
                }),
                ..Default::default()
            },
            server_info: Some(ServerInfo {
                name: "markdown-studio-lsp".into(),
                version: Some(env!("CARGO_PKG_VERSION").into()),
            }),
        })
    }

    async fn shutdown(&self) -> Result<()> {
        Ok(())
    }

    async fn did_change_configuration(&self, params: DidChangeConfigurationParams) {
        self.configure(params.settings);
    }

    async fn did_open(&self, params: DidOpenTextDocumentParams) {
        let d = params.text_document;
        let uri = d.uri.clone();
        self.hub.lock().unwrap().open(d.uri, d.text, d.version);
        let open_on_start = self.config.lock().unwrap().preview.open_on_start;
        if open_on_start && !self.opened_on_start.swap(true, Ordering::Relaxed) {
            self.open_editor(uri);
        }
    }

    async fn did_change(&self, params: DidChangeTextDocumentParams) {
        // Full sync: the last change carries the whole text.
        if let Some(change) = params.content_changes.into_iter().last() {
            let doc = params.text_document;
            self.hub
                .lock()
                .unwrap()
                .change(&doc.uri, change.text, doc.version);
        }
    }

    async fn did_close(&self, params: DidCloseTextDocumentParams) {
        self.hub.lock().unwrap().close(&params.text_document.uri);
    }

    async fn code_action(&self, params: CodeActionParams) -> Result<Option<CodeActionResponse>> {
        Ok(Some(vec![CodeActionOrCommand::CodeAction(CodeAction {
            title: OPEN_EDITOR_TITLE.into(),
            command: Some(Command {
                title: OPEN_EDITOR_TITLE.into(),
                command: CMD_OPEN_EDITOR.into(),
                arguments: Some(vec![json!(params.text_document.uri)]),
            }),
            ..Default::default()
        })]))
    }

    async fn execute_command(&self, params: ExecuteCommandParams) -> Result<Option<Value>> {
        if params.command == CMD_OPEN_EDITOR {
            let uri = params
                .arguments
                .first()
                .and_then(Value::as_str)
                .and_then(|s| Url::parse(s).ok());
            if let Some(uri) = uri {
                self.open_editor(uri);
            }
        }
        Ok(None)
    }
}
