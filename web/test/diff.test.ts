import { describe, expect, it } from "vitest";
import { apply, diff, merge } from "../src/diff";

describe("diff", () => {
  it.each([
    ["", "abc"],
    ["abc", ""],
    ["a 😀 b", "a 😁 b"],
    ["😀😀", "😀x😀"],
    ["one two three", "ONE two THREE"],
  ])("turns %j into %j without splitting characters", (from, to) => {
    const splices = diff(from, to);
    expect(apply(from, splices)).toBe(to);
    for (const s of splices) {
      for (const at of [s.start, s.end]) expect(from.charCodeAt(at) & 0xfc00).not.toBe(0xdc00);
      expect(s.text.isWellFormed()).toBe(true);
    }
  });

  it("keeps distant changes apart", () => {
    expect(diff("one two three", "ONE two THREE")).toHaveLength(2);
  });
});

describe("merge", () => {
  it("combines changes in different places", () => {
    expect(merge("aaa bbb ccc", "AAA bbb CCC", "aaa BBB ccc")).toEqual({ text: "AAA BBB CCC", lost: false });
  });

  it("prefers their side on a collision", () => {
    expect(merge("hello", "hallo", "hullo")).toEqual({ text: "hullo", lost: true });
  });
});
