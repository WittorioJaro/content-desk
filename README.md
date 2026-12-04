# Writing Desk

A quiet macOS writing desk: a large empty page, a daily goal, a streak that keeps you going, a Sparks panel of things to write about, and offline 5:2 cover art. Built with Rust on the system WebKit view ([Tauri](https://tauri.app)): a 15 MB app that idles at 0% CPU. Everything stays on your own Macs; the optional sync goes only to your own server over Tailscale.

- **The page**: title and body in a big serif on an empty canvas. Start typing and everything else fades away; move the mouse to bring it back. Autosaved as you type. You write all article text: the app never generates or suggests any.
  - **Headings, subheadings, dividers, images**: the **+** beside the line you're on, the **Format** menu (⌥⌘1 heading, ⌥⌘2 subheading, ⌥⌘0 body text, ⌥⌘− divider, ⌥⌘I image), or Markdown-style: type `#` or `##` and a space, or `---` and Return. Paste or drop images anywhere in the text; hover one to copy or remove it, or drag it out. Pasting from Google Docs, Notion and the like keeps headings, dividers, paragraphs and embedded images, and drops fonts and colors. ⌘Z undoes all of it.
- **Copy** (the copy button top right, or **⇧⌘C**): one click copies the whole piece, formatted, ready to paste into X's article editor (or Google Docs, Notion…): headings, subheadings, dividers, paragraphs and the images themselves, without the blank lines between paragraphs. A small tray then offers **Copy title** and **Copy cover** (or drag the cover from the tray), since X takes those in their own fields. In YouTube mode it copies the description as plain text.
- **Momentum**: a thin ember line along the top fills toward today's goal. The chip bottom right shows today's words and your streak. Crossing the goal sets off the celebration: a ring draws itself, the streak number rolls up, embers burst and fly home to the streak flame. Milestones (3, 7, 14, 30, 50, 100, 365 days…) get a gold version. **⌘J** opens Momentum: a live flame that grows with your streak, today's ring, goal stepper, best streak, and a 20-week heat map where your current streak shimmers. Only *new* words count, so deleting text never lowers a day.
- **Sparks** (**⌘I**): things to argue with, so you never sit down cold. A spark is a *tension* (one plain line: a contradiction, a belief that might be wrong), a sentence or two of *context*, a direct *question* to you, and a *source*. An agent delivers them (see [Use with AI agents](#use-with-ai-agents-mcp--cli)), with a badge for new ones; the app never writes or suggests your text.
  - **To rate**: rate each 🔥 / meh / no, with an optional one-line reason (and, for meh, what would make it 🔥). 🔥 goes to the backlog; meh and no are kept in the log, since the reasons are what your agent learns your taste from.
  - **Backlog**: what you'd write about, plus your own half-thoughts (type them at the bottom, or drop them in the inbox). **Write it** starts an empty piece with the spark pinned above the title; you write everything. Delete that piece unposted and the spark goes back to the backlog.
  - **Log**: sparks you wrote, published or passed on, with your reasons. Marking a piece posted publishes its spark; add the post link and how it did.
  - **Taste**: the taste rules your agent distils from your ratings every week or two. Edit them here; your edits are final (an agent can't overwrite rules it hasn't re-read).
- **Covers** (**⌘K**): every cover is exactly **5:2** and has no text. Pick one with **Use as cover** and it sits at the top of the piece, above the title. To use it, there's no export step: hover the cover and click **Copy** (⌥⌘C) to put the full-size image on the clipboard, or just **drag it** into X's upload box. The same works on every card in the Covers panel and on the thumbnails in Your writing. Dragging hands over a file rendered into a temporary folder, so nothing piles up on your Desktop. **Save as PNG…** in the full-size view still saves 3000×1200 if you want a file.
  - **Suggested by Codex**: once a piece has a title and about 60 words, and you pause writing, the app asks your own Codex CLI to paint three cover images for it with Codex's built-in image generation (no API key needed), in the background. The three run in parallel, one per art direction (bold geometric, atmospheric scene, symbolic object), and each appears as soon as it's done, usually within 30–40 s. When they're ready, a small notice slides down from the top; click it to see them. It suggests again when the title changes or the piece grows by ~200 words, and **Suggest again** does it on demand. Turn it off with the switch at the bottom of the Covers panel.
  - **Drawn from your words**: six offline styles (Bloom, Horizon, Orbit, Rhythm, Mosaic, Waves) built from the piece's keywords and sentence rhythm. **Shuffle** gives new compositions from the same words.
- **Your writing** (**⌘O**, or rest the pointer on the left edge): your open pieces, newest first, with their covers, search and delete. Filter by **All / Articles / Videos** (counts are open pieces). Once a piece is posted it **settles**: it leaves the list and waits under a collapsed **Settled** group at the bottom (searching looks there too). Settle a piece with **Mark posted** on its row; **Not posted** on a settled row brings it back. A piece with both an article and a video settles once both are posted, and each version can be marked on its own; under **Articles** or **Videos** only that version counts. Choosing **Videos** opens pieces in YouTube mode. **⌘N** starts a new piece.

## Install on a Mac

```sh
git clone https://github.com/WittorioJaro/writing-desk.git
cd writing-desk
make install      # needs Rust (https://rustup.rs); builds "Writing Desk.app" and copies it to /Applications
```

The app is ad-hoc signed, not notarized. If macOS blocks the first launch, right-click it in Applications and choose **Open**. The build is for Apple silicon.

Each Mac keeps its own copy in `~/Library/Application Support/WritingDesk/`. To share it between Macs, turn on [sync](#sync-between-macs-over-tailscale).

## Sync between Macs (over Tailscale)

One Mac (the Mac mini) runs a tiny sync server that stores everything in a single SQLite file. Other Macs sync with it over your tailnet. There are no accounts and no third-party services, and nothing goes over the public internet.

**On the server Mac (once):**

```sh
./scripts/install-server.sh      # build, install as a LaunchAgent, expose on the tailnet
./scripts/uninstall-server.sh    # stop it (data is kept)
```

The server listens only on `127.0.0.1:8766`. `tailscale serve` publishes it to your tailnet as `http://<mac-name>:8765`. Tailscale accepts the connection, so the macOS firewall needs no exception and your LAN can't reach the server. Re-run the install script after pulling changes.

**On every Mac (including the server Mac):** click the small dot in the top-right corner (or press ⌘,), enter `http://<mac-name>:8765`, and click **Turn on**. The app syncs at launch, every 30 seconds, and a few seconds after you stop typing. The dot turns green when synced, red on an error; the Sync panel shows the details.

**What syncs:** articles (with their posted marks and images), covers (chosen covers and Codex suggestions), sparks (with ratings, reasons and outcomes), taste rules, the daily goal, and the word history.
- **Images in pieces:** stored once per content hash and sent the same way as cover PNGs (`/v1/blobs/<sha256>`). PNG, JPEG, GIF and WebP, up to 20 MB each. Re-run `./scripts/install-server.sh` after updating: an older server only accepts PNGs, so other images stay on the Mac they were added on until it's updated.
- **Covers:** chosen covers (both drawn and Codex-painted) and completed Codex suggestions sync across Macs, with PNG files transferred once by content hash (`/v1/blobs/<sha256>`). Smart-cover settings stay per Mac.
- **Word counts:** tracked per Mac, so writing on two Macs on the same day adds up instead of double counting.
- **Deleting:** removing an article deletes it everywhere. If another Mac edited it after its last sync, though, that writing is kept.
- **Conflicts:** if the same article was edited on two Macs between syncs, nothing is lost. The newer edit stays as the article, and the other version appears next to it as **"<title> (conflict copy)"**.
- **Inbox:** the inbox folder is per Mac. Notes dropped on the Mac mini reach the other Macs through sync.
- **Sparks need the updated server:** an older server drops spark records and taste rules; the app keeps its own copy until the server is updated. Update every Mac too: an older app copy shows sparks as plain prompts.

**Footprint:** one ~600 KB native binary. Idle it uses ~10 MB of memory and no CPU (no timers; it only wakes for a request). A sync of ~700 KB of writing costs ~14 ms of CPU, so two Macs syncing every 30 s use about a minute of CPU a day. Only syncs that change something are written to the database and the log.

**Server files** (`~/Library/Application Support/WritingDeskServer/`):

| Path | What |
|---|---|
| `writing-desk.sqlite` | the database: table `docs(kind, id, json)` (`article`, `idea` (sparks), `cover`, `meta`). Inspect it with `sqlite3 writing-desk.sqlite "select kind, id from docs"` |
| `blobs/` | content-addressed cover PNGs and images from pieces (`<sha256>.png`, whatever the image type) |
| `backups/yyyy-MM-dd.sqlite` | a snapshot taken before each day's first change (the newest 14 are kept) |
| `server.log` | server log: only syncs that changed something, and errors |
| `~/Library/LaunchAgents/local.writingdesk.server.plist` | starts the server at login and restarts it if it stops |

The app uses plain HTTP to reach the server; the traffic is encrypted by Tailscale (WireGuard). Only the app's background process talks to the server — the writing window itself has no network access at all.

## Use with AI agents (MCP & CLI)

Writing Desk includes a built-in, zero-dependency **MCP server** and **CLI** so agents (Claude Code, Codex, Cursor, etc.) can query your workspace, deliver sparks and learn from your ratings, draft posts with titles, structured bodies, covers, and images, and sync changes.

- **Live updates**: when Writing Desk is open, it exposes an authenticated loopback bridge (`127.0.0.1`, token in `bridge.json` with `0600` permissions). Tool calls update the open window in real time and trigger Tailscale sync. When the app is closed, tools read and write `state.json` / `covers.json` directly with file locking.
- **Streak protection**: agent-written drafts default to `count_toward_goal: false` so AI text doesn't inflate your personal writing streak unless explicitly requested.

**Install the CLI & print MCP config:**

```sh
make install-cli            # installs ~/.local/bin/writing-desk and writing-desk-mcp
writing-desk setup          # prints copy-paste commands for Claude Code, Codex, and JSON clients
```

Or connect directly without installing anything: the CLI ships inside the app.

```sh
claude mcp add writing-desk -- "/Applications/Writing Desk.app/Contents/MacOS/writing-desk-cli" mcp
codex  mcp add writing-desk -- "/Applications/Writing Desk.app/Contents/MacOS/writing-desk-cli" mcp
```

**Available tools** (`writing-desk tools` for full descriptions, `writing-desk tools --json` for schemas):

| Area | Tools |
|---|---|
| **Pieces** | `list_pieces`, `get_piece`, `create_piece` (sets title, body, YouTube draft, and cover in one call), `update_piece` (replace or append body, mark posted), `delete_piece`, `open_piece` |
| **Covers & images** | `set_cover` (drawn styles `Bloom`/`Horizon`/`Orbit`/`Rhythm`/`Mosaic`/`Waves`, custom image file, Codex suggestion, or clear), `generate_covers` (Codex CLI), `attach_image` |
| **Sparks** | `list_sparks`, `add_sparks` (checks each spark has a tension, context, question and source; rejects drafts and repeats), `update_spark`, `get_taste_rules`, `set_taste_rules`, `import_inbox` |
| **Momentum & sync** | `get_status`, `set_daily_goal`, `sync_now` |

For agents delivering sparks, [`agents/writing-desk-sparks/SKILL.md`](agents/writing-desk-sparks/SKILL.md) is a ready-made skill: what makes a good spark, the daily batch, recording ratings and outcomes, and keeping the taste rules.

Shell-only agents can call any tool directly:

```sh
writing-desk call create_piece '{"title":"Why streaks fail","body":"# Week Two\n\nKeep the bar low.","cover":{"style":"Horizon"},"open":true}'
writing-desk call list_pieces '{"status":"open"}'
```

## Build & test

```sh
make test         # app tests (Rust core + a differential test against the reference JS model, needs node), server checks
make run          # run the app from source
make app          # build app/target/bundle/Writing Desk.app
make install      # build and install to /Applications
make install-cli  # install writing-desk & writing-desk-mcp launchers to ~/.local/bin
make shots        # screenshots of every view from a seeded workspace, in /tmp/wd-shots
make bench        # benchmark a release build on a 200-piece workspace
```

Layout: `app/` is the app (see [app/README.md](app/README.md)): `core/` is everything behind the window in Rust (data, saving, sync, inbox, covers, the agent tools, bridge and MCP server), `desktop/` the Tauri shell, `ui/` the window (HTML/CSS/JS: the UI, motion and covers). `Sources/` is the Swift sync server and its checks.

## Data paths (all local)

Default root: `~/Library/Application Support/WritingDesk/`. Set `WRITING_DESK_HOME=/some/dir` to override it (useful for testing).

| Path | What |
|---|---|
| `state.json` | articles, sparks (`ideas`), taste rules, goal, daily word history |
| `inbox/` | **Inbox**: drop `.txt` / `.md` files of notes here; they land in the Sparks backlog |
| `inbox/imported/` | inbox files that have already been processed |
| `covers/` | default folder for **Save as PNG…** |
| `images/` | images placed in pieces (`<sha256>.<ext>`) |
| `device-id` | random id for this Mac (keeps per-Mac word counts apart) |
| `sync.json` | sync server URL and on/off switch |
| `sync-state.json` | which server versions this Mac last saw (used to detect conflicting edits) |
| `covers.json` | local cover cache and Smart covers switch (settings stay per Mac; chosen covers and completed suggestions sync via `state.json`) |
| `covers/suggested/` | cover images painted by Codex (or imported via agent tools), one folder per piece |
| `bridge.json` | ephemeral `127.0.0.1` port + auth token while the desktop app is running (removed on quit; `0600` permissions) |

### Inbox format

One note per line; each lands in the Sparks backlog as your own note. Leading `-`, `*`, `•` or `1.` bullets are stripped, lines starting with `#` are ignored, and case-insensitive duplicates are skipped. The inbox is read at launch, whenever a file lands in the folder (it's watched), from **Check inbox** in the Sparks panel, or with ⇧⌘I. Files are handled one at a time: the ideas are saved to `state.json` first, and only then is the file moved to `inbox/imported/`. This save happens even when a file contains only duplicates, so a file is never archived while the ideas it repeats exist only in memory. If a file can't be read, or its ideas can't be saved, the original stays in `inbox/` and the reason is shown in a notice. Files imported earlier in the same run stay saved. Retrying is safe: ideas that are already saved are skipped as duplicates, so a file whose move failed adds nothing the second time and is just moved.

```md
# Notes — 2026-11-21
- Agencies are dead
- Why do streaks fail after week two?
```

## If saved data can't be loaded

If `state.json` exists but can't be read (for example, it's corrupted or was edited by hand), Writing Desk opens **read-only**: a red banner shows the error, editing is disabled, and nothing is written. The startup inbox import and sync are paused too. The file is left exactly as it was. To recover, fix `state.json` or move it aside (use **Show in Finder** on the banner), then relaunch. If there's no `state.json` at all, that's treated as a normal first launch.

## Notes

- Nothing is sent over the network except to the sync server you configure, and, while **Smart suggestions with Codex** is on, the **title and the opening (~180 words)** of a piece, which the Codex CLI sends to OpenAI under your own sign-in. Codex runs read-only in an empty temporary folder with `--ephemeral`, so it keeps no session. The window itself can only load the app's own files (enforced by a content-security policy).
- Each Codex run works in an empty temporary folder (`-s workspace-write`, which image generation needs, and `--ephemeral`). Codex saves the image under `~/.codex/generated_images/`; the app accepts it only if it's a fresh PNG inside that folder, then moves it to `covers/suggested/<piece>/`. Images come back at 1983×793 (5:2); anything else is center-cropped to 5:2. Exports use the image's full resolution. The model defaults to `gpt-6-luna` with low reasoning (the image model does the painting), set in `covers.json`, because the default in this Mac's Codex config isn't available with a ChatGPT sign-in.
- Chosen covers and completed Codex suggestions sync between Macs (metadata in `state.json`, PNG bytes once per content hash via `/v1/blobs/<sha256>`). Older servers without cover support keep working — local covers are left untouched until the server is updated.
- The app never writes or suggests article text (Codex only paints pictures, and is told not to put any words in them). Sparks live in their own panel and never touch your writing.
- Bodies are still plain text, one block per line: `# Heading`, `## Subheading`, `---` (divider), `![](wd-image:<sha256>.<ext>)` (an image), anything else a paragraph line (see `app/ui/shared/doc.mjs`). Text written before this keeps its exact form; word counts skip the markup.
- Data format is otherwise unchanged from v1, so the Swift sync server and older copies keep working (an older copy shows headings as `# …` lines). Dates stay as Apple reference-date seconds and article fingerprints are exact 64-bit values, so this app and the server agree on what changed.
- Ambient motion (the streak ember, the new-sparks dot, the goal-line shine) plays a few times and then rests, and everything pauses when the window isn't focused, so the app idles at ~0% CPU.

## License

[MIT](LICENSE)
