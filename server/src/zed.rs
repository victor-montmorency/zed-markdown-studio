//! Sends browser requests to Zed.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tower_lsp::lsp_types::{
    DocumentChanges, MessageType, OneOf, OptionalVersionedTextDocumentIdentifier, Position, Range,
    ShowDocumentParams, TextDocumentEdit, Url, WorkspaceEdit,
};
use tower_lsp::Client;

use crate::sync::{Hub, ZedEdit};

/// How long a `didChange` may trail Zed's reply to `applyEdit`.
const CHANGE_GRACE: Duration = Duration::from_millis(500);
/// How long to wait for Zed to reply at all.
const REPLY_TIMEOUT: Duration = Duration::from_secs(10);

/// Moves Zed's cursor.
pub async fn reveal(client: Client, uri: Url, position: Position) {
    let params = ShowDocumentParams {
        uri,
        external: Some(false),
        take_focus: Some(true),
        selection: Some(Range::new(position, position)),
    };
    if let Err(e) = client.show_document(params).await {
        client
            .log_message(MessageType::WARNING, format!("showDocument failed: {e}"))
            .await;
    }
}

/// Asks Zed to open a file so its buffer becomes available to the browser.
pub async fn open_file(client: Client, uri: Url) -> bool {
    let params = ShowDocumentParams {
        uri,
        external: Some(false),
        take_focus: Some(false),
        selection: None,
    };
    match client.show_document(params).await {
        Ok(ok) => ok,
        Err(e) => {
            client
                .log_message(MessageType::WARNING, format!("showDocument failed: {e}"))
                .await;
            false
        }
    }
}

pub async fn apply(client: Client, hub: Arc<Mutex<Hub>>, edit: ZedEdit) {
    let ZedEdit {
        doc,
        op_id,
        uri,
        version,
        edits,
    } = edit;
    // Zed maps a versioned edit from that version onto the current buffer, so
    // typing that happens while this is in flight is merged.
    let workspace_edit = WorkspaceEdit {
        changes: None,
        document_changes: Some(DocumentChanges::Edits(vec![TextDocumentEdit {
            text_document: OptionalVersionedTextDocumentIdentifier {
                uri,
                version: Some(version),
            },
            edits: edits.into_iter().map(OneOf::Left).collect(),
        }])),
        change_annotations: None,
    };
    let applied = match tokio::time::timeout(REPLY_TIMEOUT, client.apply_edit(workspace_edit)).await
    {
        Ok(Ok(response)) => {
            if !response.applied {
                let reason = response.failure_reason.unwrap_or_default();
                client
                    .log_message(
                        MessageType::WARNING,
                        format!("Zed refused an edit: {reason}"),
                    )
                    .await;
            }
            response.applied
        }
        Ok(Err(e)) => {
            client
                .log_message(MessageType::ERROR, format!("applyEdit failed: {e}"))
                .await;
            false
        }
        Err(_) => {
            client
                .log_message(MessageType::ERROR, "Zed did not answer applyEdit")
                .await;
            false
        }
    };
    if applied {
        tokio::time::sleep(CHANGE_GRACE).await;
    }
    hub.lock().unwrap().settle(doc, op_id, applied);
}
