//! markdown-studio-lsp
//!
//! Milestone 1: a probe server. It tracks open Markdown documents and offers
//! code actions that test the Zed behaviours the WYSIWYG editor depends on:
//!
//! * an *unsolicited* `workspace/applyEdit` (the browser editor will push edits
//!   long after any request from Zed), the go/no-go gate;
//! * whether Zed rejects an edit carrying a stale document version;
//! * `window/showDocument` with a selection (browser -> Zed cursor jump).
//!
//! It also logs every `documentHighlight` / `hover` request so we can see what
//! Zed sends while the cursor moves (Zed -> browser cursor follow).
//! Results show up in Zed under `dev: open language server logs`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tower_lsp::jsonrpc::Result;
use tower_lsp::lsp_types::*;
use tower_lsp::{Client, LanguageServer, LspService, Server};

const CMD_PROBE_APPLY_EDIT: &str = "markdownStudio.probeApplyEdit";
const CMD_PROBE_STALE_EDIT: &str = "markdownStudio.probeStaleEdit";
const CMD_PROBE_SHOW_DOCUMENT: &str = "markdownStudio.probeShowDocument";

#[derive(Clone)]
struct Doc {
    #[allow(dead_code)]
    text: String,
    version: i32,
}

struct Backend {
    client: Client,
    docs: Arc<Mutex<HashMap<Url, Doc>>>,
    supports_document_changes: Arc<Mutex<bool>>,
}

impl Backend {
    async fn log(&self, msg: impl Into<String>) {
        self.client.log_message(MessageType::INFO, msg.into()).await;
    }

    fn probe_edit(&self, uri: &Url, version: i32, text: &str) -> WorkspaceEdit {
        let edit = TextEdit {
            range: Range::new(Position::new(0, 0), Position::new(0, 0)),
            new_text: text.to_string(),
        };
        if *self.supports_document_changes.lock().unwrap() {
            WorkspaceEdit {
                document_changes: Some(DocumentChanges::Edits(vec![TextDocumentEdit {
                    text_document: OptionalVersionedTextDocumentIdentifier {
                        uri: uri.clone(),
                        version: Some(version),
                    },
                    edits: vec![OneOf::Left(edit)],
                }])),
                ..Default::default()
            }
        } else {
            WorkspaceEdit {
                changes: Some(HashMap::from([(uri.clone(), vec![edit])])),
                ..Default::default()
            }
        }
    }

    fn current_version(&self, uri: &Url) -> Option<i32> {
        self.docs.lock().unwrap().get(uri).map(|d| d.version)
    }
}

fn uri_arg(args: &[Value]) -> Option<Url> {
    args.first()
        .and_then(Value::as_str)
        .and_then(|s| Url::parse(s).ok())
}

#[tower_lsp::async_trait]
impl LanguageServer for Backend {
    async fn initialize(&self, params: InitializeParams) -> Result<InitializeResult> {
        let caps = &params.capabilities;
        let ws = caps.workspace.as_ref();
        let apply_edit = ws.and_then(|w| w.apply_edit);
        let doc_changes = ws
            .and_then(|w| w.workspace_edit.as_ref())
            .and_then(|e| e.document_changes);
        let show_document = caps
            .window
            .as_ref()
            .and_then(|w| w.show_document.as_ref())
            .map(|s| s.support);
        *self.supports_document_changes.lock().unwrap() = doc_changes.unwrap_or(false);

        // Logged after `initialized`, once the client accepts log messages.
        let client = self.client.clone();
        let summary = format!(
            "[probe] client={:?} applyEdit={apply_edit:?} documentChanges={doc_changes:?} showDocument={show_document:?}",
            params.client_info.as_ref().map(|c| (&c.name, &c.version)),
        );
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            client.log_message(MessageType::INFO, summary).await;
        });

        Ok(InitializeResult {
            capabilities: ServerCapabilities {
                text_document_sync: Some(TextDocumentSyncCapability::Kind(
                    TextDocumentSyncKind::FULL,
                )),
                code_action_provider: Some(CodeActionProviderCapability::Simple(true)),
                execute_command_provider: Some(ExecuteCommandOptions {
                    commands: vec![
                        CMD_PROBE_APPLY_EDIT.into(),
                        CMD_PROBE_STALE_EDIT.into(),
                        CMD_PROBE_SHOW_DOCUMENT.into(),
                    ],
                    ..Default::default()
                }),
                document_highlight_provider: Some(OneOf::Left(true)),
                hover_provider: Some(HoverProviderCapability::Simple(true)),
                ..Default::default()
            },
            server_info: Some(ServerInfo {
                name: "markdown-studio-lsp".into(),
                version: Some(env!("CARGO_PKG_VERSION").into()),
            }),
        })
    }

    async fn initialized(&self, _: InitializedParams) {
        self.log("[probe] markdown-studio-lsp initialized").await;
    }

    async fn shutdown(&self) -> Result<()> {
        Ok(())
    }

    async fn did_open(&self, params: DidOpenTextDocumentParams) {
        let d = params.text_document;
        self.log(format!("[probe] didOpen {} v{}", d.uri, d.version))
            .await;
        self.docs.lock().unwrap().insert(
            d.uri,
            Doc {
                text: d.text,
                version: d.version,
            },
        );
    }

    async fn did_change(&self, params: DidChangeTextDocumentParams) {
        let uri = params.text_document.uri;
        let version = params.text_document.version;
        // Full sync: the last change carries the whole text.
        if let Some(change) = params.content_changes.into_iter().last() {
            self.docs.lock().unwrap().insert(
                uri.clone(),
                Doc {
                    text: change.text,
                    version,
                },
            );
        }
        self.log(format!("[probe] didChange {uri} v{version}"))
            .await;
    }

    async fn did_close(&self, params: DidCloseTextDocumentParams) {
        self.docs.lock().unwrap().remove(&params.text_document.uri);
    }

    async fn document_highlight(
        &self,
        params: DocumentHighlightParams,
    ) -> Result<Option<Vec<DocumentHighlight>>> {
        let p = params.text_document_position_params.position;
        self.log(format!(
            "[probe] documentHighlight line={} char={}",
            p.line, p.character
        ))
        .await;
        Ok(None)
    }

    async fn hover(&self, params: HoverParams) -> Result<Option<Hover>> {
        let p = params.text_document_position_params.position;
        self.log(format!(
            "[probe] hover line={} char={}",
            p.line, p.character
        ))
        .await;
        Ok(None)
    }

    async fn code_action(&self, params: CodeActionParams) -> Result<Option<CodeActionResponse>> {
        let r = params.range;
        self.log(format!(
            "[probe] codeAction range={}:{}-{}:{}",
            r.start.line, r.start.character, r.end.line, r.end.character
        ))
        .await;

        let uri = json!(params.text_document.uri.to_string());
        let action = |title: &str, command: &str| {
            CodeActionOrCommand::CodeAction(CodeAction {
                title: title.into(),
                command: Some(Command {
                    title: title.into(),
                    command: command.into(),
                    arguments: Some(vec![uri.clone()]),
                }),
                ..Default::default()
            })
        };
        Ok(Some(vec![
            action(
                "Markdown Studio (probe): unsolicited applyEdit in 2s",
                CMD_PROBE_APPLY_EDIT,
            ),
            action(
                "Markdown Studio (probe): applyEdit with stale version",
                CMD_PROBE_STALE_EDIT,
            ),
            action(
                "Markdown Studio (probe): showDocument, jump to line 1",
                CMD_PROBE_SHOW_DOCUMENT,
            ),
        ]))
    }

    async fn execute_command(&self, params: ExecuteCommandParams) -> Result<Option<Value>> {
        let Some(uri) = uri_arg(&params.arguments) else {
            self.log("[probe] executeCommand without a document URI")
                .await;
            return Ok(None);
        };

        match params.command.as_str() {
            CMD_PROBE_APPLY_EDIT => {
                // Detach from the request so the edit is truly unsolicited.
                let client = self.client.clone();
                let docs = self.docs.clone();
                let doc_changes = self.supports_document_changes.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    let Some(version) = docs.lock().unwrap().get(&uri).map(|d| d.version) else {
                        return;
                    };
                    let probe = Backend {
                        client: client.clone(),
                        docs,
                        supports_document_changes: doc_changes,
                    };
                    let edit = probe.probe_edit(
                        &uri,
                        version,
                        "<!-- markdown-studio probe: unsolicited applyEdit -->\n",
                    );
                    let msg = match client.apply_edit(edit).await {
                        Ok(r) => format!(
                            "[probe] unsolicited applyEdit applied={} reason={:?}",
                            r.applied, r.failure_reason
                        ),
                        Err(e) => format!("[probe] unsolicited applyEdit error: {e}"),
                    };
                    client.log_message(MessageType::INFO, msg).await;
                });
            }
            CMD_PROBE_STALE_EDIT => {
                if let Some(version) = self.current_version(&uri) {
                    let edit = self.probe_edit(
                        &uri,
                        version - 1,
                        "<!-- markdown-studio probe: STALE edit, should be rejected -->\n",
                    );
                    let msg = match self.client.apply_edit(edit).await {
                        Ok(r) => format!(
                            "[probe] stale applyEdit (v{} vs current v{version}) applied={} reason={:?}",
                            version - 1,
                            r.applied,
                            r.failure_reason
                        ),
                        Err(e) => format!("[probe] stale applyEdit error: {e}"),
                    };
                    self.log(msg).await;
                }
            }
            CMD_PROBE_SHOW_DOCUMENT => {
                let pos = Position::new(0, 0);
                let res = self
                    .client
                    .show_document(ShowDocumentParams {
                        uri,
                        external: Some(false),
                        take_focus: Some(true),
                        selection: Some(Range::new(pos, pos)),
                    })
                    .await;
                self.log(format!("[probe] showDocument result={res:?}"))
                    .await;
            }
            other => self.log(format!("[probe] unknown command {other}")).await,
        }
        Ok(None)
    }
}

#[tokio::main]
async fn main() {
    if std::env::args().any(|a| a == "--version") {
        println!("markdown-studio-lsp {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let (service, socket) = LspService::new(|client| Backend {
        client,
        docs: Arc::new(Mutex::new(HashMap::new())),
        supports_document_changes: Arc::new(Mutex::new(false)),
    });
    Server::new(tokio::io::stdin(), tokio::io::stdout(), socket)
        .serve(service)
        .await;
}
