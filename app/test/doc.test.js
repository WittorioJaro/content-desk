'use strict';
// The body format (src/shared/doc.mjs): headings, dividers, images, and what gets copied out.
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/shared/doc.mjs');
const M = require('../src/core/model');

const H = 'a'.repeat(64);

test('doc: plain text written before the format parses to paragraphs and serializes back unchanged', () => {
  for (const t of ['', 'one line', 'First.\n\nSecond.\n  \n\n\nThird\nwith a soft break.  \n', 'a\n\n\n', '#hashtag stays text', '--- not a divider']) {
    assert.equal(D.serializeBlocks(D.parseBody(t)), t);
    if (t !== '#hashtag stays text' && t !== '--- not a divider') continue;
    assert.ok(D.parseBody(t).every((b) => b.t === 'p'));
  }
});

test('doc: headings, subheadings, dividers and images, one block per line', () => {
  const body = `# Heading\nIntro.\n## Sub\n---\n![a cat](wd-image:${H}.jpg)\n\nEnd.`;
  const blocks = D.parseBody(body);
  assert.deepEqual(blocks.map((b) => b.t), ['h1', 'p', 'h2', 'hr', 'img', 'p', 'p']);
  assert.deepEqual(blocks[4], { t: 'img', alt: 'a cat', hash: H, ext: 'jpg' });
  assert.equal(D.serializeBlocks(blocks), body);
  assert.equal(D.parseLine('# # not sub').text, '# not sub');
  assert.equal(D.parseLine(`![x](wd-image:${H}.exe)`).t, 'p', 'only image types we keep');
  assert.deepEqual(D.bodyImages(`${body}\n![](wd-image:${H}.jpg)`), [{ hash: H, ext: 'jpg' }]);
});

test('doc: words count headings, never markup or image references', () => {
  const body = `# Rivers bend\n---\n![](wd-image:${H}.png)\nWater is patient.`;
  assert.equal(M.wordCount(body), 5);
  assert.equal(D.plainText(body), 'Rivers bend\nWater is patient.');
});

test('doc: images are recognised by their bytes', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const jpg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const webp = new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ');
  assert.equal(D.sniffImage(png).ext, 'png');
  assert.equal(D.sniffImage(jpg).ext, 'jpg');
  assert.equal(D.sniffImage(webp).ext, 'webp');
  assert.equal(D.sniffImage(new TextEncoder().encode('<svg onload=alert(1)>')), null);
});

test('clipboard: blank lines between paragraphs become single paragraph breaks', () => {
  const f = D.clipboardForms(D.parseBody('First <para>.\n\nSecond & more.\n  \n\n\nThird\nwith a soft break.  \n'));
  assert.equal(f.plain, 'First <para>.\nSecond & more.\nThird\nwith a soft break.');
  assert.equal(f.html, '<p>First &lt;para&gt;.</p><p>Second &amp; more.</p><p>Third<br>with a soft break.</p>');
  assert.equal(D.clipboardForms(D.parseBody('a\r\n\r\nb')).plain, 'a\nb');
  // No blank lines anywhere: every line is its own paragraph.
  assert.equal(D.clipboardForms(D.parseBody('line one\nline two')).html, '<p>line one</p><p>line two</p>');
});

test('clipboard: headings, subheadings, dividers and images keep their structure', () => {
  const body = `# Why rivers bend\n\nWater is patient.\n\n## The slow part\nStone gives way.\n---\n![bend](wd-image:${H}.png)\nEnd.`;
  const f = D.clipboardForms(D.parseBody(body), { imageSrc: (b) => `data:image/png;base64,${b.hash.slice(0, 4)}` });
  assert.equal(f.html, '<h1>Why rivers bend</h1><p>Water is patient.</p><h2>The slow part</h2><p>Stone gives way.</p><hr>'
    + '<img src="data:image/png;base64,aaaa" alt="bend"><p>End.</p>');
  assert.equal(f.plain, 'Why rivers bend\nWater is patient.\nThe slow part\nStone gives way.\nEnd.');
  assert.doesNotMatch(D.clipboardForms(D.parseBody(body)).html, /<img/, 'images without bytes are left out');
});

test('clipboard: plain copy for YouTube keeps the text as written, without markup', () => {
  assert.equal(D.plainCopy(`# Hook\n\nIntro line\n---\n![](wd-image:${H}.png)\n\n\n\nOutro  `), 'Hook\n\nIntro line\n\nOutro');
});
