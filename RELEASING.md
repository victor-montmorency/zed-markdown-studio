# Releasing

## A new version

1. Set the same version in `server/Cargo.toml`, `extension/Cargo.toml` and `extension/extension.toml`, then run `make check` so that the lock files follow.
2. Move the entries in `CHANGELOG.md` under the new version.
3. Commit, then tag and push: `git tag v0.1.0 && git push origin main v0.1.0`.
4. The **Release** workflow builds the server for Linux, macOS and Windows and creates the GitHub release.
5. Test the download: remove the `binary.path` setting, make sure `markdown-studio-lsp` is not on `PATH`, and restart the language server in Zed.

## Publishing to Zed (first time)

The repository must be public, and the release above must exist.

1. Fork [zed-industries/extensions](https://github.com/zed-industries/extensions) and clone the fork.
2. `git submodule add https://github.com/victor-montmorency/markdown-studio.git extensions/markdown-studio-lsp`
3. Add to `extensions.toml`:
   ```toml
   [markdown-studio-lsp]
   submodule = "extensions/markdown-studio-lsp"
   path = "extension"
   version = "0.1.0"
   ```
4. Run `pnpm sort-extensions` and open a pull request with this one extension.
5. Reply to review comments within three weeks.

For later versions, open a pull request that updates the submodule to the new commit and the `version` in `extensions.toml`.
