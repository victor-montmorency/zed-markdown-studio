/**
 * Keeps the Markdown source behind the WYSIWYG document, so that an edit only
 * rewrites the blocks it touched. Everything else stays byte-for-byte.
 *
 * The source is a list of segments. Each remembers its original text and the
 * canonical Markdown ("key") of the editor blocks it produced. A block whose key
 * is unchanged keeps its original text.
 */
import type { Node } from "@milkdown/kit/prose/model";
import { merge } from "./diff";

/** A top-level piece of a parsed source. */
export interface Block {
  start: number;
  end: number;
  nodes: Node[];
}

export interface Parsed {
  blocks: Block[];
  /** The source of all link definitions. */
  definitions: string;
}

export interface Codec {
  /** The whole editor document for a source, and its blocks if it has them. */
  parse(source: string): { doc: Node; parsed: Parsed | null };
  /** The source split into top-level blocks, or `null` if it cannot be. */
  blocks(source: string): Parsed | null;
  /** Canonical Markdown for consecutive top-level nodes. */
  serialize(nodes: Node[]): string;
}

interface Segment {
  /** Text between the previous segment and this one. */
  gap: string;
  src: string;
  /** Empty for source the editor does not show, such as link definitions. */
  keys: string[];
}

/** Opening fence, content, and closing fence with the blank lines after it. */
const FRONT_MATTER = /^(---\n)(?!\n)([\s\S]*?)(\n(?:---|\.\.\.)[ \t]*(?:\n+|$))/;
/** A bullet list marker, after any indentation and quote markers. */
const BULLET = /^([ \t>]*)([-*+]) /m;
const BLANK_LINE = /\n[ \t]*\n/;

/** Top-level nodes that stand for something in the source. */
export function visibleNodes(doc: Node): Node[] {
  const nodes: Node[] = [];
  doc.forEach((node) => {
    if (node.type.name !== "paragraph" || node.content.size > 0) nodes.push(node);
  });
  return nodes;
}

export class SourceDocument {
  private lead = "";
  private segments: Segment[] = [];
  private tail = "";
  private definitions = "";
  private cache = new WeakMap<Node, string>();

  constructor(private codec: Codec) {}

  get source(): string {
    const body = this.segments.map((s, i) => (i ? s.gap : "") + s.src).join("");
    return this.lead + body + this.tail;
  }

  /** Front matter is kept as is and not shown. */
  static body(source: string): string {
    return source.slice(FRONT_MATTER.exec(source)?.[0].length ?? 0);
  }

  /** The text between the front matter fences, if the source has them. */
  get frontMatter(): string | null {
    return FRONT_MATTER.exec(this.lead)?.[2] ?? null;
  }

  setFrontMatter(text: string): void {
    this.lead = this.lead.replace(FRONT_MATTER, (_, open, __, close) => open + text + close);
  }

  /** Where the block of the given visible node starts in the source. */
  offsetOf(node: number): number {
    let offset = this.lead.length;
    let seen = 0;
    for (const [i, s] of this.segments.entries()) {
      if (i) offset += s.gap.length;
      seen += s.keys.length;
      if (seen > node) break;
      offset += s.src.length;
    }
    return offset;
  }

  /** The visible node showing the source at `offset`. */
  nodeAt(offset: number): number | null {
    let end = this.lead.length;
    if (offset < end) return null;
    let seen = 0;
    for (const [i, s] of this.segments.entries()) {
      end += (i ? s.gap.length : 0) + s.src.length;
      if (offset <= end || i === this.segments.length - 1) {
        if (!s.keys.length) return seen ? seen - 1 : null;
        // A segment may hold several blocks: pick by how far into it we are.
        const into = Math.max(0, offset - (end - s.src.length)) / (s.src.length + 1);
        return seen + Math.min(s.keys.length - 1, Math.floor(into * s.keys.length));
      }
      seen += s.keys.length;
    }
    return null;
  }

  /** Adopts `source`, which the editor currently shows as `doc`. */
  load(source: string, doc: Node, known?: Parsed | null): void {
    const body = SourceDocument.body(source);
    this.lead = source.slice(0, source.length - body.length);
    const keys = visibleNodes(doc).map((n) => this.key(n));
    const parsed = known === undefined ? this.codec.blocks(body) : known;
    this.definitions = parsed?.definitions ?? "";

    const count = parsed?.blocks.reduce((n, b) => n + b.nodes.length, 0);
    if (!parsed || count !== keys.length) {
      // No reliable mapping: treat the whole body as one block.
      const trimmed = body.trimEnd();
      this.segments = body ? [{ gap: "", src: trimmed, keys }] : [];
      this.tail = body.slice(trimmed.length);
      return;
    }

    this.segments = [];
    let end = 0;
    let used = 0;
    const add = (start: number, stop: number, mine: string[]) => {
      let gap = body.slice(end, start);
      // Space before the first segment survives even if that segment is deleted.
      if (!this.segments.length) {
        this.lead += gap;
        gap = "";
      }
      this.segments.push({ gap, src: body.slice(start, stop), keys: mine });
      end = stop;
    };
    // Source between blocks that is more than space belongs to a hidden segment.
    const addHidden = (until: number) => {
      const between = body.slice(end, until);
      const text = between.trim();
      if (!text) return;
      const start = end + between.indexOf(text);
      add(start, start + text.length, []);
    };
    for (const block of parsed.blocks) {
      addHidden(block.start);
      add(block.start, block.end, keys.slice(used, (used += block.nodes.length)));
    }
    addHidden(body.length);
    this.tail = body.slice(end);
  }

  /** Brings the source up to date with the editor and returns it. */
  update(doc: Node): string {
    const nodes = visibleNodes(doc);
    const keys = nodes.map((n) => this.key(n));
    const old = this.segments.flatMap((s) => s.keys);
    if (old.length === keys.length && old.every((k, i) => k === keys[i])) return this.source;

    const match = commonSubsequence(old, keys);
    const result: Segment[] = [];
    const changed = new Set<Segment>();
    let pending: Segment[] = [];
    let used = 0; // new nodes already placed
    let offset = 0; // old keys already visited

    const flush = (until: number) => {
      const group = this.rewrite(pending, nodes.slice(used, until), keys.slice(used, until));
      for (const s of group) if (!pending.includes(s)) changed.add(s);
      result.push(...group);
      pending = [];
    };

    for (const segment of this.segments) {
      const first = match[offset];
      const kept =
        segment.keys.length > 0 &&
        first !== undefined &&
        first >= used &&
        segment.keys.every((_, i) => match[offset + i] === first + i);
      offset += segment.keys.length;
      if (kept) {
        flush(first);
        result.push(segment);
        used = first + segment.keys.length;
      } else {
        pending.push(segment);
      }
    }
    flush(keys.length);

    this.separate(result, changed);
    this.segments = result;
    if (result.length && !this.tail) this.tail = "\n";
    return this.source;
  }

  /** The segments replacing `old` now that its blocks became `nodes`. */
  private rewrite(old: Segment[], nodes: Node[], keys: string[]): Segment[] {
    const visible = old.filter((s) => s.keys.length > 0);
    if (nodes.length === 0) return old.filter((s) => s.keys.length === 0);

    // Block for block: each keeps its place and, if possible, its style.
    if (visible.length === nodes.length && visible.every((s) => s.keys.length === 1)) {
      let next = 0;
      return old.map((s) => {
        if (!s.keys.length) return s;
        const i = next++;
        if (s.keys[0] === keys[i]) return s;
        return { gap: s.gap, src: this.restyle(s, [nodes[i]!], [keys[i]!]), keys: [keys[i]!] };
      });
    }

    const joined: Segment = {
      gap: visible[0]?.gap ?? "\n\n",
      src: visible.map((s, i) => (i ? s.gap : "") + s.src).join(""),
      keys: visible.flatMap((s) => s.keys),
    };
    const src = visible.length ? this.restyle(joined, nodes, keys) : this.codec.serialize(nodes);
    return [{ gap: joined.gap, src, keys }, ...old.filter((s) => s.keys.length === 0)];
  }

  /**
   * Applies the change from the old canonical Markdown to the new one onto the
   * original text. Used only if the result reads back as the new blocks.
   */
  private restyle(old: Segment, nodes: Node[], keys: string[]): string {
    const canonical = this.codec.serialize(nodes);
    const patched = merge(old.keys.join("\n\n"), canonical, old.src, true);
    // New list items get the canonical bullet; a list must not mix bullets.
    const bullet = BULLET.exec(old.src)?.[2];
    const rebullet = (text: string) => (bullet ? text.replace(new RegExp(BULLET, "gm"), `$1${bullet} `) : text);
    const candidates = patched.lost ? [] : [patched.text, rebullet(patched.text)];
    candidates.push(rebullet(canonical));
    return candidates.find((text) => this.reads(text, keys)) ?? canonical;
  }

  private reads(source: string, keys: string[]): boolean {
    const context = this.definitions ? `${source}\n\n${this.definitions}` : source;
    const found = this.codec.blocks(context)?.blocks.flatMap((b) => b.nodes);
    return (
      !!found &&
      found.filter((n) => n.type.name !== "paragraph" || n.content.size > 0).length === keys.length &&
      visibleKeys(found, (n) => this.key(n)).every((k, i) => k === keys[i])
    );
  }

  /** Widens separators where a rewritten block would run into its neighbour. */
  private separate(segments: Segment[], changed: Set<Segment>): void {
    for (let i = 1; i < segments.length; i++) {
      const [a, b] = [segments[i - 1]!, segments[i]!];
      if ((!changed.has(a) && !changed.has(b)) || BLANK_LINE.test(b.gap)) continue;
      if (b.gap.includes("\n") && this.reads(a.src + b.gap + b.src, [...a.keys, ...b.keys])) continue;
      segments[i] = { ...b, gap: "\n\n" };
      if (changed.has(b)) changed.add(segments[i]!);
    }
  }

  private key(node: Node): string {
    let key = this.cache.get(node);
    if (key === undefined) this.cache.set(node, (key = this.codec.serialize([node])));
    return key;
  }
}

function visibleKeys(nodes: Node[], key: (n: Node) => string): string[] {
  return nodes.filter((n) => n.type.name !== "paragraph" || n.content.size > 0).map(key);
}

/** For each item of `a`, the index in `b` it is matched with, if any. */
export function commonSubsequence(a: string[], b: string[]): (number | undefined)[] {
  const match: (number | undefined)[] = new Array(a.length);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) match[start] = start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) match[--endA] = --endB;

  const rows = endA - start;
  const cols = endB - start;
  // A huge rewrite is not worth the table; the middle is simply replaced.
  if (rows * cols > 4_000_000) return match;
  const length = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      length[i]![j] =
        a[start + i] === b[start + j]
          ? length[i + 1]![j + 1]! + 1
          : Math.max(length[i + 1]![j]!, length[i]![j + 1]!);
    }
  }
  for (let i = 0, j = 0; i < rows && j < cols; ) {
    if (a[start + i] === b[start + j]) match[start + i++] = start + j++;
    else if (length[i + 1]![j]! >= length[i]![j + 1]!) i++;
    else j++;
  }
  return match;
}
