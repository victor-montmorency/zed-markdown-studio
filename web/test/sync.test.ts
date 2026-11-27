import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coalesce, Session, type ClientMessage, type ServerMessage } from "../src/sync";

function setup() {
  const editor = {
    text: "",
    enabled: false,
    busy: false,
    getSource: () => editor.text,
    setSource: (s: string) => void (editor.text = s),
    setEnabled: (e: boolean) => void (editor.enabled = e),
    composing: () => editor.busy,
    reveal: () => {},
  };
  const sent: ClientMessage[] = [];
  let notice = "";
  const session = new Session(editor, { status: () => {}, notice: (n) => (notice = n) }, (m) => sent.push(m));
  session.receive({ type: "doc", text: "one two", version: 1 });
  const type = (text: string) => {
    editor.text = text;
    session.input();
    vi.advanceTimersByTime(400);
  };
  return { editor, session, sent, type, notice: () => notice };
}

describe("Session", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends one edit at a time", () => {
    const { session, sent, type } = setup();
    type("one! two");
    type("one!! two");
    expect(sent).toHaveLength(1);
    session.receive({ type: "ack", op_id: 1, version: 2 });
    expect(sent[1]).toEqual({ type: "edit", op_id: 2, base_version: 2, edits: [{ start: 4, end: 4, text: "!" }] });
  });

  it("merges typing with a change from Zed and retries", () => {
    const { editor, session, sent, type } = setup();
    type("one! two");
    session.receive({ type: "resync", op_id: 1, applied: false, text: "one two three", version: 2 });
    expect(editor.text).toBe("one! two three");
    expect(sent[1]).toMatchObject({ base_version: 2, edits: [{ start: 3, end: 3, text: "!" }] });
  });

  it("waits for the input method", () => {
    const { editor, session } = setup();
    editor.busy = true;
    session.receive({ type: "doc", text: "changed", version: 2 });
    expect(editor.text).toBe("one two");
    editor.busy = false;
    vi.advanceTimersByTime(400);
    expect(editor.text).toBe("changed");
  });

  it("reports a dropped edit", () => {
    const { editor, session, notice } = setup();
    editor.text = "ONE two";
    session.receive({ type: "doc", text: "uno two", version: 2 });
    expect(editor.text).toBe("uno two");
    expect(notice()).toContain("dropped");
  });

  it("locks the editor when the document closes", () => {
    const { editor, session } = setup();
    session.receive({ type: "closed" });
    expect(editor.enabled).toBe(false);
  });
});

describe("coalesce", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("delivers the newest document of a burst, before anything that follows", () => {
    const seen: ServerMessage[] = [];
    const receive = coalesce((m) => seen.push(m));
    receive({ type: "doc", text: "a", version: 1 });
    receive({ type: "doc", text: "ab", version: 2 });
    receive({ type: "closed" });
    vi.advanceTimersByTime(100);
    expect(seen).toEqual([{ type: "doc", text: "ab", version: 2 }, { type: "closed" }]);
  });
});
