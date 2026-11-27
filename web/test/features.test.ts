import { TextSelection } from "@milkdown/kit/prose/state";
import { describe, expect, it } from "vitest";
import { createEditor } from "../src/editor";
import { buildCleanHtml, standaloneHtml } from "../src/export";
import { headingSlug, moveBlock, duplicateBlock } from "../src/extensions";
import { findMatches } from "../src/search";
import { moveColAcrossTables, moveRowAcrossTables, transferCell } from "../src/table-dnd";

describe("headingSlug", () => {
  it("matches GitHub heading anchors", () => {
    expect(headingSlug("Demo document")).toBe("demo-document");
    expect(headingSlug("Hello, World! (v2)")).toBe("hello-world-v2");
    expect(headingSlug("foo_bar - baz")).toBe("foo_bar---baz");
  });
});

describe("findMatches", () => {
  it("finds matches case-insensitively, case-sensitively, and across inline marks", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const editor = await createEditor(root, () => {});
    editor.setSource("Hello **bold** world and HELLO again.\n");

    const insensitive = findMatches(editor.view.state.doc, "hello", false);
    expect(insensitive).toHaveLength(2);

    const sensitive = findMatches(editor.view.state.doc, "HELLO", true);
    expect(sensitive).toHaveLength(1);

    const acrossMarks = findMatches(editor.view.state.doc, "Hello bold world", true);
    expect(acrossMarks).toHaveLength(1);
    expect(editor.view.state.doc.textBetween(acrossMarks[0]!.from, acrossMarks[0]!.to)).toBe("Hello bold world");

    expect(findMatches(editor.view.state.doc, "", false)).toEqual([]);

    await editor.destroy();
    root.remove();
  });
});

describe("export helpers", () => {
  it("strips editor chrome and wraps standalone HTML cleanly", () => {
    const pm = document.createElement("div");
    pm.innerHTML = `
      <h1>Title</h1>
      <p contenteditable="true">Hello <span class="search-match">world</span></p>
      <div class="milkdown-table-block">
        <div class="handle cell-handle" draggable="true"></div>
        <div class="drag-preview"></div>
        <table class="children"><tbody class="content-dom" data-content-dom="true"><tr><td>A</td></tr></tbody></table>
      </div>
      <button class="block-delete-button"></button>
    `;
    const clean = buildCleanHtml(pm);
    expect(clean).toContain("<h1>Title</h1>");
    expect(clean).toContain("<p>Hello world</p>");
    expect(clean).toContain("<table><tbody><tr><td>A</td></tr></tbody></table>");
    expect(clean).not.toContain("cell-handle");
    expect(clean).not.toContain("drag-preview");
    expect(clean).not.toContain("block-delete-button");
    expect(clean).not.toContain("search-match");
    expect(clean).not.toContain("contenteditable");

    const html = standaloneHtml("A <B> & C", clean);
    expect(html).toContain("<title>A &lt;B&gt; &amp; C</title>");
    expect(html).toContain("@media print");
  });
});

describe("moveBlock", () => {
  it("moves paragraphs and list items up and down while keeping cursor offset", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const editor = await createEditor(root, () => {});
    editor.setSource("First\n\nSecond\n\nThird\n");

    const { view } = editor;
    const posOf = (needle: string) => {
      let found = -1;
      view.state.doc.descendants((node, pos) => {
        if (found < 0 && node.isText && node.text?.includes(needle)) {
          found = pos + node.text.indexOf(needle);
        }
      });
      return found;
    };

    // Place cursor inside "Second" and move it up above "First".
    const atSecond = posOf("cond");
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, atSecond)));
    expect(moveBlock(view, -1)).toBe(true);
    expect(editor.getSource()).toBe("Second\n\nFirst\n\nThird\n");
    expect(view.state.doc.textBetween(view.state.selection.from, view.state.selection.from + 4)).toBe("cond");

    // Move "Second" back down twice to the bottom.
    expect(moveBlock(view, 1)).toBe(true);
    expect(moveBlock(view, 1)).toBe(true);
    expect(editor.getSource()).toBe("First\n\nThird\n\nSecond\n");
    // Already at bottom: cannot move further down.
    expect(moveBlock(view, 1)).toBe(false);

    // Move a list item within its list.
    editor.setSource("- alpha\n- beta\n- gamma\n");
    const atBeta = posOf("eta");
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, atBeta)));
    expect(moveBlock(view, -1)).toBe(true);
    expect(editor.getSource()).toBe("- beta\n- alpha\n- gamma\n");

    // Duplicate a list item and a paragraph.
    expect(duplicateBlock(view)).toBe(true);
    expect(editor.getSource()).toBe("- beta\n- beta\n- alpha\n- gamma\n");

    editor.setSource("Alpha\n\nOmega\n");
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, posOf("pha"))));
    expect(duplicateBlock(view)).toBe(true);
    expect(editor.getSource()).toBe("Alpha\n\nAlpha\n\nOmega\n");

    await editor.destroy();
    root.remove();
  });
});

describe("cross-table drag helpers", () => {
  const tablePositions = (doc: { forEach: (fn: (n: { type: { name: string } }, pos: number) => void) => void }) => {
    const positions: number[] = [];
    doc.forEach((node, pos) => {
      if (node.type.name === "table") positions.push(pos);
    });
    return positions;
  };

  it("moves rows and columns across tables (including mismatched sizes) and transfers/swaps cells", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const editor = await createEditor(root, () => {});
    const { view } = editor;

    // 1. Move row from Table A (2 cols) into Table B (3 cols) -> pads missing column cleanly.
    editor.setSource(
      "| A1 | A2 |\n| -- | -- |\n| r1 | r2 |\n| r3 | r4 |\n\n| B1 | B2 | B3 |\n| -- | -- | -- |\n| x1 | x2 | x3 |\n",
    );
    let [tA, tB] = tablePositions(view.state.doc);
    expect(moveRowAcrossTables(view, tA!, 1, tB!, 2)).toBe(true);
    let md = editor.getSource();
    expect(md).not.toMatch(/\| r1\s+\| r2\s+\|\n\| r3/);
    expect(md).toMatch(/\| x1\s+\| x2\s+\| x3\s+\|\n\| r1\s+\| r2\s+\|\s+\|/);

    // 2. Move column from Table A (2 cols, 2 rows) into Table B (3 cols, 3 rows).
    [tA, tB] = tablePositions(view.state.doc);
    expect(moveColAcrossTables(view, tA!, 1, tB!, 1)).toBe(true);
    md = editor.getSource();
    expect(md).toMatch(/\| B1\s+\| A2\s+\| B2\s+\| B3\s+\|/);
    expect(md).toMatch(/\| x1\s+\| r4\s+\| x2\s+\| x3\s+\|/);

    // 3. Swap two non-empty cells across tables, then move a cell into an empty cell.
    editor.setSource(
      "| H1 | H2 |\n| -- | -- |\n| alpha |  |\n\n| K1 | K2 |\n| -- | -- |\n| beta |  |\n",
    );
    [tA, tB] = tablePositions(view.state.doc);
    // Swap alpha <-> beta across tables.
    expect(transferCell(view, tA!, 1, 0, tB!, 1, 0)).toBe(true);
    md = editor.getSource();
    expect(md).toMatch(/\| beta\s+\|\s+\|[\s\S]*\| alpha\s+\|\s+\|/);

    // Move beta into Table B's empty cell (row 1, col 1).
    [tA, tB] = tablePositions(view.state.doc);
    expect(transferCell(view, tA!, 1, 0, tB!, 1, 1)).toBe(true);
    md = editor.getSource();
    expect(md).toMatch(/\| alpha\s+\| beta\s+\|/);

    await editor.destroy();
    root.remove();
  });
});
