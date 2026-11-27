/** Clean HTML export, copy as rich HTML, and Print / Save as PDF. */

const STRIP_SELECTORS = [
  ".milkdown-table-block .handle",
  ".milkdown-table-block .drag-preview",
  ".milkdown-block-handle",
  ".block-delete-button",
  ".cell-drag-handle",
  ".table-cross-indicator",
  ".prosemirror-virtual-cursor",
  ".ProseMirror-trailingBreak",
  ".ProseMirror-gapcursor",
  ".tools",
  ".preview-toggle-button",
  ".language-picker",
  ".cm-editor",
];

/** Extracts clean semantic HTML from the live ProseMirror DOM. */
export function buildCleanHtml(proseMirror: HTMLElement): string {
  const clone = proseMirror.cloneNode(true) as HTMLElement;

  // Convert Milkdown code blocks into standard <pre><code> (unless a rendered preview like Mermaid is shown).
  clone.querySelectorAll<HTMLElement>(".milkdown-code-block").forEach((block) => {
    const previewSvg = block.querySelector(".preview svg");
    if (previewSvg) {
      const figure = document.createElement("figure");
      figure.className = "diagram";
      figure.append(previewSvg.cloneNode(true));
      block.replaceWith(figure);
      return;
    }
    const lines = [...block.querySelectorAll(".cm-line")].map((line) => line.textContent ?? "");
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = lines.join("\n");
    pre.append(code);
    block.replaceWith(pre);
  });

  // Unwrap Milkdown table block wrapper into a plain <table>.
  clone.querySelectorAll<HTMLElement>(".milkdown-table-block").forEach((block) => {
    const table = block.querySelector("table.children");
    if (!table) return;
    const cleanTable = table.cloneNode(true) as HTMLElement;
    cleanTable.removeAttribute("class");
    cleanTable.querySelectorAll("tbody").forEach((tb) => {
      tb.removeAttribute("class");
      tb.removeAttribute("data-content-dom");
    });
    block.replaceWith(cleanTable);
  });

  for (const selector of STRIP_SELECTORS) {
    clone.querySelectorAll(selector).forEach((el) => el.remove());
  }

  // Strip search highlight spans while preserving their text.
  clone.querySelectorAll<HTMLElement>(".search-match").forEach((span) => {
    span.replaceWith(...span.childNodes);
  });

  // Remove editor-only attributes.
  clone.querySelectorAll("*").forEach((el) => {
    el.removeAttribute("contenteditable");
    el.removeAttribute("draggable");
    el.removeAttribute("spellcheck");
    el.classList.remove("ProseMirror-selectednode", "selectedCell");
  });

  return clone.innerHTML.trim();
}

const EXPORT_CSS = `
:root { color-scheme: light dark; }
body {
  max-width: 820px;
  margin: 2rem auto;
  padding: 0 1.5rem;
  font: 16px/1.65 system-ui, -apple-system, sans-serif;
  color: light-dark(#1f2328, #e6edf3);
  background: light-dark(#ffffff, #0d1117);
}
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin-top: 1.5em; }
a { color: light-dark(#0969da, #58a6ff); }
img, svg { max-width: 100%; height: auto; }
pre {
  overflow-x: auto;
  padding: 1rem;
  border-radius: 6px;
  background: light-dark(#f6f8fa, #161b22);
  font: 14px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
}
code { font: 0.9em ui-monospace, SFMono-Regular, Menlo, monospace; }
p code, li code {
  padding: 0.15em 0.35em;
  border-radius: 4px;
  background: light-dark(#f0f2f5, #21262d);
}
table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
th, td {
  border: 1px solid light-dark(#d0d7de, #30363d);
  padding: 0.45rem 0.75rem;
  text-align: left;
}
th { background: light-dark(#f6f8fa, #161b22); }
blockquote {
  margin: 1rem 0;
  padding: 0.5rem 1rem;
  border-left: 4px solid light-dark(#d0d7de, #30363d);
  color: light-dark(#57606a, #8b949e);
}
blockquote.callout { border-radius: 6px; color: inherit; }
blockquote.callout-note { border-left-color: #0969da; background: light-dark(#ddf4ff66, #1f6feb22); }
blockquote.callout-tip { border-left-color: #1a7f37; background: light-dark(#dafbe166, #23863622); }
blockquote.callout-important { border-left-color: #8250df; background: light-dark(#fbefff66, #8957e522); }
blockquote.callout-warning { border-left-color: #9a6700; background: light-dark(#fff8c566, #9e6a0322); }
blockquote.callout-caution { border-left-color: #cf222e; background: light-dark(#ffebe966, #da363322); }
figure.diagram { margin: 1rem 0; text-align: center; }
@media print {
  body { max-width: none; margin: 0; color: #111; background: #fff; }
  h1, h2, h3, h4 { break-after: avoid; }
  pre, table, figure, blockquote { break-inside: avoid; }
}
`.trim();

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Wraps clean editor HTML into a standalone HTML5 document. */
export function standaloneHtml(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
${EXPORT_CSS}
  </style>
</head>
<body>
${bodyHtml}
</body>
</html>
`;
}

export function exportMenu(
  button: HTMLButtonElement,
  menu: HTMLElement,
  proseMirror: HTMLElement,
  getTitle: () => string,
  getMarkdown: () => string,
  onNotice: (message: string) => void,
) {
  const setOpen = (open: boolean) => {
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };

  let noticeTimer = 0;
  const flash = (message: string) => {
    onNotice(message);
    clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => onNotice(""), 2500);
  };

  button.addEventListener("click", () => setOpen(Boolean(menu.hidden)));
  document.addEventListener("click", (event) => {
    if (!menu.hidden && !button.parentElement!.contains(event.target as Node)) setOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) {
      setOpen(false);
      button.focus();
    }
  });

  menu.querySelector<HTMLButtonElement>("#export-print")?.addEventListener("click", () => {
    setOpen(false);
    window.print();
  });

  menu.querySelector<HTMLButtonElement>("#export-html")?.addEventListener("click", () => {
    setOpen(false);
    const title = getTitle();
    const html = standaloneHtml(title, buildCleanHtml(proseMirror));
    const stem = title.replace(/\.(md|markdown|mdown|mkd|mdx)$/i, "") || "document";
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${stem}.html`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    flash(`Exported ${stem}.html`);
  });

  menu.querySelector<HTMLButtonElement>("#export-copy-html")?.addEventListener("click", async () => {
    setOpen(false);
    const html = buildCleanHtml(proseMirror);
    const plain = proseMirror.innerText;
    try {
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([html], { type: "text/html" }),
            "text/plain": new Blob([plain], { type: "text/plain" }),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(html);
      }
      flash("Copied rich HTML");
    } catch {
      flash("Could not copy to clipboard");
    }
  });

  menu.querySelector<HTMLButtonElement>("#export-copy-md")?.addEventListener("click", async () => {
    setOpen(false);
    try {
      await navigator.clipboard.writeText(getMarkdown());
      flash("Copied Markdown");
    } catch {
      flash("Could not copy to clipboard");
    }
  });
}
