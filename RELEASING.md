# Releasing

## A new version

1. Set the same version in `server/Cargo.toml`, `extension/Cargo.toml` and `extension/extension.toml`, then run `make check` so that the lock files follow.
2. Move the entries in `CHANGELOG.md` under the new version.
3. Commit the changes, create a matching tag (for example, `git tag v0.1.3`), and push both the commit and tag (`git push --atomic origin main v0.1.3`). A push to `main` alone runs CI. The version tag starts the release workflow.
4. The **Release** workflow builds the server for Linux, macOS and Windows, compiles the Zed extension for WebAssembly, and commits the five server archives to `binaries/<tag>/` on `main`. The extension downloads from that directory on first use. The workflow then publishes only the extension ZIP to GitHub Releases. The `markdown-studio-zed.zip` asset includes the extension, dependency licenses and installation instructions. Users do not need Rust or Node.js.
5. Test the ZIP using [INSTALL.md](INSTALL.md), ideally on a machine without Rust. Remove the `binary.path` setting, make sure `markdown-studio-lsp` is not on `PATH`, and open a Markdown file to check the automatic server download.

To build just the extension archive locally (Python 3.11+ is also required):

```sh
make extension
mkdir -p target
node scripts/licenses.mjs target/EXTENSION_LICENSES --extension
python3 scripts/package-extension.py --licenses target/EXTENSION_LICENSES
```

The archive is written to `target/release-assets/markdown-studio-zed.zip`. Test it by selecting the extracted `markdown-studio-zed` folder with **Install Dev Extension**. The archive omits the manifest flag and source files that would trigger a Rust build in Zed.

## Publishing to Zed (first time)

The repository must be public, and the release above must exist.

1. Fork [zed-industries/extensions](https://github.com/zed-industries/extensions) and clone the fork.
2. `git submodule add https://github.com/victor-montmorency/zed-markdown-studio.git extensions/markdown-studio-lsp`
3. Add to `extensions.toml`:
   ```toml
   [markdown-studio-lsp]
   submodule = "extensions/markdown-studio-lsp"
   path = "extension"
   version = "0.1.3"
   ```
4. Run `pnpm sort-extensions` and open a pull request with this one extension.
5. Reply to review comments within three weeks.

For later versions, open a pull request that updates the submodule to the new commit and the `version` in `extensions.toml`.
