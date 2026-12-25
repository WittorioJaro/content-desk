// A brand as drawing values: what scenes, captions and the Brand page read colors and fonts from. Pure functions
// only (shared by the toolkit and the window). A brand kit's tokens.json becomes a theme with `themeOf`; anything a
// kit leaves out keeps the default, so the default theme is exactly the look the app always had.
//
//   { colors: { ink, ink900, ink850, ink800, cream, orange, orangeHi, orangeLo, ok, online, err },
//     fonts:  { display, body, mono } }
//
// The color keys are roles named after the first brand: `ink*` the backgrounds (darkest first), `cream` the main
// text, `orange*` the accent. A light brand simply has a light `ink` and a dark `cream`.

export const DEFAULT_THEME = Object.freeze({
  colors: Object.freeze({
    ink: '#0b0a09', ink900: '#0f0f0f', ink850: '#121110', ink800: '#171717',
    cream: '#efe9e1', orange: '#ff7a3c', orangeHi: '#ff9a5c', orangeLo: '#ea580c', ok: '#6fcf97', online: '#4ade80', err: '#ff6b5e',
  }),
  fonts: Object.freeze({ display: 'Rubik', body: 'Rubik', mono: 'Fira Mono' }),
});

/** Where each role lives in a kit's tokens.json (`color.<name>.value`). */
const TOKEN = {
  ink: 'ink-950', ink900: 'ink-900', ink850: 'ink-850', ink800: 'ink-800', cream: 'cream-100',
  orange: 'orange-500', orangeHi: 'orange-400', orangeLo: 'orange-600', ok: 'ok', online: 'online-dot', err: 'err',
};
const HEX = /^#[0-9a-f]{6}$/i;

const family = (v) => (typeof v === 'string' ? v.split(',')[0].replace(/["']/g, '').trim() : '');

/** The theme of a brand kit's tokens (or of nothing: the default). */
export function themeOf(tokens) {
  const colors = { ...DEFAULT_THEME.colors }, fonts = { ...DEFAULT_THEME.fonts };
  for (const [role, name] of Object.entries(TOKEN)) {
    const v = tokens?.color?.[name]?.value;
    if (typeof v === 'string' && HEX.test(v)) colors[role] = v.toLowerCase();
  }
  for (const k of Object.keys(fonts)) fonts[k] = family(tokens?.type?.families?.[k]) || fonts[k];
  return { colors, fonts };
}

/** `#rrggbb` with an alpha, as rgba(). */
export function alpha(hex, a) {
  const n = parseInt(String(hex).slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}
