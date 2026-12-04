// The page's body editor: a contenteditable that reads and writes the plain-text body format in
// src/shared/doc.mjs (one block per line). Paragraphs, headings and subheadings are editable text;
// dividers and images are atomic blocks. Every change goes through the browser's editing commands
// (insertText / insertHTML / formatBlock / delete), so ⌘Z undoes it.

import { parseBody, serializeBlocks, clipboardForms, plainCopy } from '../shared/doc.mjs';

const TEXT = 3, ELEM = 1;
const BLOCK_TAGS = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'SECTION', 'ARTICLE',
  'HEADER', 'FOOTER', 'ASIDE', 'NAV', 'MAIN', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'DL', 'DT', 'DD', 'FIGURE', 'FIGCAPTION']);
const kindOfTag = (tag) => (tag === 'H1' ? 'h1' : /^H[2-6]$/.test(tag) ? 'h2' : null);
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---- Blocks <-> DOM ------------------------------------------------------------------------------

/** HTML for blocks, as the editor shows them (images get their pixels after insertion, see hydrate). */
export function blocksHTML(blocks) {
  return blocks.map((b) => {
    if (b.t === 'hr') return '<div class="blk hr" data-block="hr" contenteditable="false"><hr></div>';
    if (b.t === 'img') return `<figure class="blk img" data-block="img" data-hash="${b.hash}" data-ext="${b.ext}" data-alt="${esc(b.alt || '')}" contenteditable="false" draggable="true"><img alt="${esc(b.alt || '')}"></figure>`;
    const tag = b.t === 'h1' || b.t === 'h2' ? b.t : 'p';
    return `<${tag}>${b.text ? esc(b.text) : '<br>'}</${tag}>`;
  }).join('');
}

function atomicBlock(el) {
  const k = el.dataset?.block;
  if (k === 'hr' || el.tagName === 'HR') return { t: 'hr' };
  if ((k === 'img' || el.tagName === 'IMG') && /^[0-9a-f]{64}$/.test(el.dataset?.hash || '')) {
    return { t: 'img', hash: el.dataset.hash, ext: el.dataset.ext, alt: el.dataset.alt || '' };
  }
  if (k === 'img' || el.tagName === 'IMG') return { t: 'skip' };
  return null;
}

/**
 * Reads blocks back out of editor DOM (or a copied fragment, or pasted HTML with `html: true`, which
 * collapses whitespace the way a browser shows it). `<br>` and block elements end a line.
 */
export function readBlocks(root, { html = false, kind = 'p' } = {}) {
  const out = [];
  let line = null;
  const open = (t) => { line = { t, text: '' }; out.push(line); };
  const close = () => { line = null; };
  const skipTags = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'HEAD', 'TITLE', 'META', 'LINK', 'BUTTON', 'svg', 'SVG']);

  const walk = (node, t) => {
    for (const n of node.childNodes) {
      if (n.nodeType === TEXT) {
        let data = n.data.replace(/ /g, ' ');
        if (html) {
          data = data.replace(/\s+/g, ' ');
          if (!line) data = data.replace(/^ /, '');
          if (!data) continue;
        }
        data.split('\n').forEach((part, i) => {
          if (i > 0) { if (!line) open(t); close(); } // each newline ends a line, like <br>
          if (part) { if (!line) open(t); line.text += part; }
        });
      } else if (n.nodeType === ELEM) {
        if (skipTags.has(n.tagName) || n.classList?.contains('blk-ui')) continue;
        const a = atomicBlock(n);
        if (a) { close(); if (a.t !== 'skip') out.push(a); continue; }
        if (n.tagName === 'BR') { if (!line) open(t); close(); continue; }
        if (BLOCK_TAGS.has(n.tagName)) {
          close();
          const before = out.length;
          walk(n, kindOfTag(n.tagName) || (t !== 'p' ? t : 'p'));
          if (out.length === before && !html) out.push({ t: kindOfTag(n.tagName) || 'p', text: '' });
          close();
        } else walk(n, t);
      }
    }
  };
  walk(root, kind);
  if (html) for (const b of out) if (b.text !== undefined) b.text = b.text.replace(/ +$/, '');
  return out;
}

/** Pasted HTML -> blocks. Images with inline data come back as { t: 'data-img', src }. */
export function htmlToBlocks(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const imgs = [];
  for (const img of doc.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src)) {
      img.dataset.pasted = String(imgs.length);
      imgs.push(src);
    }
  }
  const out = [];
  let skipped = 0;
  // Mark pasted images so readBlocks treats them as atomic (they get a real hash once saved).
  for (const img of doc.querySelectorAll('img')) {
    if (img.dataset.pasted !== undefined) {
      const ph = doc.createElement('hr');
      ph.dataset.pasted = img.dataset.pasted;
      img.replaceWith(ph);
    } else { skipped++; img.remove(); }
  }
  for (const b of readBlocks(doc.body, { html: true })) out.push(b);
  // readBlocks turned image placeholders into dividers; put the images back in order.
  const hrs = [...doc.querySelectorAll('hr')];
  let k = 0;
  const result = [];
  for (const b of out) {
    if (b.t === 'hr') {
      const el = hrs[k++];
      if (el?.dataset.pasted !== undefined) { result.push({ t: 'data-img', src: imgs[Number(el.dataset.pasted)] }); continue; }
    }
    result.push(b);
  }
  // Leading/trailing empty lines from wrapper markup aren't part of what was copied.
  while (result.length && result[0].t === 'p' && !result[0].text) result.shift();
  while (result.length && result[result.length - 1].t === 'p' && !result[result.length - 1].text) result.pop();
  return { blocks: result, skipped };
}

export function dataURLBytes(src) {
  const b64 = src.slice(src.indexOf(',') + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// ---- The editor ------------------------------------------------------------------------------------

export class Editor {
  /**
   * @param {HTMLElement} root  the contenteditable element
   * @param {{ images: { url(hash, ext): Promise<string>, dataURL(hash): string|null, load(hash, ext): Promise<any> },
   *           saveImage(bytes): Promise<{hash, ext}|null>, onInput(text, e): void, onSkippedImages?(n): void,
   *           mode(): 'x'|'youtube', onDragImage?(img): void, onCopyImage?(img): void, toast?(text, kind): void }} opts
   */
  constructor(root, opts) {
    this.root = root;
    this.opts = opts;
    this._last = '';
    root.contentEditable = 'true';
    document.execCommand('defaultParagraphSeparator', false, 'p');
    root.addEventListener('input', (e) => this._onInput(e));
    // Bold, italic and the like can't be stored in the body format, so they aren't applied at all.
    root.addEventListener('beforeinput', (e) => { if (/^format(?!Block)/.test(e.inputType)) e.preventDefault(); });
    root.addEventListener('keydown', (e) => this._onKeydown(e));
    root.addEventListener('paste', (e) => this._onPaste(e));
    root.addEventListener('drop', (e) => this._onDrop(e));
    root.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
    for (const kind of ['copy', 'cut']) root.addEventListener(kind, (e) => this._onCopy(e, kind));
    root.addEventListener('mousedown', (e) => this._onMousedown(e));
    root.addEventListener('dragstart', (e) => {
      const fig = e.target.closest?.('figure.blk.img');
      if (!fig) return;
      e.preventDefault();
      this.opts.onDragImage?.({ hash: fig.dataset.hash, ext: fig.dataset.ext });
    });
    document.addEventListener('selectionchange', () => this._markSelectedFigure());
  }

  get readOnly() { return this.root.contentEditable !== 'true'; }
  set readOnly(v) { this.root.contentEditable = v ? 'false' : 'true'; }

  /** The body text, as stored. */
  getText() { return serializeBlocks(readBlocks(this.root)); }

  /** Replaces the content (no undo step); keeps the caret's line and column when asked. */
  setText(text, { keepCaret = false } = {}) {
    const caret = keepCaret ? this.caret() : null;
    this.root.innerHTML = blocksHTML(parseBody(text));
    this._last = text;
    this.root.toggleAttribute('data-empty', text === '');
    this.hydrate();
    if (caret) this.setCaret(caret.block, caret.offset);
  }

  /** Finishes atomic blocks: non-editable, and images get their pixels. */
  hydrate() {
    for (const el of this.root.querySelectorAll('[data-block]')) {
      if (el.parentNode !== this.root) this._liftToTop(el);
      el.setAttribute('contenteditable', 'false');
      el.classList.add('blk', el.dataset.block);
      if (el.dataset.block === 'img') {
        el.setAttribute('draggable', 'true');
        if (!el.querySelector('.blk-ui')) {
          const ui = document.createElement('div');
          ui.className = 'blk-ui';
          ui.innerHTML = '<button class="pill" data-act="copy">Copy</button><button class="pill" data-act="remove">Remove</button>';
          el.append(ui);
        }
        const img = el.querySelector('img') || el.insertBefore(document.createElement('img'), el.firstChild);
        if (!img.src) {
          this.opts.images.url(el.dataset.hash, el.dataset.ext)
            .then((url) => { img.src = url; el.classList.remove('missing'); })
            .catch(() => el.classList.add('missing'));
        }
      }
    }
    for (const img of this.root.querySelectorAll('img:not([data-block] img)')) img.remove(); // stray images (no stored bytes)
    if (!this.root.firstChild) this.root.innerHTML = '<p><br></p>';
  }

  /** An atomic block that ended up inside a paragraph is moved out next to it. */
  _liftToTop(el) {
    let top = el;
    while (top.parentNode && top.parentNode !== this.root) top = top.parentNode;
    if (!top.parentNode) return;
    top.after(el);
  }

  // ---- Caret ----------------------------------------------------------------------------------------

  /** The top-level block holding the caret (or null). */
  currentBlock() {
    const sel = getSelection();
    if (!sel.rangeCount || !this.root.contains(sel.anchorNode)) return null;
    let n = sel.anchorNode;
    if (n === this.root) return this.root.children[Math.min(sel.anchorOffset, this.root.children.length - 1)] || null;
    while (n && n.parentNode !== this.root) n = n.parentNode;
    return n?.nodeType === ELEM ? n : null;
  }

  currentKind() {
    const b = this.currentBlock();
    if (!b) return null;
    return b.dataset?.block || kindOfTag(b.tagName) || 'p';
  }

  caret() {
    const block = this.currentBlock();
    if (!block) return null;
    const sel = getSelection();
    const r = document.createRange();
    r.selectNodeContents(block);
    r.setEnd(sel.anchorNode, sel.anchorOffset);
    return { block: [...this.root.children].indexOf(block), offset: r.toString().length };
  }

  setCaret(blockIndex, offset = 0) {
    const kids = this.root.children;
    const block = kids[Math.max(0, Math.min(blockIndex, kids.length - 1))];
    if (!block) return;
    const sel = getSelection();
    const r = document.createRange();
    if (block.dataset.block) { r.setStartAfter(block); r.collapse(true); sel.removeAllRanges(); sel.addRange(r); return; }
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let left = offset, node;
    while ((node = walker.nextNode())) {
      if (left <= node.data.length) { r.setStart(node, left); r.collapse(true); sel.removeAllRanges(); sel.addRange(r); return; }
      left -= node.data.length;
    }
    r.selectNodeContents(block);
    r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
  }

  focusStart() { this.root.focus({ preventScroll: true }); this.setCaret(0, 0); }
  focusEnd() {
    this.root.focus({ preventScroll: true });
    const last = this.root.children.length - 1;
    this.setCaret(last, Infinity);
  }

  /** Caret rectangle in viewport coordinates (for keeping it in view). */
  caretRect() {
    const sel = getSelection();
    if (!sel.rangeCount || !this.root.contains(sel.anchorNode)) return null;
    const r = sel.getRangeAt(0).cloneRange();
    r.collapse(false);
    const rect = r.getClientRects()[0];
    if (rect && rect.height) return rect;
    return this.currentBlock()?.getBoundingClientRect() || null;
  }

  // ---- Formatting -----------------------------------------------------------------------------------

  /** Turns the caret's block into body text, a heading or a subheading (again = back to body text). */
  format(kind) {
    if (this.readOnly) return;
    const block = this.currentBlock();
    if (!block) { this.focusEnd(); }
    const cur = this.currentKind();
    if (cur === 'hr' || cur === 'img') return;
    const target = cur === kind && kind !== 'p' ? 'p' : kind;
    document.execCommand('formatBlock', false, target);
  }

  /** Inserts atomic blocks after the caret's block (or in place of an empty paragraph), then a fresh paragraph. */
  insertAtomic(blocks) {
    if (this.readOnly || !blocks.length) return;
    if (!this.root.contains(getSelection().anchorNode)) this.focusEnd();
    const block = this.currentBlock();
    const sel = getSelection();
    const r = document.createRange();
    const emptyText = block && !block.dataset.block && !block.textContent.trim();
    if (block && emptyText) r.selectNode(block);
    else if (block) { r.setStartAfter(block); r.collapse(true); }
    else { r.selectNodeContents(this.root); r.collapse(false); }
    sel.removeAllRanges();
    sel.addRange(r);
    const next = block?.nextElementSibling;
    const needPara = !next || next.dataset.block || emptyText;
    const before = new Set(this.root.querySelectorAll('[data-block]'));
    document.execCommand('insertHTML', false, blocksHTML(blocks) + (needPara ? '<p><br></p>' : ''));
    this.hydrate();
    // Caret goes to the paragraph after what was inserted.
    const last = [...this.root.querySelectorAll('[data-block]')].filter((el) => !before.has(el)).pop();
    const after = last?.nextElementSibling;
    if (after && !after.dataset.block) this.setCaret([...this.root.children].indexOf(after), 0);
    this._emit();
  }

  insertDivider() { this.insertAtomic([{ t: 'hr' }]); }
  insertImages(images) { this.insertAtomic(images.map((i) => ({ t: 'img', hash: i.hash, ext: i.ext, alt: '' }))); }

  /** Inserts blocks at the caret, merging text into the surrounding paragraph like a normal paste. */
  insertBlocks(blocks) {
    if (this.readOnly || !blocks.length) return;
    if (blocks.length === 1 && blocks[0].t === 'p') { document.execCommand('insertText', false, blocks[0].text); return; }
    document.execCommand('insertHTML', false, blocksHTML(blocks));
    this.hydrate();
    this._emit();
  }

  // ---- Events ---------------------------------------------------------------------------------------

  _emit(e) {
    const text = this.getText();
    this.root.toggleAttribute('data-empty', text === '');
    if (text === this._last) return;
    this._last = text;
    this.opts.onInput(text, e);
  }

  _onInput(e) {
    if (this.root.querySelector('[data-block]:not([contenteditable="false"]), [data-block] [data-block], p [data-block], h1 [data-block], h2 [data-block]')) this.hydrate();
    if (!this.root.firstChild) this.root.innerHTML = '<p><br></p>';
    // Markdown-style shortcuts: "# " heading, "## " subheading at the start of a line.
    if (e.inputType === 'insertText' && e.data === ' ') {
      const block = this.currentBlock();
      const c = this.caret();
      if (block?.tagName === 'P' && c) {
        const t = block.textContent;
        const kind = t.startsWith('## ') && c.offset === 3 ? 'h2' : t.startsWith('# ') && c.offset === 2 ? 'h1' : null;
        if (kind) {
          const sel = getSelection();
          this.setCaret(c.block, 0);
          sel.modify('extend', 'forward', 'character');
          for (let i = 1; i < c.offset; i++) sel.modify('extend', 'forward', 'character');
          document.execCommand('delete');
          document.execCommand('formatBlock', false, kind);
        }
      }
    }
    this._emit(e);
  }

  _onKeydown(e) {
    if (e.metaKey && !e.altKey && /^[bu]$/i.test(e.key)) { e.preventDefault(); return; } // no inline styles
    // "---" then Return makes a divider.
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.altKey) {
      const block = this.currentBlock();
      if (block?.tagName === 'P' && block.textContent.trim() === '---') {
        e.preventDefault();
        const r = document.createRange();
        r.selectNodeContents(block);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        document.execCommand('delete');
        this.insertDivider();
        return;
      }
    }
    // A selected image or divider: Backspace/Delete removes it.
    const fig = this._selectedAtomic();
    if (fig && (e.key === 'Backspace' || e.key === 'Delete')) {
      e.preventDefault();
      this._removeAtomic(fig);
    }
  }

  _selectedAtomic() {
    const sel = getSelection();
    if (!sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (r.startContainer === this.root && r.endOffset - r.startOffset === 1) {
      const n = this.root.childNodes[r.startOffset];
      if (n?.dataset?.block) return n;
    }
    return null;
  }

  _removeAtomic(el) {
    const r = document.createRange();
    r.selectNode(el);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    document.execCommand('delete');
    this.hydrate();
    this._emit();
  }

  _markSelectedFigure() {
    const sel = this._selectedAtomic();
    for (const el of this.root.querySelectorAll('[data-block].selected')) if (el !== sel) el.classList.remove('selected');
    sel?.classList.add('selected');
  }

  _onMousedown(e) {
    const btn = e.target.closest?.('.blk-ui button');
    const atom = e.target.closest?.('[data-block]');
    if (btn && atom) {
      e.preventDefault();
      if (btn.dataset.act === 'remove') this._removeAtomic(atom);
      if (btn.dataset.act === 'copy') this.opts.onCopyImage?.({ hash: atom.dataset.hash, ext: atom.dataset.ext });
      return;
    }
    if (atom && e.detail === 1) {
      // Select the whole image/divider, so Backspace or ⌘C acts on it (dragging still starts a drag).
      const r = document.createRange();
      r.selectNode(atom);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      if (atom.dataset.block === 'hr') e.preventDefault();
    }
  }

  /** Blocks in the current selection (a selection inside one heading stays a heading). */
  selectionBlocks() {
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const div = document.createElement('div');
    div.append(range.cloneContents());
    const startBlock = this._topOf(range.startContainer), endBlock = this._topOf(range.endContainer);
    const kind = startBlock && startBlock === endBlock ? kindOfTag(startBlock.tagName) || 'p' : 'p';
    return readBlocks(div, { kind });
  }

  _topOf(n) {
    while (n && n.parentNode !== this.root) n = n.parentNode;
    return n?.nodeType === ELEM ? n : null;
  }

  _onCopy(e, kind) {
    const blocks = this.selectionBlocks();
    if (!blocks) return;
    e.preventDefault();
    const forms = clipboardForms(blocks, { imageSrc: (b) => this.opts.images.dataURL(b.hash) });
    e.clipboardData.setData('text/plain', this.opts.mode() === 'youtube' ? plainCopy(serializeBlocks(blocks)) : forms.plain);
    e.clipboardData.setData('text/html', forms.html);
    e.clipboardData.setData('application/x-content-desk', serializeBlocks(blocks));
    if (kind === 'cut' && !this.readOnly) { document.execCommand('delete'); this.hydrate(); this._emit(); }
  }

  async _onPaste(e) {
    if (this.readOnly) return;
    const dt = e.clipboardData;
    e.preventDefault();
    const own = dt.getData('application/x-content-desk');
    if (own) { this.insertBlocks(parseBody(own)); return; }
    const html = dt.getData('text/html');
    const text = dt.getData('text/plain');
    const files = [...dt.files].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (files.length && !text.trim()) { await this._insertFiles(files); return; }
    if (html && /<(h[1-6]|hr|img|p|div|br|li)\b/i.test(html)) {
      const { blocks, skipped } = htmlToBlocks(html);
      const saved = getSelection().rangeCount ? getSelection().getRangeAt(0).cloneRange() : null;
      const out = [];
      let failed = 0;
      for (const b of blocks) {
        if (b.t !== 'data-img') { out.push(b); continue; }
        const img = await this.opts.saveImage(dataURLBytes(b.src)).catch(() => null);
        if (img) out.push({ t: 'img', ...img, alt: '' }); else failed++;
      }
      if (saved) { getSelection().removeAllRanges(); getSelection().addRange(saved); }
      this.insertBlocks(out);
      if (skipped + failed) this.opts.onSkippedImages?.(skipped + failed);
      return;
    }
    this.insertBlocks(parseBody(text));
  }

  async _onDrop(e) {
    const files = [...(e.dataTransfer?.files || [])].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!files.length || this.readOnly) return;
    e.preventDefault();
    const pos = document.caretRangeFromPoint(e.clientX, e.clientY);
    if (pos) { getSelection().removeAllRanges(); getSelection().addRange(pos); }
    await this._insertFiles(files);
  }

  async _insertFiles(files) {
    const saved = getSelection().rangeCount ? getSelection().getRangeAt(0).cloneRange() : null;
    const images = [];
    for (const f of files) {
      const img = await this.opts.saveImage(new Uint8Array(await f.arrayBuffer())).catch(() => null);
      if (img) images.push(img);
    }
    this.root.focus();
    if (saved && this.root.contains(saved.startContainer)) { getSelection().removeAllRanges(); getSelection().addRange(saved); }
    this.insertImages(images);
  }
}
