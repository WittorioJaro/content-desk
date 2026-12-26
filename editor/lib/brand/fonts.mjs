// Open-licensed fonts for brands, from the Google Fonts repository (its ofl/ folder: SIL Open Font License only),
// each with its license file. Families are kept on this Mac once fetched, so a brand can be remade offline.
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../util.mjs';
import { readFont } from './fontfile.mjs';

const REPO = () => process.env.CDEDIT_FONTS_URL || 'https://raw.githubusercontent.com/google/fonts/main/ofl';
const folderOf = (family) => family.toLowerCase().replace(/[^a-z0-9]/g, '');
/** Letters every brand's type must have: Latin and Polish, and the punctuation videos use. */
export const NEEDED = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ĄĆĘŁŃÓŚŹŻąćęłńóśźż.,:;!?\'"%&()/+-–€$';
export const missingLetters = (font) => [...NEEDED].filter((c) => !font.has(c.codePointAt(0)));

async function get(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'user-agent': 'cdedit' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${r.status} from the font library`);
  return Buffer.from(await r.arrayBuffer());
}

/** The files of a family worth having: the variable ones, else the weights scenes use. */
export function pickFiles(metadata) {
  const fonts = [...metadata.matchAll(/fonts\s*\{([\s\S]*?)\n\}/g)].map(([, b]) => ({ file: b.match(/filename:\s*"([^"]+)"/)?.[1], italic: /style:\s*"italic"/.test(b), weight: Number(b.match(/weight:\s*(\d+)/)?.[1] || 400) })).filter((f) => f.file && /^[\w.,[\]-]+\.ttf$/.test(f.file));
  const variable = fonts.filter((f) => f.file.includes('['));
  if (variable.length) return [...new Set(variable.map((f) => f.file))];
  return [...new Set(fonts.filter((f) => (f.italic ? [500, 600, 700].includes(f.weight) || fonts.length <= 4 : f.weight >= 400)).map((f) => f.file))];
}

/** Fetches a family into `cache/<family>/` (unless it's there) and returns its files, license last. */
export async function fetchFamily(family, cache) {
  const name = folderOf(family);
  if (!name) throw new UserError('Which font family?');
  const dir = path.join(cache, name), done = path.join(dir, 'OFL.txt');
  if (!fs.existsSync(done)) {
    let meta;
    try { meta = await get(`${REPO()}/${name}/METADATA.pb`); } catch (e) { throw new UserError(`Couldn't reach the font library (${e.message}). Rubik and Fira Mono are here without it: cdedit brand font "Rubik"`); }
    if (!meta) throw new UserError(`"${family}" isn't in the open font library (fonts.google.com, OFL). Check the spelling or pick another`);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of pickFiles(meta.toString('utf8'))) {
      const data = await get(`${REPO()}/${name}/${encodeURIComponent(f)}`);
      if (!data) throw new UserError(`${family}: ${f} is missing from the font library`);
      fs.writeFileSync(path.join(dir, f.replace(/[[\],]/g, '_')), data);
    }
    const license = await get(`${REPO()}/${name}/OFL.txt`);
    if (!license) throw new UserError(`${family} came without its license, so it can't be used`);
    fs.writeFileSync(done, license); // last: its presence means the family is complete
  }
  return fs.readdirSync(dir).filter((f) => /\.(ttf|txt)$/.test(f)).map((f) => path.join(dir, f));
}

/**
 * Puts a family into a kit's fonts/ with its license, and returns { family, fonts, missing }. The bundled families
 * need no network.
 */
export async function installFamily(root, family, { cache, bundled }) {
  const dest = path.join(root, 'fonts');
  fs.mkdirSync(dest, { recursive: true });
  const own = { rubik: ['Rubik-Variable.ttf', 'Rubik-Italic-Variable.ttf', 'OFL-Rubik.txt'], firamono: ['FiraMono-Regular.ttf', 'FiraMono-Medium.ttf', 'OFL-FiraMono.txt'] }[folderOf(family)];
  const files = own ? own.map((f) => path.join(bundled, 'fonts', f)) : await fetchFamily(family, cache);
  const fonts = files.filter((f) => f.endsWith('.ttf')).map(readFont).filter(Boolean);
  if (!fonts.length) throw new UserError(`${family} has no usable font files`);
  for (const f of files) fs.copyFileSync(f, path.join(dest, path.basename(f) === 'OFL.txt' ? `OFL-${folderOf(family)}.txt` : path.basename(f)));
  return { family: fonts[0].family, fonts, missing: [...new Set(fonts.flatMap(missingLetters))] };
}

/** Is there a license for this family in the kit? */
export function licensed(root, family) {
  let files = [];
  try { files = fs.readdirSync(path.join(root, 'fonts')).filter((f) => /^(OFL|LICENSE|LICENCE)/i.test(f)); } catch {}
  return files.some((f) => folderOf(f.replace(/\.[^.]+$/, '')).endsWith(folderOf(family)));
}

/** Drops font files (and licenses) of families the kit no longer names. */
export function pruneFonts(root, families) {
  const dir = path.join(root, 'fonts'), keep = new Set(families.map(folderOf));
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f), font = readFont(p), of = font ? folderOf(font.family) : f.match(/^OFL-(.+)\.txt$/)?.[1];
    if (of && !keep.has(folderOf(of))) fs.rmSync(p, { force: true });
  }
}
