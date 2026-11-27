import "@milkdown/crepe/theme/common/style.css";
import "./theme.css";
import { createEditor, stage } from "./editor";
import { counts, outline } from "./outline";
import { switcher } from "./switcher";
import { connection } from "./server";
import { coalesce, Session, type ServerMessage } from "./sync";

const element = (id: string) => document.getElementById(id)!;
const statusLine = element("status");
const notice = element("notice");

// The server serves this page at `/doc/<id>?token=…`.
const docId = location.pathname.split("/").pop()!;
const token = new URLSearchParams(location.search).get("token")!;

let socket: WebSocket;
let session: Session | undefined;

const frontMatter = element("front-matter") as HTMLDetailsElement;
const frontText = frontMatter.querySelector("textarea")!;

stage("modules loaded");
const editor = await createEditor(element("editor"), () => session?.input(), {
  ...connection(docId, token),
  onError: (message) => (notice.textContent = message),
});
editor.setEnabled(false);

const showOutline = outline(editor.view, element("outline"), element("outline-toggle") as HTMLButtonElement);
const showCounts = counts(editor.view, element("counts"));
let pending = 0;
editor.onUpdate(() => {
  // Recounting a long document on every keystroke would slow typing.
  clearTimeout(pending);
  pending = window.setTimeout(() => {
    showOutline();
    showCounts();
  }, 150);
});
const showName = switcher(element("document-name") as HTMLButtonElement, element("document-menu"), docId, token);
session = new Session(
  {
    ...editor,
    setSource(source) {
      editor.setSource(source);
      showFrontMatter();
      void showName();
    },
    setEnabled(enabled) {
      editor.setEnabled(enabled);
      frontText.disabled = !enabled;
    },
  },
  {
    status: (text) => (statusLine.textContent = text),
    notice: (text) => (notice.textContent = text),
  },
  (message) => socket.send(JSON.stringify(message)),
);
function showFrontMatter() {
  const text = editor.getFrontMatter();
  frontMatter.hidden = text === null;
  // Assigning the same value would still move the cursor.
  if (text !== null && frontText.value !== text) {
    frontText.value = text;
    frontText.rows = Math.min(20, text.split("\n").length + 1);
  }
}
frontText.addEventListener("input", () => editor.setFrontMatter(frontText.value));
frontText.addEventListener("blur", () => session.flush());
editor.view.dom.addEventListener("blur", () => session.flush());
// Alt+click shows the clicked block in Zed.
editor.view.dom.addEventListener("click", (event) => {
  if (!event.altKey) return;
  const hit = editor.view.posAtCoords({ left: event.clientX, top: event.clientY });
  const offset = hit && editor.offsetAt(hit.pos);
  if (offset !== null && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "reveal", offset }));
  }
});
editor.view.dom.addEventListener("compositionend", () => session.input());

/**
 * Connects once the server answers a plain request. Failed WebSocket attempts
 * make Firefox delay every later one to the same address, other tabs' too, so
 * they are avoided: an unreachable server is retried less and less often, and
 * an expired link not at all.
 */
let delay = 1000;
async function connect() {
  stage("connecting");
  let answer: number;
  try {
    answer = (await fetch(`/s/${token}/ping`, { cache: "no-store" })).status;
  } catch {
    answer = 0;
  }
  if (answer === 403) {
    session!.disconnected("This editor link has expired. Open the editor again from Zed.");
    return;
  }
  if (answer !== 204) {
    setTimeout(connect, delay);
    delay = Math.min(delay * 2, 30_000);
    return;
  }

  const query = new URLSearchParams({ doc: docId, token });
  socket = new WebSocket(`ws://${location.host}/ws?${query}`);
  let open = true;
  const receive = coalesce((message) => open && session!.receive(message));
  // A connection that hangs is given up on.
  const timeout = setTimeout(() => socket.close(), 10_000);
  socket.onopen = () => {
    clearTimeout(timeout);
    delay = 1000;
    stage("connected");
  };
  socket.onmessage = (event) => receive(JSON.parse(event.data) as ServerMessage);
  socket.onclose = () => {
    clearTimeout(timeout);
    open = false;
    session!.disconnected();
    setTimeout(connect, delay);
    delay = Math.min(delay * 2, 30_000);
  };
}
void connect();
