// End to end in a real browser: the built server, a simulated Zed on stdio and
// a headless Chromium-based browser driven over its debugging protocol.
// Run with `make browser-test`; set CHROME to choose the browser.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const shots = join(repo, "target/browser-test");
mkdirSync(shots, { recursive: true });
const chrome =
  process.env.CHROME ??
  ["chromium", "chromium-browser", "google-chrome", "brave-browser"].find((c) => spawnSync("which", [c]).status === 0);
if (!chrome) throw new Error("no Chromium-based browser found; set CHROME");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return;
  throw new Error("timed out waiting for " + what);
}

const workspace = mkdtempSync(join(tmpdir(), "mds-browser-"));
const profile = mkdtempSync(join(tmpdir(), "mds-profile-"));
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGP8z8Dwn4EImBhIAACWNgIGTVDJ3gAAAABJRU5ErkJggg==";
mkdirSync(join(workspace, "img"));
writeFileSync(join(workspace, "img/dot one.png"), Buffer.from(PNG, "base64"));

const original = `---
title: Browser test
---

${readFileSync(join(repo, "web/test/demo.md"), "utf8")}
Math $a^2$ here.

![local](img/dot%20one.png)

$$
E = mc^2
$$

## Filler section

${Array.from({ length: 40 }, (_, i) => `Filler paragraph ${i}.`).join("\n\n")}

Last _line_.
`;
const URI = pathToFileURL(join(workspace, "x.md")).href;

// --- A simulated Zed ---
let text = original;
let version = 0;
let url;
let initialized = false;
const history = [text];
const shown = [];
const server = spawn(join(repo, "target/debug/markdown-studio-lsp"), [], {
  // Keep the saved token away from the user's own.
  env: { ...process.env, XDG_CACHE_HOME: join(workspace, "cache") },
});
const send = (message) => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};
const offset = (s, p) => s.split("\n").slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
function change(next) {
  history[++version] = text = next;
  send({
    method: "textDocument/didChange",
    params: { textDocument: { uri: URI, version }, contentChanges: [{ text }] },
  });
}
let buffer = Buffer.alloc(0);
server.stdout.on("data", (data) => {
  buffer = Buffer.concat([buffer, data]);
  for (;;) {
    const head = buffer.indexOf("\r\n\r\n");
    if (head < 0) return;
    const length = +/Content-Length: (\d+)/.exec(buffer.subarray(0, head))[1];
    if (buffer.length < head + 4 + length) return;
    const m = JSON.parse(buffer.subarray(head + 4, head + 4 + length));
    buffer = buffer.subarray(head + 4 + length);
    if (m.id === 1 && m.result) initialized = true;
    if (m.params?.message?.startsWith("Editor: ")) url = m.params.message.slice(8);
    if (m.method === "window/showDocument") {
      shown.push(m.params);
      // When the browser asks Zed to open another workspace file, open it in the simulated Zed.
      if (!m.params.selection && m.params.uri !== URI) {
        const filePath = new URL(m.params.uri).pathname;
        if (existsSync(filePath)) {
          send({
            method: "textDocument/didOpen",
            params: { textDocument: { uri: m.params.uri, languageId: "markdown", version: 0, text: readFileSync(filePath, "utf8") } },
          });
        }
      }
      send({ id: m.id, result: { success: true } });
    }
    if (m.method === "workspace/applyEdit") {
      const doc = m.params.edit.documentChanges[0];
      const base = history[doc.textDocument.version];
      let next = base;
      for (const e of [...doc.edits].reverse()) {
        next = next.slice(0, offset(base, e.range.start)) + e.newText + next.slice(offset(base, e.range.end));
      }
      change(next);
      send({ id: m.id, result: { applied: true } });
    }
  }
});

// --- The browser ---
const browser = spawn(chrome, [
  "--headless=new",
  "--remote-debugging-port=0",
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--disable-component-update",
  "--disable-background-networking",
  "--window-size=1100,1100",
  "about:blank",
]);
const problems = [];
let cdp;
let dragHook;

async function connect() {
  const host = await new Promise((resolve) =>
    browser.stderr.on("data", (d) => {
      const m = /DevTools listening on ws:\/\/([^/]+)/.exec(d);
      if (m) resolve(m[1]);
    }),
  );
  const pages = await (await fetch(`http://${host}/json`)).json();
  const ws = new WebSocket(pages.find((p) => p.type === "page").webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (event) => {
    const m = JSON.parse(event.data);
    if (m.id) return waiting.get(m.id)(m);
    if (m.method === "Input.dragIntercepted") dragHook?.(m.params.data);
    if (m.method === "Runtime.exceptionThrown") problems.push(m.params.exceptionDetails.exception?.description);
    if (m.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(m.params.type)) {
      problems.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
    }
    if (m.method === "Log.entryAdded" && ["error", "warning"].includes(m.params.entry.level)) {
      problems.push(`${m.params.entry.text} ${m.params.entry.url ?? ""}`);
    }
  };
  cdp = async (method, params = {}) => {
    const reply = await new Promise((r) => {
      waiting.set(++id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  };
}

async function js(expression) {
  const { result, exceptionDetails } = await cdp("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? expression);
  return result.value;
}
const shot = async (name) =>
  writeFileSync(join(shots, `${name}.png`), Buffer.from((await cdp("Page.captureScreenshot")).data, "base64"));
const type = (inserted) => cdp("Input.insertText", { text: inserted });
async function press(key, code, text) {
  for (const type of ["keyDown", "keyUp"]) {
    await cdp("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, text: type === "keyDown" ? text : undefined });
  }
}
async function click(selector, modifiers = 0) {
  const at = await js(`(() => { const e = ${selector}; e.scrollIntoView({ block: "center" });
    const r = e.getBoundingClientRect(); return { x: r.x + Math.min(r.width / 2, 20), y: r.y + r.height / 2 } })()`);
  await sleep(100);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp("Input.dispatchMouseEvent", { type, ...at, modifiers, button: "left", clickCount: 1 });
  }
}
/** Puts the cursor after the first occurrence of `word`. */
async function cursorAfter(word) {
  await js(`(() => {
    const root = document.querySelector(".ProseMirror");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode()); ) {
      const i = n.data.indexOf(${JSON.stringify(word)});
      if (i < 0) continue;
      root.focus();
      n.parentElement.scrollIntoView({ block: "center" });
      getSelection().collapse(n, i + ${word.length});
      return;
    }
    throw new Error("no text " + ${JSON.stringify(word)});
  })()`);
  await sleep(100);
}
const editorText = () => js(`document.querySelector(".ProseMirror").textContent`);
const passed = (what) => console.log("ok", what);

async function main() {
  await connect();
  send({
    id: 1,
    method: "initialize",
    params: {
      capabilities: {},
      rootUri: pathToFileURL(workspace).href,
      initializationOptions: { preview: { port: 0, open_browser: false } },
    },
  });
  await until("initialize", () => initialized);
  send({ method: "textDocument/didOpen", params: { textDocument: { uri: URI, languageId: "markdown", version, text } } });
  const other = pathToFileURL(join(workspace, "notes", "other.md")).href;
  send({ method: "textDocument/didOpen", params: { textDocument: { uri: other, languageId: "markdown", version: 0, text: "# Other file\n" } } });
  send({ id: 2, method: "workspace/executeCommand", params: { command: "markdownStudio.openEditor", arguments: [URI] } });
  await until("the editor URL", () => url);
  for (const domain of ["Runtime", "Log", "Page"]) await cdp(domain + ".enable");
  const theme = (value) => cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
  await theme("light");
  await cdp("Page.navigate", { url });
  await until("the document", async () => (await js(`document.getElementById("status")?.textContent`)) === "Synced");

  await until("the diagram", () => js(`!!document.querySelector(".preview svg[id^=mermaid]")`));
  await until("the local image", () => js(`document.querySelector(".ProseMirror img[alt=local]")?.naturalWidth === 4`));
  assert.ok(await js(`!!document.querySelector(".preview .katex")`));
  await sleep(500);
  await shot("light");
  assert.strictEqual(text, original, "opening must not edit");
  passed("renders diagrams, math and local images without editing");

  // Outline, counts and the document menu.
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1300, height: 1000, deviceScaleFactor: 1, mobile: false });
  await js(`localStorage.clear()`);
  await cdp("Page.reload");
  await until("reload", async () => (await js(`document.getElementById("status")?.textContent`)) === "Synced");
  await until("outline", async () => (await js(`[...document.querySelectorAll("#outline a")].map((a) => a.textContent).join("|")`)) === "Demo document|Filler section");
  assert.match(await js(`document.getElementById("counts").textContent`), /^\d+ words · \d+ min read$/);
  await click(`[...document.querySelectorAll("#outline a")][1]`);
  await until("the jump", () => js(`(() => { const h = [...document.querySelectorAll(".ProseMirror h2")].find((h) => h.textContent === "Filler section"); const t = h.getBoundingClientRect().top; return t > 30 && t < 120 })()`));
  await until("the current section", () => js(`document.querySelector("#outline a[aria-current]")?.textContent === "Filler section"`));
  assert.strictEqual(await js(`document.title`), "x.md · Markdown Studio");
  await click(`document.getElementById("document-name")`);
  await until("the menu", async () => (await js(`[...document.querySelectorAll("#document-menu a")].map((a) => a.textContent).join("|")`)) === "other.mdnotes/other.md|x.md");
  await shot("outline-and-menu");
  await js(`scrollTo(0, 0); document.activeElement.blur()`);
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until("the menu to close", () => js(`document.getElementById("document-menu").hidden`));
  assert.strictEqual(text, original, "none of this edits");
  passed("outline, word count and document menu");

  // The block handle: a click leaves a cursor, a drag moves the block.
  const paragraph = (start) => `[...document.querySelectorAll(".ProseMirror > p")].find((p) => p.textContent.startsWith(${JSON.stringify(start)}))`;
  async function handleOf(start) {
    const at = await js(`(() => { const p = ${paragraph(start)}; p.scrollIntoView({ block: "center" }); const r = p.getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 } })()`);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
    await sleep(300);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x + 4, y: at.y });
    await until("the handle", () => js(`document.querySelector(".milkdown-block-handle")?.dataset.show === "true"`));
    await sleep(300);
    return js(`(() => { const items = document.querySelectorAll(".milkdown-block-handle .operation-item"); const r = items[items.length - 1].getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`);
  }
  let grip = await handleOf("Filler paragraph 3.");
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...grip, button: "left", clickCount: 1 });
  await sleep(100);
  // Text selected elsewhere in the editor is not drawn while the handle is held.
  const drawn = await js(`(() => { const p = ${paragraph("Filler paragraph 3.")}; return getComputedStyle(p, "::selection").backgroundColor })()`);
  assert.match(drawn, /rgba\(0, 0, 0, 0\)|transparent/, drawn);
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...grip, button: "left", clickCount: 1 });
  await until("the highlight to return", () => js(`!document.getElementById("editor").classList.contains("handle-held")`));
  await until("a plain cursor", () => js(`getSelection().isCollapsed && !document.querySelector(".ProseMirror-selectednode")`));
  passed("clicking the block handle leaves no highlight");

  grip = await handleOf("Filler paragraph 1.");
  const target = await js(`(() => { const r = ${paragraph("Filler paragraph 4.")}.getBoundingClientRect(); return { x: r.x + 40, y: r.bottom - 3 } })()`);
  await cdp("Input.setInterceptDrags", { enabled: true });
  const intercepted = new Promise((resolve) => (dragHook = resolve));
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...grip, button: "left", clickCount: 1 });
  for (let i = 1; i <= 5; i++) await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: grip.x + i * 10, y: grip.y + i * 10, button: "left", buttons: 1 });
  const data = await intercepted;
  for (const type of ["dragEnter", "dragOver", "drop"]) await cdp("Input.dispatchDragEvent", { type, ...target, data });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...target, button: "left", clickCount: 1 });
  await cdp("Input.setInterceptDrags", { enabled: false });
  await until("the move", () => text.includes("Filler paragraph 0.\n\nFiller paragraph 2.\n\nFiller paragraph 3.\n\nFiller paragraph 4.\n\nFiller paragraph 1.\n\nFiller paragraph 5."));
  await sleep(300);
  assert.ok(await js(`getSelection().isCollapsed && !document.querySelector(".ProseMirror-selectednode")`), "highlight after the drop");
  passed("dragging a block by its handle moves it");
  // Zed puts it back, so the steps below start from the original.
  change(original);
  await until("the restore", async () => (await js(`${paragraph("Filler paragraph 0.")}.nextElementSibling.textContent`)) === "Filler paragraph 1.");
  await sleep(500);

  // Table handles: dragging a row and then a column reorders the table.
  change(original.replace("| 1        | 2        |", "| 1        | 2        |\n| 3        | 4        |"));
  await until("the two-row table", async () => (await js(`document.querySelectorAll(".milkdown-table-block tbody.content-dom tr").length`)) === 3);
  await sleep(200);
  async function dragTable(cellText, role, targetText) {
    const cellInfo = (label) =>
      js(`(() => { const c = [...document.querySelectorAll(".milkdown-table-block tbody.content-dom td, .milkdown-table-block tbody.content-dom th")].find((el) => el.textContent === ${JSON.stringify(label)}); c.scrollIntoView({ block: "center" }); const r = c.getBoundingClientRect(); const tb = c.closest(".milkdown-table-block"); const idx = [...document.querySelectorAll(".milkdown-table-block")].indexOf(tb); return { x: r.x + r.width / 2, y: r.y + r.height / 2, tableIndex: idx } })()`);
    const src = await cellInfo(cellText);
    const handleExpr = `document.querySelectorAll(".milkdown-table-block")[${src.tableIndex}]?.querySelector('[data-role="${role}"]')`;
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: src.x, y: src.y });
    await sleep(150);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: src.x + 2, y: src.y });
    await until(`table ${role}`, () => js(`${handleExpr}?.dataset.show === "true"`));
    await sleep(150);
    const handle = await js(`(() => { const r = ${handleExpr}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`);
    const dst = await cellInfo(targetText);
    await cdp("Input.setInterceptDrags", { enabled: true });
    const grabbed = new Promise((resolve) => (dragHook = resolve));
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...handle });
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...handle, button: "left", clickCount: 1 });
    for (let i = 1; i <= 5; i++) {
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: handle.x + i * 6, y: handle.y + i * 6, button: "left", buttons: 1 });
      await sleep(25);
    }
    const dragData = await grabbed;
    assert.ok(dragData.items.some((item) => item.mimeType === "application/x-milkdown-table"), "table drag carries data for Firefox");
    for (const type of ["dragEnter", "dragOver", "dragOver", "drop"]) {
      await cdp("Input.dispatchDragEvent", { type, x: dst.x, y: dst.y, data: dragData });
      await sleep(50);
    }
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: dst.x, y: dst.y, button: "left", clickCount: 1 });
    await js(`${handleExpr}?.dispatchEvent(new DragEvent("dragend", { bubbles: true }))`);
    await cdp("Input.setInterceptDrags", { enabled: false });
  }
  await dragTable("1", "row-drag-handle", "3");
  await until("the row move", () => /\| 3\s+\| 4\s+\|\n\| 1\s+\| 2\s+\|/.test(text));
  // Dragging a column immediately afterwards while the moved row is still selected.
  await dragTable("Column A", "col-drag-handle", "Column B");
  await until("the column move", () => /\| Column B \| Column A \|\n\| -+ \| -+ \|\n\| 4\s+\| 3\s+\|\n\| 2\s+\| 1\s+\|/.test(text));
  passed("dragging table rows and columns reorders them");

  // Cross-table dragging: move a row, a column, and a cell across two different tables.
  change(
    original.replace(
      "| Column A | Column B |\n| -------- | -------- |\n| 1        | 2        |",
      "| A1 | A2 |\n| -- | -- |\n| r1 | r2 |\n| r3 | r4 |\n\n| B1 | B2 |\n| -- | -- |\n| b1 | b2 |",
    ),
  );
  await until("two tables", () => js(`document.querySelectorAll(".milkdown-table-block").length === 2`));
  await js(`document.querySelector(".milkdown-table-block").scrollIntoView({ block: "center" })`);
  await sleep(250);
  // Drag row "r1" from Table 0 onto Table 1's row "b1".
  await dragTable("r1", "row-drag-handle", "b1");
  await until("cross-table row move", () => /\| B1\s+\| B2\s+\|\n\| :?-+:?\s*\| :?-+:?\s*\|\n(?:[\s\S]*)\| r1\s+\| r2\s+\|/.test(text) && !/\| r1\s+\| r2\s+\|\n\| r3/.test(text));
  // Drag row "r1" back UP from Table 1 onto Table 0 (reverse direction + consecutive cross-table drag).
  await dragTable("r1", "row-drag-handle", "r3");
  await until("reverse cross-table row move", () => /\| A1\s+\| A2\s+\|\n\| :?-+:?\s*\| :?-+:?\s*\|\n(?:[\s\S]*)\| r1\s+\| r2\s+\|/.test(text));
  // Move "r1" back to Table 1 so the remaining column/cell checks run on the expected tables.
  await dragTable("r1", "row-drag-handle", "b1");
  await until("second cross-table row move", () => /\| B1\s+\| B2\s+\|\n\| :?-+:?\s*\| :?-+:?\s*\|\n(?:[\s\S]*)\| r1\s+\| r2\s+\|/.test(text));
  // Drag column "A2" from Table 0 onto Table 1's header "B2".
  await dragTable("A2", "col-drag-handle", "B2");
  await until("cross-table col move", () => /\| B1\s+\| (?:B2\s+\| A2|A2\s+\| B2)\s+\|/.test(text));
  // Drag single cell "r3" from Table 0 onto Table 1's cell "b1" (swap).
  {
    const srcCell = await js(`(() => { const r = [...document.querySelectorAll("tbody.content-dom td")].find((c) => c.textContent === "r3").getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`);
    const dstCell = await js(`(() => { const r = [...document.querySelectorAll("tbody.content-dom td")].find((c) => c.textContent === "b1").getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...srcCell });
    await sleep(150);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: srcCell.x + 2, y: srcCell.y });
    await until("cell handle", () => js(`document.querySelector(".cell-drag-handle")?.dataset.show === "true"`));
    const gripCell = await js(`(() => { const r = document.querySelector(".cell-drag-handle").getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`);
    await cdp("Input.setInterceptDrags", { enabled: true });
    const started = new Promise((resolve) => (dragHook = resolve));
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...gripCell });
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...gripCell, button: "left", clickCount: 1 });
    for (let i = 1; i <= 5; i++) await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: gripCell.x + i * 6, y: gripCell.y + i * 6, button: "left", buttons: 1 });
    const dragData = await started;
    assert.ok(dragData.items.length > 0, "cell drag data for Firefox");
    for (const type of ["dragEnter", "dragOver", "dragOver", "drop"]) {
      await cdp("Input.dispatchDragEvent", { type, ...dstCell, data: dragData });
      await sleep(50);
    }
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...dstCell, button: "left", clickCount: 1 });
    await js(`document.querySelector(".cell-drag-handle").dispatchEvent(new DragEvent("dragend", { bubbles: true }))`);
    await cdp("Input.setInterceptDrags", { enabled: false });
  }
  await until("cross-table cell swap", () => /\| A1\s+\|\n\| :?-+:?\s*\|\n\| b1\s+\|/.test(text) && /\| r3\s+\|/.test(text));
  passed("dragging rows, columns and cells across different tables works");

  change(original);
  await until("the table restore", async () => (await js(`document.querySelectorAll(".milkdown-table-block").length === 1 && document.querySelectorAll(".milkdown-table-block tbody.content-dom tr").length === 2`)));
  await sleep(500);

  // Right-side block delete button: appears on the right and deletes the block.
  const delAt = await js(`(() => { const p = ${paragraph("Filler paragraph 2.")}; p.scrollIntoView({ block: "center" }); const r = p.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), right: r.right } })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: delAt.x, y: delAt.y });
  await sleep(150);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: delAt.x + 5, y: delAt.y });
  await until("delete button", () => js(`document.querySelector(".block-delete-button")?.dataset.show === "true"`));
  const delBtn = await js(`(() => { const r = document.querySelector(".block-delete-button").getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), left: r.left } })()`);
  assert.ok(delBtn.left >= delAt.right, "delete button sits to the right of the block");
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: delBtn.x, y: delBtn.y });
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: delBtn.x, y: delBtn.y, button: "left", clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: delBtn.x, y: delBtn.y, button: "left", clickCount: 1 });
  await until("the block deletion", () => !text.includes("Filler paragraph 2."));
  passed("right-side block delete button removes the hovered block");
  change(original);
  await until("delete restore", () => js(`!!${paragraph("Filler paragraph 2.")}`));
  await sleep(400);

  // Find & Replace (Ctrl+F / Ctrl+H).
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "f", code: "KeyF", modifiers: 2, windowsVirtualKeyCode: 70 });
  await until("find bar", () => js(`!document.getElementById("find-bar").hidden`));
  await type("Filler paragraph 10");
  await until("match count", async () => (await js(`document.getElementById("find-count").textContent`)) === "1 / 1");
  assert.ok(await js(`!!document.querySelector(".search-match-active")`));
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "h", code: "KeyH", modifiers: 2, windowsVirtualKeyCode: 72 });
  await until("replace row", () => js(`!document.getElementById("find-replace-row").hidden`));
  await type("Replaced paragraph 10");
  await click(`document.getElementById("find-replace-one")`);
  await until("the replacement", () => text.includes("Replaced paragraph 10."));
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until("find bar closes", () => js(`document.getElementById("find-bar").hidden && !document.querySelector(".search-match")`));
  passed("find and replace highlights and updates the document");
  change(original);
  await until("find restore", () => js(`!!${paragraph("Filler paragraph 10.")}`));
  await sleep(400);

  // GFM callouts and working #heading anchor links.
  change(original.replace("Last _line_.", "> [!NOTE]\n> Watch out.\n\n[Jump to filler](#filler-section)\n\nLast _line_."));
  await until("callout decoration", () => js(`!!document.querySelector("blockquote.callout.callout-note .callout-tag")`));
  await js(`scrollTo(0, 0)`);
  await js(`(() => { const a = [...document.querySelectorAll(".ProseMirror a")].find((a) => a.getAttribute("href") === "#filler-section"); a.scrollIntoView({ block: "center" }); a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true })); })()`);
  await until("anchor jump", () => js(`(() => { const h = [...document.querySelectorAll(".ProseMirror h2")].find((h) => h.textContent === "Filler section"); const t = h.getBoundingClientRect().top; return t > 20 && t < 160 })()`));
  passed("GFM callouts render and #heading links jump");
  change(original);
  await until("callout restore", () => js(`!document.querySelector("blockquote.callout")`));
  await sleep(400);

  // Workspace file browser in switcher, Ctrl+S flush, and Export menu.
  writeFileSync(join(workspace, "extra.md"), "# Extra workspace note\n");
  await click(`document.getElementById("document-name")`);
  await until("workspace file listed", () => js(`[...document.querySelectorAll("#document-menu button.workspace-file")].some((b) => b.textContent.includes("extra.md"))`));
  // Also verify POST /s/<token>/open opens extra.md in Zed and returns its doc id.
  const openedId = await js(`(async () => {
    const token = new URLSearchParams(location.search).get("token");
    const docId = Number(location.pathname.split("/").pop());
    const r = await fetch("/s/" + token + "/open", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ doc: docId, path: "extra.md", from_root: true }) });
    return r.ok ? (await r.json()).id : null;
  })()`);
  assert.ok(openedId && openedId !== "0", "POST /open should return a doc id for extra.md");
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until("switcher closes", () => js(`document.getElementById("document-menu").hidden`));
  // Clear `shown` so the later Alt+click test checks only the reveal call.
  shown.length = 0;
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "s", code: "KeyS", modifiers: 2, windowsVirtualKeyCode: 83 });
  await until("Ctrl+S notice", async () => (await js(`document.getElementById("notice").textContent`)).includes("Synced to Zed"));
  await click(`document.getElementById("export-toggle")`);
  await until("export menu", () => js(`!document.getElementById("export-menu").hidden && document.querySelectorAll("#export-menu button").length === 4`));
  await click(`document.getElementById("export-html")`);
  await until("export notice", async () => (await js(`document.getElementById("notice").textContent`)).includes("Exported x.html"));
  passed("workspace file browser, Ctrl+S and export menu");

  // Alt+Up/Down block reordering, width/theme toggles (live Mermaid repaint), and image lightbox.
  await cursorAfter("Filler paragraph 2.");
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowUp", code: "ArrowUp", modifiers: 1, windowsVirtualKeyCode: 38 });
  await until("Alt+Up move", () => text.includes("Filler paragraph 0.\n\nFiller paragraph 2.\n\nFiller paragraph 1."));
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", modifiers: 1, windowsVirtualKeyCode: 40 });
  await until("Alt+Down restore", () => text.includes("Filler paragraph 0.\n\nFiller paragraph 1.\n\nFiller paragraph 2."));
  await click(`document.getElementById("width-toggle")`);
  assert.ok(await js(`document.getElementById("editor").classList.contains("wide")`));
  await click(`document.getElementById("width-toggle")`);
  const beforeSvgId = await js(`document.querySelector(".preview svg[id^=mermaid]")?.id`);
  // Cycle Auto -> Light -> Dark and verify Mermaid re-renders live.
  await click(`document.getElementById("theme-toggle")`);
  await click(`document.getElementById("theme-toggle")`);
  assert.strictEqual(await js(`document.documentElement.dataset.theme`), "dark");
  await until("mermaid dark repaint", async () => {
    const nextId = await js(`document.querySelector(".preview svg[id^=mermaid]")?.id`);
    return !!nextId && nextId !== beforeSvgId;
  });
  // Cycle back Dark -> Auto.
  await click(`document.getElementById("theme-toggle")`);
  assert.strictEqual(await js(`document.documentElement.dataset.theme ?? ""`), "");
  await js(`document.querySelector(".ProseMirror img[alt=local]").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }))`);
  await until("lightbox opens", () => js(`document.getElementById("lightbox")?.open === true && !!document.querySelector("#lightbox img")`));
  await click(`document.querySelector("#lightbox .lightbox-close")`);
  await until("lightbox closes", () => js(`document.getElementById("lightbox")?.open === false`));
  passed("Alt+Up/Down reorder, width/theme toggles with live diagram repaint, and lightbox");

  // Raw Markdown source mode (Ctrl+Shift+M) and keyboard shortcuts dialog (Ctrl+/).
  await click(`document.getElementById("source-toggle")`);
  await until("source mode opens", () => js(`!document.getElementById("source-editor").hidden && document.getElementById("editor").hidden`));
  await js(`(() => { const s = document.getElementById("source-editor"); s.value = s.value.replace("Filler paragraph 5.", "Source edited 5."); s.dispatchEvent(new Event("input")); })()`);
  await until("source edit synced", () => text.includes("Source edited 5."));
  await click(`document.getElementById("source-toggle")`);
  await until("wysiwyg shows source edit", () => js(`!document.getElementById("editor").hidden && !!${paragraph("Source edited 5.")}`));
  change(original);
  await until("source restore", () => js(`!!${paragraph("Filler paragraph 5.")}`));
  await sleep(300);
  await click(`document.getElementById("shortcuts-toggle")`);
  await until("shortcuts dialog", () => js(`document.getElementById("shortcuts-dialog")?.open === true`));
  await click(`document.querySelector("#shortcuts-dialog .shortcuts-close")`);
  await until("shortcuts closes", () => js(`document.getElementById("shortcuts-dialog")?.open === false`));
  passed("raw Markdown source mode and shortcuts dialog");

  await cursorAfter("Last ");
  await type("typed ");
  await until("the edit", () => text !== original);
  assert.strictEqual(text, original.replace("Last _line_", "Last typed _line_"));
  passed("typing edits only that place");

  await cursorAfter("a done task");
  await press("Enter", 13, "\r");
  await sleep(200);
  await type("new item");
  await until("the new task", () => text.includes("- [x] a done task\n- [ ] new item\n"));
  passed("Enter after a done task starts an open one");

  let before = text;
  change(text.replace("A document shared", "Now a document shared"));
  await until("Zed's change", async () => (await editorText()).includes("Now a document shared"));
  await sleep(500);
  assert.strictEqual(text, before.replace("A document shared", "Now a document shared"));
  passed("shows changes from Zed without echoing them");

  await click(`document.querySelector(".milkdown-list-item-block .label-wrapper")`);
  await until("the checkbox", () => text.includes("- [x] a task"));
  passed("checkbox");

  await js(`(() => { const t = document.querySelector("#front-matter textarea");
    t.value = "title: Changed"; t.dispatchEvent(new Event("input")) })()`);
  await until("front matter", () => text.startsWith("---\ntitle: Changed\n---\n\n# Demo"));
  passed("front matter");

  // The diagram shows its source on request.
  await click(`document.querySelector(".preview-toggle-button")`);
  await until("the source", () => js(`!!document.querySelector(".cm-content")?.offsetParent`));
  await js(`(() => { const line = [...document.querySelectorAll(".cm-line")].find((l) => l.textContent.includes("A-->B"));
    line.closest(".cm-content").focus(); getSelection().selectAllChildren(line); getSelection().collapseToEnd() })()`);
  await sleep(100);
  await type(" B-->C;");
  await until("the diagram source", () => text.includes("```mermaid\ngraph TD; A-->B; B-->C;\n```"));
  passed("diagram source can be edited");

  // A new diagram stays open while it is being written.
  await cursorAfter("Math ");
  await press("End", 35);
  await press("Enter", 13, "\r");
  await type("```mermaid");
  await press("Enter", 13, "\r");
  await sleep(300);
  await type("graph LR; X-->Y;");
  await until("the new diagram", () => text.includes("```mermaid\ngraph LR; X-->Y;\n```"));
  await sleep(700);
  assert.ok(await js(`[...document.querySelectorAll(".cm-content")].some((c) => c.textContent.includes("X-->Y") && c.offsetParent)`));
  passed("a new diagram keeps its source visible");

  // Pasting an image saves it next to the document.
  await cursorAfter("Filler paragraph 0.");
  await js(`(() => { const bytes = Uint8Array.from(atob("${PNG}"), (c) => c.charCodeAt(0));
    const data = new DataTransfer(); data.items.add(new File([bytes], "pasted shot.png", { type: "image/png" }));
    document.querySelector(".ProseMirror").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })) })()`);
  await until("the pasted image", () => text.includes("Filler paragraph 0.![pasted shot](assets/pasted-shot.png)"));
  assert.ok(existsSync(join(workspace, "assets/pasted-shot.png")));
  await until("it to show", () => js(`document.querySelector('img[alt="pasted shot"]')?.naturalWidth === 4`));
  assert.ok(!text.includes("blob:"));
  passed("pasted images are saved and shown");

  // Zed's cursor scrolls the browser, once the user is no longer typing there.
  await js(`document.activeElement.blur(); scrollTo(0, 0)`);
  const line = text.split("\n").indexOf("Filler paragraph 35.");
  send({ id: 3, method: "textDocument/documentHighlight", params: { textDocument: { uri: URI }, position: { line, character: 2 } } });
  await until("the scroll", () =>
    js(`(() => { const p = [...document.querySelectorAll(".ProseMirror p")].find((p) => p.textContent === "Filler paragraph 35.");
      const r = p.getBoundingClientRect(); return scrollY > 200 && r.top >= 0 && r.bottom <= innerHeight })()`));
  passed("follows Zed's cursor");

  await click(`[...document.querySelectorAll(".ProseMirror p")].find((p) => p.textContent === "Filler paragraph 20.")`, 1);
  await until("showDocument", () => shown.length);
  assert.strictEqual(shown[0].selection.start.line, text.split("\n").indexOf("Filler paragraph 20."));
  passed("Alt+click moves Zed's cursor");

  await js(`scrollTo(0, 0)`);
  await theme("dark");
  await sleep(500);
  await shot("dark");
  before = text;
  send({ method: "textDocument/didClose", params: { textDocument: { uri: URI } } });
  await until("the lock", () => js(`document.querySelector(".ProseMirror").contentEditable === "false"`));
  assert.strictEqual(text, before);
  passed("closing locks the editor");

  assert.deepStrictEqual(problems, []);
  passed("no console errors or policy violations");
}

let failed = false;
const timeout = setTimeout(() => {
  console.error("timed out", problems);
  finish(1);
}, 90_000);
function finish(code) {
  clearTimeout(timeout);
  server.kill();
  browser.on("exit", () => {
    for (const dir of [workspace, profile]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    process.exit(code);
  });
  browser.kill();
}
try {
  await main();
} catch (error) {
  failed = true;
  console.error(error);
  console.error("browser problems:", problems);
  await shot("failure").catch(() => {});
}
finish(failed ? 1 : 0);
