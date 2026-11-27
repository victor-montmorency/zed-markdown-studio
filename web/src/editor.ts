/** The Milkdown editor and its connection to the Markdown source. */
import { oneDark } from "@codemirror/theme-one-dark";
import { Crepe } from "@milkdown/crepe";
import { setCodeMirrorTheme } from "@milkdown/crepe/feature/code-mirror";
import {
  editorViewCtx,
  remarkCtx,
  remarkStringifyOptionsCtx,
  schemaCtx,
  serializerCtx,
} from "@milkdown/kit/core";
import type { Ctx } from "@milkdown/kit/ctx";
import type { Node } from "@milkdown/kit/prose/model";
import { Plugin } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { ParserState } from "@milkdown/kit/transformer";
import { $prose } from "@milkdown/kit/utils";
import {
  blockDeleteButton,
  calloutPlugin,
  configureCodeBlocks,
  configureLists,
  configureTableDrag,
  configureUpload,
  extendSlashMenu,
  imageView,
  previewUnlessEditing,
  quietBlockHandle,
  tableView,
  workingLinks,
} from "./extensions";
import { isDarkTheme } from "./mermaid";
import { searchPlugin } from "./search";
import { commonSubsequence, isVisible, SourceDocument, visibleNodes, type Block, type Codec } from "./source";
import { enableTableDrag } from "./table-dnd";

interface MdNode {
  type: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** Removes artefacts of half-typed content from serialized Markdown. */
function tidy(markdown: string, doc: Node): string {
  // Code, and text mentioning these, must be left exactly as written.
  let literal = /&#x|<br/.test(doc.textContent);
  doc.descendants((node) => void (literal ||= !!node.type.spec.code));
  if (literal) return markdown;
  return (
    dropPlaceholders(markdown.split("\n"))
      .join("\n")
      // A space still being typed at the end of a line is not written yet.
      .replace(/(?:&#x20;|&#x9;)+$/gm, "")
      // Empty table cells need no placeholder.
      .replace(/^\|.*\|$/gm, (row) => row.replace(/(?<=\|) <br \/> (?=\|)/g, "        "))
  );
}

/**
 * Writes an empty list item as just its marker, where that reads the same: not
 * under a line of text (it would underline a heading) nor before its content.
 */
function dropPlaceholders(lines: string[]): string[] {
  return lines.map((line, i) => {
    const item = /^(([ \t>]*)(?:[-*+]|\d+[.)])) <br \/>$/.exec(line);
    if (!item) return line;
    const [, marker, indent] = item;
    const sibling = (other = "") => other.startsWith(indent!) && /^(?:[-*+]|\d+[.)])(?: |$)/.test(other.slice(indent!.length));
    const before = i === 0 || lines[i - 1] === "" || sibling(lines[i - 1]);
    const next = lines[i + 1];
    const after = next === undefined || sibling(next) || (next === "" && !/^[ \t>]/.test(lines[i + 2] ?? ""));
    return before && after ? marker! : line;
  });
}

function createCodec(ctx: Ctx): Codec {
  const remark = ctx.get(remarkCtx);
  const schema = ctx.get(schemaCtx);
  const serializer = ctx.get(serializerCtx);
  const toDoc = (tree: MdNode) =>
    ParserState.create(schema, { parse: () => tree, runSync: (t: unknown) => t } as never)("");

  const codec: Codec = {
    parse(source) {
      const parsed = codec.blocks(source);
      // Built from the blocks to avoid parsing twice.
      const nodes = parsed?.blocks.flatMap((b) => b.nodes);
      const doc = nodes?.length
        ? schema.topNodeType.createChecked(null, nodes)
        : ParserState.create(schema, remark)(source);
      return { doc, parsed };
    },

    blocks(source) {
      const raw = remark.parse(source) as unknown as MdNode;
      // Transforms rewrite the tree, so note where things were beforehand.
      const positions = raw.children!.filter((n) => n.type !== "definition").map((n) => n.position);
      const definitions = raw.children!
        .filter((n) => n.type === "definition")
        .map((n) => source.slice(n.position!.start.offset, n.position!.end.offset))
        .join("\n");
      const tree = remark.runSync(raw as never, source) as unknown as MdNode;
      const children = tree.children!;

      const blocks: Block[] = [];
      let previous = 0;
      for (const [i, child] of children.entries()) {
        const position =
          child.position ?? (children.length === positions.length ? positions[i] : undefined);
        const start = position?.start.offset;
        const end = position?.end.offset;
        if (start === undefined || end === undefined || start < previous) return null;
        previous = end;
        const nodes: Node[] = [];
        nodes.push(...visibleNodes(toDoc({ type: "root", children: [child] })));
        blocks.push({ start, end, nodes });
      }
      return { blocks, definitions };
    },

    serialize(nodes) {
      const doc = schema.topNodeType.create(null, nodes);
      return tidy(serializer(doc).trimEnd(), doc);
    },
  };
  return codec;
}

/** Changes `view` into `next`, touching as little as possible to keep the cursor. */
function replaceContent(view: EditorView, next: Node, key: (n: Node) => string) {
  const a = view.state.doc.content.content;
  const b = next.content.content;
  const match = commonSubsequence(a.map(key), b.map(key));

  // The runs of blocks that differ: old `[from, to)` becomes `nodes`.
  const changes: { from: number; to: number; nodes: readonly Node[] }[] = [];
  let i = 0;
  let j = 0;
  for (let k = 0; k <= a.length; k++) {
    const other = k < a.length ? match[k] : b.length;
    if (other === undefined) continue;
    if (k > i || other > j) changes.push({ from: i, to: k, nodes: b.slice(j, other) });
    i = k + 1;
    j = other + 1;
  }
  if (!changes.length) return;

  const offsets = [0];
  for (const node of a) offsets.push(offsets[offsets.length - 1]! + node.nodeSize);
  const tr = view.state.tr;
  // Backwards, so earlier positions stay valid.
  for (const { from, to, nodes } of changes.reverse()) {
    const [old, node] = [a[from], nodes[0]];
    if (to - from === 1 && nodes.length === 1 && old!.isTextblock && old!.sameMarkup(node!)) {
      // One paragraph changed: replace only the characters that differ.
      const first = old!.content.findDiffStart(node!.content);
      const last = old!.content.findDiffEnd(node!.content);
      if (first === null || !last) continue;
      const overlap = Math.max(0, first - Math.min(last.a, last.b));
      const inside = offsets[from]! + 1;
      tr.replace(inside + first, inside + last.a + overlap, node!.slice(first, last.b + overlap));
    } else {
      tr.replaceWith(offsets[from]!, offsets[to]!, nodes);
    }
  }
  view.dispatch(tr.setMeta("addToHistory", false));
}

export interface EditorOptions {
  /** The URL that shows an image written as `src` in the document. */
  resolveImage?: (src: string) => string;
  /** Saves a pasted or dropped image and returns the path to write. */
  uploadImage?: (file: File) => Promise<string>;
  /** Opens a local Markdown link relative to the current document. */
  openLink?: (path: string, hash: string) => void;
  onError?: (message: string) => void;
}

/** Where startup has got to, reported by `boot.js` if it stalls. */
export function stage(name: string) {
  (globalThis as { startupStage?: string }).startupStage = name;
}

export async function createEditor(root: HTMLElement, onInput: () => void, options: EditorOptions = {}) {
  let loading = false;
  /** Called after every change of content or selection, including loads. */
  const listeners = new Set<() => void>();
  const crepe = new Crepe({
    root,
    features: {
      // Crepe's image block stores its zoom level in the alt text.
      [Crepe.Feature.ImageBlock]: false,
    },
    featureConfigs: {
      [Crepe.Feature.BlockEdit]: {
        buildMenu: (builder) => extendSlashMenu(builder),
      },
    },
  });
  // The most common bullet, for lists written from scratch.
  crepe.editor.config((ctx) => ctx.update(remarkStringifyOptionsCtx, (options) => ({ ...options, bullet: "-" as const })));
  crepe.editor.use(
    $prose(
      () =>
        new Plugin({
          view: () => ({
            update: (view, previous) => {
              if (!loading && !view.state.doc.eq(previous.doc)) onInput();
              for (const listener of listeners) listener();
            },
          }),
        }),
    ),
  );
  let repaintMermaid: ((dark: boolean) => void) | undefined;
  crepe.editor
    .config((ctx) => {
      repaintMermaid = configureCodeBlocks(ctx);
    })
    .config((ctx) => configureLists(ctx))
    .config((ctx) => configureTableDrag(ctx))
    .config((ctx) => configureUpload(ctx, options))
    .use(imageView(options.resolveImage ?? ((src) => src)))
    .use(tableView)
    .use(calloutPlugin)
    .use(searchPlugin);
  stage("creating the editor");
  await crepe.create();
  stage("editor created");

  // Code blocks and Mermaid diagrams follow the active theme (manual or system).
  const darkMedia = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  let paintedDark: boolean | null = null;
  const paint = (dark = isDarkTheme()) => {
    const changed = paintedDark !== null && paintedDark !== dark;
    paintedDark = dark;
    crepe.editor.action(setCodeMirrorTheme(dark ? oneDark : []));
    // Changing the theme copies the settings, so this must follow it.
    crepe.editor.action(previewUnlessEditing(root));
    if (changed) repaintMermaid?.(dark);
  };
  paint();
  darkMedia?.addEventListener("change", () => paint());

  const codec = crepe.editor.action(createCodec);
  const view = crepe.editor.action((ctx) => ctx.get(editorViewCtx));
  quietBlockHandle(root, view);
  enableTableDrag(root, view);
  blockDeleteButton(root, view);
  workingLinks(root, view, options.openLink ?? (() => {}));
  const document = new SourceDocument(codec);
  const keys = new WeakMap<Node, string>();
  const key = (node: Node) => {
    let value = keys.get(node);
    if (value === undefined) keys.set(node, (value = codec.serialize([node])));
    return value;
  };

  /** The position and index among visible nodes of every top-level block. */
  const visible = () => {
    const found: { pos: number; end: number }[] = [];
    view.state.doc.forEach((node, pos) => {
      if (isVisible(node)) found.push({ pos, end: pos + node.nodeSize });
    });
    return found;
  };

  return {
    view,
    onUpdate: (listener: () => void) => listeners.add(listener),
    getSource: () => document.update(view.state.doc),
    /** The Markdown the whole document would have if written from scratch. */
    canonical: () => codec.serialize(visibleNodes(view.state.doc)),
    getFrontMatter: () => document.frontMatter,
    setFrontMatter(text: string) {
      document.setFrontMatter(text);
      onInput();
    },
    /** Scrolls to the block at a source offset, unless the user is busy here. */
    reveal(offset: number) {
      if (root.contains(root.ownerDocument.activeElement)) return;
      const index = document.nodeAt(offset);
      const block = index === null ? undefined : visible()[index];
      const dom = block && view.nodeDOM(block.pos);
      if (!(dom instanceof HTMLElement)) return;
      dom.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
      // An animation leaves the DOM, which the editor watches, untouched.
      dom.animate?.([{ backgroundColor: "rgb(120 160 255 / 25%)" }, { backgroundColor: "transparent" }], 900);
    },
    /** The source offset of the block at a document position. */
    offsetAt(pos: number) {
      document.update(view.state.doc);
      const index = visible().findIndex((block) => pos < block.end);
      return index < 0 ? null : document.offsetOf(index);
    },
    setSource(source: string) {
      if (source === document.source) return;
      loading = true;
      try {
        const { doc, parsed } = codec.parse(SourceDocument.body(source));
        replaceContent(view, doc, key);
        document.load(source, view.state.doc, parsed);
      } finally {
        loading = false;
      }
    },
    setEnabled(enabled: boolean) {
      crepe.setReadonly(!enabled);
      // The view reads the flag on its next update.
      view.setProps({});
    },
    refreshTheme: () => paint(),
    composing: () => view.composing,
    destroy: () => crepe.destroy(),
  };
}
