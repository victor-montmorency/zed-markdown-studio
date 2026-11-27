# Markdown Studio

WYSIWYG Markdown editing for [Zed](https://zed.dev), in a live browser window that stays in sync with your Zed buffer.

> **Status:** early development (milestone 1: probe server). Not yet published.

Zed extensions can't add UI panes, so the editor runs in your browser. It's served on `127.0.0.1` by the extension's language server, and every edit goes straight into the open Zed buffer through the LSP. Undo, unsaved state and your Markdown formatting are all kept.

## Repository layout

| Path         | What it is                                                            |
| ------------ | --------------------------------------------------------------------- |
| `extension/` | The Zed extension (Rust → WASM). Finds or downloads the server.       |
| `server/`    | `markdown-studio-lsp`, the native language server and web server.     |
| `web/`       | The browser WYSIWYG editor (Milkdown). *(milestone 3)*                |

## Development

Requirements: Rust installed via [rustup](https://rustup.rs) (Zed needs rustup to compile extensions for `wasm32-wasip2`), and Zed.

```sh
make server          # cargo build -p markdown-studio-lsp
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
3. Open `samples/probe.md`, then run `dev: open language server logs` and choose **Markdown Studio**.

### Milestone 1 probe

Passed on Zed 1.30.2: unsolicited edits apply, `showDocument` moves the cursor, and `documentHighlight` is sent on cursor moves.

Open the code actions menu (`ctrl-.` / `cmd-.`) in `samples/probe.md` and run each probe. Then read the `[probe]` lines in the log:

| Probe | Pass condition |
| --- | --- |
| *unsolicited applyEdit in 2s* | A comment appears at the top of the buffer about 2 s later, the buffer is marked unsaved, and `applied=true` is logged. **Go/no-go gate.** |
| *applyEdit with stale version* | `applied=true` is expected: Zed maps the positions from the old version onto the current text instead of refusing. |
| *showDocument, jump to line 1* | The cursor jumps to line 1 and `result=Ok(true)` is logged. |
| moving the cursor around | Look for `documentHighlight` / `hover` lines (used for cursor follow). |

The initial `[probe] client=… applyEdit=… documentChanges=… showDocument=…` line shows what Zed advertises.

## License

[GPL-3.0-or-later](LICENSE)
