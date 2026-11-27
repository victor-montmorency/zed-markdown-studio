import fastDiff from "fast-diff";

/** Replaces `[start, end)` of a string (UTF-16 offsets) with `text`. */
export interface Splice {
  start: number;
  end: number;
  text: string;
}

/** Hunks closer than this are joined, so a rewritten word stays one change. */
const JOIN = 3;

const isLow = (s: string, i: number) => (s.charCodeAt(i) & 0xfc00) === 0xdc00;

/** The sorted, non-overlapping splices turning `from` into `to`. */
export function diff(from: string, to: string): Splice[] {
  const raw: { start: number; end: number; toStart: number; toEnd: number }[] = [];
  let a = 0;
  let b = 0;
  let open: (typeof raw)[number] | undefined;
  for (const [kind, part] of fastDiff(from, to)) {
    if (kind === fastDiff.EQUAL) {
      a += part.length;
      b += part.length;
      if (part.length >= JOIN) open = undefined;
      continue;
    }
    if (!open) raw.push((open = { start: a, end: a, toStart: b, toEnd: b }));
    if (kind === fastDiff.DELETE) a += part.length;
    else b += part.length;
    open.end = a;
    open.toEnd = b;
  }

  const result: Splice[] = [];
  let last: (typeof raw)[number] | undefined;
  for (const hunk of raw) {
    // Never cut a surrogate pair in half.
    while (isLow(from, hunk.start) || isLow(to, hunk.toStart)) {
      hunk.start--;
      hunk.toStart--;
    }
    while (isLow(from, hunk.end) || isLow(to, hunk.toEnd)) {
      hunk.end++;
      hunk.toEnd++;
    }
    if (last && hunk.start <= last.end) {
      last.end = hunk.end;
      last.toEnd = hunk.toEnd;
      result[result.length - 1] = { start: last.start, end: last.end, text: to.slice(last.toStart, last.toEnd) };
    } else {
      last = hunk;
      result.push({ start: hunk.start, end: hunk.end, text: to.slice(hunk.toStart, hunk.toEnd) });
    }
  }
  return result;
}

export function apply(text: string, splices: Splice[]): string {
  let result = "";
  let copied = 0;
  for (const s of splices) {
    result += text.slice(copied, s.start) + s.text;
    copied = s.end;
  }
  return result + text.slice(copied);
}

/**
 * Three-way merge of two sets of changes to `base`. Changes of `ours` that
 * collide with `theirs` are left out and reported as `lost`. With
 * `allowTouching`, changes that are merely adjacent do not collide.
 */
export function merge(base: string, ours: string, theirs: string, allowTouching = false) {
  if (ours === base || ours === theirs) return { text: theirs, lost: false };
  if (theirs === base) return { text: ours, lost: false };
  const remote = diff(base, theirs);
  const collides = (a: Splice, b: Splice) =>
    allowTouching
      ? (a.start < b.end && b.start < a.end) || a.start === b.start
      : a.start <= b.end && b.start <= a.end;
  let lost = false;
  const kept = diff(base, ours).filter((mine) => {
    const clash = remote.some((other) => collides(mine, other));
    lost ||= clash;
    return !clash;
  });
  const all = [...remote, ...kept].sort((a, b) => a.start - b.start || a.end - b.end);
  return { text: apply(base, all), lost };
}
