import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TextSelection } from "@milkdown/kit/prose/state";
import { createEditor } from "../src/editor";

// Syntax a WYSIWYG round trip would normally rewrite.
const FIXTURE = `---
title: Fixture
---

Setext heading
==============

# ATX *heading* with _both_ markers ##

A paragraph with a [reference][ref] link, a <span>tag</span>, \`code\`,
a soft-wrapped line and 😀.
Hard break\\
here.

* star item
* another
    * nested with four spaces

- [ ] task
- [x] done

1) one
1) one again

| Column A | B   |
|:---------|----:|
| 1        | 2   |

\`\`\`mermaid
graph TD; A-->B;
\`\`\`

~~~
tildes
~~~

    indented code

$$
E = mc^2
$$

Inline $a+b$ math, and $5 and $10 prices.

> quote
lazy line

***

<!-- a comment -->

<div align="center">
  <img src="x.png">
</div>

![alt text](image.png "Title")

Footnote[^1].

[^1]: The note.

[ref]: https://example.com "Ref"

Last paragraph.
`;

let editor: Awaited<ReturnType<typeof createEditor>>;
const onInput = vi.fn();

beforeAll(async () => {
  // jsdom lacks it; code blocks use it to render lazily.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  editor = await createEditor(document.body.appendChild(document.createElement("div")), onInput);
});
afterAll(() => editor.destroy());

/** Types `insert` right after the first occurrence of `after` in the editor. */
function type(after: string, insert: string) {
  let at: number | undefined;
  editor.view.state.doc.descendants((node, pos) => {
    const i = node.isText ? node.text!.indexOf(after) : -1;
    if (at === undefined && i >= 0) at = pos + i + after.length;
  });
  expect(at, after).toBeDefined();
  editor.view.dispatch(editor.view.state.tr.insertText(insert, at));
}

function open(source: string) {
  editor.setSource("");
  editor.setSource(source);
}

/** Opens the fixture, types, and expects exactly one replacement in the source. */
function expectEdit(after: string, insert: string, from: string, to: string) {
  open(FIXTURE);
  type(after, insert);
  expect(editor.getSource()).toBe(FIXTURE.replace(from, to));
}

describe("source preservation", () => {
  it.each([
    ["the fixture", FIXTURE],
    ["an empty file", ""],
    ["no final newline", "# a\ntext"],
    ["extra blank lines", "\n\na\n\n\n\nb\n\n\n"],
    ["only a definition", "[a]: https://example.com\n"],
    ["a list at the end", "- a\n- b\n"],
    ["a table at the end", "| a |\n|---|\n| b |\n"],
    ["empty line markers", "a\n\n<br />\n\nb\n"],
  ])("changes nothing when %s is only opened", (_, source) => {
    onInput.mockClear();
    open(source);
    expect(editor.getSource()).toBe(source);
    expect(onInput).not.toHaveBeenCalled();
  });

  it("shows the text", () => {
    open(FIXTURE);
    expect(editor.view.state.doc.textContent).toContain("Setext heading");
    expect(editor.view.state.doc.textContent).not.toContain("title: Fixture");
  });

  it("edits a paragraph only", () => {
    expectEdit("Last", " edited", "Last paragraph", "Last edited paragraph");
  });

  it("keeps a setext heading", () => {
    expectEdit("Setext", " old", "Setext heading", "Setext old heading");
  });

  it("keeps emphasis markers and closing hashes", () => {
    expectEdit(" with ", "the ", "with _both_", "with the _both_");
  });

  it("keeps reference links and soft wraps", () => {
    expectEdit("a soft-wrapped", " long", "a soft-wrapped line", "a soft-wrapped long line");
  });

  it("keeps list markers", () => {
    expectEdit("another", " one", "* another", "* another one");
  });

  it.each(["-", "*", "+"])("adds list items with the list's %s bullet", (bullet) => {
    open(`${bullet} one\n${bullet} two\n\nend\n`);
    let at = 0;
    editor.view.state.doc.descendants((n, pos) => {
      if (n.text === "two") at = pos + n.nodeSize;
    });
    const { state } = editor.view;
    editor.view.dispatch(state.tr.split(at, 2).insertText("three", at + 4));
    expect(editor.getSource()).toBe(`${bullet} one\n${bullet} two\n${bullet} three\n\nend\n`);
  });

  it("shows and edits the front matter", () => {
    open("---\ntitle: a\n---\n\ntext\n");
    expect(editor.getFrontMatter()).toBe("title: a");
    editor.setFrontMatter("title: b\ndraft: true");
    expect(editor.getSource()).toBe("---\ntitle: b\ndraft: true\n---\n\ntext\n");
    open("text\n");
    expect(editor.getFrontMatter()).toBeNull();
  });

  it("maps blocks to source offsets and back", () => {
    const source = "---\na: 1\n---\n\n# T\n\n[x]: https://example.com\n\nsecond\n";
    open(source);
    const second = editor.view.state.doc.child(0).nodeSize + 1;
    expect(editor.offsetAt(1)).toBe(source.indexOf("# T"));
    expect(editor.offsetAt(second)).toBe(source.indexOf("second"));
  });

  it("starts an unchecked task after a done one", () => {
    open("- [x] done\n");
    let at = 0;
    editor.view.state.doc.descendants((n, pos) => {
      if (n.text === "done") at = pos + n.nodeSize;
    });
    editor.view.dispatch(editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, at)));
    const event = new KeyboardEvent("keydown", { key: "Enter" });
    expect(editor.view.someProp("handleKeyDown", (handle) => handle(editor.view, event))).toBe(true);
    editor.view.dispatch(editor.view.state.tr.insertText("next"));
    expect(editor.getSource()).toBe("- [x] done\n- [ ] next\n");
  });

  /** The position just after the first text node equal to `text`. */
  function endOf(text: string) {
    let at = 0;
    editor.view.state.doc.descendants((n, pos) => {
      if (n.text === text && !at) at = pos + n.nodeSize;
    });
    return at;
  }

  it("keeps the indentation of a rewritten block", () => {
    open("a\n\n  ```\n    two\n  ```\n\nb\n");
    const { doc } = editor.view.state;
    editor.view.dispatch(editor.view.state.tr.delete(0, doc.child(0).nodeSize));
    expect(editor.getSource()).toBe("  ```\n    two\n  ```\n\nb\n");
    type("two", "!");
    const source = editor.getSource();
    open(source);
    expect(editor.view.state.doc.child(0).textContent).toBe("  two!");
  });

  it("keeps neighbouring lists apart", () => {
    open("- a\n\nbetween\n\n- b\n");
    const { doc } = editor.view.state;
    const from = doc.child(0).nodeSize;
    editor.view.dispatch(editor.view.state.tr.delete(from, from + doc.child(1).nodeSize));
    expect(editor.getSource()).toBe("- a\n\n* b\n");
  });

  it("does not let a new list swallow indented code", () => {
    open("text\n\n    code\n");
    const { schema } = editor.view.state;
    const item = schema.nodes.list_item!.create(null, schema.nodes.paragraph!.create(null, schema.text("item")));
    const list = schema.nodes.bullet_list!.create(null, item);
    editor.view.dispatch(editor.view.state.tr.replaceWith(0, editor.view.state.doc.child(0).nodeSize, list));
    expect(editor.getSource()).toBe("- item\n\n```\ncode\n```\n");
  });

  it("writes an empty list item without a placeholder", () => {
    open("- a\n");
    editor.view.dispatch(editor.view.state.tr.split(endOf("a"), 2));
    expect(editor.getSource()).toBe("- a\n-\n");
  });

  it("keeps table layout where the width allows", () => {
    open(FIXTURE);
    type("Column A", "!");
    const source = editor.getSource();
    expect(source).toContain("Column A!");
    expect(source.split("| Column")[0]).toBe(FIXTURE.split("| Column")[0]);
    expect(source.split("```mermaid")[1]).toBe(FIXTURE.split("```mermaid")[1]);
  });

  it("keeps code fences", () => {
    expectEdit("tildes", " here", "tildes\n", "tildes here\n");
  });

  it("applies distant edits separately", () => {
    open(FIXTURE);
    type("Setext", "!");
    type("Last", "!");
    expect(editor.getSource()).toBe(
      FIXTURE.replace("Setext", "Setext!").replace("Last", "Last!"),
    );
  });

  it("builds on earlier edits", () => {
    open("one\n\n_two_ three\n");
    type("one", " 1");
    editor.getSource();
    type("three", " 3");
    expect(editor.getSource()).toBe("one 1\n\n_two_ three 3\n");
  });

  it("holds back a trailing space", () => {
    open("word\n\nnext\n");
    type("word", " ");
    expect(editor.getSource()).toBe("word\n\nnext\n");
    type("word ", "more");
    expect(editor.getSource()).toBe("word more\n\nnext\n");
  });

  it("splits and appends blocks", () => {
    open("# T\n\nab\n\nend\n");
    let at = 0;
    editor.view.state.doc.descendants((n, pos) => {
      if (n.text === "ab") at = pos + 1;
    });
    editor.view.dispatch(editor.view.state.tr.split(at));
    expect(editor.getSource()).toBe("# T\n\na\n\nb\n\nend\n");

    const { schema } = editor.view.state;
    const added = schema.nodes.paragraph!.create(null, schema.text("new"));
    editor.view.dispatch(editor.view.state.tr.insert(editor.view.state.doc.content.size, added));
    expect(editor.getSource()).toBe("# T\n\na\n\nb\n\nend\n\nnew\n");
  });

  it("deletes a block without touching the rest", () => {
    open("a\n\n[x]: https://example.com\n\n__b__\n\nc\n");
    const { doc } = editor.view.state;
    editor.view.dispatch(editor.view.state.tr.delete(0, doc.child(0).nodeSize));
    const source = editor.getSource();
    expect(source).toContain("[x]: https://example.com");
    expect(source.endsWith("__b__\n\nc\n")).toBe(true);
    expect(source.startsWith("a")).toBe(false);
  });

  it("writes into an empty file", () => {
    open("");
    editor.view.dispatch(editor.view.state.tr.insertText("hi", 1));
    expect(editor.getSource()).toBe("hi\n");
  });

  it("takes outside changes without echoing them, keeping the cursor", () => {
    open("first\n\nsecond\n");
    editor.view.dispatch(editor.view.state.tr.setSelection(TextSelection.create(editor.view.state.doc, 4)));
    onInput.mockClear();
    editor.setSource("first line\n\nsecond\n\nthird\n");
    expect(onInput).not.toHaveBeenCalled();
    expect(editor.view.state.selection.from).toBe(4);
    expect(editor.view.state.doc.textContent).toBe("first linesecondthird");
    expect(editor.getSource()).toBe("first line\n\nsecond\n\nthird\n");
  });
});
