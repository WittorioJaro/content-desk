// What the Brand page shows a brand with: the same built-in templates videos use, with words that sound like a video.
// Shared with the toolkit, which checks a brand against them and films the ones the window can't draw itself.

export const SAMPLES = {
  title: { label: 'Title', props: { text: 'the cost of *waiting*', size: 92 } },
  'lower-third': { label: 'Lower third', props: { text: 'Alex Morgan', size: 54 } },
  number: { label: 'Number', props: { value: 128, unit: 'hours' } },
  list: { label: 'List', duration: 7, props: { items: [{ label: 'Record it *once*', icon: 'mic' }, { label: 'Cut it down', icon: 'film' }, { label: 'Ship it', icon: 'rocket' }] } },
  callout: { label: 'Callout', props: { value: 24, unit: 'days', side: 'right' } },
  chapter: { label: 'Chapter', duration: 4, props: { index: 3, text: 'a quieter *workflow*' } },
  system: { label: 'System', props: { hub: 'server', satellites: ['laptop', 'phone', 'cloud', 'film', 'house', 'shield'] } },
  'status-monitor': { label: 'Status', props: { label: 'always *on*' } },
  text: { label: 'Text', props: { text: 'Make room\nfor *ideas*', size: 132 } },
  'growth-curve': { label: 'Chart' },
  'bar-compare': { label: 'Comparison' },
  'gauge-ring': { label: 'Gauge' },
  'kinetic-title': { label: 'Headline', props: { text: 'write *once*, ship everywhere', size: 128 } },
  'chat-bubbles': { label: 'Conversation' },
  funnel: { label: 'Funnel' },
};
/** Drawn live in the window, in the order they're shown. */
export const LIVE = ['title', 'number', 'lower-third', 'list', 'callout', 'chapter', 'system'];
/** HTML scenes: rendered to small films by `cdedit brand export-previews`. */
export const FILMED = ['growth-curve', 'bar-compare', 'kinetic-title', 'gauge-ring', 'chat-bubbles'];
