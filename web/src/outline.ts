/** The outline panel and the word count. */
import { TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";

interface Heading {
  level: number;
  text: string;
  pos: number;
}

function headings(view: EditorView): Heading[] {
  const found: Heading[] = [];
  view.state.doc.forEach((node, pos) => {
    if (node.type.name === "heading") found.push({ level: node.attrs.level as number, text: node.textContent, pos });
  });
  return found;
}

const STORED = "markdown-studio.outline";

export function outline(view: EditorView, panel: HTMLElement, toggle: HTMLButtonElement) {
  let shown: Heading[] = [];
  let active = -1;

  function setOpen(open: boolean, remember: boolean) {
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.title = open ? "Hide the outline" : "Show the outline";
    if (remember) localStorage.setItem(STORED, open ? "open" : "closed");
    if (open) highlight();
  }
  const stored = localStorage.getItem(STORED);
  setOpen(stored ? stored === "open" : window.innerWidth >= 1100, false);
  toggle.addEventListener("click", () => setOpen(panel.hidden !== false, true));

  function render() {
    const next = headings(view);
    const same =
      next.length === shown.length && next.every((h, i) => h.level === shown[i]!.level && h.text === shown[i]!.text);
    shown = next;
    if (same) return highlight();
    panel.replaceChildren();
    if (!shown.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "Headings appear here.";
      panel.append(empty);
    }
    const top = Math.min(...shown.map((h) => h.level));
    shown.forEach((heading, i) => {
      const link = document.createElement("a");
      link.href = "#";
      link.textContent = heading.text || "(untitled)";
      link.title = heading.text;
      link.style.paddingLeft = `${0.75 + (heading.level - top) * 0.9}em`;
      link.addEventListener("click", (event) => {
        event.preventDefault();
        go(i);
      });
      panel.append(link);
    });
    active = -1;
    highlight();
  }

  function go(index: number) {
    const heading = headings(view)[index];
    if (!heading) return;
    const node = view.state.doc.nodeAt(heading.pos)!;
    const end = heading.pos + node.nodeSize - 1;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)));
    view.focus();
    (view.nodeDOM(heading.pos) as HTMLElement | null)?.scrollIntoView({ block: "start" });
  }

  /** Marks the section at the top of the window. */
  function highlight() {
    if (panel.hidden) return;
    const line = (document.querySelector("header")?.getBoundingClientRect().bottom ?? 0) + 80;
    let current = -1;
    shown.forEach((heading, i) => {
      const dom = view.nodeDOM(heading.pos);
      if (dom instanceof HTMLElement && dom.getBoundingClientRect().top <= line) current = i;
    });
    if (current === active) return;
    active = current;
    panel.querySelectorAll("a").forEach((link, i) => {
      if (i === current) {
        link.setAttribute("aria-current", "location");
        link.scrollIntoView({ block: "nearest" });
      } else {
        link.removeAttribute("aria-current");
      }
    });
  }

  let frame = 0;
  addEventListener("scroll", () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(highlight);
  }, { passive: true });
  return render;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

function countWords(text: string): number {
  let words = 0;
  for (const segment of segmenter.segment(text)) if (segment.isWordLike) words++;
  return words;
}

/** Words in the document (or the selection), reading time, and detailed stats tooltip. */
export function counts(view: EditorView, element: HTMLElement) {
  let doc = view.state.doc;
  const measure = () => {
    const text = doc.textBetween(0, doc.content.size, " ", " ");
    const words = countWords(text);
    const chars = doc.textBetween(0, doc.content.size, "\n", "\n").length;
    let tasks = 0;
    let done = 0;
    doc.descendants((node) => {
      if (node.type.name === "list_item" && typeof node.attrs.checked === "boolean") {
        tasks++;
        if (node.attrs.checked) done++;
      }
    });
    return { words, chars, tasks, done };
  };
  let stats = measure();
  return () => {
    const { state } = view;
    if (state.doc !== doc) {
      doc = state.doc;
      stats = measure();
    }
    const format = (n: number) => n.toLocaleString();
    const { from, to, empty } = state.selection;
    const minutes = Math.max(1, Math.round(stats.words / 220));
    element.textContent = empty
      ? `${format(stats.words)} words · ${minutes} min read`
      : `${format(countWords(state.doc.textBetween(from, to, " ", " ")))} of ${format(stats.words)} words`;
    const parts = [`${format(stats.words)} words`, `${format(stats.chars)} characters`];
    if (stats.tasks > 0) parts.push(`${stats.done}/${stats.tasks} tasks done`);
    element.title = parts.join(" · ");
  };
}
