# Markdown Studio

WYSIWYG Markdown editing for [Zed](https://zed.dev), in a live browser window that stays in sync with your Zed buffer.

> **Status:** early development. Not yet published to the Zed extension registry.

Zed extensions can't add UI panes, so the editor runs in your browser, next to Zed. The extension's language server serves it on `127.0.0.1`, and every edit goes into the open Zed buffer. Nothing is written to your file until you save in Zed, and undo works there as usual.

## Install in Zed

The prebuilt extension works on Linux and macOS (Intel and ARM64) and Windows x64. It requires Zed and an internet connection for the first launch.

1. Download [**markdown-studio-zed.zip**](https://github.com/victor-montmorency/zed-markdown-studio/releases/latest/download/markdown-studio-zed.zip).
2. If you previously installed Markdown Studio as a dev extension, uninstall it in Zed’s Extensions screen. Then quit Zed.
3. Extract the ZIP and copy the `markdown-studio-lsp` folder into the `installed` directory below. Create the directory if needed. The copied folder should contain `extension.toml` and `extension.wasm`.

   | System | Zed extension directory |
   | --- | --- |
   | Linux | `~/.local/share/zed/extensions/installed/` (or `$XDG_DATA_HOME/zed/extensions/installed/` if set) |
   | macOS | `~/Library/Application Support/Zed/extensions/installed/` |
   | Windows | `%LOCALAPPDATA%\Zed\extensions\installed\` |

4. Start Zed and open a Markdown file. The extension downloads the language server automatically. Clear any `lsp.markdown-studio-lsp.binary.path` override you set during development to use the download.
5. Press `ctrl-.` / `cmd-.` and choose **Markdown Studio: Open editor in browser**.

Rust and Node.js are only needed for development builds. See [INSTALL.md](INSTALL.md) for update and uninstall steps.

## Features

**In the browser**

- Formatted editing with headings, tables, task lists, a `/` menu and a selection toolbar
- Syntax-highlighted code blocks, LaTeX math and Mermaid diagrams
- Local images, and pasted or dropped images saved next to your document
- Front matter in its own panel
- An outline of the headings (☰), a word count, and a menu to switch between the Markdown files open in Zed (click the file name)
- Follows Zed's cursor. `Alt`+click a block to jump to it in Zed
- Light and dark themes, following your system

**In Zed**

- Code actions (`ctrl-.` / `cmd-.`): open the editor, format a table, insert or update a table of contents
- Warnings for links and images that point to missing files or headings
- Completions for heading anchors and file paths inside links

## Usage

Open a Markdown file, press `ctrl-.` / `cmd-.` and choose **Markdown Studio: Open editor in browser**.

A table of contents goes between `<!-- toc -->` and `<!-- tocstop -->`. Insert one from the code actions on a blank line.

## Settings

All settings are optional. These are the defaults:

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

| Setting                 | Meaning                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `preview.port`          | First port to try. The next ten are fallbacks, and `0` picks any free port.         |
| `preview.open_on_start` | Open the editor when the first Markdown file is opened.                             |
| `preview.open_browser`  | Launch a browser. When `false`, the address is only written to the log.             |
| `preview.follow_cursor` | Scroll the editor to Zed's cursor.                                                  |
| `preview.image_dir`     | Where pasted images are saved, relative to the document's directory.                |
| `diagnostics.links`     | Warn about links to missing files and headings.                                     |
| `diagnostics.images`    | Warn about missing images.                                                          |

## How your formatting is kept

Only the blocks you edit (a paragraph, list, table and so on) are rewritten, and they keep their original style where possible. Everything else stays byte-for-byte the same.

A rewritten block can be normalized when its style can't be kept. For example:

- A table is re-aligned when a column gets wider.
- Reference links in a paragraph may become inline links if you change a link's text.
- A list next to another list may switch bullets, so that the two stay separate.

## Limitations

- If Zed and the browser change the same text at the same moment, Zed's version wins and the editor tells you.
- Large documents react more slowly: a change made in Zed takes about 0.3 s to appear for a 100 KB file.
- HTML is shown as source, not rendered.
- Diagrams keep their old colours when the system theme changes, until they are edited or the page is reloaded.
- If the language server restarts, an open editor tab reconnects by itself, unless the port changed.

## Security

The editor can change your buffer and save images, so the web server:

- listens on `127.0.0.1` only;
- requires a random token for every request (kept in your cache directory, readable only by you, so that open tabs survive a restart);
- checks the `Host` header, and the `Origin` of WebSockets and uploads;
- only reads image files inside your workspace or the document's directory.

Remote images (`https://…`) in a document are loaded by your browser, as in other Markdown previews.

Build requirements: Rust installed via [rustup](https://rustup.rs) (Zed compiles dev extensions for `wasm32-wasip2`), Node.js 22.12 or later with npm, and Zed.

| Path         | What it is                                                       |
| ------------ | ---------------------------------------------------------------- |
| `extension/` | The Zed extension (Rust → WASM). Finds or downloads the server.  |
| `server/`    | `markdown-studio-lsp`, the native language server and web server. |
| `web/`       | The browser editor (Milkdown), embedded into the server.         |

## Development

```sh
make server        # build web/, then the server that embeds it
make check         # formatting, lints and tests
make browser-test  # end to end in a headless Chromium-based browser (set CHROME to choose)
make licenses      # check and collect dependency licenses
```

1. In Zed, run `zed: install dev extension` and pick the `extension/` directory.
2. Point Zed at your local build in `settings.json`:
   ```json
   "lsp": {
     "markdown-studio-lsp": {
       "binary": { "path": "/absolute/path/to/MDEditor/target/debug/markdown-studio-lsp" }
     }
   }
   ```
3. Open `samples/demo.md` and open the editor from the code actions.

After rebuilding, run `editor: restart language server` in Zed; open editor tabs reconnect. Logs are under `dev: open language server logs`.

## Releasing

See [RELEASING.md](RELEASING.md).

## License

[GPL-3.0-or-later](LICENSE). Release archives include the licenses of bundled third-party software in `THIRD_PARTY_LICENSES`.
