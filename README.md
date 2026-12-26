# Content Desk

A content studio for one person. Every video goes through four areas: **Write** (X article, YouTube script, covers), **Record** (your iPhone as the camera over USB, your mic on the Mac, synced and transcribed takes; see [Record](#2-record)), **Edit** (an editing agent cuts and dresses the video, you nudge and export; see [Edit & export](#3-edit--export)) and **Publish** (titles and thumbnails to test, a description with timestamps, and the archive; see [Publish](#4-publish)). It opens on **Projects**, a page of everything you're working on. Every project has its own folder on the Mac (`~/Movies/Content Desk/<title>/`) holding its drafts as Markdown, its images and its recordings.

**Several videos at once.** Each area keeps its own list and its own current video, so you can edit one while you write the next and record a third. The list on the left shows what's in play there and how it's doing (*Editing 40%*, *Queued*, *Ready*, *Exported*). Click one, or press **⌃Tab** / **⌃⇧Tab**, to switch; **+** starts a new one; **Record this**, **Edit this** and **Publish this** carry on with the same video in the next area. Fold the list to a thin strip with the arrow. Posted videos leave the lists.

**Write.** A quiet workspace with a large empty page, a daily goal, a streak that keeps you going, a Sparks panel of things to write about, and offline 5:2 cover art. Built with Rust on the system WebKit view ([Tauri](https://tauri.app)): a 15 MB app that idles at 0% CPU. Everything stays on your own Macs; the optional sync goes only to your own server over Tailscale.

- **The page**: title and body in a big serif on an empty canvas. Start typing and everything else fades away; move the mouse to bring it back. Autosaved as you type. You write all article text: the app never generates or suggests any. (The YouTube description can be drafted for you, when you ask, in [Publish](#4-publish).)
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
- **Projects** (the page it opens on; **⌘O**): your open projects, newest first, as cards with their covers, word count and an estimated video length (~150 spoken words a minute, from the YouTube script if there is one). Search, and filter by **All / Articles / Videos**. Hover a card for **Mark posted**: a posted project **settles** under a collapsed **Settled** group at the bottom (**Not posted** brings it back). **Select** picks several to mark posted or delete (their folders stay on disk). Clicking a card opens the project in the area you last used. **⌘N** starts a new project; **⌘1** to **⌘5** go to Write, Record, Edit, Publish and Brand.

## 2. Record

The iPhone is the camera (the **TetherCam** app, `recorder/iOS`), your microphone (e.g. a DJI Mic 2 receiver) records on the Mac, and they're tied together with a USB cable (never Wi-Fi):

- **Live preview** with tap-to-focus/meter, a rule-of-thirds grid and a **level**: a horizon line for roll that slides with tilt, and a yaw marker at the top (press **Set straight** once, square to your subject). It's white, and green when you're straight.
- **Camera controls**: frame rate, codec (HEVC, H.264, ProRes), SDR/HLG/Apple Log, bitrate, stabilization, lenses, and ISO, shutter, EV, white balance, tint, focus and zoom (click for controls, scroll to adjust); exposure and white balance lock for each take.
- **⌘R** records. The iPhone writes the 4K file itself; afterwards it's copied over USB and your Mac audio is aligned to it by cross-correlating against the phone's own mic (offset *and* clock drift), then muxed in without re-encoding.
- **Live transcript** on the Mac (Apple's on-device speech models), split at pauses; snap your fingers after a mistake to mark it ✂. Each take gets a transcript (`.md`, `.json`, `.srt`) timed to the final video.
- **Several videos in one session**: pick the next video in the list between takes, without leaving the camera. A take that belongs to another video goes there with **Move** in the Takes tab (not once an edit uses it).
- Takes go into the project folder: `Recordings/TAKE_yyyyMMdd_HHmmss/` with the final `.mov`, the untouched iPhone file and Mac audio, the sync report and the transcript.

The recording engine is a Swift helper inside the app (`recorder/Engine`, run by `app/desktop/src/recorder.rs`), since Apple's capture, speech and muxing frameworks have no Rust equivalent. It needs macOS 26.

**TetherCam signs and installs itself.** A free Apple developer account signs apps for 7 days, so when the iPhone is plugged in Content Desk checks TetherCam, re-signs it with `xcodebuild -allowProvisioningUpdates` when it has under 48 h left, installs it with `devicectl` and opens it. For that, the Mac that records needs **Xcode** with your Apple ID under **Xcode › Settings › Accounts**, and the bundled TetherCam project. Log: `~/Library/Logs/Content Desk/installer.log`. Before pairing, create `~/Library/Application Support/ContentDesk/tethercam.json` on the recording Mac with your own signing team and a unique bundle identifier, for example `{"team":"YOURTEAMID","bundleID":"com.example.my-tethercam"}`. Keep that file local. Existing installations should retain their original bundle identifier.

## 3. Edit & export

The editing is done by an agent, and the editor is small, for nudges. In the Edit step you pick a style (**Raw**, **Standard**, **Full**), switch zooms, graphics & titles, B-roll, screen recordings, captions, music and sound effects on or off, add any instructions ("show their pricing page when I mention it", "keep the intro long") and press **Start editing**. Content Desk runs the selected editing agent in the project folder with the [content-desk-edit](agents/content-desk-edit/SKILL.md) instructions, and you watch it work through its phases (stop it any time). It:

- **cuts** pauses (to the style's pace, at the quietest moment) and bad takes: false starts, ↺ restarts, ✂ snaps, filler and set-up talk, keeping the last good take. Standard preserves natural speech and spaces out zooms. Snaps are found in the sound of every take (also takes recorded before the Record step), even when you talk again right away: a snap always ends a phrase, a cut never starts or ends on one, and the cut won't leave one in unless the agent says why;
- adds **zooms** (slow pushes, quick punches) on points that deserve them;
- makes **graphics, titles and lower thirds** in your design system (the brand kit’s fonts, colors and motion rules), timed to the words, and checks each against the kit's QA list;
- places **B-roll** from your library (indexed once, with a contact sheet and a description per clip, shared by every video);
- records **screen recordings** of public pages it mentions (a scripted Chrome with a drawn cursor), framed in the brand's screen block;
- sets the **grade** (the house warm cinematic look, from generated LUTs; HLG and Apple Log are tone-mapped) and the **sound** (an EQ, de-esser and compressor tuned for the DJI Mic 2, then -14 LUFS / -1 dBTP stereo for YouTube).

**All videos** is what Edit opens on: every video with its picture, length and status. Select several to start editing them with one brief, export them or stop them. Three are edited at a time (change it with **Edits at once**, or `parallelEdits` in `editor.json`) and two exported; the rest wait in line and start by themselves. Nothing in a project changes until its turn comes, and an edit that was still waiting when you quit is marked **Not started**, ready to start again. Each video keeps its undo, playhead, zoom and unsent notes while you work on another.

**Review** opens with a video preview and the project conversation. Press **M** to pin notes, then send them together. Jump to clips, graphics, B-roll and zooms in the compact timeline. Browse animations in **Motion Gallery** and add them at the playhead.

**Paste media into the chat** (or drop it, or use the paper clip): images, screenshots and videos go to the project's `Media/` folder and are attached to your message. Files copied in Finder are cloned, so a large video takes no time and no extra space. While you edit on another Mac they are sent there.

Switch to **Timeline** for manual control. Drag a title, graphic or B-roll to move it (it snaps to words, cuts and other items; ⌥ turns snapping off), drag its edges to change its length, trim or drop A-roll clips, adjust zooms, ⌘Z to undo. Graphics re-render for their new length by themselves.

**Captions** have their own row on the timeline. **Add captions** makes them from what you say, word by word, and they follow every cut. Double-click one to edit it on the timeline or on the picture (or press **C** at the playhead, which also adds one where nobody speaks), drag it or its edges to retime it, and split, merge or hide it. The **Captions** panel lists them all to proofread by typing and tabbing through, corrects a misheard word everywhere at once, and sets the look: six styles, position, size, words at a time and colors. Your changes stay on their words when the cut changes. **Export** also saves them as subtitles (`.srt`).

**Shorts** turns parts of a finished video into vertical ones (1080×1920). Mark a part with **I** and **O** (or select a clip) and press **Make short**, or let your agent **Find moments** and pick from its suggestions. Each short is its own edit under the video in the list, with your cuts, zooms and captions; graphics, B-roll and screen recordings are made for the wide frame and stay in the video. The frame follows your face: drag the picture sideways or use **Framing** to move it, for the whole short or one clip. A short plays the video's own recordings, so it takes little space and never changes the video. Later changes to the video don't reach shorts you already made. From another Mac this needs the same version there.

**Music & sound effects** have a row under the A-roll. The **Library** starts with eight music beds and 34 effects made by Content Desk's own synthesizer, free to use anywhere. Click one to listen, press **+** or drag it onto the timeline; an effect dropped on a graphic is attached to it and moves with it. Music loops, fades, and gets quieter while you speak, and the export stays at -14 LUFS. Drag the edges to trim and the dots to fade, and click **Music** or **Effects** at the start of the row to mute them while you edit. **Import a sound** keeps your own files for every video, and agents can compose new ones (`cdedit sound help`). Each project keeps a copy of the sounds it uses.

**Send** resumes a matching agent session when available ("no B-roll in the intro"); **New edit…** starts over (the old timeline goes to `Edit/history/`). **Export video** renders the final file (HEVC 10-bit by default, H.264 or ProRes) into the project's `Exports/` folder.

Everything lives in the project folder's `Edit/`: `edit.json` is the timeline (sources, kept clips, overlays and zooms anchored to moments in the takes, so they stay on their words when cuts change), next to the brief, the agent's job and log, transcripts, graphics, screen recordings, proxies and LUTs.

Full-frame overlays (B-roll, graphics, screen recordings) never leave a few frames of face before a cut: an edge closer than 0.6 s to a cut goes onto it when it's placed and again at finish (your own elements just get a warning).

**Benchmarking the cuts.** To measure the A-roll cut against an edit you made by hand of the same takes: `cdedit eval reference "<finished video>"` matches its sound back onto the takes (music, EQ and retakes don't fool it), then `cdedit eval score` (or `--plan Edit/cut-plan.json`) compares word by word and lists every bad take kept and good take cut in `Edit/eval/score.md`. `node editor/bench/cutbench.mjs <project>... --runs 2` runs the agent's cut phase on several such projects and prints precision and recall.

The toolkit is `editor/` (Node: `cdedit help`), the timeline model `app/ui/shared/timeline.mjs` (shared by the toolkit and the window), the job runner `app/desktop/src/editjob.rs`. Needs on the Mac that edits: one signed-in [editing agent](app/README.md#video-editing-agents), Node 22+, Homebrew's `ffmpeg`, `mlx-whisper` (only for takes without a Record-step transcript), `uv` (fonts) and Google Chrome (screen recordings). `cdedit doctor` checks them; `cdedit settings` sets an optional custom brand kit and B-roll library. The default kit includes Rubik and Fira Mono under their respective SIL Open Font Licenses.

### Project files while editing on another Mac

With **Remote Edit** on, the folder button (⇧⌘F) shows the project folder of the Mac you edit on. Browse and preview files, drop or paste new ones into the open folder, and save one to this Mac's Downloads. Nothing is mirrored. The other Mac needs Content Desk 0.3 or later.

## Brand

The Brand page sets how your videos look: colors, type, a moving background, the shape of things and how they move. Each style is shown working: its background, the graphics, titles, captions and type are drawn live with the same code as the export.

- **Start** from one of four ready styles, or describe a look ("brutalist, black and acid green, heavy grotesk, snappy cuts") and an [editing agent](app/README.md#video-editing-agents) designs it while you watch. Paste or drop reference pictures and your logo. One or two minutes for a ready style, more for a designed one.
- **Refine** in words ("calmer", "swap the font"), or by hand: pick a color, a Google font or another background and everything follows. Every result is a version you can go back to; a stopped or failed job changes nothing.
- **Use for new videos** sets the default. Each video keeps its own choice (in the edit brief, and in the editor under Export); older projects keep the look they had. Changing it re-renders that video's graphics.
- An agent's style is only accepted when it passes `cdedit brand check`: text contrast of at least 7:1 on the background and 4.5:1 elsewhere, a legible accent, fonts present, openly licensed and able to write Polish, a background that loops without a jump and stays quiet behind text, and examples that render cleanly.

Styles live in `~/Library/Application Support/ContentDesk/editor/brands/` on the Mac that edits; with Remote Edit on, the page shows and changes that Mac's. A kit set with `cdedit settings` appears as "My brand kit" and is never written to. Fonts are downloaded from the [Google Fonts repository](https://github.com/google/fonts) (SIL Open Font License) with their license files; without a network the bundled Rubik and Fira Mono are used. `cdedit brand` has the same tools on the command line. A screen recording that was already framed keeps its old background until it's framed again.

## 4. Publish

What goes with the video, kept in the project's `Publish/` folder on the Mac that has the project (`publish.json` and the thumbnails):

- **Titles and thumbnails**: up to three of each, for YouTube's own A/B test. Paste, drop or choose thumbnails. The preview shows any title with any thumbnail. A thumbnail under 1280×720 is flagged, because YouTube then shows all of them at 480p during the test.
- **Description & timestamps**: **Write it for me** gives the transcript of the cut to the agent and model selected in Edit, which writes a short description and the timestamps. The agent gets no tools and no access to your files. Edit both as you like. Timestamps are tied to moments in the takes, so they move when you change the cut.
- **Post it**: get the video file, open YouTube Studio, copy each field. Content Desk doesn't upload. Google locks videos sent by an unaudited API app to private, and tests can only be started in Studio.

### Project archive

Under **Publish → Archive**, choose a folder on your own server or a connected drive. Nothing is set up to begin with, and the address stays on this Mac (`archive.json` in the data folder). **Find servers** lists SSH and SMB servers on the network, SSH aliases and mounted volumes. For SSH, complete the folder, for example `my-server:~/backups/videos`. For SMB, connect in Finder, then select the mounted share.

- **Archive now** (after a full export) copies the project folder: recordings, timeline, graphics and exports. The receiver checks SHA-256 hashes before publishing a folder with `Project/` and `SHA256.json`. Local files stay. Temporary work and Finder metadata are skipped, symbolic links stop the transfer, and files outside the project folder are not included.
- **Free up space…** compares every local file with the archive again, then moves the recordings, the edit and the exports to the Trash. The script, images and `Publish/` stay. Space is free once you empty the Trash. Any difference stops it and leaves everything in place.
- **Restore** copies the archive back, checks it, and never overwrites a file.
- **When I mark a video as posted**: do nothing (the default), archive it, or archive it and free up space.

Archiving needs Python 3 on the Mac and, for SSH, a trusted host with Python 3 and key access. After `cargo build` in `app/`, `bash app/bench/publish.sh local` (or `remote`) runs all of this in the real app on a disposable project. `app/bench/workspace.sh` does the same for several videos at once.

### Storage and recovery

A Cinematic take keeps the iPhone original with depth, the microphone recording and the synced movie used
by the timeline. Allow room for one extra full-length blur render during sync. Re-sync regenerates it.
The recorder discards intermediate video and aligned audio after each attempt and reclaims interrupted
sync directories when reopening the project. Original media, timeline history, graphics, proxies and
exports stay in place.

Agent jobs get private scratch under `Edit/work`. The app removes it when the provider exits and checks
for crashed jobs on the next launch of an edit. Agent `cdedit render` accepts only draft excerpts up to
30 seconds and reuses a single file. Normal exports keep the selected resolution and codec. A new render
reclaims abandoned render scratch in the same directory. Run `make test-storage` to check these safeguards.

## Install on a Mac

[Download Content Desk for Apple silicon](https://github.com/WittorioJaro/content-desk/releases/latest/download/Content-Desk-arm64.zip). Quit any old copy, unzip the download, and drag **Content Desk.app** into Applications. Earlier builds (including 3.x) need this one manual upgrade. After that, click the download icon beside Sync or use **Content Desk → Check for Updates…**. Updates are manual and signature-verified. GitHub builds are ad-hoc signed and have no Apple notarization. macOS may ask you to approve the app in Privacy & Security.

The download includes the editor and TetherCam project. For video features use macOS 26 or newer. Install Node 22+, ffmpeg, uv, Google Chrome or Playwright Chromium and your editing agent. Recording with an iPhone also needs Xcode and the signing setup above.

### Build from source

Build on each Apple silicon Mac with macOS 26, Rust, Xcode 26, Node 22 or newer and npm. Release builds copy the toolkit and camera project into the app. For video editing install ffmpeg and uv, then sign in to a supported agent.

```sh
git clone https://github.com/WittorioJaro/content-desk.git
cd content-desk
(cd editor && npm ci && npx playwright install chromium)
make install      # needs Rust (https://rustup.rs) and Xcode's command-line tools; builds "Content Desk.app" into /Applications
```

macOS remembers permissions (microphone, folders) per signature. Run `app/scripts/signing-identity.sh` once before building to make a lasting certificate without personal details, and they survive every rebuild. Without it the app is signed with your "Apple Development" certificate if you have one, ad-hoc otherwise (macOS then asks again after each build). It isn't notarized. If macOS blocks the first launch, right-click it in Applications and choose **Open**. The build is for Apple silicon.

Each Mac keeps its own copy in `~/Library/Application Support/ContentDesk/`. To share it between Macs, turn on [sync](#sync-between-macs-over-tailscale).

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

Existing servers keep their original data folder on upgrade.

**Server files** (`~/Library/Application Support/ContentDeskServer/`):

| Path | What |
|---|---|
| `content-desk.sqlite` | the database: table `docs(kind, id, json)` (`article`, `idea` (sparks), `cover`, `meta`). Inspect it with `sqlite3 content-desk.sqlite "select kind, id from docs"` |
| `blobs/` | content-addressed cover PNGs and images from pieces (`<sha256>.png`, whatever the image type) |
| `backups/yyyy-MM-dd.sqlite` | a snapshot taken before each day's first change (the newest 14 are kept) |
| `server.log` | server log: only syncs that changed something, and errors |
| `~/Library/LaunchAgents/local.contentdesk.server.plist` | starts the server at login and restarts it if it stops |

The app uses plain HTTP to reach the server; the traffic is encrypted by Tailscale (WireGuard). Only the app's background process talks to the server — the writing window itself has no network access at all.

## Use with AI agents (MCP & CLI)

Content Desk includes a built-in, zero-dependency **MCP server** and **CLI** so agents (Claude Code, Codex, Cursor, etc.) can query your workspace, deliver sparks and learn from your ratings, draft posts with titles, structured bodies, covers, and images, and sync changes.

- **Live updates**: when Content Desk is open, it exposes an authenticated loopback bridge (`127.0.0.1`, token in `bridge.json` with `0600` permissions). Tool calls update the open window in real time and trigger Tailscale sync. When the app is closed, tools read and write `state.json` / `covers.json` directly with file locking.
- **Streak protection**: agent-written drafts default to `count_toward_goal: false` so AI text doesn't inflate your personal writing streak unless explicitly requested.

**Install the CLI & print MCP config:**

```sh
make install-cli            # installs ~/.local/bin/content-desk and content-desk-mcp
content-desk setup          # prints copy-paste commands for Claude Code, Codex, and JSON clients
```

Or connect directly without installing anything: the CLI ships inside the app.

```sh
claude mcp add content-desk -- "/Applications/Content Desk.app/Contents/MacOS/content-desk-cli" mcp
codex  mcp add content-desk -- "/Applications/Content Desk.app/Contents/MacOS/content-desk-cli" mcp
```

**Available tools** (`content-desk tools` for full descriptions, `content-desk tools --json` for schemas):

| Area | Tools |
|---|---|
| **Pieces** | `list_pieces`, `get_piece`, `create_piece` (sets title, body, YouTube draft, and cover in one call), `update_piece` (replace or append body, mark posted), `delete_piece`, `open_piece` |
| **Covers & images** | `set_cover` (drawn styles `Bloom`/`Horizon`/`Orbit`/`Rhythm`/`Mosaic`/`Waves`, custom image file, Codex suggestion, or clear), `generate_covers` (Codex CLI), `attach_image` |
| **Sparks** | `list_sparks`, `add_sparks` (checks each spark has a tension, context, question and source; rejects drafts and repeats), `update_spark`, `get_taste_rules`, `set_taste_rules`, `import_inbox` |
| **Momentum & sync** | `get_status`, `set_daily_goal`, `sync_now` |

For agents delivering sparks, [`agents/content-desk-sparks/SKILL.md`](agents/content-desk-sparks/SKILL.md) is a ready-made skill: what makes a good spark, the daily batch, recording ratings and outcomes, and keeping the taste rules.

Shell-only agents can call any tool directly:

```sh
content-desk call create_piece '{"title":"Why streaks fail","body":"# Week Two\n\nKeep the bar low.","cover":{"style":"Horizon"},"open":true}'
content-desk call list_pieces '{"status":"open"}'
```

## Build & test

```sh
make test         # app tests (Rust core + a differential test against the reference JS model, needs node), server checks, editor toolkit tests
make run          # run the app from source
make app          # build app/target/bundle/Content Desk.app
make install      # build and install to /Applications
make install-cli  # install content-desk & content-desk-mcp launchers to ~/.local/bin
make shots        # screenshots of every view from a seeded workspace, in /tmp/wd-shots
make bench        # benchmark a release build on a 200-piece workspace
```

Layout: `app/` is the app (see [app/README.md](app/README.md)): `core/` is everything behind the window in Rust (data, saving, sync, inbox, covers, the agent tools, bridge and MCP server), `desktop/` the Tauri shell, `ui/` the window (HTML/CSS/JS: the UI, motion and covers). `Sources/` is the Swift sync server and its checks. `editor/` is the Edit step's toolkit and `agents/content-desk-edit/` the editing agent's instructions.

## Data paths (all local)

Default root: `~/Library/Application Support/ContentDesk/`. Set `CONTENT_DESK_HOME=/some/dir` to override it (useful for testing).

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

If `state.json` exists but can't be read (for example, it's corrupted or was edited by hand), Content Desk opens **read-only**: a red banner shows the error, editing is disabled, and nothing is written. The startup inbox import and sync are paused too. The file is left exactly as it was. To recover, fix `state.json` or move it aside (use **Show in Finder** on the banner), then relaunch. If there's no `state.json` at all, that's treated as a normal first launch.

## GitHub builds and releases

The [macOS workflow](.github/workflows/macos.yml) builds on main, pull requests and manual runs. To publish, update the version in `app/Cargo.toml` and `app/desktop/tauri.conf.json`, refresh `app/Cargo.lock` with `cargo check` in `app/`, update [release notes](app/RELEASE.md), test and push the matching stable `vX.Y.Z` tag. The release job signs the updater archive with the GitHub Actions secret `CONTENT_DESK_UPDATE_KEY`. Keep its private backup outside the repository. Changing the embedded public key breaks the update chain for older installs. The app itself is signed with `CONTENT_DESK_SIGN_P12`, a self-signed certificate without personal details that `app/scripts/signing-identity.sh --github` makes and stores; a release without it is refused. Keep that key too: a new certificate makes macOS ask everyone for permissions once more.

## Before publishing

Run `make check-public` with Gitleaks installed. This checks history and a temporary snapshot including untracked, non-ignored files. Review the diff and binary assets separately. Never commit a signed build or your local settings.

## Notes

- Projects are stored locally. Optional sync sends project data to the configured server. AI features can send writing, transcripts, media and other project data to your chosen provider. Editing agents can run commands and access files. Review each provider’s permissions before using private material. Web captures and logo lookups contact external sites.
- Each Codex run works in an empty temporary folder (`-s workspace-write`, which image generation needs, and `--ephemeral`). Codex saves the image under `~/.codex/generated_images/`; the app accepts it only if it's a fresh PNG inside that folder, then moves it to `covers/suggested/<piece>/`. Images come back at 1983×793 (5:2); anything else is center-cropped to 5:2. Exports use the image's full resolution. The model defaults to `gpt-6-luna` with low reasoning (the image model does the painting), set in `covers.json`.
- Chosen covers and completed Codex suggestions sync between Macs (metadata in `state.json`, PNG bytes once per content hash via `/v1/blobs/<sha256>`). Older servers without cover support keep working — local covers are left untouched until the server is updated.
- The app never writes or suggests article text (Codex only paints pictures, and is told not to put any words in them). Sparks live in their own panel and never touch your writing.
- Bodies are still plain text, one block per line: `# Heading`, `## Subheading`, `---` (divider), `![](wd-image:<sha256>.<ext>)` (an image), anything else a paragraph line (see `app/ui/shared/doc.mjs`). Text written before this keeps its exact form; word counts skip the markup.
- Data format is otherwise unchanged from v1, so the Swift sync server and older copies keep working (an older copy shows headings as `# …` lines). Dates stay as Apple reference-date seconds and article fingerprints are exact 64-bit values, so this app and the server agree on what changed.
- Ambient motion (the streak ember, the new-sparks dot, the goal-line shine) plays a few times and then rests, and everything pauses when the window isn't focused, so the app idles at ~0% CPU.

## License

[MIT](LICENSE)
