//! The sync protocol between Zed's buffers and the browser editors.
//!
//! Zed's buffer is the single source of truth. A browser edit is turned into a
//! `workspace/applyEdit` against the version the browser saw, and stays
//! *pending* until the resulting `didChange` (or Zed's reply) settles it. Only
//! one edit per document is in flight at a time.
//!
//! This module does no I/O: browser messages go into per-client channels and
//! edits for Zed are returned to the caller.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::UnboundedSender;
use tower_lsp::lsp_types::{Position, Range, TextEdit, Url};

use crate::document::{byte_offset, normalize, position, position_of_utf16, utf16_offset};

pub type DocId = u64;
pub type ClientId = u64;

#[derive(Debug, Clone, Deserialize)]
pub struct Splice {
    /// UTF-16 offsets into the text of `base_version`.
    pub start: usize,
    pub end: usize,
    pub text: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    Edit {
        op_id: u64,
        base_version: i32,
        edits: Vec<Splice>,
    },
    /// Show this place (a UTF-16 offset) in Zed.
    Reveal { offset: usize },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    /// The current content. Sent on connect and whenever someone else edits.
    Doc { text: String, version: i32 },
    /// Your edit is in Zed's buffer, exactly as you sent it.
    Ack { op_id: u64, version: i32 },
    /// Your edit did not land cleanly. `applied` says whether it is part of
    /// `text` (merged with other typing) or was refused.
    Resync {
        op_id: u64,
        applied: bool,
        text: String,
        version: i32,
    },
    /// Where Zed's cursor is, as a UTF-16 offset.
    Cursor { offset: usize },
    /// The document is no longer open in Zed.
    Closed,
}

/// An edit the caller must send to Zed.
#[derive(Debug)]
pub struct ZedEdit {
    pub doc: DocId,
    pub op_id: u64,
    pub uri: Url,
    pub version: i32,
    pub edits: Vec<TextEdit>,
}

/// What a browser message asks of Zed.
#[derive(Debug)]
pub enum Action {
    Edit(ZedEdit),
    Reveal { uri: Url, position: Position },
}

struct Pending {
    client: ClientId,
    op_id: u64,
    expected: String,
}

struct Doc {
    uri: Url,
    text: String,
    version: i32,
    pending: Option<Pending>,
}

#[derive(Default)]
pub struct Hub {
    /// Ids stay stable when a document is closed and reopened.
    ids: HashMap<Url, DocId>,
    docs: HashMap<DocId, Doc>,
    clients: HashMap<ClientId, (DocId, UnboundedSender<ServerMessage>)>,
    last_client: ClientId,
    active: Option<DocId>,
}

impl Hub {
    pub fn open(&mut self, uri: Url, text: String, version: i32) {
        let id = *self
            .ids
            .entry(uri.clone())
            .or_insert_with(|| stable_id(&uri));
        let text = normalize(text);
        self.broadcast(id, None, doc_message(&text, version));
        self.docs.insert(
            id,
            Doc {
                uri,
                text,
                version,
                pending: None,
            },
        );
        self.active = Some(id);
    }

    pub fn change(&mut self, uri: &Url, text: String, version: i32) {
        let Some(&id) = self.ids.get(uri) else { return };
        let Some(doc) = self.docs.get_mut(&id) else {
            return;
        };
        doc.text = normalize(text);
        doc.version = version;
        self.active = Some(id);

        let message = doc_message(&doc.text, version);
        // The author of a pending edit is told the outcome by `ack`/`resync`.
        // A plain `doc` would overwrite what they are still typing.
        let author = doc.pending.as_ref().map(|p| p.client);
        let acked = doc
            .pending
            .take_if(|p| p.expected == doc.text)
            .map(|p| (p.client, p.op_id));
        if let Some((client, op_id)) = acked {
            self.send(client, ServerMessage::Ack { op_id, version });
        }
        self.broadcast(id, author, message);
    }

    pub fn close(&mut self, uri: &Url) {
        let Some(&id) = self.ids.get(uri) else { return };
        if self.docs.remove(&id).is_some() {
            self.broadcast(id, None, ServerMessage::Closed);
        }
        if self.active == Some(id) {
            self.active = self.docs.keys().max().copied();
        }
    }

    pub fn id_of(&self, uri: &Url) -> Option<DocId> {
        self.ids
            .get(uri)
            .copied()
            .filter(|id| self.docs.contains_key(id))
    }

    /// Every open document with its id.
    pub fn documents(&self) -> Vec<(DocId, Url)> {
        self.docs
            .iter()
            .map(|(&id, d)| (id, d.uri.clone()))
            .collect()
    }

    /// Every open document.
    pub fn uris(&self) -> Vec<Url> {
        self.docs.values().map(|d| d.uri.clone()).collect()
    }

    /// The content of an open document and its version.
    pub fn content(&self, uri: &Url) -> Option<(&str, i32)> {
        let doc = self.docs.get(self.ids.get(uri)?)?;
        Some((&doc.text, doc.version))
    }

    /// The most recently opened or edited document.
    pub fn active(&self) -> Option<DocId> {
        self.active
    }

    pub fn uri(&self, id: DocId) -> Option<&Url> {
        self.docs.get(&id).map(|d| &d.uri)
    }

    pub fn connect(&mut self, doc: DocId, tx: UnboundedSender<ServerMessage>) -> ClientId {
        self.last_client += 1;
        let client = self.last_client;
        let hello = match self.docs.get(&doc) {
            Some(d) => doc_message(&d.text, d.version),
            None => ServerMessage::Closed,
        };
        tx.send(hello).ok();
        self.clients.insert(client, (doc, tx));
        client
    }

    pub fn disconnect(&mut self, client: ClientId) {
        self.clients.remove(&client);
    }

    /// Tells the browsers where Zed's cursor is.
    pub fn cursor(&self, uri: &Url, at: Position) {
        let Some(&id) = self.ids.get(uri) else { return };
        if let Some(doc) = self.docs.get(&id) {
            let offset = utf16_offset(&doc.text, at);
            self.broadcast(id, None, ServerMessage::Cursor { offset });
        }
    }

    /// Handles a message from a browser. Returns what to ask of Zed, if anything.
    pub fn handle(&mut self, client: ClientId, message: ClientMessage) -> Option<Action> {
        let id = self.clients.get(&client)?.0;
        match message {
            ClientMessage::Edit {
                op_id,
                base_version,
                edits,
            } => self
                .edit(client, id, op_id, base_version, &edits)
                .map(Action::Edit),
            ClientMessage::Reveal { offset } => {
                let doc = self.docs.get(&id)?;
                Some(Action::Reveal {
                    uri: doc.uri.clone(),
                    position: position_of_utf16(&doc.text, offset)?,
                })
            }
        }
    }

    fn edit(
        &mut self,
        client: ClientId,
        id: DocId,
        op_id: u64,
        base_version: i32,
        edits: &[Splice],
    ) -> Option<ZedEdit> {
        let Some(doc) = self.docs.get_mut(&id) else {
            self.send(client, ServerMessage::Closed);
            return None;
        };

        let current = base_version == doc.version && doc.pending.is_none();
        let Some((expected, lsp_edits)) = current.then(|| splice(&doc.text, edits)).flatten()
        else {
            let reply = resync(op_id, false, doc);
            self.send(client, reply);
            return None;
        };

        if expected == doc.text {
            // Zed sends no `didChange` for a no-op.
            let version = doc.version;
            self.send(client, ServerMessage::Ack { op_id, version });
            return None;
        }
        doc.pending = Some(Pending {
            client,
            op_id,
            expected,
        });
        Some(ZedEdit {
            doc: id,
            op_id,
            uri: doc.uri.clone(),
            version: doc.version,
            edits: lsp_edits,
        })
    }

    /// Ends a pending edit that no `didChange` has acknowledged: Zed refused it,
    /// or applied it on top of other changes. Does nothing if already settled.
    pub fn settle(&mut self, doc: DocId, op_id: u64, applied: bool) {
        let Some(d) = self.docs.get_mut(&doc) else {
            return;
        };
        let Some(pending) = d.pending.take_if(|p| p.op_id == op_id) else {
            return;
        };
        let reply = resync(op_id, applied, d);
        self.send(pending.client, reply);
    }

    fn send(&self, client: ClientId, message: ServerMessage) {
        if let Some((_, tx)) = self.clients.get(&client) {
            tx.send(message).ok();
        }
    }

    fn broadcast(&self, doc: DocId, except: Option<ClientId>, message: ServerMessage) {
        for (&client, (d, tx)) in &self.clients {
            if *d == doc && Some(client) != except {
                tx.send(message.clone()).ok();
            }
        }
    }
}

/// An id derived from the URI (FNV-1a, 48 bits so JavaScript can hold it), so
/// that an editor tab finds its document again after a restart.
fn stable_id(uri: &Url) -> DocId {
    let hash = uri.as_str().bytes().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
    });
    (hash >> 16).max(1)
}

fn doc_message(text: &str, version: i32) -> ServerMessage {
    ServerMessage::Doc {
        text: text.to_owned(),
        version,
    }
}

fn resync(op_id: u64, applied: bool, doc: &Doc) -> ServerMessage {
    ServerMessage::Resync {
        op_id,
        applied,
        text: doc.text.clone(),
        version: doc.version,
    }
}

/// Applies sorted, non-overlapping splices to `text`, returning the result and
/// the equivalent LSP edits. `None` if any splice is invalid.
fn splice(text: &str, edits: &[Splice]) -> Option<(String, Vec<TextEdit>)> {
    let mut result = String::with_capacity(text.len());
    let mut lsp = Vec::with_capacity(edits.len());
    let mut copied = 0;
    for edit in edits {
        let start = byte_offset(text, edit.start)?;
        let end = byte_offset(text, edit.end)?;
        if start < copied || end < start {
            return None;
        }
        let new_text = normalize(edit.text.clone());
        result.push_str(&text[copied..start]);
        result.push_str(&new_text);
        copied = end;
        lsp.push(TextEdit {
            range: Range::new(position(text, start), position(text, end)),
            new_text,
        });
    }
    result.push_str(&text[copied..]);
    Some((result, lsp))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
    use tower_lsp::lsp_types::Position;

    fn uri() -> Url {
        Url::parse("file:///tmp/a.md").unwrap()
    }

    fn client(hub: &mut Hub) -> (ClientId, UnboundedReceiver<ServerMessage>) {
        let (tx, mut rx) = unbounded_channel();
        let doc = hub.id_of(&uri()).unwrap();
        let id = hub.connect(doc, tx);
        rx.try_recv().expect("hello message");
        (id, rx)
    }

    fn setup(text: &str) -> Hub {
        let mut hub = Hub::default();
        hub.open(uri(), text.into(), 0);
        hub
    }

    fn edit(base_version: i32, start: usize, end: usize, text: &str) -> ClientMessage {
        ClientMessage::Edit {
            op_id: 7,
            base_version,
            edits: vec![Splice {
                start,
                end,
                text: text.into(),
            }],
        }
    }

    fn zed_edit(hub: &mut Hub, client: ClientId, message: ClientMessage) -> Option<ZedEdit> {
        hub.handle(client, message).map(|action| match action {
            Action::Edit(edit) => edit,
            other => panic!("not an edit: {other:?}"),
        })
    }

    fn is_resync(message: ServerMessage, was_applied: bool) -> bool {
        matches!(message, ServerMessage::Resync { op_id: 7, applied, .. } if applied == was_applied)
    }

    #[test]
    fn edit_is_sent_to_zed_then_acked() {
        let mut hub = setup("a😀\nb");
        let (a, mut a_rx) = client(&mut hub);
        let (_b, mut b_rx) = client(&mut hub);

        let zed = zed_edit(&mut hub, a, edit(0, 4, 5, "c")).unwrap();
        assert_eq!(zed.version, 0);
        assert_eq!(
            zed.edits[0].range,
            Range::new(Position::new(1, 0), Position::new(1, 1))
        );
        assert!(a_rx.try_recv().is_err(), "nothing until Zed confirms");

        hub.change(&uri(), "a😀\nc".into(), 1);
        assert_eq!(
            a_rx.try_recv().unwrap(),
            ServerMessage::Ack {
                op_id: 7,
                version: 1
            }
        );
        assert!(a_rx.try_recv().is_err(), "no echo to the author");
        assert_eq!(b_rx.try_recv().unwrap(), doc_message("a😀\nc", 1));

        hub.settle(zed.doc, zed.op_id, true);
        assert!(a_rx.try_recv().is_err(), "already settled");
    }

    #[test]
    fn stale_edit_is_refused() {
        let mut hub = setup("abc");
        let (a, mut rx) = client(&mut hub);
        hub.change(&uri(), "abcd".into(), 1);
        rx.try_recv().unwrap();
        assert!(zed_edit(&mut hub, a, edit(0, 0, 0, "x")).is_none());
        assert!(is_resync(rx.try_recv().unwrap(), false));
    }

    #[test]
    fn only_one_edit_in_flight() {
        let mut hub = setup("abc");
        let (a, _a_rx) = client(&mut hub);
        let (b, mut b_rx) = client(&mut hub);
        assert!(zed_edit(&mut hub, a, edit(0, 0, 0, "x")).is_some());
        assert!(zed_edit(&mut hub, b, edit(0, 0, 0, "y")).is_none());
        assert!(is_resync(b_rx.try_recv().unwrap(), false));
    }

    #[test]
    fn merged_edit_resyncs_the_author() {
        let mut hub = setup("abc");
        let (a, mut rx) = client(&mut hub);
        let zed = zed_edit(&mut hub, a, edit(0, 0, 0, "x")).unwrap();
        hub.change(&uri(), "abcZ".into(), 1);
        hub.change(&uri(), "xabcZ".into(), 2);
        assert!(rx.try_recv().is_err());
        hub.settle(zed.doc, zed.op_id, true);
        assert!(is_resync(rx.try_recv().unwrap(), true));
    }

    #[test]
    fn refused_edit_resyncs_and_frees_the_document() {
        let mut hub = setup("abc");
        let (a, mut rx) = client(&mut hub);
        let zed = zed_edit(&mut hub, a, edit(0, 0, 0, "x")).unwrap();
        hub.settle(zed.doc, zed.op_id, false);
        assert!(is_resync(rx.try_recv().unwrap(), false));
        assert!(zed_edit(&mut hub, a, edit(0, 0, 0, "x")).is_some());
    }

    #[test]
    fn invalid_splices_are_refused() {
        let mut hub = setup("a😀b");
        let (a, mut rx) = client(&mut hub);
        for (start, end) in [(2, 2), (3, 1), (0, 99)] {
            assert!(zed_edit(&mut hub, a, edit(0, start, end, "x")).is_none());
            assert!(is_resync(rx.try_recv().unwrap(), false));
        }
    }

    #[test]
    fn cursor_and_reveal_use_utf16_offsets() {
        let mut hub = setup("a😀\nbc");
        let (a, mut rx) = client(&mut hub);
        hub.cursor(&uri(), Position::new(1, 1));
        assert_eq!(rx.try_recv().unwrap(), ServerMessage::Cursor { offset: 5 });
        let reveal = hub.handle(a, ClientMessage::Reveal { offset: 4 });
        assert!(matches!(
            reveal,
            Some(Action::Reveal { position, .. }) if position == Position::new(1, 0)
        ));
        assert!(hub.handle(a, ClientMessage::Reveal { offset: 2 }).is_none());
    }

    #[test]
    fn close_and_reopen_keep_clients_connected() {
        let mut hub = setup("abc");
        let (_a, mut rx) = client(&mut hub);
        hub.close(&uri());
        assert_eq!(rx.try_recv().unwrap(), ServerMessage::Closed);
        assert_eq!(hub.active(), None);
        hub.open(uri(), "new\r\n".into(), 0);
        assert_eq!(rx.try_recv().unwrap(), doc_message("new\n", 0));
    }
}
