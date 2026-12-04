//! Pure-Rust PaheFlow backend core shared between the Tauri desktop app
//! (`src/main.rs`) and the headless parity server (`src/bin/paheflow_server.rs`).

pub mod api;
pub mod assets;
pub mod autocookie;
pub mod client;
pub mod config;
pub mod dns;
pub mod hls;
pub mod kwik;
pub mod library;
pub mod muxer;
pub mod runner;
pub mod server;
pub mod stream;
pub mod updater;
