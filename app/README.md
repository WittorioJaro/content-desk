# Content Desk app

## Video editing agents

In **Edit**, choose an agent beside Start editing, Start over / Try again or Send. The choice is remembered on this Mac.
Only the selected CLI needs to be signed in. Content Desk prefers OpenBot’s verified Codex runtime over
the standalone CLI and finds T3’s active Antigravity runtime if `agy` is not on PATH. Claude remains the default when installed.
The app supplies the same `agents/content-desk-edit/SKILL.md` to each CLI; timestamped notes and messages use the full editing model and resume a matching project session when available. Stopped or failed edits can be resumed directly on their saved session without discarding the timeline; revisions resume only within the same project folder and provider.

- Claude: `claude` (Opus). Existing `model` and `quickModel` settings still apply.
- [Codex](https://developers.openai.com/codex/noninteractive/): `codex exec` with `gpt-6.3-astra`.
  Check access with the selected binary’s `debug models` command. Workspace-write limits writes to the project and editor cache;
  preinstall dependencies and cache transcription models before editing. Network-dependent steps may be blocked.
- [Antigravity](https://antigravity.google/docs/cli/headless/): `agy -p` with `gemini-4-neon-medium`.
  Check access with the selected binary’s `models` command. The app requests sandboxed auto mode
  with the toolkit, shared timeline, protocol, brand kit, available library folders and project as workspace roots. It allows `command(cdedit)` for the editing session only, without modifying global CLI settings.

To use account-specific model IDs, merge these keys into `editor.json` under `CONTENT_DESK_HOME`
(normally `~/Library/Application Support/ContentDesk`). `quickModel` defaults to that provider’s `model`.

```json
{
  "codex": { "model": "gpt-6.3-astra" },
  "antigravity": { "model": "gemini-4-neon-medium" }
}
```

The app checks for executables, not account access. No job falls back to another provider on failure.
Completion requires a successful CLI result, a zero exit code and `cdedit finish`.

## Architecture

Rust behind the window, the system WebKit view in front of it ([Tauri](https://tauri.app)). Until v3 the
app was Electron; this is the same app rebuilt, with the same look, motion, data files and sync protocol, so
data from the Electron version carries over unchanged.

- **`ui/`**: the window, HTML/CSS/JS (the UI, the editor, motion and covers). `ui/renderer/desk.js` is the
  `window.desk` API that `app.js` uses, backed by Tauri commands.
- **`core/`** (`wd-core`): everything behind the window: the data model, saving, the sync merge rules, the
  network sync, sparks and the inbox, smart covers (Codex), the 18 agent tools, the loopback bridge and the MCP
  server. Also the `content-desk-cli` binary (CLI and MCP server; installed as `content-desk`).
- **`desktop/`**: the Tauri shell: window, menus, clipboard, file panels, drag-out, the `wdfont:` font
  scheme, and the review harness (`WD_SHOTS`, `WD_BENCH`).
- **`bench/`**: the in-page benchmark, workspace seeders and a stand-in for the Codex CLI.

## Build, test, measure

```sh
cargo test                    # core unit tests and the differential test (needs node)
cargo build --release         # target/release/content-desk (app), content-desk-cli (CLI/MCP)
scripts/bundle.sh             # target/bundle/Content Desk.app
bench/run.sh /tmp/wd-bench    # benchmark on a 200-piece workspace (needs node)
```

`WD_SHOTS=<dir>` drives the window through every view and saves a screenshot of each (`make shots` from the
repo root seeds a workspace and does this). Automated runs set `WD_E2E=1` (implied by the
harness variables): the app then opens nothing in Finder or the browser (`desktop/src/opener.rs`). `WD_TIMING=1` prints launch timing. `WD_CODEX_BIN` points smart
covers at another Codex binary (`bench/fake-codex.js` for testing). `scripts/bundle.sh --home <dir>` bakes a
data folder into the bundle, to try a build on a copy of your data.

### How it's verified

- `core/tests/differential.rs` runs 400 random workspaces through the original JavaScript implementation
  (`core/tests/reference`, plus the window's own `ui/shared`) and the Rust core, and requires byte-identical
  results for merge, server merge, reconcile, fingerprints, conflict-copy ids, word counts, plain text,
  cover seeds and streaks.
- Sync was run end to end against the Swift server with a Rust client and a JavaScript client (edits,
  images, a conflict copy): both ended with identical state.
- When it replaced Electron, screenshots of all 17 views matched the Electron build.

## Numbers against the last Electron build

M-series Mac mini, 120 Hz display, 204 pieces / 2 MB workspace:

| | Electron | Rust + WebKit |
|---|---|---|
| Edit round trip (keystroke → state back in the page) | 1.16 ms | **0.40 ms** |
| Animation frame rate (streak celebration) | 120 fps | **120 fps** |
| Memory, all processes, idle | 194 MB | **145 MB** |
| App on disk | 253 MB | **15 MB** |
| Launch → first paint (warm) | ~263 ms | ~268 ms |
| Idle CPU, window in the background | 0.25% | **0.00%** |
| Idle CPU, window in front, caret blinking | 0.35% | 2.5–3% |

Edits are faster mostly by design: the Electron app sent the whole workspace back to the window after every
keystroke; this one sends only what changed (the edited piece and the word counts), and the merge, word
count and save work is native. The one regression is the blinking caret, which costs WebKit more per blink
(three processes repaint and composite it) than Chromium.

## WebKit notes

- WebKit runs page animations at 60 fps by default; the app turns that off (a WebKit feature switch) so
  animations run at the display's rate.
- WebKit's canvas has no `ctx.filter`, so the blurred "Bloom" covers are blurred in software (same result).
- The window can't load `file:` URLs, so the app serves the New York font itself (`wdfont:`).
- Closing the window hides it (the app keeps syncing); the Dock icon brings it back. ⌘Q quits.
- Not done: notarization, an Intel build, and automated tests of dragging files out and pasting images.
