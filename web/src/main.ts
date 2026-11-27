import "@milkdown/crepe/theme/common/style.css";
import "./theme.css";
import { createEditor } from "./editor";
import { coalesce, Session, type ServerMessage } from "./sync";

const element = (id: string) => document.getElementById(id)!;
const statusLine = element("status");
const notice = element("notice");

// The server serves this page at `/doc/<id>?token=…`.
const docId = location.pathname.split("/").pop()!;
const token = new URLSearchParams(location.search).get("token")!;

let socket: WebSocket;
let session: Session | undefined;

const editor = await createEditor(element("editor"), () => session?.input());
editor.setEnabled(false);
session = new Session(
  editor,
  {
    status: (text) => (statusLine.textContent = text),
    notice: (text) => (notice.textContent = text),
  },
  (message) => socket.send(JSON.stringify(message)),
);
editor.view.dom.addEventListener("blur", () => session.flush());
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
