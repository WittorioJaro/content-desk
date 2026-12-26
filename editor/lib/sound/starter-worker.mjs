// Makes some of the starter pack's files (library.mjs spreads them over a few of these).
import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { SFX } from './starter-sfx.mjs';
import { MUSIC } from './starter-music.mjs';
import { renderRecipe } from './recipe.mjs';
import { writeFlac, measure } from './files.mjs';

const all = new Map([...SFX.map((x) => [x[0], ['sfx', ...x]]), ...MUSIC.map((x) => [x[0], ['music', ...x]])]);
parentPort.on('message', async (id) => {
  if (id == null) { parentPort.close(); return; }
  try {
    const [kind, , name, meta, make] = all.get(id);
    const { mix, loopAt } = renderRecipe((_, r) => make(r), { seed: id, kind });
    const file = path.join(kind, `${id}.flac`);
    await writeFlac(mix, path.join(workerData.dir, file));
    parentPort.postMessage({ id, name, kind, file, ...meta, ...(loopAt ? { loopAt } : {}), ...(await measure(path.join(workerData.dir, file), kind)) });
  } catch (e) { parentPort.postMessage({ id, error: e.message }); }
});
