/** The menu of documents open in Zed. */

interface Listed {
  id: string;
  name: string;
  path: string;
}

export function switcher(button: HTMLButtonElement, menu: HTMLElement, docId: string, token: string) {
  const setOpen = (open: boolean) => {
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };

  async function load(): Promise<Listed[]> {
    const response = await fetch(`/s/${token}/docs`, { cache: "no-store" });
    if (!response.ok) throw new Error(response.statusText);
    return ((await response.json()) as { documents: Listed[] }).documents;
  }

  /** Shows the document's name in the bar and the window title. */
  async function name() {
    try {
      const own = (await load()).find((d) => d.id === docId);
      if (own) {
        button.textContent = own.name;
        document.title = `${own.name} · Markdown Studio`;
      }
    } catch {
      // The menu shows the error when opened.
    }
  }

  async function open() {
    menu.replaceChildren();
    setOpen(true);
    let listed: Listed[];
    try {
      listed = await load();
    } catch {
      menu.textContent = "Could not reach Zed.";
      return;
    }
    for (const doc of listed) {
      const item = document.createElement("a");
      item.href = `/doc/${doc.id}?${new URLSearchParams({ token })}`;
      const name = document.createElement("span");
      name.textContent = doc.name;
      item.append(name);
      if (doc.path !== doc.name) {
        const path = document.createElement("small");
        path.textContent = doc.path;
        item.append(path);
      }
      if (doc.id === docId) item.setAttribute("aria-current", "page");
      menu.append(item);
    }
    const hint = document.createElement("p");
    hint.textContent = listed.length > 1 ? "Markdown files open in Zed" : "Open more Markdown files in Zed to switch between them here.";
    menu.append(hint);
    menu.querySelector<HTMLElement>("a:not([aria-current])")?.focus();
  }

  button.addEventListener("click", () => (menu.hidden ? void open() : setOpen(false)));
  document.addEventListener("click", (event) => {
    if (!menu.hidden && !button.parentElement!.contains(event.target as Node)) setOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) {
      setOpen(false);
      button.focus();
    }
  });
  return name;
}
