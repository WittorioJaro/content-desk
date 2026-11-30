//! Writing Desk core, in Rust.
//!
//! A faithful port of the Electron app's main-process logic (`app/src/core/*.js`) and the shared body
//! format (`app/src/shared/*.mjs`). Files on disk and the sync wire format are identical, so this
//! build, the Electron app and the Swift sync server can share one data folder and one server.
//!
//! Layout:
//! - [`model`]      data model, lenient decoding, canonical JSON, word counts and streaks
//! - [`doc`]        the one-block-per-line body format
//! - [`seed`]       deterministic cover seeds (drawn covers)
//! - [`merge`]      sync merge rules (port of `Sync.swift` / `sync.js`)
//! - [`store`]      paths and atomic files
//! - [`inbox`]      the ideas inbox
//! - [`workspace`]  the in-memory state and every mutation
//! - [`syncnet`]    one sync round trip with the server (no lock held during network I/O)
//! - [`covers`]     smart covers: local covers.json and the Codex runner
//! - [`desk`]       the shared `Desk` (workspace + covers) behind one lock
//! - [`tools`]      agent tools and resources (MCP / CLI / bridge)
//! - [`bridge`]     the loopback bridge server and client
//! - [`mcp`]        the stdio MCP server

pub mod jsnum;
pub mod model;
pub mod doc;
pub mod seed;
pub mod merge;
pub mod store;
pub mod inbox;
pub mod workspace;
pub mod syncnet;
pub mod covers;
pub mod desk;
pub mod tools;
pub mod bridge;
pub mod mcp;
pub mod jsstr;

pub use desk::{Desk, Shared};
