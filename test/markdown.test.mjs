import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../ui/lib/markdown.js';

test('renderMarkdown renders GFM tables with column alignments and inline formatting', () => {
  const md = [
    '| Feature | Status | Score |',
    '| :--- | :---: | ---: |',
    '| **Parallel Tools** | `Active` | 100% |',
    '| ~~Legacy Loop~~ | Replaced | 0% |',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /<div class="md-table-wrap"><table class="md-table">/);
  assert.match(html, /<th>Feature<\/th>/);
  assert.match(html, /<th style="text-align:center">Status<\/th>/);
  assert.match(html, /<th style="text-align:right">Score<\/th>/);
  assert.match(html, /<td><strong>Parallel Tools<\/strong><\/td>/);
  assert.match(html, /<td style="text-align:center"><code class="inline-code">Active<\/code><\/td>/);
  assert.match(html, /<td><del>Legacy Loop<\/del><\/td>/);
});

test('renderMarkdown highlights code syntax safely without introducing XSS', () => {
  const md = [
    '```js',
    'const x = "<script>alert(1)</script>"; // unsafe string',
    'export async function run(n) {',
    '  return n + 42;',
    '}',
    '```',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /class="tok-keyword">const<\/span>/);
  assert.match(html, /class="tok-string">&quot;&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot;<\/span>/);
  assert.match(html, /class="tok-comment">\/\/ unsafe string<\/span>/);
  assert.match(html, /class="tok-number">42<\/span>/);
  assert.doesNotMatch(html, /<script>/i);
});

test('renderMarkdown renders LaTeX math blocks & inline formulas while leaving plain currency prices intact', () => {
  const md = [
    'This tier costs $0 local or $20 per month compared to $4.99 API credits.',
    '',
    'Energy scales cleanly with $E = mc^2$ and throughput $\\frac{tokens}{sec}$.',
    '',
    '$$T_{total} = \\frac{P + G}{B} + \\sqrt{N}$$',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /\$0 local or \$20 per month compared to \$4\.99/);
  assert.match(html, /class="math-inline">E = mc<sup>2<\/sup><\/span>/);
  assert.match(html, /class="math-frac"><span class="math-num">tokens<\/span><span class="math-den">sec<\/span><\/span>/);
  assert.match(html, /<div class="math-block">T<sub>total<\/sub>/);
  assert.match(html, /class="math-sqrt">/);
});

test('renderMarkdown renders GitHub callouts and artifact canvas buttons safely', () => {
  const md = [
    '> [!TIP] Keep Deep Think Off for quick local tool loops.',
    '> Swap stays low when under 8k context.',
    '',
    '```html',
    '<div>Hello &amp; <script>bad()</script></div>',
    '```',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /class="md-callout md-callout-tip"/);
  assert.match(html, /class="md-callout-title">Tip<\/div>/);
  assert.match(html, /class="open-artifact-btn" data-lang="html"/);
  assert.match(html, /class="artifact-card-trigger open-artifact-btn"/);
  assert.doesNotMatch(html, /<script>bad/i);
});

test('renderMarkdown renders task list checkboxes, file:// links, and auto-linked URLs safely', () => {
  const md = [
    '- [x] Completed task with [Local File](file:///Users/test/notes.md)',
    '- [ ] Pending item at https://github.com/Thush099/LocalGravity',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /<li class="md-task-item"><input type="checkbox" class="md-task-cb" disabled checked \/>/);
  assert.match(html, /<li class="md-task-item"><input type="checkbox" class="md-task-cb" disabled \/>/);
  assert.match(html, /href="file:\/\/\/Users\/test\/notes\.md"/);
  assert.match(html, /href="https:\/\/github\.com\/Thush099\/LocalGravity"/);
});

const plain = (md) => renderMarkdown(md).replace(/ (?:class|data-code|data-lang)="[^"]*"/g, '');

test('numbered lists keep their numbers across blank lines, bullets and code', () => {
  assert.equal(plain('1. One\n\n2. Two\n\n3. Three'), '<ol><li>One</li><li>Two</li><li>Three</li></ol>');
  assert.equal(
    plain('1. One\n   - a\n2. Two\n   - b'),
    '<ol><li>One</li></ol><ul><li>a</li></ul><ol start="2"><li>Two</li></ol><ul><li>b</li></ul>'
  );
  assert.match(plain('1. Run:\n```bash\nnpm test\n```\n2. Then this'), /<ol start="2"><li>Then this<\/li><\/ol>$/);
  assert.equal(plain('- a\n\n- b\n\ntext'), '<ul><li>a</li><li>b</li></ul><p>text</p>');
});

test('a code fence is recognised with any language tag, title, space or indentation', () => {
  for (const [open, lang] of [
    ['```c#', 'c#'],
    ['``` python', 'python'],
    ['```js title="a.js"', 'js'],
    ['```src/foo.py', 'src/foo.py'],
    ['```', 'text'],
  ]) {
    const html = plain(`${open}\nint x = 1;\n\`\`\`\nAfter **bold**`);
    assert.match(html, new RegExp(`<div><div><span>${lang.replace(/[.#/]/g, '\\$&')}</span>`), open);
    assert.match(html, /<p>After <strong>bold<\/strong><\/p>$/, `${open} must not swallow the text after it`);
  }
  const step = plain('1. Run:\n   ```bash\n   npm test\n     --watch\n   ```\n2. Done');
  assert.ok(!step.includes('```'), 'an indented fence must not show its backticks');
  assert.match(renderMarkdown('  ```text\n  a\n    b\n  ```'), /data-code="a\n  b"/, 'the fence indentation is not part of the code');
});

test('a longer fence can show a shorter one inside it', () => {
  const html = renderMarkdown('````md\n```js\nx\n```\n````\nAfter');
  assert.match(html, /data-code="```js\nx\n```"/);
  assert.match(html, /<p class="md-p">After<\/p>$/);
});

test('code and maths inside a link label are drawn, and typed control characters are not', () => {
  assert.match(
    renderMarkdown('See [`fs.readFile`](https://nodejs.org/api)'),
    /<a href="https:\/\/nodejs\.org\/api"[^>]*><code class="inline-code">fs\.readFile<\/code><\/a>/
  );
  assert.ok(!renderMarkdown('a \u0000SLOT0\u0000 b `c`').includes('undefined'));
  assert.equal(plain('x \u0000SLOT7\u0000'), '<p>x SLOT7</p>');
});

test('links keep brackets that belong to them and leave the full stop outside', () => {
  const url = 'https://en.wikipedia.org/wiki/Foo_(bar)';
  assert.match(renderMarkdown(`[Foo](${url}) and`), /href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)"[^>]*>Foo<\/a> and/);
  assert.match(renderMarkdown(`(see ${url}).`), /href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)"[^>]*>[^<]*<\/a>\)\./);
  assert.match(renderMarkdown('Go to https://example.com/a.b. Then'), /href="https:\/\/example\.com\/a\.b"[^>]*>https:\/\/example\.com\/a\.b<\/a>\. Then/);
  assert.match(renderMarkdown('https://x.com/?a=1&b=2, ok'), /href="https:\/\/x\.com\/\?a=1&amp;b=2"[^>]*>[^<]*<\/a>, ok/);
});

test('model text cannot break out of a link or run a script', () => {
  for (const md of [
    '[x](javascript:alert(1))',
    '[x](https://a.com/"onmouseover="alert(1))',
    '[<img src=x onerror=alert(1)>](https://a.com)',
    '```"><img src=x>\ncode\n```',
    'https://a.com/"><img src=x>',
    'https://a.com/`x onclick=alert(1) y`',
    '[x](https://a.com/`x onclick=alert(1) y`)',
    'https://a.com/$x$',
  ]) {
    const html = renderMarkdown(md);
    for (const [, href] of html.matchAll(/href="([^"]*)"/g)) assert.doesNotMatch(href, /[<\0]/, 'no markup inside an address');
    assert.ok(!/<img|href="javascript|" ?onmouseover=/i.test(html), html);
  }
});
