.PHONY: server extension check fmt

server:
	cargo build -p markdown-studio-lsp

# Same target Zed uses when it compiles the extension.
extension:
	cd extension && cargo build --release --target wasm32-wasip2

check:
	cargo fmt --all --check
	cargo clippy --workspace -- -D warnings
	cargo test --workspace
	cd extension && cargo fmt --check && cargo clippy --target wasm32-wasip2 -- -D warnings

fmt:
	cargo fmt --all
	cd extension && cargo fmt
