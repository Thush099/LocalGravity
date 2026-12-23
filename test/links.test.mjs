import test from 'node:test';
import assert from 'node:assert/strict';
import { localLinkAction } from '../ui/lib/links.js';

test('links the Mac app cannot open itself are handed to macOS', () => {
  assert.deepEqual(localLinkAction('file:///Users/me/My%20notes.md'), { type: 'revealInFinder', path: '/Users/me/My notes.md' });
  assert.deepEqual(localLinkAction('http://localhost:3000/a?b=1'), { type: 'openExternal', url: 'http://localhost:3000/a?b=1' });
  assert.deepEqual(localLinkAction('http://127.0.0.1:8080/'), { type: 'openExternal', url: 'http://127.0.0.1:8080/' });
});

test('every other link is left to the web view', () => {
  for (const href of ['https://example.com/', 'javascript:alert(1)', 'mailto:a@b.c', 'file:///bad%ZZname', 'nonsense', '']) {
    assert.equal(localLinkAction(href), null, href);
  }
});
