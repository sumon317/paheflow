//! Standalone headless runner for the pure-Rust PaheFlow backend.
//!
//! Used by CI (`tests/api-parity.test.mjs`) to verify 100% API contract parity
//! between the TypeScript preview server (`server.ts`) and the pure-Rust Tauri
//! backend (`paheflow_core::server`).

use paheflow_core::{client::HttpClient, runner::Runner, server};
use std::sync::Arc;

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT")
        .or_else(|_| std::env::var("ANIMEPAHE_GUI_PORT"))
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3001);

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .unwrap_or_else(|e| panic!("Failed to bind 127.0.0.1:{port}: {e}"));
    let actual_port = listener.local_addr().map(|a| a.port()).unwrap_or(port);

    let runner = Arc::new(Runner::new());
    let client = HttpClient::new();
    let state = server::build_app_state(runner, client, None);

    println!("PaheFlow Rust backend listening on http://127.0.0.1:{actual_port}");
    if let Err(err) = server::serve_on_listener_with_state(listener, state).await {
        eprintln!("PaheFlow Rust backend error: {err}");
        std::process::exit(1);
    }
}
