// Screen recordings of things mentioned in the video.
//
// Web (the reliable one): a scripted browser session captured frame by frame (not in real time), so scrolls and
// cursor moves are perfectly smooth at the output frame rate. A drawn cursor shows where attention goes.
//   actions: [
//     { "do": "goto", "url": "https://supabase.com" },          // loads, then holds 0.5 s
//     { "do": "wait", "s": 1 },                                   // hold
//     { "do": "scroll", "to": 1200 | "#pricing" | "text=Pricing", "s": 2 },
//     { "do": "move", "to": "text=Start your project", "s": 0.8 },
//     { "do": "click", "to": "text=Start your project" },         // ripple + real click
//     { "do": "type", "to": "input[name=q]", "text": "hello", "s": 1.2 },
//     { "do": "zoom", "to": "#hero h1", "scale": 1.4, "s": 1.2 }, // camera push toward an element (CSS zoom)
//     { "do": "dismiss" }                                         // best effort: closes cookie banners
//   ]
// Native apps (best effort): records a window of a running app for N seconds with macOS screencapture. Needs
// Screen Recording permission for the app that runs the agent (System Settings › Privacy & Security).
//
// `frame` puts any recording on the brand background in a rounded screen block (the house way to show UI).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { FFMPEG, must, run, UserError, writeJSON } from './util.mjs';
import { probe } from './media.mjs';

const CURSOR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><path d="M6 3.5v19.2l5-4.7 3.2 7.3 3.3-1.4-3.2-7.2h6.9z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>`;

const easeInOut = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);

async function launch() {
  const { chromium } = await import('playwright');
  try { return await chromium.launch({ headless: true }); } catch {
    return chromium.launch({ channel: 'chrome', headless: true });
  }
}

/** Records a scripted web session to <dir>/recording.mp4. */
export async function recordWeb(dir, { actions, width = 1920, height = 1080, scale = 2, fps = 30, log = () => {} }) {
  if (!Array.isArray(actions) || !actions.length) throw new UserError('screen record needs --actions (a JSON list, see the skill)');
  if (actions[0].do !== 'goto') throw new UserError('the first action must be { "do": "goto", "url": ... }');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, 'recording.mp4');
  const browser = await launch();
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: 'dark' });
  const W = width * scale, H = height * scale;
  const ff = spawn(FFMPEG(), ['-hide_banner', '-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', '-',
    '-vf', `scale=${W}:${H}:flags=lanczos,format=yuv420p`, '-c:v', 'h264_videotoolbox', '-b:v', '40M', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', out], { stdio: ['pipe', 'ignore', 'pipe'] });
  let ffErr = '';
  ff.stderr.on('data', (d) => { ffErr += d; });
  const ffDone = new Promise((res, rej) => ff.on('close', (c) => (c === 0 ? res() : rej(new Error('ffmpeg: ' + ffErr.slice(-500))))));
  let cursor = { x: width * 0.6, y: height * 0.55 }, frames = 0, zoom = { s: 1, x: 0.5, y: 0.5 };
  const installCursor = async () => {
    await page.evaluate(({ svg, c }) => {
      if (document.getElementById('__cd_cursor')) return;
      const d = document.createElement('div');
      d.id = '__cd_cursor';
      d.innerHTML = svg + '<i></i>';
      d.style.cssText = `position:fixed;left:${c.x}px;top:${c.y}px;z-index:2147483647;pointer-events:none;width:28px;height:28px;margin:-3px 0 0 -6px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))`;
      const r = d.querySelector('i');
      r.style.cssText = 'position:absolute;left:-12px;top:-12px;width:36px;height:36px;border-radius:50%;border:2.5px solid #ff7a3c;opacity:0;transform:scale(.4)';
      document.documentElement.appendChild(d);
    }, { svg: CURSOR_SVG, c: cursor });
  };
  const setCursor = (x, y, ripple = -1) => page.evaluate(({ x, y, ripple }) => {
    const d = document.getElementById('__cd_cursor'); if (!d) return;
    d.style.left = `${x}px`; d.style.top = `${y}px`;
    const r = d.querySelector('i');
    if (ripple >= 0) { r.style.opacity = String(Math.max(0, 1 - ripple)); r.style.transform = `scale(${0.4 + ripple * 0.9})`; } else r.style.opacity = '0';
  }, { x, y, ripple });
  const setZoom = (z) => page.evaluate(({ s, x, y }) => {
    const el = document.documentElement;
    el.style.transformOrigin = `${x * 100}% ${y * 100}%`; el.style.transform = s === 1 ? '' : `scale(${s})`;
  }, z);
  const shoot = async () => {
    const buf = await page.screenshot({ type: 'jpeg', quality: 92, animations: 'allow' });
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    frames++;
  };
  const hold = async (s) => { for (let i = 0, n = Math.round(s * fps); i < n; i++) await shoot(); };
  const target = async (to) => {
    if (typeof to === 'number') return { y: to };
    const loc = page.locator(to).first();
    await loc.waitFor({ state: 'attached', timeout: 8000 }).catch(() => { throw new UserError(`screen record: can't find "${to}" on the page`); });
    const box = await loc.boundingBox();
    if (!box) throw new UserError(`screen record: "${to}" is not visible`);
    return { el: loc, box, x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  try {
    for (const a of actions) {
      const s = Math.max(0, a.s ?? 0);
      log(`screen: ${a.do} ${a.url || a.to || ''}`);
      if (a.do === 'goto') {
        await page.goto(a.url, { waitUntil: 'networkidle', timeout: 45000 }).catch(() => page.waitForLoadState('load'));
        await page.waitForTimeout(600);
        await installCursor();
        await hold(a.s ?? 0.5);
      } else if (a.do === 'dismiss') {
        for (const sel of ['button:has-text("Accept")', 'button:has-text("Accept all")', 'button:has-text("Got it")', 'button:has-text("I agree")', 'button:has-text("Allow all")', '[aria-label="Close"]']) {
          const b = page.locator(sel).first();
          if (await b.isVisible().catch(() => false)) { await b.click({ timeout: 2000 }).catch(() => {}); await page.waitForTimeout(300); break; }
        }
      } else if (a.do === 'wait') {
        await hold(s || 1);
      } else if (a.do === 'scroll') {
        const from = await page.evaluate(() => scrollY);
        let to;
        if (typeof a.to === 'number') to = a.to;
        else { const t = await target(a.to); to = from + t.box.y - height * (a.offset ?? 0.2); }
        const max = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
        to = Math.max(0, Math.min(max, to));
        const n = Math.max(1, Math.round((s || 1.5) * fps));
        for (let i = 1; i <= n; i++) { await page.evaluate((y) => scrollTo(0, y), from + (to - from) * easeInOut(i / n)); await shoot(); }
      } else if (a.do === 'move' || a.do === 'hover') {
        const t = await target(a.to);
        const n = Math.max(1, Math.round((s || 0.8) * fps)), c0 = { ...cursor };
        for (let i = 1; i <= n; i++) {
          const k = easeInOut(i / n);
          cursor = { x: c0.x + (t.x - c0.x) * k, y: c0.y + (t.y - c0.y) * k - Math.sin(Math.PI * k) * 30 };
          await setCursor(cursor.x, cursor.y); await shoot();
        }
        if (a.do === 'hover') { await page.mouse.move(cursor.x, cursor.y); await hold(0.4); }
      } else if (a.do === 'click') {
        if (a.to != null) {
          const t = await target(a.to);
          if (Math.hypot(t.x - cursor.x, t.y - cursor.y) > 4) {
            const n = Math.round(0.6 * fps), c0 = { ...cursor };
            for (let i = 1; i <= n; i++) { const k = easeInOut(i / n); cursor = { x: c0.x + (t.x - c0.x) * k, y: c0.y + (t.y - c0.y) * k }; await setCursor(cursor.x, cursor.y); await shoot(); }
          }
        }
        for (let i = 0; i < 6; i++) { await setCursor(cursor.x, cursor.y, i / 6); await shoot(); }
        await page.mouse.click(cursor.x, cursor.y);
        await page.waitForTimeout(500);
        await installCursor();
        await setCursor(cursor.x, cursor.y);
        await hold(s || 0.6);
      } else if (a.do === 'type') {
        const t = await target(a.to);
        await t.el.click();
        const text = String(a.text || ''), n = Math.max(text.length, Math.round((s || 1.2) * fps));
        let typed = 0;
        for (let i = 1; i <= n; i++) {
          const want = Math.round((i / n) * text.length);
          if (want > typed) { await page.keyboard.type(text.slice(typed, want)); typed = want; }
          await shoot();
        }
        if (a.enter) { await page.keyboard.press('Enter'); await page.waitForTimeout(800); await installCursor(); }
      } else if (a.do === 'zoom') {
        const t = a.to ? await target(a.to) : { x: width / 2, y: height / 2 };
        const z1 = { s: a.scale || 1.4, x: t.x / width, y: t.y / height }, z0 = { ...zoom };
        const n = Math.max(1, Math.round((s || 1.2) * fps));
        for (let i = 1; i <= n; i++) {
          const k = easeInOut(i / n);
          zoom = { s: z0.s + (z1.s - z0.s) * k, x: z0.x + (z1.x - z0.x) * k, y: z0.y + (z1.y - z0.y) * k };
          await setZoom(zoom); await shoot();
        }
      } else if (a.do === 'unzoom') {
        const z0 = { ...zoom }, n = Math.max(1, Math.round((s || 0.8) * fps));
        for (let i = 1; i <= n; i++) { const k = easeInOut(i / n); zoom = { ...z0, s: z0.s + (1 - z0.s) * k }; await setZoom(zoom); await shoot(); }
      } else {
        throw new UserError(`screen record: unknown action "${a.do}"`);
      }
    }
  } finally {
    ff.stdin.end();
    await browser.close().catch(() => {});
  }
  await ffDone;
  const meta = { kind: 'web', url: actions[0].url, actions, fps, frames, duration: frames / fps, width: W, height: H, file: out, recordedAt: new Date().toISOString() };
  writeJSON(path.join(dir, 'screen.json'), meta);
  return meta;
}

/** Native app window, real time, for `seconds` (macOS screencapture). Optional AppleScript runs meanwhile. */
export async function recordNative(dir, { app, seconds = 8, script }) {
  fs.mkdirSync(dir, { recursive: true });
  const raw = path.join(dir, 'native.mov'), out = path.join(dir, 'recording.mp4');
  await run('/usr/bin/open', ['-a', app]);
  await new Promise((r) => setTimeout(r, 1500));
  const b = await run('/usr/bin/osascript', ['-e', `tell application "System Events" to tell (first process whose name is "${app}") to get {position, size} of front window`]);
  const nums = b.stdout.match(/-?\d+/g)?.map(Number);
  if (!nums || nums.length < 4) throw new UserError(`Couldn't find a window of "${app}" (is it running, and does the agent's app have Accessibility permission?)`);
  const [x, y, w, h] = nums;
  const rec = run('/usr/sbin/screencapture', ['-v', '-V', String(seconds), '-R', `${x},${y},${w},${h}`, '-x', raw]);
  if (script) { await new Promise((r) => setTimeout(r, 400)); await run('/usr/bin/osascript', ['-e', script]); }
  const r = await rec;
  if (r.code !== 0 || !fs.existsSync(raw)) throw new UserError(`screencapture failed (Screen Recording permission?): ${r.stderr.trim()}`);
  await must(FFMPEG(), ['-v', 'error', '-y', '-i', raw, '-vf', 'fps=30,format=yuv420p', '-c:v', 'h264_videotoolbox', '-b:v', '30M', out]);
  const pr = await probe(out);
  const meta = { kind: 'native', app, duration: pr.duration, width: pr.video.width, height: pr.video.height, file: out, recordedAt: new Date().toISOString() };
  writeJSON(path.join(dir, 'screen.json'), meta);
  return meta;
}

/**
 * The brand's screen block: the recording scaled into a rounded frame (16 px radius at 1080p, hairline border,
 * deep shadow) over the network background loop, with a slow push-in. Writes <dir>/framed.mp4 at W x H.
 */
export async function frameRecording(dir, kit, { W = 3840, H = 2160, push = 0.04, fps = 30 } = {}) {
  const rec = path.join(dir, 'recording.mp4');
  if (!fs.existsSync(rec)) throw new UserError(`No recording in ${dir}`);
  const pr = await probe(rec);
  const s = W / 1920;
  const ar = pr.video.width / pr.video.height;
  let bw = Math.round(1560 * s), bh = Math.round(bw / ar);
  if (bh > 880 * s) { bh = Math.round(880 * s); bw = Math.round(bh * ar); }
  bw -= bw % 2; bh -= bh % 2;
  const r = 16 * s, pad = Math.round(80 * s);
  // mask (rounded rect) and frame (shadow + hairline) as PNGs
  const mask = createCanvas(bw, bh), m = mask.getContext('2d');
  m.fillStyle = '#fff'; m.beginPath(); m.roundRect(0, 0, bw, bh, r); m.fill();
  const maskFile = path.join(dir, 'mask.png'); fs.writeFileSync(maskFile, await mask.encode('png'));
  const fr = createCanvas(bw + pad * 2, bh + pad * 2), f = fr.getContext('2d');
  f.shadowColor = 'rgba(0,0,0,.55)'; f.shadowBlur = 60 * s; f.shadowOffsetY = 20 * s;
  f.fillStyle = '#121110'; f.beginPath(); f.roundRect(pad, pad, bw, bh, r); f.fill();
  const frameFile = path.join(dir, 'frame.png'); fs.writeFileSync(frameFile, await fr.encode('png'));
  const border = createCanvas(bw, bh), b = border.getContext('2d');
  b.strokeStyle = 'rgba(239,233,225,.12)'; b.lineWidth = s; b.beginPath(); b.roundRect(s / 2, s / 2, bw - s, bh - s, r); b.stroke();
  const borderFile = path.join(dir, 'border.png'); fs.writeFileSync(borderFile, await border.encode('png'));
  const out = path.join(dir, 'framed.mp4');
  const D = pr.duration;
  const bg = kit.backgroundLoop;
  const totalFrames = Math.max(1, Math.round(D * fps));
  // Sub-pixel cubic perspective zoom avoids 2 px integer scale quantization jitter on crisp UI text.
  const pre = `st(0,1+${push}*clip(in/${totalFrames},0,1));`;
  const px0 = `'${pre}W/2-W/ld(0)/2'`, py0 = `'${pre}H/2-H/ld(0)/2'`;
  const px1 = `'${pre}W/2+W/ld(0)/2'`, py1 = `'${pre}H/2+H/ld(0)/2'`;
  const pushFilter = push > 0
    ? `format=yuv444p10le,perspective=x0=${px0}:y0=${py0}:x1=${px1}:y1=${py0}:x2=${px0}:y2=${py1}:x3=${px1}:y3=${py1}:interpolation=cubic:sense=source:eval=frame,format=yuv420p`
    : 'format=yuv420p';
  await must(FFMPEG(), ['-hide_banner', '-v', 'error', '-y',
    ...(fs.existsSync(bg) ? ['-stream_loop', '-1', '-i', bg] : ['-f', 'lavfi', '-i', `color=c=0x202428:s=${W}x${H}:r=${fps}:d=${D}`]), '-i', rec, '-loop', '1', '-i', maskFile, '-loop', '1', '-i', frameFile, '-loop', '1', '-i', borderFile,
    '-filter_complex', [
      `[0:v]fps=${fps},scale=${W}:${H},trim=duration=${D.toFixed(3)},setpts=PTS-STARTPTS,format=yuv420p,colorchannelmixer=rr=.7:gg=.7:bb=.7[bg]`,
      `[1:v]fps=${fps},scale=${bw}:${bh}:flags=lanczos,format=rgba[rv]`,
      `[2:v]format=gray,scale=${bw}:${bh}[mk]`,
      `[rv][mk]alphamerge[rm]`,
      `[rm][4:v]overlay=0:0:format=auto[rb]`,
      `[3:v]format=rgba[fr]`,
      `[bg][fr]overlay=(W-w)/2:(H-h)/2+${Math.round(12 * s)}[b1]`,
      `[b1][rb]overlay=(W-w)/2:(H-h)/2:shortest=1,${pushFilter}[out]`,
    ].join(';'),
    '-map', '[out]', '-t', D.toFixed(3), '-c:v', 'h264_videotoolbox', '-b:v', W >= 3000 ? '40M' : '16M', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', out]);
  for (const f2 of [maskFile, frameFile, borderFile]) fs.rmSync(f2, { force: true });
  return { file: out, duration: D };
}
