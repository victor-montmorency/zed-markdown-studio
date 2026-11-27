"use strict";

// Plain-text client for the sync protocol. The WYSIWYG editor replaces it.
const editor = document.getElementById("editor");
const statusLine = document.getElementById("status");
const notice = document.getElementById("notice");

const docId = location.pathname.split("/").pop();
const token = new URLSearchParams(location.search).get("token");

let socket;
let synced = null;   // Zed's text as last confirmed to us
let version = 0;
let inflight = null; // { opId, text }
let lastOp = 0;
let timer = 0;

// The single splice turning `from` into `to`, never splitting a surrogate pair.
function diff(from, to) {
  const high = (s, i) => i >= 0 && s.charCodeAt(i) >= 0xd800 && s.charCodeAt(i) <= 0xdbff;
  const low = (s, i) => s.charCodeAt(i) >= 0xdc00 && s.charCodeAt(i) <= 0xdfff;
  const max = Math.min(from.length, to.length);
  let start = 0;
  while (start < max && from[start] === to[start]) start++;
  if (high(from, start - 1)) start--;
  let tail = 0;
  while (tail < max - start && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++;
  if (low(from, from.length - tail)) tail--;
  return { start, end: from.length - tail, text: to.slice(start, to.length - tail) };
}

// Where an offset lands after a splice.
function move(offset, d) {
  if (offset <= d.start) return offset;
  if (offset >= d.end) return offset + d.text.length - (d.end - d.start);
  return d.start + d.text.length;
}

// Combines our unsent typing and a remote change, both made on `base`.
// When they touch the same text, the remote side wins.
function merge(base, local, remote) {
  if (local === base || local === remote) return { text: remote, lost: false };
  if (remote === base) return { text: local, lost: false };
  const ours = diff(base, local);
  const theirs = diff(base, remote);
  if (ours.end < theirs.start) {
    return { text: remote.slice(0, ours.start) + ours.text + remote.slice(ours.end), lost: false };
  }
  if (theirs.end < ours.start) {
    const s = move(ours.start, theirs);
    const e = move(ours.end, theirs);
    return { text: remote.slice(0, s) + ours.text + remote.slice(e), lost: false };
  }
  return { text: remote, lost: true };
}

// Replaces the editor content, keeping the cursor next to the same text.
function show(text) {
  if (text === editor.value) return;
  const d = diff(editor.value, text);
  const { selectionStart, selectionEnd, scrollTop } = editor;
  editor.value = text;
  editor.setSelectionRange(move(selectionStart, d), move(selectionEnd, d));
  editor.scrollTop = scrollTop;
}

function adopt(base, text, newVersion) {
  const result = merge(base, editor.value, text);
  synced = text;
  version = newVersion;
  show(result.text);
  notice.textContent = result.lost ? "Zed changed the same text; your last browser edit was dropped." : "";
}

function flush() {
  clearTimeout(timer);
  if (inflight || synced === null || editor.disabled || socket.readyState !== WebSocket.OPEN) return;
  if (editor.value === synced) {
    statusLine.textContent = "Synced";
    return;
  }
  inflight = { opId: ++lastOp, text: editor.value };
  socket.send(JSON.stringify({
    type: "edit",
    op_id: inflight.opId,
    base_version: version,
    edits: [diff(synced, inflight.text)],
  }));
  statusLine.textContent = "Saving to Zed…";
}

function receive(message) {
  switch (message.type) {
    case "doc":
      // While an edit is in flight, its ack or resync carries the news.
      if (inflight) return;
      editor.disabled = false;
      if (synced === null) {
        // First load, or a reconnect.
        synced = message.text;
        version = message.version;
        show(message.text);
      } else {
        adopt(synced, message.text, message.version);
      }
      break;
    case "ack":
      if (!inflight || message.op_id !== inflight.opId) return;
      synced = inflight.text;
      version = message.version;
      inflight = null;
      break;
    case "resync": {
      if (!inflight || message.op_id !== inflight.opId) return;
      // A refused edit is still unsent, so it is merged and retried.
      const base = message.applied ? inflight.text : synced;
      inflight = null;
      adopt(base, message.text, message.version);
      break;
    }
    case "closed":
      inflight = null;
      synced = null;
      editor.disabled = true;
      statusLine.textContent = "Closed in Zed";
      return;
  }
  flush();
}

function connect() {
  const query = new URLSearchParams({ doc: docId, token });
  socket = new WebSocket(`ws://${location.host}/ws?${query}`);
  socket.onmessage = (event) => receive(JSON.parse(event.data));
  socket.onclose = () => {
    inflight = null;
    synced = null;
    editor.disabled = true;
    statusLine.textContent = "Disconnected. Reopen the editor from Zed if this persists.";
    setTimeout(connect, 2000);
  };
}

editor.addEventListener("input", () => {
  statusLine.textContent = "Editing…";
  clearTimeout(timer);
  timer = setTimeout(flush, 150);
});
editor.addEventListener("blur", flush);
connect();
