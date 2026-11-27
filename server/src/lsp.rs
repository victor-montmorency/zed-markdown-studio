//! The language server side: tracks Zed's buffers, opens the browser editor and
//! offers the editing tools.
//!
//! Messages are handled one at a time (see `main`) so that document changes
//! keep their order. No handler may therefore wait for a request to the client.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tower_lsp::jsonrpc::Result;
use tower_lsp::lsp_types::*;
use tower_lsp::{Client, LanguageServer};

use crate::actions::{self, Change};
use crate::completion::{self, Kind};
use crate::config::Config;
use crate::diagnostics;
use crate::document::{byte_offset, position, utf16_offset};
use crate::navigation;
use crate::sync::Hub;
use crate::web::WebServer;

const CMD_OPEN_EDITOR: &str = "markdownStudio.openEditor";
const OPEN_EDITOR_TITLE: &str = "Markdown Studio: Open editor in browser";

type Roots = Arc<Mutex<Arc<[PathBuf]>>>;

pub struct Backend {
    client: Client,
    hub: Arc<Mutex<Hub>>,
    config: Arc<Mutex<Config>>,
    /// The workspace folders open in Zed.
    roots: Roots,
    /// Documents whose diagnostics are out of date.
    check: UnboundedSender<Url>,
    /// Started on first use.
    web: Arc<tokio::sync::Mutex<Option<WebServer>>>,
    opened_on_start: AtomicBool,
}

impl Backend {
    pub fn new(client: Client) -> Self {
        let hub = Arc::<Mutex<Hub>>::default();
        let config = Arc::<Mutex<Config>>::default();
        let roots = Arc::new(Mutex::new(Arc::<[PathBuf]>::from([])));
        let (check, queue) = unbounded_channel();
        tokio::spawn(publish_diagnostics(
            client.clone(),
            hub.clone(),
            config.clone(),
            roots.clone(),
            queue,
        ));
        Self {
            client,
            hub,
            config,
            roots,
            check,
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
        let config = self.config.clone();
        let roots = self.roots.lock().unwrap().clone();
        let open_browser = config.lock().unwrap().preview.open_browser;
        tokio::spawn(async move {
            let Some(doc) = hub.lock().unwrap().id_of(&uri) else {
                return;
            };
            let mut web = web.lock().await;
            if web.is_none() {
                match WebServer::start(hub, config, roots, client.clone()).await {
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
            if open_browser {
                if let Err(e) = open::that_detached(&url) {
                    let message = format!("Could not open a browser ({e}). Open {url}");
                    client.show_message(MessageType::WARNING, message).await;
                }
            }
        });
    }
}

/// Checks documents one at a time, in the background, so that the newest
/// diagnostics are always published last.
async fn publish_diagnostics(
    client: Client,
    hub: Arc<Mutex<Hub>>,
    config: Arc<Mutex<Config>>,
    roots: Roots,
    mut queue: UnboundedReceiver<Url>,
) {
    while let Some(first) = queue.recv().await {
        // A burst of typing needs one check per document.
        let mut due = HashSet::from([first]);
        while let Ok(uri) = queue.try_recv() {
            due.insert(uri);
        }
        for uri in due {
            let open = hub
                .lock()
                .unwrap()
                .content(&uri)
                .map(|(text, version)| (text.to_owned(), version));
            let (problems, version) = match open {
                Some((text, version)) => {
                    let enabled = config.lock().unwrap().diagnostics.clone();
                    let path = uri.to_file_path().ok();
                    let roots = roots.lock().unwrap().clone();
                    let found = diagnostics::check(&text, path.as_deref(), &roots, &enabled);
                    let found = found
                        .into_iter()
                        .map(|p| Diagnostic {
                            range: lsp_range(&text, p.range),
                            severity: Some(DiagnosticSeverity::WARNING),
                            source: Some("Markdown Studio".into()),
                            message: p.message,
                            ..Default::default()
                        })
                        .collect();
                    (found, Some(version))
                }
                // Closing a document clears its warnings.
                None => (Vec::new(), None),
            };
            client.publish_diagnostics(uri, problems, version).await;
        }
    }
}

fn lsp_range(text: &str, bytes: std::ops::Range<usize>) -> Range {
    Range::new(position(text, bytes.start), position(text, bytes.end))
}

/// The byte offset of an LSP position.
fn byte_at(text: &str, at: Position) -> usize {
    byte_offset(text, utf16_offset(text, at)).unwrap_or(text.len())
}

fn edit_action(uri: &Url, text: &str, title: &str, change: Change) -> CodeActionOrCommand {
    let edit = TextEdit {
        range: lsp_range(text, change.range),
        new_text: change.text,
    };
    CodeActionOrCommand::CodeAction(CodeAction {
        title: format!("Markdown Studio: {title}"),
        edit: Some(WorkspaceEdit {
            changes: Some(HashMap::from([(uri.clone(), vec![edit])])),
            ..Default::default()
        }),
        ..Default::default()
    })
}

#[tower_lsp::async_trait]
impl LanguageServer for Backend {
    async fn initialize(&self, params: InitializeParams) -> Result<InitializeResult> {
        #[allow(deprecated)] // `root_uri` is all that older clients send.
        let uris = match params.workspace_folders {
            Some(folders) => folders.into_iter().map(|f| f.uri).collect(),
            None => Vec::from_iter(params.root_uri),
        };
        *self.roots.lock().unwrap() = uris.iter().filter_map(|u| u.to_file_path().ok()).collect();
        if let Some(options) = params.initialization_options {
            self.configure(options);
        }
        Ok(InitializeResult {
            capabilities: ServerCapabilities {
                text_document_sync: Some(TextDocumentSyncCapability::Options(
                    TextDocumentSyncOptions {
                        open_close: Some(true),
                        change: Some(TextDocumentSyncKind::FULL),
                        save: Some(TextDocumentSyncSaveOptions::Supported(true)),
                        ..Default::default()
                    },
                )),
                code_action_provider: Some(CodeActionProviderCapability::Simple(true)),
                completion_provider: Some(CompletionOptions {
                    trigger_characters: Some(["(", "#", "/"].map(String::from).to_vec()),
                    ..Default::default()
                }),
                definition_provider: Some(OneOf::Left(true)),
                references_provider: Some(OneOf::Left(true)),
                document_symbol_provider: Some(OneOf::Left(true)),
                hover_provider: Some(HoverProviderCapability::Simple(true)),
                rename_provider: Some(OneOf::Right(RenameOptions {
                    prepare_provider: Some(true),
                    work_done_progress_options: Default::default(),
                })),
                document_formatting_provider: Some(OneOf::Left(true)),
                // Asked for on every cursor move, which is how we follow it.
                document_highlight_provider: Some(OneOf::Left(true)),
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
        for uri in self.hub.lock().unwrap().uris() {
            self.check.send(uri).ok();
        }
    }

    async fn did_open(&self, params: DidOpenTextDocumentParams) {
        let d = params.text_document;
        let uri = d.uri.clone();
        self.hub.lock().unwrap().open(d.uri, d.text, d.version);
        self.check.send(uri.clone()).ok();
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
            self.check.send(doc.uri).ok();
        }
    }

    async fn did_save(&self, params: DidSaveTextDocumentParams) {
        // Files may have appeared or moved since the last change.
        self.check.send(params.text_document.uri).ok();
    }

    async fn did_close(&self, params: DidCloseTextDocumentParams) {
        self.hub.lock().unwrap().close(&params.text_document.uri);
        self.check.send(params.text_document.uri).ok();
    }

    async fn document_highlight(
        &self,
        params: DocumentHighlightParams,
    ) -> Result<Option<Vec<DocumentHighlight>>> {
        if self.config.lock().unwrap().preview.follow_cursor {
            let at = params.text_document_position_params;
            self.hub
                .lock()
                .unwrap()
                .cursor(&at.text_document.uri, at.position);
        }
        Ok(None)
    }

    async fn code_action(&self, params: CodeActionParams) -> Result<Option<CodeActionResponse>> {
        let uri = params.text_document.uri;
        let mut offered = vec![CodeActionOrCommand::CodeAction(CodeAction {
            title: OPEN_EDITOR_TITLE.into(),
            command: Some(Command {
                title: OPEN_EDITOR_TITLE.into(),
                command: CMD_OPEN_EDITOR.into(),
                arguments: Some(vec![json!(uri)]),
            }),
            ..Default::default()
        })];
        if let Some((text, _)) = self.hub.lock().unwrap().content(&uri) {
            let at = byte_at(text, params.range.start);
            let path = uri.to_file_path().ok();
            let roots = self.roots.lock().unwrap().clone();
            for (title, change) in actions::fix_anchor(text, at, path.as_deref(), &roots) {
                let edit = TextEdit {
                    range: lsp_range(text, change.range),
                    new_text: change.text,
                };
                offered.push(CodeActionOrCommand::CodeAction(CodeAction {
                    title: format!("Markdown Studio: {title}"),
                    kind: Some(CodeActionKind::QUICKFIX),
                    is_preferred: Some(true),
                    edit: Some(WorkspaceEdit {
                        changes: Some(HashMap::from([(uri.clone(), vec![edit])])),
                        ..Default::default()
                    }),
                    ..Default::default()
                }));
            }
            let changes = [
                ("Toggle task checkbox", actions::toggle_task(text, at)),
                ("Format table", actions::format_table(text, at)),
                ("Insert table of contents", actions::insert_toc(text, at)),
                ("Update table of contents", actions::update_toc(text)),
            ];
            for (title, change) in changes {
                if let Some(change) = change {
                    offered.push(edit_action(&uri, text, title, change));
                }
            }
        }
        Ok(Some(offered))
    }

    async fn completion(&self, params: CompletionParams) -> Result<Option<CompletionResponse>> {
        let at = params.text_document_position;
        let uri = at.text_document.uri;
        let Some(text) = self
            .hub
            .lock()
            .unwrap()
            .content(&uri)
            .map(|(text, _)| text.to_owned())
        else {
            return Ok(None);
        };
        let cursor = byte_at(&text, at.position);
        let path = uri.to_file_path().ok();
        let roots = self.roots.lock().unwrap().clone();
        let Some(found) = completion::complete(&text, cursor, path.as_deref(), &roots) else {
            return Ok(None);
        };
        let range = lsp_range(&text, found.start..cursor);
        let items = found
            .items
            .into_iter()
            .map(|item| CompletionItem {
                label: item.label,
                detail: item.detail,
                kind: Some(match item.kind {
                    Kind::Heading => CompletionItemKind::REFERENCE,
                    Kind::Folder => CompletionItemKind::FOLDER,
                    Kind::File => CompletionItemKind::FILE,
                }),
                sort_text: Some(item.order),
                text_edit: Some(CompletionTextEdit::Edit(TextEdit {
                    range,
                    new_text: item.insert,
                })),
                ..Default::default()
            })
            .collect();
        Ok(Some(CompletionResponse::Array(items)))
    }

    async fn document_symbol(
        &self,
        params: DocumentSymbolParams,
    ) -> Result<Option<DocumentSymbolResponse>> {
        let Some(text) = self
            .hub
            .lock()
            .unwrap()
            .content(&params.text_document.uri)
            .map(|(text, _)| text.to_owned())
        else {
            return Ok(None);
        };
        Ok(Some(DocumentSymbolResponse::Nested(
            navigation::document_symbols(&text),
        )))
    }

    async fn goto_definition(
        &self,
        params: GotoDefinitionParams,
    ) -> Result<Option<GotoDefinitionResponse>> {
        let at = params.text_document_position_params;
        let uri = at.text_document.uri;
        let Some(text) = self
            .hub
            .lock()
            .unwrap()
            .content(&uri)
            .map(|(text, _)| text.to_owned())
        else {
            return Ok(None);
        };
        let cursor = byte_at(&text, at.position);
        let path = uri.to_file_path().ok();
        let roots = self.roots.lock().unwrap().clone();
        Ok(
            navigation::goto_definition(&text, cursor, &uri, path.as_deref(), &roots)
                .map(GotoDefinitionResponse::Scalar),
        )
    }

    async fn hover(&self, params: HoverParams) -> Result<Option<Hover>> {
        let at = params.text_document_position_params;
        let uri = at.text_document.uri;
        let Some(text) = self
            .hub
            .lock()
            .unwrap()
            .content(&uri)
            .map(|(text, _)| text.to_owned())
        else {
            return Ok(None);
        };
        let cursor = byte_at(&text, at.position);
        let path = uri.to_file_path().ok();
        let roots = self.roots.lock().unwrap().clone();
        Ok(
            navigation::hover(&text, cursor, path.as_deref(), &roots).map(|(markdown, range)| {
                Hover {
                    contents: HoverContents::Markup(MarkupContent {
                        kind: MarkupKind::Markdown,
                        value: markdown,
                    }),
                    range: Some(lsp_range(&text, range)),
                }
            }),
        )
    }

    async fn formatting(&self, params: DocumentFormattingParams) -> Result<Option<Vec<TextEdit>>> {
        let uri = params.text_document.uri;
        let Some(text) = self
            .hub
            .lock()
            .unwrap()
            .content(&uri)
            .map(|(text, _)| text.to_owned())
        else {
            return Ok(None);
        };
        let edits: Vec<TextEdit> = actions::format_document(&text)
            .into_iter()
            .map(|change| TextEdit {
                range: lsp_range(&text, change.range),
                new_text: change.text,
            })
            .collect();
        Ok(Some(edits))
    }

    async fn references(&self, params: ReferenceParams) -> Result<Option<Vec<Location>>> {
        let at = params.text_document_position;
        let uri = at.text_document.uri;
        let Some(text) = self
            .hub
            .lock()
            .unwrap()
            .content(&uri)
            .map(|(text, _)| text.to_owned())
        else {
            return Ok(None);
        };
        let cursor = byte_at(&text, at.position);
        let found = navigation::references(&text, cursor, &uri, params.context.include_declaration);
        Ok((!found.is_empty()).then_some(found))
    }

    async fn prepare_rename(
        &self,
        params: TextDocumentPositionParams,
    ) -> Result<Option<PrepareRenameResponse>> {
        let uri = params.text_document.uri;
        let Some(text) = self
            .hub
            .lock()
            .unwrap()
            .content(&uri)
            .map(|(text, _)| text.to_owned())
        else {
            return Ok(None);
        };
        let cursor = byte_at(&text, params.position);
        Ok(
            navigation::prepare_rename(&text, cursor).map(|(range, placeholder)| {
                PrepareRenameResponse::RangeWithPlaceholder { range, placeholder }
            }),
        )
    }

    async fn rename(&self, params: RenameParams) -> Result<Option<WorkspaceEdit>> {
        let at = params.text_document_position;
        let uri = at.text_document.uri;
        let Some(text) = self
            .hub
            .lock()
            .unwrap()
            .content(&uri)
            .map(|(text, _)| text.to_owned())
        else {
            return Ok(None);
        };
        let cursor = byte_at(&text, at.position);
        let Some(edits) = navigation::rename_heading(&text, cursor, &params.new_name) else {
            return Ok(None);
        };
        let text_edits = edits
            .into_iter()
            .map(|(range, new_text)| TextEdit {
                range: lsp_range(&text, range),
                new_text,
            })
            .collect();
        Ok(Some(WorkspaceEdit {
            changes: Some(HashMap::from([(uri, text_edits)])),
            ..Default::default()
        }))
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
