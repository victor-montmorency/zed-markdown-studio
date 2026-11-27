/** Renders Mermaid diagrams. The library is large, so it is loaded on first use. */
let count = 0;

export function isDarkTheme(): boolean {
  const override = document.documentElement.dataset.theme;
  if (override === "dark") return true;
  if (override === "light") return false;
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

export async function renderMermaid(source: string, dark = isDarkTheme()): Promise<{ id: string; content: string | HTMLElement }> {
  const id = `mermaid-${++count}`;
  try {
    const { default: mermaid } = await import("mermaid");
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme: dark ? "dark" : "default",
    });
    return { id, content: (await mermaid.render(id, source)).svg };
  } catch (error) {
    const message = document.createElement("pre");
    message.className = "diagram-error";
    message.textContent = error instanceof Error ? error.message : String(error);
    return { id, content: message };
  }
}
