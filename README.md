# Markdown Studio

Typora-style WYSIWYG Markdown editing for [Zed](https://zed.dev). Edit a formatted document in your browser while it stays in sync with the file open in Zed.

> **Status:** early development, not yet in the Zed extension registry.

Zed extensions can't add panes, so the editor opens in a browser window next to Zed. Every edit you make there goes straight into the Zed buffer: nothing touches the file until you save in Zed, and undo works there as usual.

## Install

1. Download [markdown-studio-zed.zip](https://github.com/victor-montmorency/zed-markdown-studio/releases/latest/download/markdown-studio-zed.zip) and unzip it into a folder you'll keep.
2. In Zed, open the Extensions page, click **Install Dev Extension** and pick that folder.
3. Open a Markdown file, press `ctrl-.` (`cmd-.` on macOS) and choose **Markdown Studio: Open editor in browser**.

That's it. The first time, the extension downloads its server, so you need to be online. Works on Linux, macOS and Windows.

To update, repeat with the new ZIP. To uninstall, use the Extensions page.

### Manual installation

If **Install Dev Extension** doesn't work, install the files by hand:

1. Quit Zed.
2. In Zed's extensions folder, create a folder named `markdown-studio-lsp`:
   - Linux: `~/.local/share/zed/extensions/installed/`
   - macOS: `~/Library/Application Support/Zed/extensions/installed/`
   - Windows: `%LOCALAPPDATA%\Zed\extensions\installed\`
3. Copy the files from the ZIP into it, then reopen Zed.

## Usage

Set `preview.open_on_start` to open the editor automatically with the first Markdown file. In the editor, press `Ctrl+/` to see every keyboard shortcut.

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

Only the blocks you edit (a paragraph, a list, a table…) are rewritten, and they keep their original style where possible. Everything else stays byte-for-byte the same.

When a rewritten block can't keep its style, it is normalized. For example:

- A table is re-aligned when a column gets wider.
- Reference links in a paragraph may become inline links if you change a link's text.
- A list next to another list may switch bullets, so that the two stay separate.

## Limitations

- If Zed and the browser change the same text at the same moment, Zed's version wins and the editor tells you.
- Large documents react more slowly: a change made in Zed takes about 0.3 s to appear for a 100 KB file.
- HTML is shown as source, not rendered.
- If the language server restarts on a different port, open editor tabs can't reconnect. Open the editor again.

## Security

The editor can change your buffer and save images, so its web server:

- listens on `127.0.0.1` only;
- requires a random token on every request (stored in your cache directory, readable only by you, so that open tabs survive a restart);
- checks the `Host` header, and the `Origin` of WebSockets and uploads;
- only serves images from inside your workspace or the document's directory.

Remote images (`https://…`) are loaded by your browser, as in other Markdown previews.

## Development

You need Rust installed via [rustup](https://rustup.rs) with the `wasm32-wasip2` target, Node.js 22.12 or later, and Zed.

| Path         | Contents                                                          |
| ------------ | ----------------------------------------------------------------- |
| `extension/` | The Zed extension (Rust → WASM). It finds or downloads the server. |
| `server/`    | `markdown-studio-lsp`: the language server and the web server.    |
| `web/`       | The browser editor (Milkdown), embedded into the server.          |
| `scripts/`   | License collection and release packaging.                         |

```sh
make server        # build web/, then the server that embeds it
make check         # formatting, lints and tests
make browser-test  # end-to-end test in a headless Chromium-based browser (set CHROME to choose one)
make licenses      # check and collect dependency licenses
```

To run your build in Zed:

1. Run `zed: install dev extension` and select the `extension/` directory.
2. Point Zed at your server build in `settings.json`:
   ```json
   "lsp": {
     "markdown-studio-lsp": {
       "binary": { "path": "/absolute/path/to/MDEditor/target/debug/markdown-studio-lsp" }
     }
   }
   ```
3. Open any Markdown file, such as this README, and open the editor from the code actions.

A `markdown-studio-lsp` on your `PATH` also takes precedence over the download.

After rebuilding, run `editor: restart language server` in Zed; open editor tabs reconnect. Logs are under `dev: open language server logs`.

### Releasing

1. Set the same version in `server/Cargo.toml`, `extension/Cargo.toml` and `extension/extension.toml`, then run `make check` so that the lock files follow.
2. Move the entries in [CHANGELOG.md](CHANGELOG.md) under the new version.
3. Commit, tag and push: `git tag -a v0.1.5 -m v0.1.5 && git push --atomic origin main v0.1.5`.

The tag starts the **Release** workflow. It checks that the tag matches the versions, builds the server for each platform and the extension for WebAssembly, and publishes a GitHub release with the extension ZIP and the five server archives. Test the ZIP without `binary.path` set and without the server on `PATH`, so that the download is exercised.

To build the extension ZIP locally (Python 3.11+ is also needed):

```sh
make extension
mkdir -p target
node scripts/licenses.mjs target/EXTENSION_LICENSES --extension
python3 scripts/package-extension.py --licenses target/EXTENSION_LICENSES   # → target/release-assets/
```

### Publishing to the Zed registry

1. Fork [zed-industries/extensions](https://github.com/zed-industries/extensions) and add this repository as a submodule: `git submodule add https://github.com/victor-montmorency/zed-markdown-studio.git extensions/markdown-studio-lsp`.
2. Add it to `extensions.toml`, run `pnpm sort-extensions`, and open a pull request:
   ```toml
   [markdown-studio-lsp]
   submodule = "extensions/markdown-studio-lsp"
   path = "extension"
   version = "0.1.4"
   ```

For later versions, update the submodule commit and the `version`.

## License

[GPL-3.0-or-later](LICENSE). Release archives include the licenses of bundled third-party software in `THIRD_PARTY_LICENSES`.
