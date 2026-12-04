//! Content Desk core, in Rust (the app was called Writing Desk; the sync server still is).
//!
//! Everything behind the window: a faithful port of the original Electron app's main-process logic and the
//! shared body format (`ui/shared/*.mjs`). Files on disk and the sync wire format are unchanged, so data
//! from the Electron app carries over and the Swift sync server works as before.
//!
//! Layout:
//! - [`model`]      data model, lenient decoding, canonical JSON, word counts and streaks
//! - [`doc`]        the one-block-per-line body format
//! - [`seed`]       deterministic cover seeds (drawn covers)
//! - [`merge`]      sync merge rules (port of `Sync.swift` / `sync.js`)
//! - [`store`]      paths and atomic files
//! - [`spark`]      sparks (the Sparks panel): status, ratings and the rules for what an agent may deliver
//! - [`inbox`]      the ideas inbox
//! - [`workspace`]  the in-memory state and every mutation
//! - [`syncnet`]    one sync round trip with the server (no lock held during network I/O)
//! - [`covers`]     smart covers: local covers.json and the Codex runner
//! - [`projects`]   project folders on this Mac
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
pub mod spark;
pub mod inbox;
pub mod workspace;
pub mod syncnet;
pub mod covers;
pub mod projects;
pub mod desk;
pub mod tools;
pub mod bridge;
pub mod mcp;
pub mod jsstr;

pub use desk::{Desk, Shared};
