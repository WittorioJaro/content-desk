// The short docs a kit carries for the agent that edits videos with it. These are a plain, true start written from
// the tokens; the agent that designs a brand rewrites them in the brand's own terms.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeText } from '../util.mjs';
import { themeOf, styleOf } from '../../../app/ui/shared/theme.mjs';
import { GENERATORS } from '../../../app/ui/shared/backgrounds.mjs';

const FEEL = { smooth: 'arrive fast, settle softly', snappy: 'arrive almost at once and stop dead', calm: 'ease in without hurry', bouncy: 'overshoot a little and settle', stepped: 'move in a few hard steps, like cut-outs' };
const SURFACE = { glass: 'translucent cards with a hairline', flat: 'flat tiles one shade off the background, no shadow', outline: 'background-colored boxes with a 3 px line', hard: 'solid boxes with a hard offset shadow' };

export function writeDocs(root, { name, prompt = '' }) {
  const t = themeOf(readJSON(path.join(root, 'tokens.json'), null)), s = t.style || styleOf({}), C = t.colors, bg = s.background;
  const put = (file, text) => writeText(path.join(root, file), `${text.trim()}\n`);
  put('README.md', `# ${name}\n\n${prompt ? `> ${prompt}\n\n` : ''}Read 01 first, then what the scene needs. \`tokens.json\` has every value; scenes get them through \`api\` (canvas) or CSS variables (HTML), so never write a color or a font name into a scene.\n\n- Background ${C.ink}, text ${C.cream}, one accent ${C.orange}.\n- ${t.fonts.display} for anything big, ${t.fonts.body} for small text, ${t.fonts.mono} for data.\n- Things ${FEEL[s.motion.feel]}.`);
  put('01-principles.md', `# 01 Principles\n\n- Show it, don't write it: the voice carries the words, the frame adds a shape, a change or a number.\n- At most one text element per scene, about six words. No eyebrows, subtitles or bullet lists.\n- One accent at a time. When a new thing arrives, the last one dims.\n- The background is a place, not a subject. Keep it behind everything.`);
  put('02-design-tokens.md', `# 02 Design tokens\n\n| Role | Value | In a scene |\n| --- | --- | --- |\n| Background | ${C.ink} | \`api.C.ink\`, \`var(--ink)\` |\n| Raised | ${C.ink800} | \`api.card\`, \`var(--ink-800)\` |\n| Text | ${C.cream} | \`api.C.cream\`, \`var(--cream)\` |\n| Accent | ${C.orange} | \`api.C.orange\`, \`var(--orange)\` |\n\nThe names are roles from the first brand: \`orange\` means this brand's accent.\n\nType: ${t.fonts.display} (display${s.case === 'upper' ? ', set in capitals' : ''}), ${t.fonts.body} (body), ${t.fonts.mono} (data).\nSurfaces: ${SURFACE[s.surface]}; corners ${s.corner} px on a card.`);
  put('03-motion.md', `# 03 Motion\n\nThings ${FEEL[s.motion.feel]} (${s.motion.speed}x the usual speed). \`api.anim\`, \`api.rise\` and \`api.Ease\` already move this way: use them rather than your own curves. Hold a finished state at least 1.5 s. Every value is a pure function of t.`);
  put('04-visual-vocabulary.md', `# 04 Visual vocabulary\n\nBackground: ${GENERATORS[bg.type]?.about || 'the brand’s own scene, background/scene.mjs'} (\`api.background\`).\nBuilding blocks: numbers that count up, a list that lights one line at a time, nodes and links for systems, bars and curves for data.`);
  put('05-qa-checklist.md', `# 05 QA\n\n- [ ] One text element, six words or fewer, readable at a glance.\n- [ ] Only this brand's colors; the accent on one thing.\n- [ ] Text at least 4.5:1 against what's behind it, 28 px or larger.\n- [ ] Nothing cut off at the edges or by the last frame.\n- [ ] The held frame makes sense as a still.`);
}
