// Music and sound effects in the Edit step: the timeline row, the inspector of a selected sound, and the library
// section of the side panel. edit.js passes in what this needs (`x`: its state through getters, and its helpers).
import { h, icon, button } from './dom.js';
import { addFiles, remoteHost } from './files.js';
import * as SND from '../shared/sounds.mjs';
import { createSoundPlay } from './soundplay.js';

const FX_LANE = 18;
const AUDIO = /\.(mp3|wav|m4a|aac|aiff?|flac|ogg|opus|caf)$/i;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r3 = (v) => Math.round(v * 1000) / 1000;
const secs = (s) => (s < 10 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`);
const dB = (v) => (v === 0 ? '0 dB' : `${v > 0 ? '+' : '−'}${Math.abs(v)} dB`);
export const isAudio = (name) => AUDIO.test(name);

export function createSoundUI(x) {
  const player = createSoundPlay({ urlOf: (f) => x.media(f), onLoad: () => drawWave(), onDiag: (m) => x.diag(m) });
  let list = [], spans = [], row = null, cv = null, heads = {};

  // ---------- state ----------
  /** The timeline changed: where every sound is now. A drag's preview (`live` false) isn't played yet. */
  function derive(live = true) {
    const { edit, lay, ovs } = x;
    if (!edit || !lay) { list = []; spans = []; return; } // a project being switched
    list = SND.resolveSounds(edit, lay, ovs);
    spans = list.length ? SND.speechSpans(edit, x.transcripts, lay) : [];
    if (live) player.setMix(list, spans);
  }

  // ---------- the row ----------
  const rowHeight = () => (x.edit?.sounds?.length ? 48 : 26);
  function buildHead(el) {
    el.innerHTML = '';
    heads = {};
    for (const [kind, name] of [['music', 'Music'], ['sfx', 'Effects']]) {
      const b = h('button', `tl-mute ${kind}`, name);
      b.addEventListener('click', () => {
        const on = !player.muted[kind];
        player.setMute(kind, on);
        paintHead();
        x.toast(on ? `${name} muted here. The export still has ${kind === 'music' ? 'it' : 'them'}.` : `${name} on`);
      });
      heads[kind] = b;
      el.append(b);
    }
    paintHead();
  }
  function paintHead() {
    for (const [kind, b] of Object.entries(heads)) {
      const off = player.muted[kind];
      b.classList.toggle('off', off);
      b.title = off ? 'Muted while you edit. Click to hear it again' : 'Click to mute it while you edit (the export keeps it)';
    }
  }
  function buildRow(el) {
    row = el;
    cv = h('canvas', 'tl-snd-cv');
    row.append(cv);
  }
  function renderRow() {
    revive();
    if (!row) return;
    for (const n of [...row.children]) if (n !== cv) n.remove();
    row.classList.toggle('none', !list.length);
    if (!list.length) {
      const b = button('tl-snd-add', 'Add music or sound effects', () => showLibrary(), { disabled: x.locked() });
      b.addEventListener('pointerdown', (e) => e.stopPropagation());
      row.append(b);
      drawWave();
      return;
    }
    const k = x.pps;
    for (const s of list) {
      if (s.off === 'orphan') continue;
      const music = s.kind === 'music', w = (s.end - s.start) * k;
      const b = x.block(s, 'sound');
      b.classList.add(music ? 'music' : 'sfx');
      if (s.off) b.classList.add('silent');
      if (s.anchorCut) b.classList.add('moved');
      if (music) {
        b.style.bottom = `${FX_LANE}px`;
        if (w > 60 && !x.locked()) {
          for (const [side, d] of [['in', s.fadeIn || 0], ['out', s.fadeOut || 0]]) {
            const g = h('i', `grip fade ${side}`);
            g.style[side === 'in' ? 'left' : 'right'] = `${clamp(d * k, 0, w / 2) - 5}px`;
            g.title = `Fade ${side}: ${d.toFixed(1)} s. Drag to change it`;
            b.append(g);
          }
        }
      } else {
        b.style.width = `${Math.max(9, w)}px`;
        if (w < 34) b.querySelector('.lbl')?.remove();
      }
      const on = s.on && x.ovs.find((o) => o.id === s.on);
      b.title = `${s.label || s.id} · ${music ? 'Music' : 'Effect'} · ${x.tc(s.start)}–${x.tc(s.end)} · ${dB(s.gain ?? 0)}${on ? `\nMoves with “${on.label || on.id}”` : ''}${s.off ? '\nNot heard: its graphic ends before it' : ''}`;
      row.append(b);
    }
    drawWave();
  }
  /** The music's waveform as it will be heard: with its volume, fades, and the dips under the voice. */
  function drawWave() {
    if (!row || !cv || !x.lay) return;
    const sc = x.scroll, dpr = window.devicePixelRatio || 1, vw = sc.clientWidth, hh = row.clientHeight;
    if (!vw || !hh) return;
    Object.assign(cv.style, { left: `${sc.scrollLeft}px`, width: `${vw}px`, height: `${hh}px` });
    const W = Math.round(vw * dpr), H = Math.round(hh * dpr);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, vw, hh);
    const k = x.pps, x0 = sc.scrollLeft, base = hh - FX_LANE - 2, room = base - 6;
    for (const s of list) {
      if (s.kind !== 'music' || s.off) continue;
      const pk = player.peaks(s.file), level = SND.levelOf(s);
      if (!pk) continue;
      c.fillStyle = 'rgba(214,196,255,.75)';
      for (const p of SND.soundPieces(s)) {
        for (let px = Math.max(0, Math.floor(p.start * k - x0)); px < Math.min(vw, p.end * k - x0); px++) {
          const T = (px + x0) / k, m = p.media + T - p.start;
          const i0 = Math.max(0, Math.floor(m * player.PEAKS)), i1 = Math.max(i0 + 1, Math.ceil((m + 1 / k) * player.PEAKS));
          let v = 0;
          for (let i = i0; i < i1 && i < pk.length; i++) if (pk[i] > v) v = pk[i];
          const y = (v / 255) * (SND.gainAt(s, p, spans, T) / level) * room;
          if (y > 0.4) c.fillRect(px, base - y, 1, y);
        }
      }
    }
  }

  // ---------- changing sounds ----------
  /** Changes one sound. One placed by `sound auto` becomes yours: the next auto run leaves it alone. */
  const editSound = (id, fn, opts) => x.change((d) => {
    const s = SND.findSound(d, id);
    if (!s || fn(s, d) === false) return false;
    const now = SND.findSound(d, id);
    if (now) { delete now.auto; now.user = true; }
    d.rev = (d.rev || 0) + 1;
  }, opts);
  /** A drag on the timeline: `grip` is move | start | end | fadeIn | fadeOut. Returns the moment it snapped to. */
  function drag(draft, item, grip, dt, snap) {
    const s = SND.findSound(draft, item.id);
    delete s.auto; s.user = true;
    if (grip === 'fadeIn' || grip === 'fadeOut') {
      const v = r3(clamp((item[grip] || 0) + (grip === 'fadeIn' ? dt : -dt), 0, (item.end - item.start) / 2));
      if (v > 0.01) s[grip] = v; else delete s[grip];
      return null;
    }
    const a = snap(grip === 'end' ? item.end + dt : item.start + dt);
    if (grip === 'end') SND.setSoundDuration(draft, item.id, a.t - item.start);
    else if (grip === 'start') SND.trimSoundStart(draft, item.id, a.t);
    else SND.moveSound(draft, item.id, clamp(a.t, 0, Math.max(0, x.lay.duration - 0.1)));
    return a.hit;
  }
  /** Its start or end goes to output time T. */
  const trimTo = (s, side, T) => {
    if (side === 'start' ? T >= s.end - 0.05 : T <= s.start + 0.05) return;
    editSound(s.id, (_, d) => (side === 'start' ? SND.trimSoundStart(d, s.id, T) : SND.setSoundDuration(d, s.id, T - s.start)));
  };
  function duplicate(id) {
    let made = null;
    if (editSound(id, (_, d) => { made = SND.duplicateSound(d, id); return !!made; }) && made) x.select({ type: 'sound', id: made });
  }

  // ---------- the library ----------
  let lib = null;          // { busy, items, dir, error }
  let query = '', kind = '', replacing = null, open = null, busy = '';
  let heard = null;        // { id, audio }
  const store = x.store;
  let favorites = !!store.get('soundFavorites', false);

  /** What a failed `cdedit sound` means to the person at the window. */
  function why(error) {
    if (/not permitted over remote|unknown command/i.test(error || '')) return `${remoteHost() || 'The other Mac'} has an older Content Desk. Update it to use music and effects.`;
    return String(error || 'That didn’t work').split('\n').filter(Boolean).pop().replace(/^(error|cdedit): ?/i, '');
  }
  let calls = 0;
  async function run(args, pid = x.projectId) {
    let r;
    try { r = await x.run(['sound', ...args, '--json', 'compact'], `sound:${++calls}`, pid); } catch (e) { r = { ok: false, error: String(e?.message || e) }; }
    if (!r.ok) throw new Error(why(r.error));
    return JSON.parse(r.out.trim().split('\n').pop());
  }
  function load(again = false) {
    if ((lib && !again) || !x.toolkitOk) return;
    const mine = lib = { busy: true, items: lib?.items || [], dir: lib?.dir };
    run(['list']).then((r) => { if (lib === mine) lib = r; }, (e) => { if (lib === mine) lib = { items: [], error: e.message }; })
      .then(() => { revive(); if (lib && !lib.busy) refresh(); });
  }
  /** The panel is showing but its list was cleared under it (the project was opened again): ask again. */
  function revive() { if (!lib && listEl?.isConnected) load(); }
  const update = (item) => { if (lib) { const i = lib.items.findIndex((q) => q.id === item.id); if (i < 0) lib.items.push(item); else lib.items[i] = item; } };

  function hush() {
    if (!heard) return;
    heard.audio.pause();
    heard.audio.removeAttribute('src');
    heard = null;
    for (const n of section?.querySelectorAll('.ev-snd.on') || []) { n.classList.remove('on'); n.querySelector('.ev-snd-play .ic')?.replaceWith(icon('play', 'fill')); }
  }
  /** Plays a library sound on its own; clicking it again stops it. */
  function audition(item, el) {
    const same = heard?.id === item.id;
    hush();
    if (same) return;
    x.pause();
    const audio = new Audio(x.media(`${lib.dir}/${item.file}`));
    audio.volume = clamp(10 ** ((-18 - (item.lufs ?? -18)) / 20), 0.05, 1); // about as loud as each other
    heard = { id: item.id, audio };
    const mine = heard;
    el.classList.add('on');
    el.querySelector('.ev-snd-play .ic').replaceWith(icon('stop'));
    audio.addEventListener('timeupdate', () => el.style.setProperty('--at', `${(100 * audio.currentTime) / (audio.duration || item.len)}%`));
    audio.addEventListener('ended', () => { if (heard === mine) hush(); });
    audio.play().catch(() => { if (heard === mine) { hush(); x.toast('Can’t play this sound', 'error'); } });
  }

  /** Puts a library sound on the timeline at output time `at`, on a graphic when it's dropped on one. */
  async function add(item, { at = x.T, on = null } = {}) {
    if (x.locked() || busy) return null;
    hush();
    const swap = replacing, pid = x.projectId;
    busy = item.id;
    let id = null;
    try {
      const { fields, hit } = await run(['use', item.id], pid);
      if (x.projectId !== pid) { busy = ''; return null; } // its file went to the video you left
      item.uses = (item.uses || 0) + 1;
      if (swap && x.change((d) => {
        const s = SND.findSound(d, swap);
        if (!s) return false;
        for (const k of ['sound', 'loopAt', 'trim', 'auto']) delete s[k];
        Object.assign(s, fields, { kind: s.kind, gain: s.gain, user: true });
        if (!s.loop) s.dur = r3(s.kind === 'sfx' ? s.len : Math.min(s.dur, s.len));
        d.rev = (d.rev || 0) + 1;
      })) id = swap;
      else if (!swap) {
        const ok = x.change((d) => {
          const o = fields.kind === 'sfx' && on && x.ovs.find((q) => q.id === on);
          // An effect lands on the moment you give, rather than starting there.
          const cut = Math.max(0, (hit || 0) - at), e = { ...fields, user: true, ...(cut && fields.kind === 'sfx' ? { trim: r3(cut) } : {}) };
          const from = fields.kind === 'sfx' ? at - (hit || 0) + cut : at;
          const s = SND.addSound(d, o ? { ...e, on: o.id, offset: from - o.start } : e, { T: from });
          id = s && s.id;
          return !!s;
        });
        if (!ok) id = null;
      }
    } catch (e) { x.toast(e.message, 'error'); }
    busy = '';
    if (id) { replacing = null; x.select({ type: 'sound', id }); }
    return id;
  }

  async function bringIn(from, data) {
    const pid = x.projectId, r = await addFiles(pid, 'Media', from, data);
    if (r.error) x.toast(r.error, 'error');
    const files = (r.files || []).filter((f) => isAudio(f.rel || f.name || f));
    if (r.files?.length && !files.length) x.toast('Music and effects can be mp3, wav, m4a, aiff or flac files.', 'error');
    for (const f of files) {
      const rel = f.rel || f;
      x.toast('Adding it to the library…');
      try { const item = await run(['import', rel], pid); update(item); open = item.id; query = ''; kind = ''; favorites = false; x.toast(`“${item.name}” is in your library`); } catch (e) { x.toast(e.message, 'error'); }
    }
    if (files.length) refresh();
  }

  let section = null, listEl = null;
  function refresh() { if (listEl?.isConnected) paintList(); }
  function shown() {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (lib?.items || []).filter((i) => (!kind || i.kind === kind) && (!favorites || i.favorite)
      && words.every((w) => [i.name, i.mood, ...(i.tags || []), ...(i.cues || [])].some((t) => t && t.toLowerCase().includes(w))));
  }
  function wave(item) {
    const c = h('canvas', 'ev-snd-wave'), w = item.wave || [];
    c.width = 120; c.height = 28;
    const g = c.getContext('2d'), top = Math.max(0.01, ...w), n = 40;
    g.fillStyle = '#cfcbc4';
    for (let i = 0; i < n && w.length; i++) {
      const part = w.slice(Math.floor((i * w.length) / n), Math.max(Math.floor((i * w.length) / n) + 1, Math.floor(((i + 1) * w.length) / n)));
      const y = Math.max(1.5, (Math.max(...part) / top) * 26);
      g.fillRect(i * 3, 14 - y / 2, 2, y);
    }
    return c;
  }
  function rowOf(item) {
    const el = h('div', `ev-snd${heard?.id === item.id ? ' on' : ''}${open === item.id ? ' open' : ''}`);
    el.dataset.id = item.id;
    const main = h('div', 'ev-snd-main');
    const play = h('span', 'ev-snd-play'); play.append(heard?.id === item.id ? icon('stop') : icon('play', 'fill'));
    const meta = h('div', 'ev-snd-meta');
    meta.append(h('b', '', item.name), h('span', '', [secs(item.len), item.mood || (item.tags || [])[0], item.bpm && `${item.bpm} bpm`].filter(Boolean).join(' · ')));
    main.append(play, meta, wave(item));
    main.title = 'Click to listen, drag it onto the timeline';
    x.libPress(main, { kind: 'sound', item, name: item.name }, () => audition(item, el));
    const star = button(`ev-icon sm star${item.favorite ? ' on' : ''}`, '★', async () => {
      try { update(await run(['edit', item.id, item.favorite ? '--no-favorite' : '--favorite'])); refresh(); } catch (e) { x.toast(e.message, 'error'); }
    }, { title: item.favorite ? 'Not a favorite anymore' : 'Favorite' });
    const more = button('ev-icon sm', '⋯', () => { open = open === item.id ? null : item.id; refresh(); }, { title: 'Name, tags, delete' });
    const plus = button('ev-icon sm', '+', () => add(item), { title: replacing ? 'Use this one instead' : 'Add at the playhead', disabled: x.locked() });
    el.append(main, star, more, plus);
    if (open === item.id) el.append(details(item));
    return el;
  }
  function details(item) {
    const d = h('div', 'ev-snd-more');
    const text = (label, value, args) => {
      const i = h('input', 'ev-input'); i.value = value;
      i.addEventListener('keydown', (e) => { if (e.key === 'Enter') i.blur(); });
      i.addEventListener('change', async () => { try { update(await run(['edit', item.id, ...args(i.value.trim())])); refresh(); } catch (e) { x.toast(e.message, 'error'); i.value = value; } });
      const f = x.field(label, i); f.classList.add('stack'); return f;
    };
    // --name=… so a name that starts with a dash isn't taken for a flag.
    d.append(text('Name', item.name, (v) => [`--name=${v}`]), text('Tags', (item.tags || []).join(', '), (v) => [`--tags=${v}`]));
    const from = [item.source === 'starter' ? 'Comes with Content Desk' : item.source === 'made' ? 'Composed here' : `Imported${item.from ? ` from ${item.from}` : ''}`, item.source !== 'starter' && !item.license ? 'no license noted' : item.license && item.source !== 'starter' ? item.license : ''].filter(Boolean).join(' · ');
    d.append(h('p', 'ev-hint', `${from}${item.uses ? ` · used ${item.uses}×` : ''}`));
    let sure = false;
    const del = button('ev-btn danger sm', 'Delete from library', async () => {
      if (!sure) { sure = true; del.lastChild.textContent = 'Really delete it?'; return; }
      hush();
      try { await run(['delete', item.id]); lib.items = lib.items.filter((q) => q.id !== item.id); open = null; refresh(); } catch (e) { x.toast(e.message, 'error'); }
    }, { ic: 'trash', title: 'Videos that use it keep their copy' });
    d.append(del);
    return d;
  }
  function paintList() {
    listEl.innerHTML = '';
    if (!lib || (lib.busy && !lib.items.length)) { listEl.append(h('p', 'ev-hint', 'Getting your sounds ready…')); return; }
    if (lib.error) {
      listEl.append(h('p', 'ev-warn', lib.error), button('ev-btn ghost sm', 'Try again', () => { load(true); paintList(); }));
      return;
    }
    const items = shown();
    for (const i of items) listEl.append(rowOf(i));
    if (!items.length) listEl.append(h('p', 'ev-hint', favorites && !query ? 'No favorites yet. Click a star to keep a sound here.' : 'Nothing by that name. Try a word like “whoosh” or “calm”, or import your own.'));
  }
  function libraryPanel() {
    load();
    section = h('section', 'ev-sec ev-sounds');
    const sec = section;
    sec.append(h('h4', '', 'Music & sound effects'));
    const swapped = replacing && list.find((s) => s.id === replacing);
    if (replacing && !swapped) replacing = null;
    if (swapped) {
      const b = h('div', 'ev-snd-swap');
      b.append(h('span', '', `Pick what replaces “${swapped.label || swapped.id}” (+)`), button('ev-btn ghost sm', 'Cancel', () => { const id = replacing; replacing = null; x.select({ type: 'sound', id }); }));
      sec.append(b);
    }
    const q = h('input', 'ev-input'); q.type = 'search'; q.placeholder = 'Search: whoosh, calm, click…'; q.value = query;
    q.addEventListener('input', () => { query = q.value; paintList(); });
    const bar = h('div', 'ev-snd-bar'), seg = h('div', 'ev-seg');
    for (const [k, name] of [['', 'All'], ['music', 'Music'], ['sfx', 'Effects']]) {
      const b = button(kind === k ? 'on' : '', name, () => { kind = k; [...seg.children].forEach((n) => n.classList.toggle('on', n === b)); paintList(); });
      seg.append(b);
    }
    const fav = button(`ev-icon sm star${favorites ? ' on' : ''}`, '★', () => { favorites = !favorites; store.set('soundFavorites', favorites); fav.classList.toggle('on', favorites); paintList(); }, { title: 'Only favorites' });
    bar.append(seg, fav);
    listEl = h('div', 'ev-snds');
    // Our own list scrolls: the files below it stay within reach.
    listEl.addEventListener('scroll', () => { listTop = listEl.scrollTop; });
    sec.append(q, bar, listEl);
    paintList();
    const top = listTop;
    requestAnimationFrame(() => { listEl.scrollTop = top; });
    const row = h('div', 'ev-row');
    row.append(button('ev-btn ghost sm', 'Import a sound…', () => bringIn('pick'), { title: 'mp3, wav, m4a, aiff or flac. It’s kept for your other videos too' }));
    sec.append(row);
    return sec;
  }
  let listTop = 0;
  function showLibrary() { x.openLibrary(); requestAnimationFrame(() => section?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })); }

  // ---------- the inspector ----------
  function inspector(s, sec, top) {
    const music = s.kind === 'music';
    top.append(h('span', `ev-badge k-${music ? 'music' : 'sfx'}`, music ? 'Music' : 'Sound effect'));
    sec.append(top, h('h3', 'ev-title', s.label || s.id));
    if (s.off === 'past') sec.append(h('p', 'ev-warn', 'Not heard: its graphic ends before it. Drag it earlier.'));
    else if (s.anchorCut) sec.append(h('p', 'ev-warn', 'The moment this was placed on was cut, so it moved to the next kept moment.'));
    if (player.failed(s.file)) sec.append(h('p', 'ev-warn', 'Its file can’t be played here.'));
    const live = (key, fn) => editSound(s.id, fn, { merge: `snd-${key}:${s.id}`, side: false });
    const least = SND.SOUND_DEFAULTS[s.kind].gain, g = h('div', 'ev-group');
    g.append(h('h5', '', 'Volume'));
    g.append(x.field('Level', ...x.slider(-48, 0, 1, Math.round(s.gain ?? least), dB, (v) => live('gain', (q) => { q.gain = v; }), least)));
    g.append(h('p', 'ev-hint', music && s.duck ? `${dB(Math.round((s.gain ?? least) - SND.DUCK.depth))} while someone speaks. 0 dB is as loud as the voice.` : 'Against the voice: 0 dB is as loud as the person speaking.'));
    const onOff = (label, on, set, tip) => {
      const seg = h('div', 'ev-seg');
      for (const [v, name] of [[false, 'Off'], [true, 'On']]) seg.append(button(on === v ? 'on' : '', name, () => { if (on !== v) editSound(s.id, set(v)); }, { disabled: x.locked(), title: tip }));
      return x.field(label, seg);
    };
    if (music) g.append(onOff('Quieter under speech', !!s.duck, (v) => (q) => { q.duck = v; }, 'Goes down when someone speaks and comes back in the pauses'));
    const most = Math.max(0.1, Math.min(music ? 10 : 2, Math.floor((s.end - s.start) * 5) / 10));
    for (const [k, name] of [['fadeIn', 'Fade in'], ['fadeOut', 'Fade out']]) g.append(x.field(name, ...x.slider(0, most, 0.1, Math.min(most, s[k] || 0), (v) => `${v.toFixed(1)} s`, (v) => live(k, (q) => { if (v > 0) q[k] = v; else delete q[k]; }))));
    sec.append(g);
    const p = h('div', 'ev-group');
    p.append(h('h5', '', music ? 'Length' : 'Place'));
    if (music) {
      p.append(onOff('Loop', !!s.loop, (v) => (q, d) => { q.loop = v; if (!v) SND.setSoundDuration(d, s.id, q.toEnd ? s.end - s.start : q.dur); }, 'Starts over when the file ends, without a gap'));
      if (s.loop) p.append(onOff('Until the video ends', !!s.toEnd, (v) => (q) => { if (v) q.toEnd = true; else { delete q.toEnd; q.dur = r3(s.end - s.start); } }));
    } else {
      const pick = h('select', 'ev-select');
      const none = h('option', '', 'Nothing'); none.value = ''; pick.append(none);
      for (const o of x.ovs) { const op = h('option', '', o.label || o.id); op.value = o.id; if (o.id === s.on) op.selected = true; pick.append(op); }
      pick.disabled = x.locked();
      pick.addEventListener('change', () => editSound(s.id, (_, d) => SND.attachSound(d, s.id, pick.value || null)));
      p.append(x.field('Attached to', pick));
      p.append(h('p', 'ev-hint', s.on ? `It moves with the graphic, ${Math.abs(s.offset || 0).toFixed(2)} s ${(s.offset || 0) < 0 ? 'before' : 'after'} it starts.` : 'Attach it to a graphic and it moves with it, and goes when it goes.'));
    }
    sec.append(p);
    const row1 = h('div', 'ev-row');
    row1.append(button('ev-btn ghost sm', 'Play it', () => { x.seek(Math.max(0, s.start - 1)); x.play(); }, { ic: 'play' }),
      button('ev-btn ghost sm', 'Replace', () => { replacing = s.id; kind = s.kind; query = ''; showLibrary(); }, { disabled: x.locked(), title: 'Pick another sound for this spot' }),
      button('ev-btn ghost sm', 'Duplicate', () => duplicate(s.id), { disabled: x.locked() }));
    if (!s.sound) {
      const save = button('ev-btn ghost sm', 'Save to library', async () => {
        save.disabled = true;
        const pid = x.projectId;
        try {
          await x.saved();
          const item = await run(['save', s.id, '--no-link'], pid);
          update(item);
          if (x.projectId === pid) x.change((d) => { for (const q of d.sounds || []) if (q.file === s.file) q.sound = item.id; d.rev = (d.rev || 0) + 1; });
          x.toast(`“${item.name}” is in your library`);
        } catch (e) { x.toast(e.message, 'error'); save.disabled = false; }
      }, { title: 'Keep it for your other videos', disabled: x.locked() });
      row1.append(save);
    }
    row1.append(button('ev-btn danger sm', 'Remove', x.removeSel, { ic: 'trash', disabled: x.locked() }));
    sec.append(row1, h('p', 'ev-hint', music ? 'Drag it to move it, its edges to trim it, the dots to fade it.' : 'Drag it on the timeline to fine-tune when it lands.'));
    return sec;
  }

  return {
    player, derive, editSound, rowHeight, buildHead, buildRow, renderRow, drawWave, drag, trimTo, duplicate, add, bringIn, libraryPanel, inspector, hush,
    get list() { return list; },
    get spans() { return spans; },
    get library() { return lib; },
    /** For tests: how loud a sound should be at output time T. */
    gainOf(id, T) { const s = list.find((q) => q.id === id), p = SND.soundPieces(s).find((q) => T >= q.start && T < q.end); return p ? SND.gainAt(s, p, spans, T) : 0; },
    /** Another project or Mac: nothing keeps sounding or showing. */
    reset() { hush(); player.release(); lib = null; replacing = null; open = null; list = []; spans = []; },
    reload() { if (lib && !lib.busy) load(true); },
  };
}

/** What the agent is told about the sounds on the timeline with a revision. */
export function soundLines(edit, lay, ovs, stamp) {
  const all = SND.resolveSounds(edit, lay, ovs);
  if (!all.length) return [];
  const some = all.filter((s) => s.kind === 'music').concat(all.filter((s) => s.kind !== 'music').slice(0, 25));
  return ['  music and effects (dB against the voice):', ...some.map((s) => `  ${s.id} ${s.kind} ${stamp(s.start)}–${stamp(s.end)} ${s.gain ?? ''} dB “${String(s.label || s.file).replace(/\s+/g, ' ')}”${s.on ? ` on ${s.on}` : ''}${s.user ? ' (made by hand)' : ''}`),
    ...(some.length < all.length ? [`  … ${all.length - some.length} more effects not listed: cdedit sound show`] : [])];
}
