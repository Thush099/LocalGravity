import test from 'node:test';
import assert from 'node:assert/strict';
import { localLinkAction } from '../ui/lib/links.js';

test('a link to a file is shown in Finder', () => {
  assert.deepEqual(localLinkAction('file:///Users/me/My%20notes.md'), { type: 'revealInFinder', path: '/Users/me/My notes.md' });
});

test('every other link is left to the web view', () => {
  for (const href of ['https://example.com/', 'http://localhost:3000/', 'javascript:alert(1)', 'mailto:a@b.c', 'file:///bad%ZZname', 'nonsense', '']) {
    assert.equal(localLinkAction(href), null, href);
  }
});
