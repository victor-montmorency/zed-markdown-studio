# Install from a GitHub release

No Rust, Node.js, or build tools are needed. Use a current version of Zed.

1. Download **markdown-studio-zed.zip** from the [GitHub releases](https://github.com/victor-montmorency/markdown-studio/releases). Choose this asset, not GitHub's automatically generated source archives.
2. If you previously installed Markdown Studio as a dev extension, uninstall it in Zed's Extensions screen first. Then fully quit Zed.
3. Extract the ZIP. Copy its **markdown-studio-lsp** folder into Zed's `extensions/installed` directory (create the directory if needed):

   | System | Destination directory |
   | --- | --- |
   | Linux | `${XDG_DATA_HOME:-$HOME/.local/share}/zed/extensions/installed/` |
   | macOS | `~/Library/Application Support/Zed/extensions/installed/` |
   | Windows | `%LOCALAPPDATA%\Zed\extensions\installed\` |

   The resulting layout must be `installed/markdown-studio-lsp/extension.toml` alongside `extension.wasm`. These are the [standard Zed extension locations](https://zed.dev/docs/extensions/installing-extensions); use your custom data directory if you configured one.

4. Start Zed and open a Markdown file. The extension downloads the matching precompiled language server from the latest stable GitHub release. Internet access is needed for that first download.
5. Press `ctrl-.` / `cmd-.` and choose **Markdown Studio: Open editor in browser**.

Do **not** use **Install Dev Extension** for this package: that command is for compiling source code locally.

The same extension ZIP works on Linux and macOS (Intel or ARM64), and Windows x64. The server binaries are also available as separate release assets, but are downloaded automatically. If you previously set `lsp.markdown-studio-lsp.binary.path` for development, remove that override to use the downloaded server. A server installed on your `PATH` also takes precedence over downloads.

To update the manually installed extension, quit Zed and replace its `markdown-studio-lsp` folder with the folder from the new ZIP. To uninstall, quit Zed and remove that folder. When the extension becomes available in Zed's registry, prefer installing it from Zed's Extensions screen for managed updates.
