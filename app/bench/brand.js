// Run by brand.sh on the workspace check's disposable videos: the Brand page among the other areas.
(async () => {
  const d = window.__desk, B = d.brandPage, ed = d.editStep;
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const emit = (obj, snapshot) => window.__TAURI__.core.invoke('harness_report', { json: JSON.stringify(obj), progress: snapshot !== undefined, snapshot });
  const out = { steps: [] };
  const until = async (what, test, secs = 12) => { for (const end = Date.now() + secs * 1000; Date.now() < end;) { const x = await test(); if (x) return x; await wait(60); } throw Error(what); };
  const is = (what, ok, saw) => { if (!ok) throw Error(`${what}: ${JSON.stringify(saw)}`); out.steps.push(what); };
  const shot = async (n) => { await wait(500); await emit({ shot: n }, n); await wait(500); };
  const go = (area) => $(`#steps [data-step="${area}"]`).click();
  const seen = (s) => { const x = $(s); return !!x && getComputedStyle(x).display !== 'none' && x.getBoundingClientRect().width > 0; };
  const onTop = (s) => { const r = $(s).getBoundingClientRect(); return $(s).contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); };
  const id = 'P0000000-0000-4000-8000-000000000001';
  try {
    go('brand');
    await until('the built-in style is shown', () => B.state.brands.length === 1 && B.state.shown);
    is('the page is there, under the areas', seen('#brand-view') && onTop('#brand-view') && onTop('#steps [data-step="edit"]') && !seen('#rail'), 0);
    $('#brand-view .br-new').click();
    const preset = await until('ready-made ones are offered', () => $$('#brand-view .br-preset').find((b) => b.textContent.includes('Press')));
    await shot(1);
    preset.click();
    await until('one is added and opens', () => B.state.shown?.id === 'press' && B.state.look && !B.state.busy, 25);
    is('in its own typeface', [...document.fonts].some((f) => f.family.includes('Fraunces') && f.status === 'loaded'), [...document.fonts].map((f) => f.family));
    await wait(1200);
    await shot(4);
    const ta = $('#brand-view textarea');
    is('there is room to type', ta.clientHeight >= 20, ta.clientHeight);
    go('edit');
    await until('Edit is back', () => !seen('#brand-view') && !document.body.classList.contains('on-brand') && (seen('#videos-view') || seen('#edit-view')));
    is('and nothing keeps drawing', !B.state.drawing, 0);
    await d.openIn('edit', id);
    await until('a video opens', () => ed.state.S && ed.state.view === 'editor');
    ed.newEdit();
    const pick = await until('its brief offers the styles', () => $('.ev-brandrow select'));
    is('all that are ready', pick.options.length === 2, pick.options.length);
    await shot(2);
    await d.openIn('edit', null);
    await until('all videos', () => $('.ov-card'));
    for (const c of $$('.ov-check').slice(0, 3)) c.click();
    $$('.ov-bar button').find((b) => b.textContent.trim() === 'Edit…').click();
    await until('and so does the brief for several', () => $('.ov-brief .ev-brandrow select'));
    await shot(3);
    go('home');
    await wait(300);
    is('home is without it', !seen('#brand-view'), 0);
    $('#steps [data-step="brand"]').click();
    await until('and it opens again', () => seen('#brand-view') && B.state.shown);
    out.done = true;
  } catch (e) {
    out.error = `${e?.message || e} · ${JSON.stringify({ shown: B.state.shown?.id, brands: B.state.brands.map((b) => b.id), message: B.state.message })}`;
    await emit({ failed: out.error }, 9).catch(() => {});
  } finally { await emit(out); }
})();
