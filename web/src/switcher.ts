/** The menu of open Zed documents and other Markdown files in the workspace. */

interface Listed {
  id: string;
  name: string;
  path: string;
}

interface WorkspaceFile {
  name: string;
  path: string;
}

interface DocsPayload {
  documents: Listed[];
  workspace?: WorkspaceFile[];
}

export function switcher(
  button: HTMLButtonElement,
  menu: HTMLElement,
  docId: string,
  token: string,
  openWorkspaceFile: (path: string) => Promise<void>,
) {
  const setOpen = (open: boolean) => {
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };

  async function load(): Promise<DocsPayload> {
    const response = await fetch(`/s/${token}/docs`, { cache: "no-store" });
    if (!response.ok) throw new Error(response.statusText);
    return (await response.json()) as DocsPayload;
  }

  /** Shows the document's name in the bar and the window title. */
  async function name() {
    try {
      const own = (await load()).documents.find((d) => d.id === docId);
      if (own) {
        button.textContent = own.name;
        document.title = `${own.name} · Markdown Studio`;
      }
    } catch {
      // The menu shows the error when opened.
    }
  }

  function renderEntries(
    list: HTMLElement,
    openDocs: Listed[],
    workspaceFiles: WorkspaceFile[],
    query: string,
  ) {
    list.replaceChildren();
    const needle = query.trim().toLowerCase();
    const match = (item: { name: string; path: string }) =>
      !needle || item.name.toLowerCase().includes(needle) || item.path.toLowerCase().includes(needle);

    const shownOpen = openDocs.filter(match);
    const shownWorkspace = workspaceFiles.filter(match);

    for (const doc of shownOpen) {
      const item = document.createElement("a");
      item.href = `/doc/${doc.id}?${new URLSearchParams({ token })}`;
      const label = document.createElement("span");
      label.textContent = doc.name;
      item.append(label);
      if (doc.path !== doc.name) {
        const path = document.createElement("small");
        path.textContent = doc.path;
        item.append(path);
      }
      if (doc.id === docId) item.setAttribute("aria-current", "page");
      list.append(item);
    }

    if (shownWorkspace.length) {
      const heading = document.createElement("p");
      heading.className = "section-label";
      heading.textContent = "Workspace files";
      list.append(heading);
      for (const file of shownWorkspace) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "workspace-file";
        const label = document.createElement("span");
        label.textContent = file.name;
        item.append(label);
        if (file.path !== file.name) {
          const path = document.createElement("small");
          path.textContent = file.path;
          item.append(path);
        }
        item.addEventListener("click", async () => {
          item.disabled = true;
          try {
            await openWorkspaceFile(file.path);
          } catch {
            item.disabled = false;
          }
        });
        list.append(item);
      }
    }

    if (!shownOpen.length && !shownWorkspace.length) {
      const empty = document.createElement("p");
      empty.textContent = "No matching Markdown files.";
      list.append(empty);
      return;
    }

    if (!needle && !shownWorkspace.length) {
      const hint = document.createElement("p");
      hint.textContent =
        openDocs.length > 1
          ? "Markdown files open in Zed"
          : "Open more Markdown files in Zed to switch between them here.";
      list.append(hint);
    }
  }

  async function open() {
    menu.replaceChildren();
    setOpen(true);
    let data: DocsPayload;
    try {
      data = await load();
    } catch {
      menu.textContent = "Could not reach Zed.";
      return;
    }
    const openDocs = data.documents;
    const workspaceFiles = data.workspace ?? [];
    const list = document.createElement("div");

    let filter: HTMLInputElement | null = null;
    let activeIdx = -1;
    const focusables = () => [...list.querySelectorAll<HTMLElement>("a, button.workspace-file")];
    const markActive = (idx: number) => {
      const items = focusables();
      activeIdx = items.length ? ((idx % items.length) + items.length) % items.length : -1;
      items.forEach((el, i) => {
        el.classList.toggle("active", i === activeIdx);
        if (i === activeIdx) el.scrollIntoView({ block: "nearest" });
      });
    };

    if (openDocs.length + workspaceFiles.length > 4 || workspaceFiles.length > 0) {
      filter = document.createElement("input");
      filter.type = "search";
      filter.className = "menu-filter";
      filter.placeholder = "Filter Markdown files…";
      filter.setAttribute("aria-label", "Filter Markdown files");
      filter.addEventListener("input", () => {
        renderEntries(list, openDocs, workspaceFiles, filter!.value);
        markActive(0);
      });
      filter.addEventListener("keydown", (event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          markActive(activeIdx + 1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          markActive(activeIdx - 1);
        } else if (event.key === "Enter") {
          event.preventDefault();
          const items = focusables();
          const chosen = items[activeIdx] ?? items[0];
          chosen?.click();
        }
      });
      menu.append(filter);
    }

    menu.append(list);
    renderEntries(list, openDocs, workspaceFiles, "");

    if (filter) {
      filter.focus();
    } else {
      menu.querySelector<HTMLElement>("a:not([aria-current]), button.workspace-file")?.focus();
    }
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
