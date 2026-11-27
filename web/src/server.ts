/** URLs and requests of the local server that serves this page. */

/** A URL with a scheme or host, which the browser can load by itself. */
const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function decode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export function connection(docId: string, token: string) {
  const base = `/s/${token}`;
  return {
    resolveImage(src: string): string {
      if (ABSOLUTE.test(src)) return src;
      const path = decode(src.replace(/[?#].*$/, ""));
      return `${base}/file?${new URLSearchParams({ doc: docId, path })}`;
    },

    async uploadImage(file: File): Promise<string> {
      const query = new URLSearchParams({ doc: docId, name: file.name });
      const response = await fetch(`${base}/upload?${query}`, { method: "POST", body: file });
      if (!response.ok) throw new Error((await response.text()) || response.statusText);
      return ((await response.json()) as { path: string }).path;
    },

    async openDocument(path: string, fromRoot = false): Promise<string> {
      const response = await fetch(`${base}/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc: Number(docId), path, from_root: fromRoot }),
      });
      if (!response.ok) throw new Error((await response.text()) || response.statusText);
      return ((await response.json()) as { id: string }).id;
    },
  };
}
