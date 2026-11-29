# Changelog

## 0.1.4

- The server for each platform is attached to the GitHub release, so the repository no longer stores binaries.
- The extension ZIP no longer extracts into a nested folder.

## 0.1.3

- The release download is the Zed extension ZIP. On first use it fetches the server for your platform from `binaries/` on the repository’s main branch. Users of older extension ZIPs should install this update.

## 0.1.2

- Install the precompiled ZIP through Zed’s **Install Dev Extension** command without Rust.

## 0.1.0

First version.

- WYSIWYG Markdown editor in the browser, synced both ways with the Zed buffer. Only the blocks you edit are rewritten.
- Tables, task lists, code highlighting, LaTeX math, Mermaid diagrams, front matter and local images. Pasted images are saved next to the document.
- Follows Zed's cursor, and Alt+click jumps back to Zed.
- In Zed: code actions for tables and the table of contents, warnings for broken links and images, and completions for anchors and paths.
- Served on `127.0.0.1` only, with token, `Host` and `Origin` checks.
- Open editor tabs reconnect after the language server restarts.
- Outline panel with the current section, word count and reading time, and a menu to switch between the Markdown files open in Zed.
- Prebuilt Zed extension on GitHub Releases. The extension downloads its language server automatically.
