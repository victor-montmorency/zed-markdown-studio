//! markdown-studio-lsp: the language server and local web server behind the
//! Markdown Studio extension.

mod actions;
mod analysis;
mod completion;
mod config;
mod diagnostics;
mod document;
mod lsp;
mod navigation;
mod paths;
mod sync;
mod web;
mod zed;

use tower_lsp::{LspService, Server};

#[tokio::main]
async fn main() {
    if std::env::args().any(|a| a == "--version") {
        println!("markdown-studio-lsp {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let (service, socket) = LspService::new(lsp::Backend::new);
    Server::new(tokio::io::stdin(), tokio::io::stdout(), socket)
        // Concurrent handling could apply document changes out of order.
        .concurrency_level(1)
        .serve(service)
        .await;
}
