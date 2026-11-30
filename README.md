# Markdown Studio

Typora-style WYSIWYG Markdown editing for [Zed](https://zed.dev). Edit a formatted document in your browser while it stays in sync with the file open in Zed.

> **Status:** early development, not yet in the Zed extension registry.

Zed extensions can't add panes, so the editor opens in a browser window next to Zed. Every edit you make there goes straight into the Zed buffer: nothing touches the file until you save in Zed, and undo works there as usual.

## Install

1. Download [markdown-studio-zed.zip](https://github.com/victor-montmorency/zed-markdown-studio/releases/latest/download/markdown-studio-zed.zip) and unzip it into a folder you'll keep.
2. In Zed, open the Extensions page (`ctrl-shift-x`, or `cmd-shift-x` on macOS), click **Install Dev Extension** and pick that folder.
3. Open a Markdown file, press `ctrl-.` (`cmd-.` on macOS) and choose **Markdown Studio: Open editor in browser**.

Markdown Studio runs on Linux, macOS and Windows. It downloads its language server on first use, which requires an internet connection. In the editor, press `Ctrl+/` to list the keyboard shortcuts.

To update, repeat with the new ZIP. To uninstall, use the Extensions page.

<details>
<summary>Manual installation, if Install Dev Extension doesn't work</summary>

1. Quit Zed.
2. In Zed's extensions folder, create a folder named `markdown-studio-lsp`:
   - Linux: `~/.local/share/zed/extensions/installed/`
   - macOS: `~/Library/Application Support/Zed/extensions/installed/`
   - Windows: `%LOCALAPPDATA%\Zed\extensions\installed\`
3. Copy the files from the ZIP into it, then reopen Zed.

</details>

## Features

### In the browser

- **Writing:** headings, lists, task lists, tables, links and a selection toolbar. Type `/` to insert any block, including tables, code, diagrams and callouts.
- **Rich content:** syntax-highlighted code, LaTeX math, Mermaid diagrams, GitHub-style callouts (`> [!NOTE]`) and front matter in its own panel.
- **Images:** local images are shown, and pasted or dropped images are saved next to your document. Double-click an image or diagram to zoom it.
- **Moving things around:** drag blocks by their handle, or press `Alt+↑` / `Alt+↓`. Drag table rows, columns and cells, even between tables. `Ctrl+Shift+D` duplicates a block.
- **Find and replace** with `Ctrl+F` / `Ctrl+H`, and a raw Markdown mode with `Ctrl+Shift+M`.
- **Navigation:** an outline of the headings, a word count, and a switcher for the Markdown files in your workspace (click the file name). `Ctrl`+click follows a link.
- **Export:** print or save as PDF, export HTML, or copy as HTML or Markdown.
- **Stays with Zed:** the editor follows Zed's cursor, and `Alt`+click jumps to a block in Zed.
- Light and dark themes, and a normal or wide reading width.

### In Zed

- **Code actions:** open the editor, toggle a task, format a table, insert or update a table of contents, and fix links to headings that don't exist.
- **Diagnostics** for links and images that point to missing files or headings.
- **Completions** for heading anchors and file paths inside links.
- **Navigation:** go to the heading or file a link points to, find links to a heading, outline symbols, and hover previews of link targets.
- **Rename a heading** and every link to it.
- **Format the document:** aligns every table and updates the table of contents.

A table of contents goes between `<!-- toc -->` and `<!-- tocstop -->` markers. Insert one from the code actions on a blank line.

## Settings

Everything is optional. These are the defaults, for Zed's `settings.json`:

```json
"lsp": {
  "markdown-studio-lsp": {
    "settings": {
      "preview": {
        "port": 7878,
        "open_on_start": false,
        "open_browser": true,
        "follow_cursor": true,
        "image_dir": "assets"
      },
      "diagnostics": { "links": true, "images": true }
    }
  }
}
```

| Setting                 | Meaning                                                                     |
| ----------------------- | --------------------------------------------------------------------------- |
| `preview.port`          | First port to try. The next ten are fallbacks, and `0` picks any free port. |
| `preview.open_on_start` | Open the editor when the first Markdown file is opened.                     |
| `preview.open_browser`  | Launch a browser. When `false`, the address is only written to the log.     |
| `preview.follow_cursor` | Scroll the editor to Zed's cursor.                                          |
| `preview.image_dir`     | Where pasted images are saved, relative to the document.                    |
| `diagnostics.links`     | Warn about links to missing files and headings.                             |
| `diagnostics.images`    | Warn about missing images.                                                  |

## Your formatting is kept

Only the blocks you edit are rewritten, and they keep their original style where possible. Everything else in the file stays byte-for-byte the same.

## Limitations

- If Zed and the browser change the same text at the same moment, Zed's version wins.
- HTML is shown as source, not rendered.

## Security

The editor's web server listens on `127.0.0.1` only, requires a random token on every request, checks the `Host` and `Origin` headers, and only serves images from your workspace.

## Development

Requirements: Rust via [rustup](https://rustup.rs) with the `wasm32-wasip2` target, and Node.js 22.12 or later.

```sh
make server        # build the browser editor, then the server that embeds it
make check         # formatting, lints and tests
make browser-test  # end-to-end test in a headless Chromium-based browser
```

To run your build in Zed, install `extension/` with **Install Dev Extension**, and point Zed at your server in `settings.json`:

```json
"lsp": {
  "markdown-studio-lsp": {
    "binary": { "path": "/absolute/path/to/target/debug/markdown-studio-lsp" }
  }
}
```

After rebuilding, run `editor: restart language server` in Zed.

## License

[GPL-3.0-or-later](LICENSE).
