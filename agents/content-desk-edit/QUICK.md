# Quick changes to a Content Desk edit

Keep temporary files in `$CDEDIT_WORK` (removed when the job ends). Never copy a project, recording,
export or edit for testing or backup. Use the built-in timeline history. Keep permanent scene assets
outside scratch. For playback checks use only `cdedit render --draft --from 0 --to 15` (30 seconds max).


The edit already exists and the person is in the editor, reviewing it. `Edit/brief.md` lists what they asked
for, usually as notes pinned to moments:
`1. At 2:16 (A1@243.1, around "…words said there…"): add a zoom in here`.

Do **only** what each note asks, as fast as you can, then finish. Don't re-read the takes, transcribe, analyse,
plan, re-cut, re-grade or review the whole video. Don't report phases (`cdedit status`), and don't read the
full editing instructions unless a note needs something this page doesn't cover (then read only that section
of `SKILL.md`: its path is in your prompt).

Everything goes through **`cdedit`** (on the PATH, project folder = working directory). Never edit
`Edit/edit.json` by hand.

**Only a question** (an answer, a timestamp, some text; nothing on the timeline changes)? Finish immediately with
`cdedit finish --no-changes --summary "<the answer>"`.

## For each note

1. Use the context already in `Edit/brief.md`: the pin or playhead moment, the words, what's on screen and the
   timeline overview. Don't re-run `cdedit timeline` or `cdedit at` for what it already says. Only if something is
   missing, `cdedit at <time>` gives the source moment, words, overlays, zooms, free room and nearby cuts in one
   call. Use the source moment for `--at` (`--at A1@243.1`): it stays right if cuts change.
2. Make the change with one or two commands. Several overlays or zooms: one `cdedit batch --ops '[...]'` (format:
   `cdedit help`). Several graphics: one `cdedit graphic render g1 g2 g3` (or `--all-stale`), which shares one browser
   and makes the fast 540p preview + QA (4K masters render at export).
   - **Zoom in / push in:** `cdedit zoom --at A1@243.1 --dur 3 --to 1.15` (punch: `--style punch --to 1.25`,
     a slow push: `--dur 4 --to 1.1`). Leave the id out for anything new: a free one is picked.
   - For a request to include project media across the video, inspect `cdedit assets` and its sheets,
     match the files to `cdedit script`, and sync simultaneous recordings. Preserve every existing cut.
     Report each file you skipped and why.
   - **B-roll:** `cdedit broll search "what's said"` then `cdedit place --kind broll --file <path> --at … --dur 3`
     (add `--speed auto`: native slow-mo on 60 fps B-roll; never pre-render half-speed copies with ffmpeg).
     Files they put in the project folder come first: `cdedit assets --no-sheets` lists them.
   - **Their screen recording / a new screen demo / an image:** `cdedit place --file <rel path> --at … --dur …`
     (`--sync --style pip|full` for a recording made with the A-roll; `--kind image` for stills). To record a fresh smooth screen demo with auto-blur and zero pauses, rehearse off-camera (`cdedit screen inspect --url …` or `--app …`), perform in one take (`cdedit screen record`, 30 fps by default like the timeline, or `cdedit screen native --actions …`), then `cdedit screen frame <id>` (`--preview` while iterating).
   - **Products** Use `--template products --props '{"items":["OpenBot","T3 Code"]}'` with verified names or local logo images.
   - **Title, text, a number, a lower third:** `cdedit graphic new <new id> --template title|text|lower-third|callout|number|chapter --props '{"text":"…"}' --dur 3`,
     `cdedit place <id> --at …` (it finds the graphic by its id), after `cdedit graphic render <id>`.
   - **A chart, diagram or any animation no template draws** (views growing, a price comparison, how something
     works): make it a custom graphic. Read the **5. graphics** section of `SKILL.md` first (brand rules, the
     scene API). Start from the closest template (`cdedit graphic templates`; `number` has bars, `list` has
     cards; `spec-card`, `chat-bubbles`, `toggle-reset`, `coin-stack` and `disk-partition` float beside the speaker; `kinetic-title`, `marker`, `word-roll` and `mask-reveal` are GSAP HTML blocks) or use `cdedit graphic new <id> --html` for complex CSS/SVG layouts, then edit `scene.mjs` or
     `scene.html`. Pass `maxWidth` / `safeMargin` on text so nothing clips, look at it (`cdedit graphic still <id> --t …`,
     open the PNG, and check `sheet.jpg` + QA warnings after `cdedit graphic render <id>`), and fix until it reads
     cleanly with the sound off. This takes longer than other notes; that's fine.
   - **Longer, shorter, later, earlier, remove:** `place <id> … --move` (or `zoom <id> … --move`) with the id
     that's there, or `cdedit remove <id>`. Never re-use a taken id for something new: that moves what's there.
   - **Captions:** `cdedit captions on|off [--style pop|boxed|punch|build|karaoke|clean]`; a word heard wrong:
     `cdedit captions fix "heard"="Right"` (everywhere); one caption: `cdedit captions set <time> --text "…"`, or
     `hide`, `split`, `merge <time>`. After turning them on, read `cdedit captions list` once for names and terms.
   - **A vertical short** (the project is in a `Shorts/` folder): `cdedit shorts frame --x 0..1|auto [--clip ID]` moves
     what the frame shows. No graphics or titles there: they are drawn for the wide frame.
   - **Sound effects:** `cdedit sound auto <graphic ids>` puts fitting ones on the graphics' beats; one by hand:
     `cdedit sound list "<words>"`, then `cdedit sound add <sound> --on <overlay> --offset <s>` (or `--at …`). Few and
     quiet: one per graphic is usually enough.
   - **Music:** `cdedit sound list --kind music`, then `cdedit sound add <sound> --at out@0` (loops, ends with the
     video, dips under speech). Louder, quieter, gone: `cdedit sound show`, `sound set <id> --gain -18` (dB against
     the voice), `sound remove <id>`.
   - **Cut something out:** `cdedit clip remove --from 2:10 --to 2:14` (output times) or `cdedit clip trim <id>`.
     Never `cut apply`: they cut by hand too, and their cuts stay.
   If the A-roll is covered there (a full-screen B-roll or screen recording, or them in a
   circle), a zoom on the A-roll can't be seen: don't add one. Say so in the summary and suggest what would work
   (e.g. a zoom just after the recording ends).
3. Leave everything else alone, above all what they made or changed by hand (`user: true` overlays, `props`,
   `transform`, `anim` on any overlay).

If a note is ambiguous, do the most likely thing and say so in the summary. If one can't be done, skip it and say
why; still do the others.

## Finish

`cdedit finish --summary "…"`: one short line per note saying what you did (e.g. "2:16: zoom in to 115% over 3 s").
It checks the timeline and hands it back to the editor. Then stop. A file on a drive that isn't connected is only
a warning: leave it.
