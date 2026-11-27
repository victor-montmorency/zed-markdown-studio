/** Find and replace inside the ProseMirror document. */
import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey, TextSelection } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";

export interface Match {
  from: number;
  to: number;
}

interface SearchState {
  query: string;
  caseSensitive: boolean;
  index: number;
  matches: Match[];
}

export const searchKey = new PluginKey<SearchState>("markdown-studio-search");

/** Finds all non-overlapping matches in text blocks, mapping across inline marks. */
export function findMatches(doc: ProseNode, query: string, caseSensitive: boolean): Match[] {
  if (!query) return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: Match[] = [];

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    // Build a flat text buffer and parallel document-position map for this block.
    let text = "";
    const positions: number[] = [];
    node.forEach((child, offset) => {
      const childPos = pos + 1 + offset;
      if (child.isText && child.text) {
        for (let i = 0; i < child.text.length; i++) {
          text += child.text[i];
          positions.push(childPos + i);
        }
      } else {
        // Non-text inline atom (image, hard_break, inline math) breaks matches.
        text += "\u0000";
        positions.push(-1);
      }
    });
    const haystack = caseSensitive ? text : text.toLowerCase();
    let at = 0;
    while (at <= haystack.length - needle.length) {
      const found = haystack.indexOf(needle, at);
      if (found < 0) break;
      const from = positions[found]!;
      const last = positions[found + needle.length - 1]!;
      if (from >= 0 && last >= 0) {
        matches.push({ from, to: last + 1 });
      }
      at = found + needle.length;
    }
    return false;
  });

  return matches;
}

function clampIndex(index: number, length: number): number {
  if (!length) return -1;
  return ((index % length) + length) % length;
}

export const searchPlugin = $prose(
  () =>
    new Plugin<SearchState>({
      key: searchKey,
      state: {
        init: () => ({ query: "", caseSensitive: false, index: -1, matches: [] }),
        apply(tr, value, _oldState, newState) {
          const meta = tr.getMeta(searchKey) as Partial<SearchState> | undefined;
          const query = meta?.query ?? value.query;
          const caseSensitive = meta?.caseSensitive ?? value.caseSensitive;
          const changed = query !== value.query || caseSensitive !== value.caseSensitive || tr.docChanged;
          const matches = changed ? findMatches(newState.doc, query, caseSensitive) : value.matches;
          const index = clampIndex(meta?.index ?? (value.index < 0 ? 0 : value.index), matches.length);
          return { query, caseSensitive, index, matches };
        },
      },
      props: {
        decorations(state) {
          const current = searchKey.getState(state);
          if (!current || !current.matches.length) return DecorationSet.empty;
          const decorations = current.matches.map((match, i) =>
            Decoration.inline(match.from, match.to, {
              class: i === current.index ? "search-match search-match-active" : "search-match",
            }),
          );
          return DecorationSet.create(state.doc, decorations);
        },
      },
    }),
);

/** Wires the Find & Replace bar and Ctrl+F / Ctrl+H keyboard shortcuts. */
export function findBar(view: EditorView, bar: HTMLElement, toggleButton: HTMLButtonElement) {
  const queryInput = bar.querySelector<HTMLInputElement>("#find-query")!;
  const replaceInput = bar.querySelector<HTMLInputElement>("#find-replace")!;
  const replaceRow = bar.querySelector<HTMLElement>("#find-replace-row")!;
  const countLabel = bar.querySelector<HTMLElement>("#find-count")!;
  const caseButton = bar.querySelector<HTMLButtonElement>("#find-case")!;
  const prevButton = bar.querySelector<HTMLButtonElement>("#find-prev")!;
  const nextButton = bar.querySelector<HTMLButtonElement>("#find-next")!;
  const replaceToggle = bar.querySelector<HTMLButtonElement>("#find-replace-toggle")!;
  const replaceButton = bar.querySelector<HTMLButtonElement>("#find-replace-one")!;
  const replaceAllButton = bar.querySelector<HTMLButtonElement>("#find-replace-all")!;
  const closeButton = bar.querySelector<HTMLButtonElement>("#find-close")!;

  let caseSensitive = false;

  const state = () => searchKey.getState(view.state)!;

  function updateUI() {
    const { query, matches, index } = state();
    if (!query) {
      countLabel.textContent = "";
    } else if (!matches.length) {
      countLabel.textContent = "No matches";
    } else {
      countLabel.textContent = `${index + 1} / ${matches.length}`;
    }
    const hasMatch = matches.length > 0;
    prevButton.disabled = !hasMatch;
    nextButton.disabled = !hasMatch;
    replaceButton.disabled = !hasMatch || !view.editable;
    replaceAllButton.disabled = !hasMatch || !view.editable;
  }

  function scrollToActive() {
    requestAnimationFrame(() => {
      bar.ownerDocument.querySelector(".search-match-active")?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  }

  function applySearch(next: Partial<Pick<SearchState, "query" | "caseSensitive" | "index">>, scroll = true) {
    view.dispatch(view.state.tr.setMeta(searchKey, next));
    updateUI();
    if (scroll && state().matches.length) scrollToActive();
  }

  function setReplaceOpen(open: boolean) {
    replaceRow.hidden = !open;
    replaceToggle.setAttribute("aria-expanded", String(open));
    replaceToggle.textContent = open ? "▾" : "▸";
  }

  function open(withReplace: boolean) {
    const wasHidden = bar.hidden;
    bar.hidden = false;
    toggleButton.setAttribute("aria-expanded", "true");
    if (withReplace) setReplaceOpen(true);

    // Pre-fill from a short single-line editor selection when freshly opening.
    const { from, to, empty } = view.state.selection;
    if (wasHidden && !empty && to - from <= 120) {
      const selected = view.state.doc.textBetween(from, to, "\n");
      if (selected && !selected.includes("\n")) queryInput.value = selected;
    }

    const matches = findMatches(view.state.doc, queryInput.value, caseSensitive);
    // Start at the first match at or after the current cursor.
    const nearest = matches.findIndex((m) => m.from >= from);
    applySearch({ query: queryInput.value, caseSensitive, index: nearest >= 0 ? nearest : 0 });

    if (withReplace && queryInput.value && !wasHidden) {
      replaceInput.focus();
      replaceInput.select();
    } else {
      queryInput.focus();
      queryInput.select();
    }
  }

  function close() {
    if (bar.hidden) return;
    const active = state().matches[state().index];
    bar.hidden = true;
    toggleButton.setAttribute("aria-expanded", "false");
    view.dispatch(view.state.tr.setMeta(searchKey, { query: "", index: -1 }));
    if (active) {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, active.from, active.to)));
    }
    view.focus();
  }

  function step(delta: number) {
    const { index, matches } = state();
    if (!matches.length) return;
    applySearch({ index: index + delta });
  }

  function replaceCurrent() {
    if (!view.editable) return;
    const { matches, index } = state();
    const match = matches[index];
    if (!match) return;
    const tr = view.state.tr.insertText(replaceInput.value, match.from, match.to);
    tr.setMeta(searchKey, { index });
    view.dispatch(tr);
    updateUI();
    if (state().matches.length) scrollToActive();
  }

  function replaceAll() {
    if (!view.editable) return;
    const { matches } = state();
    if (!matches.length) return;
    const tr = view.state.tr;
    // Apply backwards so earlier document positions stay valid.
    for (let i = matches.length - 1; i >= 0; i--) {
      const match = matches[i]!;
      tr.insertText(replaceInput.value, match.from, match.to);
    }
    tr.setMeta(searchKey, { index: 0 });
    view.dispatch(tr);
    updateUI();
  }

  queryInput.addEventListener("input", () => applySearch({ query: queryInput.value, index: 0 }));
  queryInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  replaceInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) replaceAll();
      else replaceCurrent();
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });

  caseButton.addEventListener("click", () => {
    caseSensitive = !caseSensitive;
    caseButton.setAttribute("aria-pressed", String(caseSensitive));
    applySearch({ caseSensitive, index: 0 });
  });
  prevButton.addEventListener("click", () => step(-1));
  nextButton.addEventListener("click", () => step(1));
  replaceToggle.addEventListener("click", () => setReplaceOpen(Boolean(replaceRow.hidden)));
  replaceButton.addEventListener("click", replaceCurrent);
  replaceAllButton.addEventListener("click", replaceAll);
  closeButton.addEventListener("click", close);
  toggleButton.addEventListener("click", () => (bar.hidden ? open(false) : close()));

  document.addEventListener("keydown", (event) => {
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey && event.key.toLowerCase() === "f") {
      // Let the browser handle native find when the WYSIWYG view is hidden (e.g. Source mode).
      if (!view.dom.offsetParent) return;
      event.preventDefault();
      open(false);
    } else if (mod && !event.altKey && event.key.toLowerCase() === "h") {
      if (!view.dom.offsetParent) return;
      event.preventDefault();
      open(true);
    } else if (event.key === "F3" && !bar.hidden) {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape" && !bar.hidden) {
      event.preventDefault();
      close();
    }
  });

  return {
    update: () => {
      if (!bar.hidden) updateUI();
    },
    close,
  };
}
