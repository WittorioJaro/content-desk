# Writing Desk, Rust edition (experimental)

The same app, rebuilt on Rust and the system WebKit view instead of Node and a bundled Chromium.

- **The window is unchanged.** It's the Electron app's HTML/CSS/JS (`ui/`, copied from `app/src/renderer` and
  `app/src/shared`), so the look, the motion and the editor are the same code. It runs in macOS's own WebKit
  through [Tauri](https://tauri.app). Four files carry small WebKit patches; `core/tests/ui_drift.rs` lists them
  and fails if anything else drifts from the Electron UI (`scripts/sync-ui.sh` copies changes over).
- **Everything behind it is Rust** (`core/`, ~5,000 lines): the data model, saving, the sync merge rules, the
  network sync, the ideas inbox, smart covers (Codex), the agent tools, the loopback bridge and the MCP server.
  Files on disk and the sync protocol are identical, so this build, the Electron app and the Swift server can
  share a data folder and a server.
- **One binary for agents**: `writing-desk-rs` is the CLI and MCP server (same 15 tools, same bridge protocol
  as `app/src/cli.js`, so either CLI talks to either app).

## Try it

```sh
rust/scripts/install-demo.sh          # builds, installs /Applications/Writing Desk RS.app, opens it
rust/scripts/install-demo.sh --fresh  # same, but re-copies your current writing first
```

The demo runs on a **copy** of your data (`~/Library/Application Support/WritingDesk-RS`, copied from
`WritingDesk` on first install). Your real folder and the Electron app aren't touched. Sync starts **off** in
the copy (it gets its own device id); turn it on from the sync dot if you want to try it against your server.
`~/.local/bin/writing-desk-rs` is the agent CLI pointed at the same copy (`writing-desk-rs setup` prints MCP
config).

## Build, test, measure

```sh
cd rust
cargo test                    # core unit tests, JS differential test (needs node), UI drift check
cargo build --release         # target/release/writing-desk (app), writing-desk-rs (CLI/MCP)
scripts/bundle.sh             # target/bundle/Writing Desk RS.app
bench/run.sh /tmp/wd-bench    # Electron vs Rust on a 200-piece workspace (needs app/node_modules)
```

`WD_SHOTS=<dir>` drives the window through every view and saves a screenshot of each (the same steps as
`app/test/shots.js`, so the two builds can be compared side by side). `WD_TIMING=1` prints launch timing.

### How it's verified

- `core/tests/differential.rs` runs 400 random workspaces through the JavaScript implementation
  (`app/src/core`) and the Rust port and requires byte-identical results for merge, server merge, reconcile,
  fingerprints, conflict-copy ids, word counts, plain text, cover seeds and streaks.
- Sync was run end to end against the real Swift server with a Rust client and a JS client (edits, images,
  a conflict copy): both ended with identical state.
- Screenshots of all 17 views match the Electron build (see `WD_SHOTS`).

## Numbers (M-series Mac mini, 120 Hz display, 204 pieces / 2 MB workspace)

| | Electron | Rust + WebKit |
|---|---|---|
| Edit round trip (keystroke → state back in the page) | 1.16 ms | **0.40 ms** |
| Animation frame rate (streak celebration) | 120 fps | **120 fps** |
| Memory, all processes, idle | 194 MB | **145 MB** |
| App on disk | 253 MB | **~12 MB** |
| Launch → first paint (warm) | ~263 ms | ~268 ms |
| Idle CPU, window in front, caret blinking | 0.35% | 2.5–3% |
| Idle CPU, nothing focused | | 0.05% |

Edits are faster mostly by design: the Electron app sent the whole workspace back to the window after every
keystroke; this build sends only what changed (the edited piece and the word counts), and the merge, word
count and save work is native. The one regression is the blinking caret, which costs WebKit more per blink
(three processes repaint and composite it) than Chromium.

## What's different from the Electron build

- WebKit runs page animations at 60 fps by default; the app turns that off (a WebKit feature switch) so
  animations run at the display's rate, like Chromium.
- WebKit's canvas has no `ctx.filter`, so the blurred "Bloom" covers are blurred in software (same result).
- The window can't load `file:` URLs, so the app serves the New York font itself (`wdfont:`).
- Closing the window hides it (the app keeps syncing); the Dock icon brings it back. ⌘Q quits.
- No single-instance lock (macOS already opens one copy of an app bundle).
- Not done: notarization, an Intel build, and automated tests of dragging files out and pasting images
  (they work by hand).
