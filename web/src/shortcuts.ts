/** Compact keyboard shortcuts reference dialog (Ctrl+/ or header button). */

const SHORTCUTS: [string, string][] = [
  ["/", "Open block insert menu (headings, tables, diagrams, callouts)"],
  ["Ctrl+F / Ctrl+H", "Find / Find and replace"],
  ["Ctrl+S", "Flush edits to Zed buffer immediately"],
  ["Ctrl+Shift+M", "Toggle WYSIWYG and raw Markdown source mode"],
  ["Alt+↑ / Alt+↓", "Move current block or list item up / down"],
  ["Ctrl+Shift+D", "Duplicate current block or list item"],
  ["Alt+Click", "Jump to clicked block in Zed"],
  ["Ctrl+Click", "Follow link (#heading, local .md file, or URL)"],
  ["Double-click", "Zoom image or Mermaid diagram"],
  ["Ctrl+/", "Show or hide this shortcuts dialog"],
];

export function shortcutsDialog(button: HTMLButtonElement) {
  const dialog = document.createElement("dialog");
  dialog.id = "shortcuts-dialog";
  dialog.setAttribute("aria-label", "Keyboard shortcuts");

  const header = document.createElement("div");
  header.className = "shortcuts-header";
  const title = document.createElement("h2");
  title.textContent = "Keyboard shortcuts";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "shortcuts-close";
  closeBtn.setAttribute("aria-label", "Close shortcuts");
  closeBtn.textContent = "×";
  header.append(title, closeBtn);

  const list = document.createElement("dl");
  list.className = "shortcuts-list";
  for (const [keys, desc] of SHORTCUTS) {
    const dt = document.createElement("dt");
    const kbd = document.createElement("kbd");
    kbd.textContent = keys;
    dt.append(kbd);
    const dd = document.createElement("dd");
    dd.textContent = desc;
    list.append(dt, dd);
  }

  dialog.append(header, list);
  document.body.append(dialog);

  const toggle = () => {
    if (dialog.open) dialog.close();
    else dialog.showModal();
  };

  button.addEventListener("click", toggle);
  closeBtn.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });

  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key === "/") {
      event.preventDefault();
      toggle();
    }
  });
}
