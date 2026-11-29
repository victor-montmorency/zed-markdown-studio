.PHONY: web server extension check browser-test licenses fmt

web: web/node_modules
	cd web && npm run build

web/node_modules: web/package-lock.json
	cd web && npm ci --no-fund && touch node_modules

# The server embeds the built editor.
server: web
	cargo build -p markdown-studio-lsp

# Same target Zed uses when it compiles the extension.
extension:
	cd extension && cargo build --release --locked --target wasm32-wasip2

check: web
	cd web && npm test
	cargo fmt --all --check
	cargo clippy --workspace -- -D warnings
	cargo test --workspace
	cd extension && cargo fmt --check && cargo clippy --target wasm32-wasip2 -- -D warnings

# Needs a Chromium-based browser.
browser-test: server
	node web/e2e/browser.mjs

# Checks dependency licenses and collects their texts, as releases ship them.
licenses: web/node_modules
	node scripts/licenses.mjs target/THIRD_PARTY_LICENSES

fmt:
	cargo fmt --all
	cd extension && cargo fmt
