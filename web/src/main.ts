import "@milkdown/crepe/theme/common/style.css";
import "./theme.css";
import { createEditor, stage } from "./editor";
import { exportMenu } from "./export";
import { jumpToAnchor } from "./extensions";
import { lightbox } from "./lightbox";
import { counts, outline } from "./outline";
import { findBar } from "./search";
import { shortcutsDialog } from "./shortcuts";
import { connection } from "./server";
import { switcher } from "./switcher";
import { coalesce, Session, type ServerMessage } from "./sync";

const element = (id: string) => document.getElementById(id)!;
const statusLine = element("status");
const notice = element("notice");

// The server serves this page at `/doc/<id>?token=…`.
const docId = location.pathname.split("/").pop()!;
const token = new URLSearchParams(location.search).get("token")!;
const server = connection(docId, token);

let socket: WebSocket;
let session: Session | undefined;

let noticeTimer = 0;
function flashNotice(message: string) {
  notice.textContent = message;
  clearTimeout(noticeTimer);
  if (message) noticeTimer = window.setTimeout(() => (notice.textContent = ""), 3000);
}

async function openFile(path: string, hash = "", fromRoot = false) {
  session?.flush();
  try {
    const nextId = await server.openDocument(path, fromRoot);
    location.href = `/doc/${nextId}?${new URLSearchParams({ token })}${hash}`;
  } catch (error) {
    flashNotice(`Could not open ${path}: ${error instanceof Error ? error.message : error}`);
  }
}

const frontMatter = element("front-matter") as HTMLDetailsElement;
const frontText = frontMatter.querySelector("textarea")!;

stage("modules loaded");
const editor = await createEditor(element("editor"), () => session?.input(), {
  ...server,
  openLink: (path, hash) => void openFile(path, hash, false),
  onError: (message) => (notice.textContent = message),
});
editor.setEnabled(false);

const showOutline = outline(editor.view, element("outline"), element("outline-toggle") as HTMLButtonElement);
const showCounts = counts(editor.view, element("counts"));
const search = findBar(editor.view, element("find-bar"), element("find-toggle") as HTMLButtonElement);
let pending = 0;
editor.onUpdate(() => {
  search.update();
  // Recounting a long document on every keystroke would slow typing.
  clearTimeout(pending);
  pending = window.setTimeout(() => {
    showOutline();
    showCounts();
  }, 150);
});

const nameButton = element("document-name") as HTMLButtonElement;
const showName = switcher(nameButton, element("document-menu"), docId, token, (path) => openFile(path, "", true));
exportMenu(
  element("export-toggle") as HTMLButtonElement,
  element("export-menu"),
  editor.view.dom,
  () => nameButton.textContent?.trim() || "document",
  () => (sourceMode ? sourceArea.value : editor.getSource()),
  (message) => (notice.textContent = message),
);
lightbox(element("editor"));
shortcutsDialog(element("shortcuts-toggle") as HTMLButtonElement);

// Raw Markdown source mode (Ctrl+Shift+M), synced through the same Session.
const sourceButton = element("source-toggle") as HTMLButtonElement;
const sourceArea = element("source-editor") as HTMLTextAreaElement;
let sourceMode = false;
function setSourceMode(next: boolean) {
  if (next === sourceMode) return;
  sourceMode = next;
  sourceButton.setAttribute("aria-pressed", String(next));
  if (next) {
    search.close();
    sourceArea.value = editor.getSource();
    editorRoot.hidden = true;
    frontMatter.hidden = true;
    sourceArea.hidden = false;
    sourceArea.focus();
  } else {
    editor.setSource(sourceArea.value);
    showFrontMatter();
    sourceArea.hidden = true;
    editorRoot.hidden = false;
    showOutline();
    showCounts();
    editor.view.focus();
  }
}
sourceButton.addEventListener("click", () => setSourceMode(!sourceMode));
sourceArea.addEventListener("input", () => session?.input());
sourceArea.addEventListener("blur", () => session?.flush());
sourceArea.addEventListener("keydown", (event) => {
  if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    const start = sourceArea.selectionStart;
    const end = sourceArea.selectionEnd;
    sourceArea.setRangeText("  ", start, end, "end");
    session?.input();
  }
});
document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "m") {
    event.preventDefault();
    setSourceMode(!sourceMode);
  }
});

// Reading width toggle (Normal / Wide), persisted in localStorage.
const WIDTH_KEY = "markdown-studio.width";
const editorRoot = element("editor");
const widthButton = element("width-toggle") as HTMLButtonElement;
function applyWidth(wide: boolean, remember: boolean) {
  editorRoot.classList.toggle("wide", wide);
  widthButton.setAttribute("aria-pressed", String(wide));
  widthButton.title = wide ? "Use normal reading width" : "Use wide reading width";
  if (remember) localStorage.setItem(WIDTH_KEY, wide ? "wide" : "normal");
}
applyWidth(localStorage.getItem(WIDTH_KEY) === "wide", false);
widthButton.addEventListener("click", () => applyWidth(!editorRoot.classList.contains("wide"), true));

// Theme toggle (Auto / Light / Dark), persisted in localStorage.
type ThemeMode = "auto" | "light" | "dark";
const THEME_KEY = "markdown-studio.theme";
const themeButton = element("theme-toggle") as HTMLButtonElement;
const THEME_CYCLE: ThemeMode[] = ["auto", "light", "dark"];
const THEME_LABELS: Record<ThemeMode, string> = { auto: "Auto", light: "Light", dark: "Dark" };
function applyTheme(mode: ThemeMode, remember: boolean) {
  if (mode === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
  themeButton.textContent = THEME_LABELS[mode];
  themeButton.title = `Theme: ${THEME_LABELS[mode]} (click to switch)`;
  if (remember) localStorage.setItem(THEME_KEY, mode);
  editor.refreshTheme();
}
const savedTheme = localStorage.getItem(THEME_KEY);
let currentTheme: ThemeMode = savedTheme === "light" || savedTheme === "dark" ? savedTheme : "auto";
applyTheme(currentTheme, false);
themeButton.addEventListener("click", () => {
  currentTheme = THEME_CYCLE[(THEME_CYCLE.indexOf(currentTheme) + 1) % THEME_CYCLE.length]!;
  applyTheme(currentTheme, true);
});

let jumpedInitialHash = false;
session = new Session(
  {
    ...editor,
    getSource: () => (sourceMode ? sourceArea.value : editor.getSource()),
    setSource(source) {
      if (sourceMode) {
        if (sourceArea.value !== source) sourceArea.value = source;
      } else {
        editor.setSource(source);
        showFrontMatter();
      }
      void showName();
      if (!jumpedInitialHash && location.hash) {
        jumpedInitialHash = true;
        requestAnimationFrame(() => jumpToAnchor(editor.view, location.hash));
      }
    },
    setEnabled(enabled) {
      editor.setEnabled(enabled);
      frontText.disabled = !enabled;
      sourceArea.disabled = !enabled;
    },
    composing: () => (!sourceMode && editor.composing()),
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

// Ctrl/Cmd+S flushes pending edits to Zed instead of opening the browser's Save Page dialog.
document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "s") {
    event.preventDefault();
    session?.flush();
    flashNotice("Synced to Zed (save in Zed to write to disk)");
  }
});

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
