---
name: content-desk-edit
description: Edit a Content Desk video project end to end with the cdedit toolkit - cut pauses and bad takes from the A-roll, add zooms, brand graphics, titles, B-roll and screen recordings, set the grade and sound - and hand a timeline (Edit/edit.json) back to the app for small adjustments and export. Use when Content Desk starts an edit job, or when asked to edit or revise a video in a Content Desk project folder.
---

# Editing a Content Desk video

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
| **standard** (default) | pace `tight` | a push or punch every 30-60 s, punch-ins on jump cuts | one every 45-90 s where a picture beats words | where it fits, 2-5 s each | when a website or product is shown or named |
| **full** ("heavily edited", "lots of visuals") | pace `tight` | every 15-30 s | every 20-40 s | generous | yes |

"No B-roll" / "no animations" / "no zooms" in the brief turn that column off completely. "No screen recordings" means
none that you record; the person's own recordings in the folder are still used unless the brief says otherwise.

## 2. transcribe

```sh
cdedit analyze          # transcripts (the Record step's, or Whisper) -> Edit/cuts.md
```

## 3. cut: pauses and bad takes

Read **all** of `Edit/cuts.md`. Pauses are handled for you by the pace. Your job is the bad takes. Write
`Edit/cut-plan.json`:

```json
{
  "pace": "tight",
  "drop": [1, 2, "4-7", 13],
  "keep":   { "50": "well the whole editor I had to rewrite basically" },
  "remove": { "51": ["but yeah I"] },
  "punchIns": true,
  "keepSnaps": []
}
```

- `drop`: phrase numbers to cut whole.
- `keep`: keep only those words of a phrase (copy them exactly).
- `remove`: cut those words out of a phrase.
- `punchIns`: alternate a 1.1x punch-in on jump cuts, which hides them. Use it for standard and full, not for raw.
- `keepSnaps`: snaps you leave in the cut on purpose (rare: see below).

Rules (bad takes left in are the worst mistake; good takes left out the second worst):
- **Keep the last complete take.** The speaker redoes a line until they're happy with it, so when a line was said
  more than once, keep the **last** whole version, even if an earlier one is complete too. Only a last take that
  is broken (trails off, a ✂ after it) loses to an earlier one. A phrase flagged `↺ restarted in #n` is the false
  start: drop it and keep #n.
- **A `✂ snap` means the attempt that ended there failed.** Drop the phrase before it, and go back to where that
  attempt began (after the previous snap, restart or long pause): everything said again after the snap goes.
  The speaker often snaps and talks again right away; a snap always ends a phrase, so the next phrase is the retake.
  `✂? click` is a quick snap when the words before it come again after it, and a mouse click (keep) when the
  sentence just flows on.
- **The same point twice is a retake too.** When a whole passage is redone, it's rephrased, so the openings don't
  match and nothing is flagged. Snaps and long pauses (5 s+) before a passage are the sign. Keep only the last
  version of a point made twice within a couple of minutes.
- Drop meta talk and filler on its own: "okay", "wait", "let me try that again", "yeah", trailing "so…", and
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
It also names any ✂? click left in: fine in a demo, a snap if the words before it come again after it.
In `cdedit script`, look for a line or point that comes twice: keep the last.

A typical raw take loses 25-40%.

## 4. plan

Read the brand kit before designing anything: `README.md` and `01-principles.md` at least, plus
`02`-`05` the first time in a session. The path is in `cdedit brief`. Its rule beats everything:
**show it, don't write it.**

Then read `cdedit script` and write `Edit/plan.md`: one line per beat you'll treat, with the output time, the
words, and what goes there (zoom, graphic and its template, B-roll and the query, screen recording and the
URL, title, lower third), plus why. Guidelines:

- **The first ~8 s is the hook: keep the face.** No full-frame cover there, at most a punch-in.
- Full-frame overlays (graphics, B-roll, screens) cover at most ~30% of the runtime (standard). Come back to the face often.
- Spread treatments out. Two full-frame inserts need at least ~6 s of face between them.
- **Graphics** where a picture explains better than the face: numbers ("70 views", "three months", "€9"),
  systems and how things connect, lists of steps or tools, before/after, comparisons, chapter changes in videos
  over ~6 min. Not for things that are just said.
- **Titles and lower thirds** are text, so use them sparingly: a lower third for the speaker's name once (if they
  introduce themselves) or a product or tool the first time it's named; a title for a key line at most every few
  minutes. Never captions of what's being said.
- **Zooms**: `push` (slow, 2-4 s) into an important sentence or a punchline; `punch` (fast in, hold, fast out,
  1-2 s) on a single emphasized word. They aim at the speaker's face (found by `init`; `cdedit face` shows it),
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
- `--style pip`: the screen, with the speaker in a circle in the corner. The default for walking through
  something ("this is my landing page", "you've got this editor"): people see both the thing and the person.
- `--style full`: only the screen. For short moments where the detail matters (reading text, a small UI element),
  a few seconds at a time.

Show it for as long as they talk about what's on it (it can be a minute or more), but break it up: back to the
face for a strong statement or a joke, then on with the screen (separate ids: `s1`, `s2`…). Zooms under it are
hidden. Synced pip stretches don't count toward the ~30% full-frame limit. If the recording runs while they talk
about something else, leave that part out.

```sh
cdedit place s1 --file "Screen Recording 2024-12-12 at 21.31.38.mov" --sync --style pip --at out@0:52 --dur 24
```

## 5. graphics

```sh
cdedit graphic templates                                   # title, lower-third, callout, number, system, list, chapter, screen, before-after
cdedit graphic new g1 --template number --props '{"value":70,"unit":"views"}' --dur 4
cdedit graphic still g1 --t 3                              # PNG, open it and look
cdedit graphic render g1                                   # final + preview + sheet.jpg
cdedit place g1 --say "it got like 70 views"               # anchor to the words (or --at out@83.5 / --at A1@175.2)
```

- Start from a template and set `props`. Edit `graphics/<id>/scene.mjs` when the idea needs its own picture:
  it's a canvas `render(ctx, t, api, props)` with the brand primitives (`api.background`, `api.text` with
  `*accent*`, `api.card`, `api.node`, `api.icon`, `api.link`, `api.pulse`, `api.number`, `api.bar`, `api.check`,
  `api.screen`, eases `api.anim/api.rise/api.out`). See `editor/lib/scene/runtime.mjs`. Make every frame a pure
  function of `t`, with exits on `api.out(t)` so the scene works at any length.
- **Time sub-beats to the words.** `cdedit script --words --from 1:20 --to 1:30` gives word times on the output
  clock. Pass item times relative to the graphic's start as `beats` (list and system templates).
- **Name every timed beat** in props `…At` (seconds from the start) or `beats`, also in your own scenes: the app
  won't let the graphic be shortened past its last beat + 1.8 s, so the payoff is never cut off. Hold the
  final state at least 1.5 s before the exit.
- To move or lengthen anything already placed, run `cdedit place <id> --at … [--dur …]` again: it keeps every
  other field. Never edit `edit.json` with a script, since that skips the checks.
- Placing: start the graphic on the word it illustrates, or 0.2-0.4 s before it. Lengths: titles 2.5-4 s, lower
  thirds 3-5 s, full graphics as long as the passage they explain (4-8 s).
- **Look at every graphic.** Open `graphics/<id>/sheet.jpg` and check it against the kit's `05-qa-checklist.md`:
  one text element at most and ≤ 6 words, one orange focal point, ≥ 40% empty background, no eyebrows or
  subtitles. Fix and re-render anything that fails.
- **Would it read as a glitch?** Watch for frames that look broken out of context: the hero element dimmed or
  greyed out (it reads as disabled), a lone short bar that looks like a stuck progress bar, a comparison where
  only one side is drawn, things half-faded for long. Every graphic must make its point with the sound off; if
  the idea needs two labels, it isn't a one-text-element graphic: pick a different picture.
- Graphics are in the video's language (same as the speech).

## 6. broll

```sh
cdedit broll scan                         # indexes new clips; lists any not yet described
cdedit broll search "typing laptop night"
cdedit place b1 --file "<path from search>" --kind broll --say "writing scripts took so long" --dur 3.5 --trim 2 --motion push
```

- The index is shared by every video on this Mac. If `scan` lists undescribed clips, describe them now:
  open each contact sheet (6 frames, left to right, top to bottom, across the clip) and run
  `cdedit broll describe <id> --text "<subject, action, setting, light, camera move>" --tags a,b,c --good 1-8`
  (the usable seconds: no shake, no focus hunting). Do it once and keep it accurate. Later videos depend on it.
- Prefer clips not used before (search shows the use count) and stay inside their `good` range. 2-5 s per insert.
  Clips longer than 5 s get `--motion push`.
- Landscape clips only. HDR clips are tone-mapped automatically.

## 7. screens

```sh
cdedit screen record s1 --actions '[{"do":"goto","url":"https://example.com"},{"do":"dismiss"},{"do":"scroll","to":"text=Pricing","s":2},{"do":"move","to":"text=Start","s":0.8},{"do":"wait","s":1}]'
cdedit screen frame s1                    # puts it in the brand's screen block (recommended)
cdedit place s1 --say "here's their pricing page" --dur 5
```

Actions: `goto`, `dismiss` (cookie banners), `wait`, `scroll` (to px / selector / `text=`), `move`, `hover`,
`click`, `type`, `zoom` / `unzoom`. Capture is frame by frame, so take your time. Check a frame of the result
(`ffmpeg -ss 2 -i screens/s1/framed.mp4 -frames:v 1 /tmp/s.png`, then open it). If the page shows a login wall,
a captcha or a broken layout, don't use it. Native apps (`cdedit screen native`) only when the brief asks for it.

## 8. look: color and sound

- The grade defaults to the house `warm-cinema` look. `cdedit frame --t <s>` renders the real output frame.
  Look at 2-3 of them (a wide moment, a close one). Skin must look natural.
- If the take is dark or the white balance is off, correct the source in small steps:
  `cdedit set sources.A1.correct.exposure=0.25 sources.A1.correct.temp=-0.1` (exposure in stops, temp -1 cool … +1 warm).
- `grade.strength` 0-1 sets how strong the look is (`0.5` for subtle, raw-style videos). Use
  `grade.look=clean` for neutral, `none` to switch it off.
- Sound: `audio.preset` is `dji-mic-2` (the default: EQ for the DJI Mic 2, de-ess, gentle compression),
  `neutral` or `none`. Loudness is set to -14 LUFS / -1 dBTP (YouTube) at export. Change it only if the brief asks.

## 9. review

```sh
cdedit check            # must pass: no errors
cdedit timeline         # everything placed, in order
cdedit frame --t <s>    # look at the middle of every overlay and zoom
```

Fix anything that looks wrong: text over a face, a B-roll that contradicts the words, a graphic covering
the hook. For a real playback check of a tricky part: `cdedit render --draft --from 60 --to 75`.

## 10. finish

```sh
cdedit finish --summary "Cut 4:00 of false starts and pauses (35%). 3 graphics (70 views, the editor, launch plan), 4 B-roll inserts, 2 zooms, lower third for your name. Check: the Notion screen recording at 3:12."
```

This makes the previews and hands the timeline to the app. The summary is shown to the person: what you cut,
what you added, and anything they should double-check. Keep it to 2-4 sentences.

## Revisions

When the brief starts with **Revision**, the edit already exists. Change only what's asked (`cdedit timeline`
shows what's there; `remove`, `place` again with the same id and `--move` to move or replace, `graphic render` after
editing a scene). Keep everything else as it is, then `cdedit finish` again.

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
overlay that covers it, the cut, a zoom): look at it (`cdedit frame --t 2:16`, `cdedit timeline`) before acting.
Run `cdedit assets` again too: they may have added files to the folder for it. In the finish summary, say what
you did for each note.
