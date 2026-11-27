import "@milkdown/crepe/theme/common/style.css";
import "./theme.css";
import { createEditor } from "./editor";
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

const editor = await createEditor(element("editor"), () => session?.input(), {
  ...connection(docId, token),
  onError: (message) => (notice.textContent = message),
});
editor.setEnabled(false);
session = new Session(
  {
    ...editor,
    setSource(source) {
      editor.setSource(source);
      showFrontMatter();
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

function connect() {
  const query = new URLSearchParams({ doc: docId, token });
  socket = new WebSocket(`ws://${location.host}/ws?${query}`);
  let open = true;
  const receive = coalesce((message) => open && session!.receive(message));
  socket.onmessage = (event) => receive(JSON.parse(event.data) as ServerMessage);
  socket.onclose = () => {
    open = false;
    session!.disconnected();
    setTimeout(connect, 2000);
  };
}
connect();
