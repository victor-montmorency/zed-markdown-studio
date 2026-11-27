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
import { commonSubsequence, SourceDocument, type Block, type Codec } from "./source";

interface MdNode {
  type: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

function createCodec(ctx: Ctx): Codec {
  const remark = ctx.get(remarkCtx);
  const schema = ctx.get(schemaCtx);
  const serializer = ctx.get(serializerCtx);
  const toDoc = (tree: MdNode) =>
    ParserState.create(schema, { parse: () => tree, runSync: (t: unknown) => t } as never)("");

  return {
    parse: (source) => ParserState.create(schema, remark)(source),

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
        toDoc({ type: "root", children: [child] }).forEach((node) => {
          if (node.type.name !== "paragraph" || node.content.size > 0) nodes.push(node);
        });
        blocks.push({ start, end, nodes });
      }
      return { blocks, definitions };
    },

    serialize: (nodes) =>
      serializer(schema.topNodeType.create(null, nodes))
        .trimEnd()
        // A space still being typed at the end of a line is not written yet.
        .replace(/(?:&#x20;|&#x9;)+$/gm, ""),
  };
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

export async function createEditor(root: HTMLElement, onInput: () => void) {
  let loading = false;
  const crepe = new Crepe({
    root,
    features: {
      // Crepe's image block stores its zoom level in the alt text.
      [Crepe.Feature.ImageBlock]: false,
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
            },
          }),
        }),
    ),
  );
  await crepe.create();

  // Code blocks follow the system theme, like the rest of the page.
  const dark = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  const paint = () => crepe.editor.action(setCodeMirrorTheme(dark?.matches ? oneDark : []));
  paint();
  dark?.addEventListener("change", paint);

  const codec = crepe.editor.action(createCodec);
  const view = crepe.editor.action((ctx) => ctx.get(editorViewCtx));
  const document = new SourceDocument(codec);
  const keys = new WeakMap<Node, string>();
  const key = (node: Node) => {
    let value = keys.get(node);
    if (value === undefined) keys.set(node, (value = codec.serialize([node])));
    return value;
  };

  return {
    view,
    getSource: () => document.update(view.state.doc),
    setSource(source: string) {
      if (source === document.source) return;
      loading = true;
      try {
        replaceContent(view, codec.parse(SourceDocument.body(source)), key);
      } finally {
        loading = false;
      }
      document.load(source, view.state.doc);
    },
    setEnabled(enabled: boolean) {
      crepe.setReadonly(!enabled);
      // The view reads the flag on its next update.
      view.setProps({});
    },
    composing: () => view.composing,
    destroy: () => crepe.destroy(),
  };
}
