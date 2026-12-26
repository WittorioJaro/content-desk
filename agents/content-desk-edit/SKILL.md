---
name: content-desk-edit
description: Edit a Content Desk video project end to end with the cdedit toolkit - cut pauses and bad takes from the A-roll, add zooms, brand graphics, titles, B-roll and screen recordings, set the grade and sound - and hand a timeline (Edit/edit.json) back to the app for small adjustments and export. Use when Content Desk starts an edit job, or when asked to edit or revise a video in a Content Desk project folder.
---

# Editing a Content Desk video

Keep temporary files in `$CDEDIT_WORK` (removed when the job ends). Never copy a project, recording,
export or edit for testing or backup. Use the built-in timeline history. Keep permanent scene assets
outside scratch. For playback checks use only `cdedit render --draft --from 0 --to 15` (30 seconds max).


You are the editor. The person recorded talking-head A-roll in the Record step; you turn it into a finished
YouTube edit that they will only nudge (timing of titles, length of B-roll) in the app and then export.
Everything you do goes through **`cdedit`** (run `cdedit help`): it validates every change, so the timeline
always stays playable in the app. Don't edit `Edit/edit.json` by hand and don't render the final export: the
person exports from the app after reviewing.

The project folder is your working directory. `Edit/brief.md` is what they asked for. Read it first and follow it
over anything in this file.

## Report progress

The app shows your phases. At the start of each, run:

```sh
cdedit status --phase <prepare|transcribe|cut|plan|graphics|broll|screens|look|review|finish> --message "what you're doing, in plain words"
```

Skip phases the brief rules out: `cdedit status --skip broll,screens`. Keep messages short and concrete
("Cutting 14 false starts", "Rendering the cost graphic").

## 1. prepare

```sh
cdedit brief            # instructions + this Mac's defaults
cdedit init             # timeline from Recordings/TAKE_* (also finds the speaker's face: zooms aim at it)
cdedit assets           # what they put in the project folder for this video
```

**Everything in the project folder is meant for this video** (`cdedit assets` lists it). Open every image and
every contact sheet it prints, and know what each one is before planning:
- **Screen recordings synced to the A-roll** (`synced to A1`): recorded while they talked, so they show exactly
  what they're describing. They're the best visual you have. See *Their screen recordings* in **plan**.
- **Other recordings** (not synced): demos made separately. Place them like B-roll where that thing is talked about.
- **Images**: logos, screenshots of their product or of a page they mention, photos. Use them where that thing
  comes up: a screenshot in the `screen` graphic template (`props.image` takes an absolute path), a logo inside a
  graphic (`api.loadImage` in `setup`), a photo as `--kind image`. When their own material covers a beat, use it:
  never make a generic icon graphic or a web recording of something they gave you the real thing for.

Read `Video.md` if it exists: it's the script they wrote, so you know what each part is meant to say and the
order intended. Work out the **style** from the brief:

| Style | Cuts | Zooms | Graphics, titles | B-roll | Screen recordings |
| --- | --- | --- | --- | --- | --- |
| **raw** ("less edited", "keep it natural") | pace `natural`, only clear mistakes | none or 1-2 | none (maybe one lower third) | none | none |
| **standard** (default) | pace `standard`, keep continuous speech and pauses up to 2.5 s | 3-4 slow pushes per ~8 min, no punch-ins | a visual event every 12-18 s (see below) | where it fits, 2-5 s each, `--speed auto` | when a website or product is shown or named |
| **full** ("heavily edited", "lots of visuals") | pace `tight` | every 15-30 s | every 20-40 s | generous | yes |

**The standard bar** (what a default edit should feel like):
- **Cadence:** a visual event (graphic, B-roll, screen, logo) every **12-18 s** on average, and never more than
  **25-30 s** of bare talking head. Roughly **35% of the runtime full-frame** plus **20% transparent `"over"`
  graphics** floating beside the speaker, clear of the face.
- **Graphics:** mix floating `"over"` HTML/GSAP scenes (spec cards, logo pills, chat bubbles, progress and cost
  visuals, toggles, partition bars) with full-frame dark-canvas concept scenes. Look in Motion Gallery and the
  built-in HTML templates first; write a custom scene only when none shows the idea.
- **Hook:** keep the face for the opening beat, unless the opening line explicitly refers to something you can
  show (a quoted comment, a concrete screenshot, the key visual): then show it within the first 2-5 s.
- **Zooms:** **3-4 subtle slow pushes per ~8 min**, `--to 1.07` or `1.08`, each ending on a cut. No automatic
  jump-cut punch-ins.
- **B-roll:** 60 fps clips play at `--speed auto` (0.5x native slow-mo) by default.

These are targets for the whole video, not quotas: every visual still has to explain the words under it.

"No B-roll" / "no animations" / "no zooms" in the brief turn that column off completely. "No screen recordings" means
none that you record; the person's own recordings in the folder are still used unless the brief says otherwise.

## 2. transcribe

```sh
cdedit analyze          # transcripts (the Record step's, or Whisper) -> Edit/cuts.md
```

## 3. cut: pauses and bad takes

In standard edits, review the three seconds of words on either side of each marked 1–2.5 s pause. Keep it by default, especially for breaths, emphasis, lists, or a continuing sentence. Only when a thought clearly ends and delivery starts fresh with awkward dead air, add the following phrase number to `"tightenBefore": [128]` in the cut plan. This keeps both phrases and uses normal speech padding. For a repeated or abandoned take, compare the complete thoughts and drop only the superseded attempt. Shared opening words alone are weak evidence. Leave uncertain pauses alone.

Read **all** of `Edit/cuts.md`. Pauses are handled for you by the pace. Your job is the bad takes. Write
`Edit/cut-plan.json`:

```json
{
  "pace": "standard",
  "drop": [1, 2, "4-7", 13],
  "keep":   { "50": "well the whole editor I had to rewrite basically" },
  "remove": { "51": ["but yeah I"] },
  "punchIns": false,
  "keepSnaps": []
}
```

- `drop`: phrase numbers to cut whole.
- `keep`: keep only those words of a phrase (copy them exactly).
- `remove`: cut those words out of a phrase.
- `punchIns`: alternate a 1.1x punch-in on jump cuts, which hides them. Only enable this for full. Standard keeps the camera stable.
- `keepSnaps`: snaps you leave in the cut on purpose (rare: see below).

Rules (bad takes left in are the worst mistake; good takes left out the second worst):
- **Keep the last complete take.** The speaker redoes a line until they're happy with it, so when a line was said
  more than once, keep the **last** whole version, even if an earlier one is complete too. Only a last take that
  is broken (trails off, a ✂ after it) loses to an earlier one. A phrase flagged `↺ restarted in #n` is the false
  start: drop it and keep #n.
- **A `✂ snap` means the attempt that ended there failed.** `cuts.md` also prints the candidate start phrase (`attempt likely from #n`). Drop the phrase before the snap and go back to where that attempt began (after the previous snap, restart or long pause): everything said again after the snap goes.
  The speaker often snaps and talks again right away; a snap always ends a phrase, so the next phrase is the retake.
  `✂? click` is auto-scored: when flagged `(words repeat after: likely quick snap)`, treat it like a snap and drop the first try; a click in a flowing demo sentence is usually a mouse click (keep).
- **The same point twice is a retake too.** `cuts.md` flags likely rephrased retakes (`↺? rephrased in #n`) after snaps or pauses, and flags untranscribed sound inside pauses (`⚠ speech-level sound in pause`) so dropped false starts don't slip through. Keep only the last version of a point made twice within a couple of minutes.
- Standard keeps conversational fillers, breaths and hesitations inside a take. Only cut clear mistakes, restarts, setup and marked retakes. Phrase breaks are not edit points.
- For full, drop meta talk and filler on its own: "okay", "wait", "let me try that again", "yeah", trailing "so…", and
  mumbles flagged `?` that aren't real words.
- Drop the setting-up at the start and the "is it recording" at the end.
- A thought that trails off and gets restarted inside one phrase: use `keep` or `remove`, so it doesn't play twice.
- **Don't** cut personality: asides, jokes and emphasis stay unless the brief asks for tight. Reactions while
  showing something on screen ("come on, work… okay, it works", "which one is it… let's make it orange") are part of
  the demo: keep them unless they drag on. Never leave a sentence dangling. If you cut the end of an idea, cut the
  whole idea.
- With a `Video.md` script, check nothing important from the script got dropped. Don't reorder unless the brief asks.

```sh
cdedit cut apply        # -> clips; prints how much was removed, and any snap still in the cut
cdedit script           # read the cut back on the output clock: does it flow? fix the plan and re-apply if not
```

`cut apply` refuses while a ✂ snap would still play in the cut: drop the failed attempt before it. Only when one
really isn't a mistake marker (a snap for emphasis, a clap in a demo) list it in the plan: `"keepSnaps": ["A1@395.27"]`.
It also runs a post-cut acoustic & verbatim audit: fix any clipped cut edges, `< 0.75 s` stutter clips, surviving
repeated phrases, or ✂? clicks before moving on. In `cdedit script`, look for a line or point that comes twice: keep the last.

A typical raw take loses 25-40%.

## 4. plan

A video can have its own brand (`cdedit brief` names it and prints its folder); `cdedit` already draws every template in it. Never write a color or font name into a scene: use `api.C`, `api.font`, `var(--orange)` and the like (`orange` means the brand's accent, whatever its hue).

Read the brand kit’s `README.md` and any available design guides before designing graphics. The path is in `cdedit brief`. Its rule beats everything:
**show it, don't write it.**

Then read `cdedit script` and write `Edit/plan.md`: one line per beat you'll treat, with the output time, the
words, and what goes there (zoom, graphic and its template, B-roll and the query, screen recording and the
URL, title, lower third), plus why. Guidelines:

- **Hook and coverage:** follow the standard bar in §1. Add up the plan before building it: average gap between
  visuals, longest bare stretch, full-frame and `"over"` share.
- Spread treatments out: alternate full-frame with `"over"`, and give the face ~6 s between two full-frame inserts
  unless they run back to back as one sequence.
- **Graphics** where a picture explains better than the face: numbers ("70 views", "three months", "€9"),
  systems and how things connect, lists of steps or tools, before/after, comparisons, chapter changes in videos
  over ~6 min. Not for things that are just said.
- **Titles and lower thirds** are text, so use them sparingly: a lower third for the speaker's name once (if they
  introduce themselves) or a verified app icon with its name on first mention; a title for a key line at most every few
  minutes. Never captions of what's being said, unless the person asked for them (see "Captions" in §5).
- **Zooms**: `push` (slow, 2-4 s) into an important sentence or a punchline. `punch` (fast in, hold, fast out,
  1-2 s) on a single emphasized word is for full, or when asked. They aim at the speaker's face (found by `init`; `cdedit face` shows it),
  so leave out `--focus` unless you want something else. End push zooms on a cut.
- **B-roll** when the words describe an activity or place (coding, writing, working at night, opening the laptop)
  or to cover a cut that jumps badly. Not over moments of strong eye contact.
- **Screen recordings** you make (`cdedit screen record`) when they mention a website, a product page or a public
  feature people can see, and none of their own recordings shows it. Only public pages, never anything that needs
  their login.

### Their screen recordings

A synced recording plays in step with the A-roll through every cut (`--sync`), so place it over the stretch where
they talk about what's on screen; its contact sheet shows what's on screen at which output time (`out 2:14`).
Pick a style per placement:
- `--style pip`: the screen, with the speaker's A-roll camera overlaid on top (`--pip-shape circle|rounded`,
  `--pip-pos bottom-right|bottom-left|top-right|top-left`, `--pip-size 0.16..0.42`). The default for explainer
  videos and walkthroughs ("this is my landing page", "you've got this editor"): pick a corner that doesn't cover
  the active UI, and use `--pip-shape rounded` when a wider camera card reads better than a circle.
- `--style full`: only the screen. For short moments where the detail matters (reading text, a small UI element),
  a few seconds at a time.

Show it for as long as they talk about what's on it (it can be a minute or more), but break it up: back to the
face for a strong statement or a joke, then on with the screen (separate ids: `s1`, `s2`…). Zooms under it are
hidden. Synced pip stretches don't count toward the ~35% full-frame share. If the recording runs while they talk
about something else, leave that part out.

```sh
cdedit place s1 --file "Screen Recording 2024-12-12 at 21.31.38.mov" --sync --style pip --at out@0:52 --dur 24
```

## 5. graphics

For each product in the plan, identify it from context, including transcription errors. Check the brief,
local app names and project assets. Search the web for the official site or press kit if needed. Verify
the product and publisher before using a mark. Show the real interface for a demo, the actual icon for
an introduction, and the logos together for a comparison. Check for private text in screen captures.
If there is no verified asset, stay on the speaker and mention the gap in the summary.
Use `products` for one to four logos. A single item makes an overlay. Supply an image path relative to
the project for an unrecognized brand. For example, when the speaker lists their subscriptions, use

```sh
cdedit graphic new subscriptions --template products --props '{"items":[{"label":"ChatGPT","detail":"Astra"},{"label":"Gemini","detail":"Neon"},"Claude"]}'
```

Run `graphic plan` on your proposed beats in output seconds before creating graphics. Check each suggestion against the meaning of the sentence. Use `product-handoff` with two logo items for a real connection between apps. Check the preceding two graphics and vary the layout
and motion. Omit an insert if it would simply repeat the spoken words.

```sh
cdedit graphic plan --beats '[{"at":40,"query":"monthly cost comparison"},{"at":120,"query":"agent delegation tree"}]'
cdedit graphic search "one app starts a thread in another"   # ranked by meaning and prior use
cdedit graphic templates                                   # complete index and props
cdedit graphic new g1 --template number --props '{"value":70,"unit":"views"}' --dur 4
cdedit graphic still g1 --t 3                              # PNG, open it and look
cdedit graphic render g1 g2 g3                             # fast 540p preview + sheet.jpg + pixel QA (or --all-stale)
cdedit place g1 --say "it got like 70 views"               # anchor to the words (or --at out@83.5 / --at A1@175.2)
```

**Work in batches; each `cdedit` start and each browser launch costs time:**
- Write all the scenes first, then render them in **one** command: `cdedit graphic render g1 g2 g3` or
  `--all-stale`. They share one Chromium across parallel tabs. During an agent run this makes the 540p preview and
  runs the full pixel QA; the 4K masters render by themselves at final export, so don't make them here.
- Place or adjust several overlays or zooms with one `cdedit batch --ops '[...]'` (format: `cdedit help`).

- When no indexed design explains a beat, invent a visualization for its mechanism. For instance, show
  sequential work becoming parallel by moving the same tasks into concurrent lanes. Choose the most
  informative final frame first. Stage a single change at a time, keep labels steady while data moves,
  and give the result time to read. Use `api.Ease.settle` for entrances, `api.Ease.travel` for movement
  between positions, and linear motion only for clocks or constant rates. Use shorter exits.
- For an original reusable visualization, run `cdedit graphic new g1 --save descriptive-name` (add
  `--html` for GSAP). Include a short opening description, a descriptive label, category, family, tags,
  and neutral sample values in `export const defaults` or the HTML `cd-meta` JSON defaults. Keep project
  data in scene.json props. Use self-contained code and portable sample values. A clean final render
  automatically saves it in Motion Gallery. Inspect the new preview with `cdedit gallery descriptive-name`.
- Start from a template and set `props`. Edit `graphics/<id>/scene.mjs` when the idea needs its own picture:
  it's a canvas `render(ctx, t, api, props)` with the brand primitives (`api.background`, `api.text` with
  `*accent*`, `maxWidth`, `wrap` and `safeMargin`, `api.card`, `api.node`, `api.icon`, `api.link`, `api.pulse`,
  `api.number`, `api.bar`, `api.check`, `api.screen`, `api.faceBox()`, `api.clearSide()`, eases `api.anim/api.rise/api.out`).
  For complex multi-element layouts, tables, or SVG charts where CSS Flexbox/Grid prevents misplacement, use
  `cdedit graphic new <id> --html` and implement `window.cdSeek(t, duration, props)` in `scene.html`.
  See `editor/lib/scene/runtime.mjs`. Make every frame a pure function of `t`, with exits on `api.out(t)` so the
  scene works at any length.
- **HTML scenes can use GSAP** (it's preloaded as `gsap`): build ONE paused timeline, put every tween on it at a
  position, and register it: `window.__timelines = { main: tl }`. Read props from `window.__cdProps` and the length
  from `window.__cdMeta.duration`; place exits relative to it. The GSAP blocks (`kinetic-title`, `marker`,
  `word-roll`, `mask-reveal`) are the reference. A HyperFrames registry block or component can be adapted the
  same way: copy its HTML into `scene.html`, swap its fonts and colours for the brand's (`var(--cream)`,
  `var(--orange)`, `"Rubik"`), and anchor its exit to the duration. Its CDN `<script src>` for GSAP is served
  from the local copy.
- The render enforces determinism: the clock is virtual, `Math.random` is seeded, rAF and timers never fire, and
  it fails on any network request (`NETWORK`), on GSAP tweens outside the registered timeline (`LOOSE_TWEEN`), and
  on a scene whose frame differs when seeked to directly (`NOT_PURE`). Fix the scene; don't `--force` past these.
  Motion that reads as made, not generated: **visible eased motion must start right at `t = 0` (never hold a still
  or barely-drifting frame for 0.5–1 s before the entrance begins, and never open a full-frame graphic on an empty
  background-only frame 0 — have the primary element already entering at `t = 0`; `cdedit graphic render` blocks
  `FROZEN_OPENING` as a hard QA error)**. Arrivals on long ease-outs (`expo.out`, `power3.out`, `outBack` — never
  linear), exits 40-50% shorter and accelerating, words 60-120 ms apart, a landed title held dead still (no floating
  or breathing).
- **Match the literal spoken concept — never shoehorn a generic template.** Read the full spoken passage around the
  placement (`cdedit script --from ... --to ...`). If the speaker describes a specific interaction (e.g. typing a prompt
  that kicks off an automated workflow), write a bespoke scene illustrating that exact concept instead of forcing a
  vague template like `before-after`.
- **Time sub-beats to the words.** `cdedit script --words --from 1:20 --to 1:30` gives word times on the output
  clock. Pass item times relative to the graphic's start as `beats` (list and system templates).
- **Name every timed beat** in props `…At` (seconds from the start) or `beats`, also in your own scenes: the app
  won't let the graphic be shortened past its last beat + 1.8 s, so the payoff is never cut off. Hold the
  final state at least 1.5 s before the exit.
- To move or lengthen anything already placed, run `cdedit place <id> --at … [--dur …]` again: it keeps every
  other field. Never edit `edit.json` with a script, since that skips the checks.
- Placing: start the graphic on the word it illustrates, or 0.2-0.4 s before it. Lengths: titles 2.5-4 s, lower
  thirds 3-5 s, full graphics as long as the passage they explain (4-8 s).
- **Look at every graphic and honor QA warnings.** `cdedit graphic render` runs a deterministic pixel & motion QA gate
  (blocking blank scenes, frozen animations, broken fonts/images, and blurry upscaled rasters; warning on edge
  clipping, face/PiP overlap, and border slivers) and generates a beat-aware `graphics/<id>/sheet.jpg` (composited
  over the actual A-roll frame for `"over"` graphics). Open `sheet.jpg` and check it against `05-qa-checklist.md`:
  one text element at most and ≤ 6 words, one orange focal point, ≥ 40% empty background, no eyebrows or subtitles.
  Fix and re-render anything that fails or warns.
- **Would it read as a glitch?** Watch for frames that look broken out of context: the hero element dimmed or
  greyed out (it reads as disabled), a lone short bar that looks like a stuck progress bar, a comparison where
  only one side is drawn, things half-faded for long. Every graphic must make its point with the sound off; if
  the idea needs two labels, it isn't a one-text-element graphic: pick a different picture.
- Graphics are in the video's language (same as the speech).

### Captions (only when asked)

Burned-in captions are off by default, as the house style wants. Turn them on when the brief says `Captions: yes`
or the person asks (short-form cuts, a video meant to play muted):

```sh
cdedit captions on --style pop    # a few words, the one being said in the accent color. Also: boxed (a box on the
                                  # word), punch (one big word), build (words arrive as said), karaoke (a line on
                                  # a pill), clean (a plain subtitle)
cdedit captions on --position middle --size 1.2 --words 2 --upper    # "auto" puts an option back
cdedit captions list                        # every caption with its id
cdedit captions fix "open bot"="OpenBot"    # a word heard wrong: right wherever it's said, now and after a recut
cdedit captions set 1:23.4 --text "…"       # one caption, by id or by a moment it's on screen
cdedit captions add 2:10 --text "(laughs)" --dur 1.5
cdedit captions split 1:23.4 | merge 1:23.4 | hide 1:23.4 | reset 1:23.4
cdedit captions srt                         # a subtitle file in Exports/
cdedit captions off                         # keeps the changes for when they're on again
```

They come from the transcript through the cut, so they follow every edit; nothing to place or re-render. They
stay off while a graphic, title or lower third is up. Changed captions stay on their words when the cut changes.

**Proofread them whenever they're on**: read `cdedit captions list` once, after the cut is final, for names, products,
numbers and terms, and check the spelling against the script, the brief and the files in the project. Use `fix` for a
misheard word (not the transcript, and not `set` on each one); `set` for a one-off. Several changes: `cdedit batch`
takes `{"op":"captions","action":"fix","words":{"heard":"Right"}}` and the same actions as above. Leave the captions the
person changed by hand alone. Then look at two or three with `cdedit frame --t S`.

### Vertical shorts

A project in a `Shorts/` folder is a **short**: a 1080x1920 cut of a wide video that uses that video's recordings.
When you edit one, the frame is vertical and shows about a third of the recording's width:

- No graphics, titles or speaker circle: they are drawn for 1920x1080 and `cdedit check` refuses them. Say so in the
  summary if they're asked for. Captions carry the words: keep them on, and proofread them.
- B-roll and images are cropped to their middle. Only place one whose subject is there; look with `cdedit frame --t S`.
- `cdedit shorts frame --x 0.4` moves the frame across the recording (0 left, 1 right; `--clip ID` for one clip, `auto`
  follows the face again). Zooms go straight in from there.
- Cut with `cdedit clip`. Never `init` or `cut apply` here, and never write to the video two folders up.

In a normal video, when asked for shorts:

```sh
cdedit shorts propose --file moments.json   # [{ "from", "to", "title", "reason" }] for the person to pick from
cdedit shorts add --from 0:42 --to 1:18 --title "…"   # makes one; only when they ask you to make it
cdedit shorts list
```

Times are on the finished video's clock (`cdedit script`). Asked to find moments, only propose.

## 6. broll

```sh
cdedit broll scan                         # indexes new clips; lists any not yet described
cdedit broll search "typing laptop night"
cdedit place b1 --file "<path from search>" --kind broll --say "writing scripts took so long" --dur 3.5 --trim 2 --speed auto --motion push
```

- The index is shared by every video on this Mac. If `scan` lists undescribed clips, describe them now:
  open each contact sheet (6 frames, left to right, top to bottom, across the clip) and run
  `cdedit broll describe <id> --text "<subject, action, setting, light, camera move>" --tags a,b,c --good 1-8`
  (the usable seconds: no shake, no focus hunting). Do it once and keep it accurate. Later videos depend on it.
- Prefer clips not used before (search shows the use count) and stay inside their `good` range. 2-5 s per insert.
  Clips longer than 5 s get `--motion push`.
- **Native slow-motion (`--speed`):** B-roll is often recorded at 60 fps for a 30 fps timeline. Default to
  `--speed auto`, which matches high-fps footage to the timeline fps (60→30 = `0.5`, 120→30 = `0.25`),
  directly on `cdedit place` — **never pre-render slow-mo copies with ffmpeg**. Native `speed` plays every captured
  60 fps frame 1:1 in both preview and 4K export, and `dur` stays in output seconds (consuming `dur × speed` seconds of source).
- Landscape clips only. HDR clips are tone-mapped automatically.
- **Never leave 1–2 frame A-roll flashes.** Back-to-back full-frame visuals (B-roll, full graphics, screen recordings)
  must meet with zero gap, or overlap across any exit/entrance fade so one visual animates directly into the next
  instead of revealing A-roll. `cdedit` enforces this as a hard error on every edit.

## 7. screens

Always use the **Rehearse → Perform → Frame** pattern so recordings have zero LLM thinking pauses, fluid cursor motion, and automatic PII redaction:

```sh
# 1. Rehearse off-camera (discover exact selectors or native AX coordinates before recording)
cdedit screen windows                                                                 # list macOS windows & displays
cdedit screen inspect --url "https://example.com"                                     # web interactive elements & selectors
cdedit screen inspect --app "T3 Code"                                                 # native AXUIElement tree & normalized (x,y)

# 2. Perform in ONE uninterrupted take (web: 30 fps by default, like the timeline; auto-blur & pause compression ON)
cdedit screen record s1 --actions '[{"do":"goto","url":"https://example.com"},{"do":"dismiss"},{"do":"scroll","to":"text=Pricing","s":1.4},{"do":"click","to":"text=Start","s":0.6}]' --blur-text "secret@me.com"
cdedit screen native s2 --app "T3 Code" --actions '[{"do":"click","target":"New Thread","s":0.4},{"do":"type","text":"Fix timeline sync","enter":true},{"do":"wait","s":0.8}]' --blur-text "100.125"

# 3. Frame in 10-bit 4:4:4 (applies Apple Vision OCR blur masks, spring cursor, and click auto-zooms)
cdedit screen frame s1 --preview    # fast, while iterating; drop --preview for the final framing
cdedit place s1 --say "here's their pricing page" --dur 5 --style pip --pip-pos bottom-right
```

- **Web actions (`screen record`)**: `goto`, `dismiss` (cookie banners), `blur` (`{selector, text}`), `wait` (`"live": true` for animations), `scroll`, `move`, `hover`, `click`, `type` (auto-moves to field), `key`, `zoom` / `unzoom`. Auto-blur injects live DOM CSS redaction (`MutationObserver`) over passwords, API keys/JWTs, emails, private/Tailscale IPs, card numbers, plus `--blur-text` / `--blur-selector` (`--no-auto-blur` to disable).
- **Native actions (`screen native --actions`)**: executes smooth 120 Hz curved Bézier `CGEvent` mouse glides, clicks, natural-cadence Unicode typing, hotkeys (`cmd`/`shift`/`alt`/`ctrl`), and 60 Hz pixel scrolling in real time while Apple ScreenCaptureKit records 60 fps Retina HEVC 10-bit + 120 Hz cursor telemetry. Targets can use `{"target": "Button Label"}` (live AX lookup) or normalized `{"x": 0.42, "y": 0.18}`.
- **Automatic pause compression & OCR auto-blur**: `screen native` automatically compresses dead stalls (`> 0.55s` with still screen & still cursor) at 5× while remapping `cursor.json` timestamps (`--no-trim-pauses` to disable), and runs Apple Vision OCR (`cdedit screen blur`) to detect and blur sensitive text on frame (`--blur-text` for extra terms, `--blur-boxes` for manual normalized rects).
- Check a frame (`ffmpeg -ss 2 -i screens/s1/framed.mp4 -frames:v 1 /tmp/s.png`) before placing. If a web page shows a login wall, captcha or broken layout, don't use it.

## 8. look: color and sound

- Look and sound are locked to the versioned **house style** (`warm-cinema` at `0.5`, `dji-mic-2` voice preset, `-14 LUFS / -1 dBTP`, zero per-source color corrections) so every video looks and sounds consistent.
- **Do not change** `grade.*`, `audio.*`, or `sources.*.correct.*` on your own — even for `raw`-style briefs. `cdedit frame --t <s>` renders the real output frame so you can verify framing and graphics.
- Only change a house-style setting when the brief **explicitly** asks for a different look, exposure/white-balance fix, or mic/loudness preset. `cdedit set` refuses style changes unless you pass `--override --reason "<why>"` (which records the deviation in `edit.json` and surfaces it in the app and `cdedit check`).
- Check compliance at any time with `cdedit style` (or revert with `cdedit style reset`).

### Music and sound effects

Follow the brief's `Music:` and `Sound effects:` lines. When it doesn't have them: effects on and music off for
standard, both on for full, both off for raw. Do this after the cut and the graphics are final. The voice carries
the video: **if someone would notice the sound itself, it's too much.**

**Effects** belong to motion the viewer sees: a card that lands, a number that stops, a full-screen change.
```bash
cdedit sound auto                 # every graphic, from the beats its template declares; or: sound auto g1 g4
cdedit sound show                 # what's there
cdedit sound list "whoosh" --kind sfx
cdedit sound add pop-soft --on g3 --offset 0.8      # attached: moves with the graphic, and goes with it
cdedit sound set s4 --gain -18 ; cdedit sound remove s5
```
Start with `auto`, then take out what isn't needed. A custom graphic has no declared beats: add one or two by hand,
on the frame where something lands (look at its `sheet.jpg`), or declare `cues` in its meta like the templates do.
- About one effect per graphic, two or three on a long one with steps. Never on a zoom, a plain cut, or on every
  bullet and word. Vary them: not the same whoosh five times in a row.
- Attach them (`--on`), so a recut can't leave a pop behind. `--gain` is dB against the voice: -12 to -20.

**Music** sets a mood under talking; it isn't the show.
```bash
cdedit sound list --kind music               # mood, bpm, length
cdedit sound add calm-drift --at out@0       # loops, fades, runs to the end, and dips while someone speaks
cdedit sound preview --at 40 --dur 30        # how far under the voice it is: numbers and a picture (open it)
```
- One bed for a whole video, two at most, changing at a chapter. Pick it for the subject: calm or warm for a story,
  a light pulse for a walkthrough, tense only when the story is. Leave a serious or emotional passage without any.
- While someone speaks it sits 18-24 dB under the voice (the defaults do that). Keep ducking on. `preview` warns
  when it's too loud.

**Something the library doesn't have:** compose it. `cdedit sound new <name> [--kind music]` writes a recipe (a small
`.mjs` over a synth: `cdedit sound api`), `cdedit sound make Edit/sounds/<name>.mjs` renders it and draws a picture
of it to check; `--save` keeps it for other videos. Only when the brief wants a particular sound.
**A file:** `cdedit sound import <file> --source <url> --license "<terms>"`. Never download music or use a song
whose license you don't know; files the person put in the project are fine.

Leave sounds marked `user` alone. In `batch`: `{"op":"sound","action":"add","sound":"pop-soft","on":"g1","offset":0.4}`.

## 9. review

```sh
cdedit review --strips  # checks + continuity + acoustic join audit + 6-frame transition strips per overlay
cdedit check            # must pass: no errors
cdedit timeline         # everything placed, in order
```

Open the report printed by `cdedit review` and every transition strip (`*-transitions.jpg`) and flagged join waveform
(`join-*.png`) it produces. Fix anything that looks or sounds wrong: clipped words at a cut edge, a push zoom
ending mid-clip, text over a face or PiP circle, a graphic ending right before a cut, a B-roll that contradicts
the words, or a graphic covering the hook that the opening line doesn't refer to. For a real playback check of a tricky part:
`cdedit render --draft --from 60 --to 75`.

## 10. finish

```sh
cdedit finish --summary "Cut 4:00 of false starts and pauses (35%). 3 graphics (70 views, the editor, launch plan), 4 B-roll inserts, 2 zooms, lower third for your name. Check: the Notion screen recording at 3:12."
```

This makes the previews and hands the timeline to the app. The summary is shown to the person: what you cut,
what you added, and anything they should double-check. Keep it to 2-4 sentences.

## Revisions

When the brief starts with **Revision**, the edit already exists. `Edit/brief.md` already holds the timeline
overview and the context of each pin and the playhead: work from it directly, and run `cdedit timeline` or
`cdedit at` only for something it doesn't show. Change only what's asked (`remove`, `place` again with the same id and `--move` to move or replace, `graphic render` after
editing a scene; `cdedit batch` for several changes). Keep everything else as it is, then `cdedit finish` again.

If the message only needs an answer (a question, a timestamp, some text) and the timeline doesn't change, finish
right away with `cdedit finish --no-changes --summary "<the answer>"`: no checks, renders or previews.

**Never redo the cuts in a revision.** The person cuts by hand in the editor too (snaps, false starts you
missed), and `cdedit cut apply` refuses once they have. To cut something they ask for, use
`cdedit clip remove --from 2:10 --to 2:14` (output times), `cdedit clip split --at …` or `cdedit clip trim <id>`.

**Keep what they made or changed by hand.** In the editor they add their own titles, text and images from a
library (overlays with `user: true`, scene folders `graphics/u…`) and change any graphic on the picture: its
words and style (`props` on the overlay, over scene.json's), where it is and how big (`transform`), its
entrance and exit (`anim`). Leave those overlays and fields alone unless a note asks about that element; don't
remove, re-place or re-render them over their changes. `cdedit graphic render <id>` and `graphic still` already
draw a placed overlay with its `props`, `transform` and `anim`, and `cdedit render` refuses while any graphic's
render is out of date with them (it says which: render those first). `user` elements may overlap others on the
"over" layer; yours still may not.

Revisions often come as **notes pinned to moments**: `At 2:16 (A1@243.1, around "…the words said there…"): add
B-roll here`. The output time is on the cut as it was when they wrote it; the source moment (`A1@243.1`) is exact
even after you change cuts (`--at A1@243.1`). Each note is about that moment and what's on screen there (an
overlay that covers it, the cut, a zoom): read its context in the brief, and look at the picture
(`cdedit frame --t 2:16`) when the change depends on it.
Run `cdedit assets` again too: they may have added files to the folder for it. In the finish summary, say what
you did for each note.

A message can come with **Attached media**: files they pasted or dropped into the chat, already in the project's
`Media/` folder. Open every one before acting. Use them for what the message asks: place them, or treat a
screenshot as a reference when that's how they talk about it. If one can't be used, say so in the summary.
