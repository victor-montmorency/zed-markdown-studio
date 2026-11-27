/** Random editing must always leave a source that reads back as the editor shows. */
import { readFileSync } from "node:fs";
import { TextSelection } from "@milkdown/kit/prose/state";
import { expect, it, vi } from "vitest";
import { createEditor } from "../src/editor";

/** Which marker or number a list uses depends on its neighbours alone. */
const unmarked = (markdown: string) => markdown.replace(/^([ \t>]*)(?:[-*+]|\d+[.)])(?= |$)/gm, "$1-");

// Raise SEEDS for a longer search.
it("leaves a source that reads back as shown, whatever is edited", async () => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  const editor = await createEditor(document.body.appendChild(document.createElement("div")), () => {});
  const fixture = /const FIXTURE = `([\s\S]*?)`;\n/.exec(readFileSync("test/editor.test.ts", "utf8"))![1]!.replace(/\\`/g, "`").replace(/\\\\/g, "\\");
  const sources = [fixture, readFileSync("../samples/demo.md", "utf8"), readFileSync("../README.md", "utf8"),
    "- a\n- b\n\n- c\n\ntext\n\n* d\n\n> q\n\n> r\n\n    code\n\n- e\n    - f\n\n1. g\n\n2) h\n"];
  const failures = new Map<string, string>();
  for (let seed = 1; seed <= Number(process.env.SEEDS ?? 80); seed++) {
    let state = seed;
    const random = (n: number) => { state = (state * 48271) % 2147483647; return state % n; };
    const original = sources[seed % sources.length]!;
    editor.setSource("");
    editor.setSource(original);
    const log: string[] = [];
    for (let step = 0; step < 6; step++) {
      const { state: s } = editor.view;
      const size = s.doc.content.size;
      const at = TextSelection.near(s.doc.resolve(random(size))).from;
      const kind = random(6);
      try {
        let tr = s.tr;
        if (kind === 0) tr = tr.insertText(["x", " ", "*", "_", "# ", "- ", "1. ", "`", "[", "|", "<", "> ", "word ", "$", "\\"][random(15)]!, at);
        else if (kind === 1) tr = tr.delete(at, Math.min(size, at + 1 + random(12)));
        else if (kind === 2) tr = tr.split(at);
        else if (kind === 3) { const i = random(s.doc.childCount); let pos = 0; for (let k = 0; k < i; k++) pos += s.doc.child(k).nodeSize; tr = tr.delete(pos, pos + s.doc.child(i).nodeSize); }
        else if (kind === 4) { const i = random(s.doc.childCount); let pos = 0; for (let k = 0; k < i; k++) pos += s.doc.child(k).nodeSize; tr = tr.insert(random(2) ? pos : size, s.doc.child(random(s.doc.childCount))); }
        else tr = tr.insertText("y", at, Math.min(size, at + random(30)));
        editor.view.dispatch(tr);
        log.push(`${kind}@${at}`);
      } catch { continue; }
      const source = editor.getSource();
      const shown = editor.canonical();
      const doc = editor.view.state.doc;
      // What a fresh load shows, against what writing from scratch would show.
      editor.setSource("");
      editor.setSource(source);
      const read = editor.canonical();
      editor.setSource("");
      editor.setSource(shown + "\n");
      const ideal = editor.canonical();
      if (unmarked(read) !== unmarked(ideal)) {
        let i = 0; while (read[i] === ideal[i]) i++;
        const signature = JSON.stringify(read.slice(Math.max(0, i - 40), i + 50)) + "\n   ideal " + JSON.stringify(ideal.slice(Math.max(0, i - 40), i + 50));
        const group = `src${seed % sources.length} kind${kind} ${doc.childCount}`;
        if (!failures.has(group)) failures.set(group, `seed ${seed} ${log.join(",")}\n   read  ${signature}`);
        break;
      }
      // Carry on from the reloaded source.
      editor.setSource("");
      editor.setSource(source);
    }
  }
  await editor.destroy();
  expect([...failures.values()]).toEqual([]);
}, 600_000);
