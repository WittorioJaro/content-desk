// Resolve once at authoring time. Both renderers use the same local, portable files.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { UserError } from './util.mjs';

const brands = [
  [/^t3 ?code(?: \(nightly\))?$/i, 'T3 Code', ['T3 Code', 'T3 Code (Nightly)']],
  [/^open ?bot$/i, 'OpenBot', ['OpenBot']],
  [/^(?:chatgpt(?: astra)?|openai|astra|codex)$/i, 'ChatGPT', ['ChatGPT'], 'openai'],
  [/^gemini(?: neon)?$|^neon$/i, 'Gemini', ['Gemini'], 'gemini-color'],
  [/^claude(?: code)?$/i, 'Claude', ['Claude'], 'claude-color'],
  [/^n8n$/i, 'n8n', [], 'n8n-color'],
];
function identify(label) {
  if (typeof label !== "string") return;
  return brands.find(([pattern]) => pattern.test(label.trim()));
}

export function productLabels(template, props) {
  if (['lower-third', 'mask-reveal', 'title', 'text'].includes(template) && identify(props.text)) return [props.text];
  if (template === 'list' && Array.isArray(props.items) && props.items.length && props.items.length <= 4 &&
      props.items.every(item => identify(item?.label ?? item))) return props.items;
  return null;
}

export async function brandItems(items, dir, project) {
  if (!Array.isArray(items) || !items.length || items.length > 4) throw new UserError('Use 1–4 logo items.');
  const result = [];
  for (const item of items) {
    const { label, image, detail } = typeof item === 'string' ? { label: item } : item;
    if (!label || typeof label !== 'string') throw new UserError('Each logo needs a label.');
    const [, name, apps = [], slug] = identify(label) || [];
    const file = 'logo-' + result.length + '.png', dest = path.join(dir, file);
    const icon = apps.map(app => '/Applications/' + app + '.app/Contents/Resources/icon.icns').find(p => fs.existsSync(p));
    if (image || icon) {
      execFileSync('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '512', image ? path.resolve(project, image) : icon, '--out', dest]);
    } else if (slug) {
      const url = 'https://unpkg.com/@lobehub/icons-static-png@2.13.0/light/' + slug + '.png';
      const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/png')) throw new UserError('Cannot fetch ' + url + '. Supply a local image.');
      fs.writeFileSync(dest, Buffer.from(await response.arrayBuffer()));
    } else {
      throw new UserError('Find the official icon for ' + label + ' and supply its project-relative image path or show the actual product.');
    }
    result.push({ label, detail, image: file, source: image || icon || 'Lobe Icons / ' + name });
  }
  return result;
}
