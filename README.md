# Markdown Studio

WYSIWYG Markdown editing for [Zed](https://zed.dev), in a live browser window that stays in sync with your Zed buffer.

> **Status:** early development (milestone 3: WYSIWYG editing). Not yet published.

Zed extensions can't add UI panes, so the editor runs in your browser. It's served on `127.0.0.1` by the extension's language server, and every edit goes straight into the open Zed buffer through the LSP. Undo, unsaved state and your Markdown formatting are all kept.

## Repository layout

| Path         | What it is                                                            |
| ------------ | --------------------------------------------------------------------- |
| `extension/` | The Zed extension (Rust → WASM). Finds or downloads the server.       |
| `server/`    | `markdown-studio-lsp`, the native language server and web server.     |
| `web/`       | The browser WYSIWYG editor (Milkdown), embedded into the server.      |

## Development

Requirements: Rust installed via [rustup](https://rustup.rs) (Zed needs rustup to compile extensions for `wasm32-wasip2`), Node.js 22.12 or later with npm, and Zed.

```sh
make server          # builds web/, then the server that embeds it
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
3. Open `samples/demo.md`, press `ctrl-.` / `cmd-.` and choose **Markdown Studio: Open editor in browser**.

After rebuilding the server, run `editor: restart language server` in Zed and open the editor again (each run has a new access token). Logs are under `dev: open language server logs`.

`make check` runs formatting, lints and tests.

### Settings

```json
"lsp": {
  "markdown-studio-lsp": {
    "settings": {
      "preview": { "port": 7878, "open_on_start": false, "open_browser": true }
    }
  }
}
```

If the port is busy, the next ten are tried. With `open_browser: false`, the address is only written to the log.

## How your formatting is kept

Only the blocks you edit (a paragraph, list, table and so on) are rewritten, and they keep their original style where possible. Everything else stays byte-for-byte the same.

A rewritten block can be normalized when its style can't be kept. For example, a table is re-aligned when a column gets wider, and reference links in a paragraph may become inline links if you change a link's text.

Not rendered yet: front matter (kept, but hidden), Mermaid diagrams (shown as code) and local images.

## Security

The editor can change your buffer, so the web server listens on `127.0.0.1` only, requires a random per-session token on every request, and checks the `Host` and WebSocket `Origin` headers.

## License

[GPL-3.0-or-later](LICENSE)
