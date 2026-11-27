/** What Markdown Studio adds to or changes in the Crepe editor. */
import { codeBlockConfig } from "@milkdown/kit/component/code-block";
import { TableNodeView } from "@milkdown/kit/component/table-block";
import { commandsCtx, editorViewCtx, editorViewOptionsCtx } from "@milkdown/kit/core";
import type { Ctx } from "@milkdown/kit/ctx";
import { uploadConfig } from "@milkdown/kit/plugin/upload";
import {
  addBlockTypeCommand,
  clearTextInCurrentBlockCommand,
  codeBlockSchema,
  imageSchema,
} from "@milkdown/kit/preset/commonmark";
import { tableSchema } from "@milkdown/kit/preset/gfm";
import type { Node } from "@milkdown/kit/prose/model";
import { NodeSelection, Plugin, TextSelection } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import { $prose, $view } from "@milkdown/kit/utils";
import { splitListItem } from "prosemirror-schema-list";
import type { EditorOptions } from "./editor";
import { renderMermaid } from "./mermaid";

/** Adds Mermaid diagrams to the code block previews and tracks them for live theme repaints. */
export function configureCodeBlocks(ctx: Ctx) {
  const live = new Map<string, { source: string; apply: (value: string | HTMLElement | null) => void }>();

  ctx.update(codeBlockConfig.key, (config) => ({
    ...config,
    renderPreview: (language, content, apply) => {
      if (language.toLowerCase() !== "mermaid" || !content.trim()) {
        return config.renderPreview(language, content, apply);
      }
      // Returning nothing shows a placeholder until `apply` is called.
      void renderMermaid(content).then(({ id, content: rendered }) => {
        apply(rendered);
        if (typeof rendered === "string") live.set(id, { source: content, apply });
      });
    },
  }));

  return (dark: boolean) => {
    for (const [id, entry] of [...live]) {
      if (!document.getElementById(id)) {
        live.delete(id);
        continue;
      }
      live.delete(id);
      void renderMermaid(entry.source, dark).then(({ id: nextId, content: rendered }) => {
        entry.apply(rendered);
        if (typeof rendered === "string") live.set(nextId, { source: entry.source, apply: entry.apply });
      });
    }
  };
}

/**
 * Blocks with a preview (diagrams, formulas) show only the preview, except
 * those that appear while the user is working in the editor.
 */
export const previewUnlessEditing = (root: HTMLElement) => (ctx: Ctx) => {
  ctx.update(codeBlockConfig.key, (config) =>
    Object.defineProperty({ ...config }, "previewOnlyByDefault", {
      enumerable: true,
      get: () => !root.contains(root.ownerDocument.activeElement),
    }),
  );
};

/** Moves the current list item (within its list) or top-level block up or down. */
export function moveBlock(view: EditorView, delta: -1 | 1): boolean {
  const { state } = view;
  const { $from, $to } = state.selection;
  if ($from.depth === 0) return false;

  // Prefer moving the enclosing list item when it has a sibling in that direction.
  let containerDepth = 0;
  for (let d = $from.depth; d >= 1; d--) {
    const node = $from.node(d);
    if (node.type.name === "list_item" && d - 1 >= 1) {
      const parent = $from.node(d - 1);
      const idx = $from.index(d - 1);
      const sameItem = $to.depth >= d && $to.before(d) === $from.before(d);
      if (sameItem && idx + delta >= 0 && idx + delta < parent.childCount) {
        containerDepth = d - 1;
        break;
      }
    }
  }

  const parent = containerDepth === 0 ? state.doc : $from.node(containerDepth);
  const index = $from.index(containerDepth);
  const target = index + delta;
  if (target < 0 || target >= parent.childCount) return false;

  // Only swap if the entire selection stays inside the same block.
  const blockDepth = containerDepth + 1;
  if ($to.depth < blockDepth || $to.before(blockDepth) !== $from.before(blockDepth)) return false;

  const parentStart = containerDepth === 0 ? 0 : $from.start(containerDepth);
  let posOf = (n: number) => {
    let offset = parentStart;
    for (let i = 0; i < n; i++) offset += parent.child(i).nodeSize;
    return offset;
  };
  const firstIdx = Math.min(index, target);
  const firstPos = posOf(firstIdx);
  const firstNode = parent.child(firstIdx);
  const secondNode = parent.child(firstIdx + 1);
  const oldStart = posOf(index);
  const relAnchor = state.selection.anchor - oldStart;
  const relHead = state.selection.head - oldStart;

  const tr = state.tr.replaceWith(firstPos, firstPos + firstNode.nodeSize + secondNode.nodeSize, [
    secondNode,
    firstNode,
  ]);
  const newStart = delta < 0 ? firstPos : firstPos + secondNode.nodeSize;
  tr.setSelection(TextSelection.create(tr.doc, newStart + relAnchor, newStart + relHead)).scrollIntoView();
  view.dispatch(tr);
  return true;
}

/** Duplicates the current list item (within its list) or top-level block right below it. */
export function duplicateBlock(view: EditorView): boolean {
  const { state } = view;
  const { $from, $to } = state.selection;
  if ($from.depth === 0) return false;

  let containerDepth = 0;
  for (let d = $from.depth; d >= 1; d--) {
    if ($from.node(d).type.name === "list_item" && d - 1 >= 1) {
      const sameItem = $to.depth >= d && $to.before(d) === $from.before(d);
      if (sameItem) {
        containerDepth = d - 1;
        break;
      }
    }
  }

  const blockDepth = containerDepth + 1;
  if ($to.depth < blockDepth || $to.before(blockDepth) !== $from.before(blockDepth)) return false;

  const blockStart = $from.before(blockDepth);
  const blockNode = $from.node(blockDepth);
  const insertAt = blockStart + blockNode.nodeSize;
  const relAnchor = state.selection.anchor - blockStart;
  const relHead = state.selection.head - blockStart;

  const tr = state.tr.insert(insertAt, blockNode.copy(blockNode.content));
  tr.setSelection(TextSelection.create(tr.doc, insertAt + relAnchor, insertAt + relHead)).scrollIntoView();
  view.dispatch(tr);
  return true;
}

/** Enter at the end of a done task starts an open task; Alt+Up/Down reorders; Ctrl+Shift+D duplicates. */
export function configureLists(ctx: Ctx) {
  ctx.update(editorViewOptionsCtx, (options) => ({
    ...options,
    handleKeyDown: (view, event) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !view.composing) {
        if (event.key === "ArrowUp") return moveBlock(view, -1);
        if (event.key === "ArrowDown") return moveBlock(view, 1);
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && !view.composing) {
        if (event.key.toLowerCase() === "d") {
          event.preventDefault();
          return duplicateBlock(view);
        }
      }
      if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || view.composing) return false;
      const { $from, empty } = view.state.selection;
      if (!empty || $from.depth < 2 || $from.parentOffset !== $from.parent.content.size) return false;
      const item = $from.node(-1);
      if (item.type.name !== "list_item" || item.attrs.checked !== true || !$from.parent.content.size) return false;
      return splitListItem(item.type, { ...item.attrs, checked: false })(view.state, view.dispatch);
    },
  }));
}

/** Pasted and dropped images are saved next to the document. */
export function configureUpload(ctx: Ctx, { uploadImage, onError }: EditorOptions) {
  ctx.update(uploadConfig.key, (config) => ({
    ...config,
    uploader: async (files, schema) => {
      const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
      const nodes = await Promise.all(
        images.map(async (file) => {
          try {
            // Without somewhere to save it, an image cannot be referred to.
            if (!uploadImage) return [];
            const src = await uploadImage(file);
            const alt = file.name.replace(/\.[^.]*$/, "");
            return [schema.nodes.image!.create({ src, alt })];
          } catch (error) {
            onError?.(`Could not save ${file.name}: ${error instanceof Error ? error.message : error}`);
            return [];
          }
        }),
      );
      return nodes.flat();
    },
  }));
}

/** Shows local images through the server while the document keeps their path. */
export const imageView = (resolve: (src: string) => string) =>
  $view(imageSchema.node, () => (initial) => {
    const dom = document.createElement("img");
    const show = ({ attrs }: typeof initial) => {
      const url = attrs.src ? resolve(attrs.src) : "";
      if (dom.getAttribute("src") !== url) dom.setAttribute("src", url);
      dom.alt = attrs.alt;
      dom.title = attrs.title;
    };
    show(initial);
    return {
      dom,
      update: (node) => {
        if (node.type !== initial.type) return false;
        show(node);
        return true;
      },
    };
  });

/** Replaces a selected block with a text cursor at its end, if it has text. */
function collapse(view: EditorView) {
  const selection = view.state.selection;
  if (!(selection instanceof NodeSelection)) return;
  const end = selection.from + selection.node.nodeSize;
  const cursor = TextSelection.findFrom(view.state.doc.resolve(end), -1, true);
  if (cursor && cursor.from > selection.from) view.dispatch(view.state.tr.setSelection(cursor));
}

/**
 * The block handle selects its block when pressed, to know what to drag; it
 * keeps its own copy of that selection for the drag. The visible selection is
 * replaced by a cursor straight away, and again after a drop, which selects the
 * moved block.
 */
export function quietBlockHandle(root: HTMLElement, view: EditorView) {
  const onHandle = (event: Event) => event.target instanceof Element && !!event.target.closest(".milkdown-block-handle");
  root.addEventListener(
    "mousedown",
    (event) => {
      if (!onHandle(event)) {
        // In case the end of an earlier drag went unreported.
        root.classList.remove("handle-held");
        return;
      }
      // No selection is shown while the handle is held or dragged.
      root.classList.add("handle-held");
      // After the handle's own handler and the browser's default action, which
      // in Firefox takes focus away from the editor and leaves the block shown
      // as selected.
      setTimeout(() => {
        view.focus();
        collapse(view);
        if (!view.hasFocus()) getSelection()?.removeAllRanges();
      });
    },
    true,
  );
  const release = () => {
    collapse(view);
    root.classList.remove("handle-held");
  };
  const later = () => setTimeout(release, 80);
  view.dom.addEventListener("drop", later);
  root.addEventListener("dragend", later, true);
  // A click without a drag ends with `mouseup`; a drag swallows it.
  addEventListener("mouseup", () => root.classList.contains("handle-held") && later());
  addEventListener("keydown", () => root.classList.remove("handle-held"), true);
}

const TABLE_DRAG_TYPE = "application/x-milkdown-table";

class DraggableTableNodeView extends TableNodeView {
  override update(node: Node) {
    // Keep the view mounted across selection-only updates so a drag or popover
    // is not torn down when CellSelection changes.
    if (node.type === this.node.type && node.sameMarkup(this.node) && node.content.eq(this.node.content)) {
      return true;
    }
    return super.update(node);
  }

  override stopEvent(event: Event) {
    // ProseMirror's default mousedown handler calls `preventDefault()`, which
    // cancels HTML5 drag-and-drop before `dragstart` can fire on the handles.
    if (
      (event.type === "mousedown" || event.type === "pointerdown") &&
      event.target instanceof Element &&
      event.target.closest(".cell-handle")
    ) {
      return true;
    }
    return super.stopEvent(event);
  }
}

/** Keeps table row and column handles draggable and avoids mid-drag remounts. */
export const tableView = $view(
  tableSchema.node,
  (ctx) => (node, view, getPos) => new DraggableTableNodeView(ctx, node, view, getPos),
);

/**
 * Ignores table-handle drops that land on ProseMirror outside the table block,
 * letting the table's window drop listener reorder the row or column instead.
 */
export function configureTableDrag(ctx: Ctx) {
  ctx.update(editorViewOptionsCtx, (options) => ({
    ...options,
    handleDOMEvents: {
      ...options.handleDOMEvents,
      drop: (_view, event) => !!event.dataTransfer?.types.includes(TABLE_DRAG_TYPE),
    },
  }));
}

/**
 * Supplies drag data for table row and column drags. Firefox cancels a drag
 * whose `dragstart` sets no data on `dataTransfer`; Crepe's own handler sets
 * none and stops propagation, so this runs in capture phase.
 */
export function enableTableDrag(root: HTMLElement) {
  root.addEventListener(
    "dragstart",
    (event) => {
      const handle =
        event.target instanceof Element ? event.target.closest(".milkdown-table-block .cell-handle") : null;
      if (!handle || !event.dataTransfer) return;
      event.dataTransfer.setData(TABLE_DRAG_TYPE, handle.getAttribute("data-role") ?? "");
    },
    true,
  );
  // Prevent the browser's default drop handling while letting the table's
  // window drop listener reorder the row or column.
  addEventListener(
    "drop",
    (event) => {
      if (event.dataTransfer?.types.includes(TABLE_DRAG_TYPE)) event.preventDefault();
    },
    true,
  );
}

const CALLOUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=\s|$)/i;
const CALLOUT_LABELS: Record<string, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

/** Decorates GitHub-style callout blockquotes (`> [!NOTE]`, `[!WARNING]`, etc.) without altering Markdown. */
export const calloutPlugin = $prose(
  () =>
    new Plugin({
      props: {
        decorations(state) {
          const decorations: Decoration[] = [];
          state.doc.descendants((node, pos) => {
            if (node.type.name !== "blockquote" || node.childCount === 0) return true;
            const first = node.child(0);
            if (first.type.name !== "paragraph") return true;
            const match = CALLOUT_RE.exec(first.textContent);
            if (!match) return true;
            const kind = match[1]!.toLowerCase();
            decorations.push(
              Decoration.node(pos, pos + node.nodeSize, {
                class: `callout callout-${kind}`,
                "data-callout": CALLOUT_LABELS[kind] ?? kind,
              }),
            );
            const firstInline = first.firstChild;
            if (firstInline?.isText && firstInline.text && firstInline.text.length >= match[0].length) {
              const start = pos + 2; // inside blockquote (+1) and first paragraph (+1)
              decorations.push(Decoration.inline(start, start + match[0].length, { class: "callout-tag" }));
            }
            return true;
          });
          return DecorationSet.create(state.doc, decorations);
        },
      },
    }),
);

/** GitHub-style heading slug, matching `server/src/analysis.rs`. */
export function headingSlug(text: string): string {
  let out = "";
  for (const ch of text.trim().toLowerCase()) {
    if (ch === " ") out += "-";
    else if (ch === "-" || ch === "_" || /[\p{L}\p{N}]/u.test(ch)) out += ch;
  }
  return out;
}

/** Jumps to the heading matching a `#anchor` slug, returning whether one was found. */
export function jumpToAnchor(view: EditorView, anchor: string): boolean {
  const target = decodeURIComponent(anchor.replace(/^#/, "")).toLowerCase();
  if (!target) return false;
  const used = new Map<string, number>();
  let foundPos: number | null = null;
  view.state.doc.forEach((node, pos) => {
    if (foundPos !== null || node.type.name !== "heading") return;
    const base = headingSlug(node.textContent);
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    const slug = count === 0 ? base : `${base}-${count}`;
    if (slug === target) foundPos = pos;
  });
  if (foundPos === null) return false;
  const node = view.state.doc.nodeAt(foundPos)!;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, foundPos + node.nodeSize - 1)));
  view.focus();
  (view.nodeDOM(foundPos) as HTMLElement | null)?.scrollIntoView({ block: "start", behavior: "smooth" });
  return true;
}

function isExternalHref(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//");
}

/**
 * Makes links work from both the link preview tooltip (click) and inside the
 * editor text (Ctrl/Cmd+click): `#anchors` jump to headings, local `.md` links
 * open in Zed and switch the editor, and external links open in a new tab.
 */
export function workingLinks(
  root: HTMLElement,
  view: EditorView,
  openLocal: (path: string, hash: string) => void,
) {
  function navigate(href: string, event: MouseEvent) {
    if (!href) return;
    if (href.startsWith("#")) {
      event.preventDefault();
      jumpToAnchor(view, href);
      return;
    }
    if (isExternalHref(href)) {
      if (/^https?:|^mailto:/i.test(href)) {
        event.preventDefault();
        window.open(href, "_blank", "noopener,noreferrer");
      }
      return;
    }
    const [pathPart, hashPart = ""] = href.split("#");
    if (pathPart && /\.(md|markdown|mdown|mkd|mdx)$/i.test(pathPart)) {
      event.preventDefault();
      openLocal(pathPart, hashPart ? `#${hashPart}` : "");
    }
  }

  root.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest("a[href]") as HTMLAnchorElement | null;
    if (!link) return;
    const rawHref = link.getAttribute("href") ?? "";
    // Clicking the link preview popup always navigates; inside the editable
    // document text, Ctrl/Cmd+click navigates while a plain click edits.
    if (link.closest(".milkdown-link-preview")) {
      navigate(rawHref, event);
    } else if (link.closest(".ProseMirror") && (event.ctrlKey || event.metaKey)) {
      navigate(rawHref, event);
    }
  });
}

const TRASH_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4l1-2Zm1 6h2v9h-2V9Zm4 0h2v9h-2V9ZM6 9h2v9H6V9Zm1 11h10a1 1 0 0 0 1-1V8H6v11a1 1 0 0 0 1 1Z"/></svg>';

/**
 * Shows a delete button on the right side of the hovered top-level block,
 * opposite Crepe's drag handle on the left.
 */
export function blockDeleteButton(root: HTMLElement, view: EditorView) {
  const host = view.dom.parentElement ?? root;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "block-delete-button";
  button.dataset.show = "false";
  button.setAttribute("aria-label", "Delete block");
  button.title = "Delete block";
  button.innerHTML = TRASH_SVG;
  host.append(button);

  let activePos: number | null = null;
  let hideTimer = 0;

  const hide = () => {
    activePos = null;
    button.dataset.show = "false";
  };

  function blockAtY(clientY: number): { pos: number; rect: DOMRect } | null {
    let found: { pos: number; rect: DOMRect } | null = null;
    view.state.doc.forEach((_node, pos) => {
      if (found) return;
      const dom = view.nodeDOM(pos);
      if (!(dom instanceof Element)) return;
      const rect = dom.getBoundingClientRect();
      if (clientY >= rect.top - 4 && clientY <= rect.bottom + 4) {
        found = { pos, rect };
      }
    });
    return found;
  }

  function showFor(pos: number, rect: DOMRect) {
    activePos = pos;
    const offsetParent = button.offsetParent as HTMLElement | null;
    const base = offsetParent?.getBoundingClientRect() ?? { left: 0, top: 0, width: window.innerWidth };
    const size = button.offsetHeight || 32;
    const top = rect.height <= size + 16 ? rect.top - base.top + (rect.height - size) / 2 : rect.top - base.top;
    const left = Math.min(rect.right - base.left + 8, base.width - size - 4);
    button.style.left = `${Math.round(left)}px`;
    button.style.top = `${Math.round(top)}px`;
    button.dataset.show = "true";
  }

  let frame = 0;
  root.addEventListener("mousemove", (event) => {
    if (!view.editable || view.dom.dataset.dragging === "true" || root.classList.contains("handle-held")) {
      hide();
      return;
    }
    if (event.target instanceof Element && button.contains(event.target)) {
      clearTimeout(hideTimer);
      return;
    }
    const y = event.clientY;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      clearTimeout(hideTimer);
      const hit = blockAtY(y);
      if (hit) showFor(hit.pos, hit.rect);
      else hide();
    });
  });

  root.addEventListener("mouseleave", () => {
    clearTimeout(hideTimer);
    hideTimer = window.setTimeout(hide, 120);
  });
  button.addEventListener("mouseenter", () => clearTimeout(hideTimer));
  button.addEventListener("mousedown", (event) => {
    // Keep the editor selection stable until click fires.
    event.preventDefault();
  });
  button.addEventListener("click", () => {
    if (!view.editable || activePos === null) return;
    const node = view.state.doc.nodeAt(activePos);
    if (!node) return hide();
    const { doc, schema } = view.state;
    const tr =
      doc.childCount === 1
        ? view.state.tr.replaceWith(0, doc.content.size, schema.nodes.paragraph!.create())
        : view.state.tr.delete(activePos, activePos + node.nodeSize);
    view.dispatch(tr.scrollIntoView());
    view.focus();
    hide();
  });

  view.dom.addEventListener("keydown", hide);
  root.addEventListener("dragstart", hide, true);
  addEventListener("scroll", hide, { passive: true });
}

const MERMAID_ICON =
  '<svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 4h6v5H4V4Zm10 0h6v5h-6V4ZM9 15h6v5H9v-5ZM7 9v3h5v3m5-6v3h-5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
const CALLOUT_ICON =
  '<svg viewBox="0 0 24 24" width="24" height="24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm1 15h-2v-6h2v6Zm0-8h-2V7h2v2Z"/></svg>';

interface SlashBuilder {
  getGroup(key: string): { addItem(key: string, item: { label: string; icon: string; onRun: (ctx: Ctx) => void }): unknown };
  addGroup(key: string, label: string): { addItem(key: string, item: { label: string; icon: string; onRun: (ctx: Ctx) => void }): unknown };
}

/** Adds Mermaid diagrams and GFM callouts to Crepe's `/` slash menu. */
export function extendSlashMenu(builder: SlashBuilder) {
  try {
    builder.getGroup("advanced").addItem("mermaid", {
      label: "Mermaid Diagram",
      icon: MERMAID_ICON,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(clearTextInCurrentBlockCommand.key);
        commands.call(addBlockTypeCommand.key, {
          nodeType: codeBlockSchema.type(ctx),
          attrs: { language: "mermaid" },
        });
      },
    });
  } catch {
    // Ignore if Crepe's advanced group was disabled.
  }

  const callouts = builder.addGroup("callouts", "Callouts");
  const kinds: [string, string][] = [
    ["note", "Note Callout"],
    ["tip", "Tip Callout"],
    ["important", "Important Callout"],
    ["warning", "Warning Callout"],
    ["caution", "Caution Callout"],
  ];
  for (const [kind, label] of kinds) {
    callouts.addItem(`callout-${kind}`, {
      label,
      icon: CALLOUT_ICON,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(clearTextInCurrentBlockCommand.key);
        const view = ctx.get(editorViewCtx);
        const { state } = view;
        const { schema, selection } = state;
        const $from = selection.$from;
        const blockStart = $from.depth >= 1 ? $from.before(1) : 0;
        const blockNode = state.doc.nodeAt(blockStart);
        if (!blockNode || !schema.nodes.blockquote || !schema.nodes.paragraph) return;
        const header = schema.nodes.paragraph.create(null, schema.text(`[!${kind.toUpperCase()}]`));
        const body = schema.nodes.paragraph.create();
        const quote = schema.nodes.blockquote.create(null, [header, body]);
        const tr = state.tr.replaceWith(blockStart, blockStart + blockNode.nodeSize, quote);
        // Place cursor inside the empty body paragraph.
        const bodyPos = blockStart + 1 + header.nodeSize + 1;
        tr.setSelection(TextSelection.create(tr.doc, bodyPos)).scrollIntoView();
        view.dispatch(tr);
      },
    });
  }
}
