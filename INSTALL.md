# Install from a GitHub release

No Rust, Node.js, or build tools are needed. Use a current version of Zed.

1. Download [**markdown-studio-zed.zip**](https://github.com/victor-montmorency/zed-markdown-studio/releases/latest/download/markdown-studio-zed.zip).
2. Unzip it somewhere you can keep the extracted files. In Zed’s Extensions screen, click **Install Dev Extension** and select the extracted `markdown-studio-lsp` folder containing `extension.toml` and `extension.wasm`. Zed links to this folder, so keep it in place.
3. Open a Markdown file. The extension downloads the matching precompiled language server from the latest stable GitHub release. Internet access is needed for that first download.
4. Press `ctrl-.` / `cmd-.` and choose **Markdown Studio: Open editor in browser**.

The same ZIP works on Linux and macOS (Intel or ARM64), and Windows x64. If you previously set `lsp.markdown-studio-lsp.binary.path` for development, clear that override to use the automatic download. A server installed on your `PATH` also takes precedence.

To update, extract the new ZIP to a new folder and select it with **Install Dev Extension**. To uninstall, use Zed’s Extensions screen.

## Manual installation

If Zed cannot link to the extracted folder, quit Zed and copy the `markdown-studio-lsp` folder into the appropriate `installed` directory. Create the directory if needed, then reopen Zed.

| System | Zed extension directory |
| --- | --- |
| Linux | `~/.local/share/zed/extensions/installed/` (or `$XDG_DATA_HOME/zed/extensions/installed/` if set) |
| macOS | `~/Library/Application Support/Zed/extensions/installed/` |
| Windows | `%LOCALAPPDATA%\Zed\extensions\installed\` |
