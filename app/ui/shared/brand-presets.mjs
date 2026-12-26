// Starting points on the Brand page: complete looks that need no agent, only their fonts. `prompt` is what one would
// have said to get there, so refining one continues from words.
import { DEFAULT_THEME } from './theme.mjs';

const TOKEN = { ink: 'ink-950', ink900: 'ink-900', ink850: 'ink-850', ink800: 'ink-800', cream: 'cream-100', orange: 'orange-500', orangeHi: 'orange-400', orangeLo: 'orange-600', ok: 'ok', online: 'online-dot', err: 'err' };
const USE = { ink: 'the background', ink900: 'background, one step up', ink850: 'media frames', ink800: 'raised surfaces', cream: 'text', orange: 'the accent: one thing at a time', orangeHi: 'accent, lighter', orangeLo: 'accent, deeper', ok: 'good', online: 'online', err: 'wrong' };

/** tokens.json from plain values. */
export function makeTokens({ colors, fonts, scene }) {
  const c = { ...DEFAULT_THEME.colors, ...colors };
  return {
    color: Object.fromEntries(Object.entries(TOKEN).map(([k, name]) => [name, { value: c[k], usage: USE[k] }])),
    type: { families: { ...DEFAULT_THEME.fonts, ...fonts } },
    scene,
  };
}
/** `cdedit brand set color.orange=…`: where a role lives in tokens.json. */
export const tokenName = (role) => TOKEN[role] || null;

export const PRESETS = [
  {
    id: 'signal', name: 'Signal', prompt: 'Brutalist: black and acid green, heavy grotesk, hard edges, snappy cuts',
    colors: { ink: '#0a0b0a', ink900: '#0f110e', ink850: '#141613', ink800: '#1c1f1a', cream: '#f3f5ec', orange: '#b8ff1f', orangeHi: '#d4ff78', orangeLo: '#86c40a', ok: '#7be08a', online: '#5df08c', err: '#ff5d4d' },
    fonts: { display: 'Archivo Black', body: 'Archivo', mono: 'Space Mono' },
    scene: { corner: 0, surface: 'outline', glow: 0, case: 'upper', tracking: -0.025, weight: 900, motion: { feel: 'snappy', speed: 1.35 }, background: { type: 'bars', seed: 4, loop: 12 } },
  },
  {
    id: 'press', name: 'Press', prompt: 'A printed magazine: warm paper, ink black, one vermilion, an expressive serif, unhurried',
    colors: { ink: '#f4eee2', ink900: '#efe8da', ink850: '#eae2d2', ink800: '#e3d9c6', cream: '#1c1916', orange: '#c4321c', orangeHi: '#dc4f37', orangeLo: '#96230f', ok: '#2f7a4d', online: '#2f8f57', err: '#b3261e' },
    fonts: { display: 'Fraunces', body: 'Instrument Sans', mono: 'IBM Plex Mono' },
    scene: { corner: 4, surface: 'flat', glow: 0, case: 'sentence', tracking: -0.025, weight: 600, motion: { feel: 'calm', speed: 0.9 }, background: { type: 'paper', seed: 12, loop: 12 } },
  },
  {
    id: 'afterglow', name: 'Afterglow', prompt: 'Late-night and electric: deep indigo, coral into violet, soft gradients, rounded, smooth',
    colors: { ink: '#0d0b1f', ink900: '#121029', ink850: '#171433', ink800: '#201b45', cream: '#f4f0ff', orange: '#ff7d6b', orangeHi: '#ffa595', orangeLo: '#8a4dff', ok: '#6fdcae', online: '#5ce6a4', err: '#ff5c7c' },
    fonts: { display: 'Bricolage Grotesque', body: 'Bricolage Grotesque', mono: 'JetBrains Mono' },
    scene: { corner: 34, surface: 'glass', glow: 0.8, case: 'sentence', tracking: -0.018, weight: 700, motion: { feel: 'smooth', speed: 1 }, background: { type: 'mesh', seed: 21, intensity: 0.85, loop: 14 } },
  },
  {
    id: 'playground', name: 'Playground', prompt: 'Friendly and bold: butter yellow, cobalt, chunky rounded type, things bounce',
    colors: { ink: '#ffe9a8', ink900: '#ffe39a', ink850: '#ffdd8a', ink800: '#ffd673', cream: '#1b1a3a', orange: '#2743d9', orangeHi: '#4a66f2', orangeLo: '#1a2ea3', ok: '#1f7a4a', online: '#1f8f55', err: '#c92f2f' },
    fonts: { display: 'Unbounded', body: 'Outfit', mono: 'DM Mono' },
    scene: { corner: 28, surface: 'hard', glow: 0, case: 'sentence', tracking: -0.04, weight: 700, motion: { feel: 'bouncy', speed: 1.1 }, background: { type: 'shapes', seed: 9, loop: 14 } },
  },
];
