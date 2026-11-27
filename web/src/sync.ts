/** The browser side of the sync protocol (see `server/src/sync.rs`). */
import { diff, merge, type Splice } from "./diff";

export type ServerMessage =
  | { type: "doc"; text: string; version: number }
  | { type: "ack"; op_id: number; version: number }
  | { type: "resync"; op_id: number; applied: boolean; text: string; version: number }
  | { type: "cursor"; offset: number }
  | { type: "closed" };

export type ClientMessage =
  | { type: "edit"; op_id: number; base_version: number; edits: Splice[] }
  /** Move Zed's cursor to this place. */
  | { type: "reveal"; offset: number };

export interface SyncEditor {
  getSource(): string;
  setSource(source: string): void;
  setEnabled(enabled: boolean): void;
  /** Whether an input method is mid-word, when the content must not change. */
  composing(): boolean;
  /** Shows where Zed's cursor is. */
  reveal(offset: number): void;
}

export interface View {
  status(text: string): void;
  notice(text: string): void;
}

const TYPING_PAUSE = 300;

/**
 * Delivers only the newest of a burst of `doc` messages, so that typing quickly
 * in Zed does not queue up a re-render per keystroke.
 */
export function coalesce(deliver: (message: ServerMessage) => void, delay = 40) {
  let latest: ServerMessage | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const drain = () => {
    clearTimeout(timer);
    timer = undefined;
    const message = latest;
    latest = undefined;
    if (message) deliver(message);
  };
  return (message: ServerMessage) => {
    if (message.type !== "doc") {
      drain();
      return deliver(message);
    }
    latest = message;
    timer ??= setTimeout(drain, delay);
  };
}

export class Session {
  private synced: string | null = null; // Zed's text as last confirmed to us
  private version = 0;
  private inflight: { opId: number; text: string } | null = null;
  private lastOp = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private held: ServerMessage[] = [];

  constructor(
    private editor: SyncEditor,
    private view: View,
    private send: (message: ClientMessage) => void,
  ) {}

  /** The user changed the document. */
  input(): void {
    this.view.status("Editing…");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), TYPING_PAUSE);
  }

  flush(): void {
    clearTimeout(this.timer);
    if (this.editor.composing()) return this.input();
    this.release();
    if (this.inflight || this.synced === null) return;
    const text = this.editor.getSource();
    if (text === this.synced) return this.view.status("Synced");
    this.inflight = { opId: ++this.lastOp, text };
    this.view.status("Saving to Zed…");
    this.send({ type: "edit", op_id: this.lastOp, base_version: this.version, edits: diff(this.synced, text) });
  }

  receive(message: ServerMessage): void {
    this.held.push(message);
    if (this.editor.composing()) return this.input();
    this.flush();
  }

  disconnected(status = "Disconnected from Zed. Reconnecting… If this persists, open the editor again from Zed."): void {
    this.held = [];
    this.close(status);
  }

  private release(): void {
    for (const message of this.held.splice(0)) this.handle(message);
  }

  private handle(message: ServerMessage): void {
    switch (message.type) {
      case "doc":
        // While an edit is in flight, its ack or resync carries the news.
        if (this.inflight) return;
        if (this.synced === null) {
          // First load, or a reconnect.
          this.synced = message.text;
          this.version = message.version;
          this.editor.setSource(message.text);
          this.editor.setEnabled(true);
        } else {
          this.adopt(this.synced, message.text, message.version);
        }
        return;
      case "ack":
        if (message.op_id !== this.inflight?.opId) return;
        this.synced = this.inflight.text;
        this.version = message.version;
        this.inflight = null;
        return;
      case "resync": {
        if (message.op_id !== this.inflight?.opId) return;
        // A refused edit is still unsent, so it is merged and retried.
        const base = message.applied ? this.inflight.text : this.synced!;
        this.inflight = null;
        this.adopt(base, message.text, message.version);
        return;
      }
      case "cursor":
        return this.editor.reveal(message.offset);
      case "closed":
        return this.close("Closed in Zed");
    }
  }

  /** Takes Zed's new text, keeping typing it has not seen yet. */
  private adopt(base: string, text: string, version: number): void {
    const result = merge(base, this.editor.getSource(), text);
    this.synced = text;
    this.version = version;
    this.editor.setSource(result.text);
    this.view.notice(result.lost ? "Zed changed the same text; your last browser edit was dropped." : "");
  }

  private close(status: string): void {
    clearTimeout(this.timer);
    this.inflight = null;
    this.synced = null;
    this.editor.setEnabled(false);
    this.view.status(status);
  }
}
