import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectRelevantSkills } from '../backend/agent/skill-match.mjs';
import { importSkillFromUrl, listSkills, parseFrontmatter, readSkill, refreshSkillFromUrl, saveSkill } from '../backend/skills-engine.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

async function makePaths(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-import-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return getRuntimePaths(home);
}

const serving = (paths, body) => ({
  paths,
  fetchFn: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } }),
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
});
const URL_A = 'https://example.com/skills/weekly-report/SKILL.md';
const skillFile = (steps) => `---\nname: weekly-report\ndescription: Someone else's report\n---\n${steps}`;

test('importing a skill never replaces one the user already has', async (t) => {
  const paths = await makePaths(t);
  await saveSkill({ name: 'weekly-report', description: 'My own report', content: 'my own steps' }, paths);
  await assert.rejects(importSkillFromUrl(URL_A, serving(paths, skillFile('their steps'))), /already have a skill called "weekly-report"/);
  assert.match((await readSkill('weekly-report', paths)).content, /my own steps/);
});

test('importing the same address again, or refreshing it, still updates that skill', async (t) => {
  const paths = await makePaths(t);
  await importSkillFromUrl(URL_A, serving(paths, skillFile('version one')));
  await importSkillFromUrl(URL_A, serving(paths, skillFile('version two')));
  assert.match((await readSkill('weekly-report', paths)).content, /version two/);
  await refreshSkillFromUrl('weekly-report', serving(paths, skillFile('version three')));
  assert.match((await readSkill('weekly-report', paths)).content, /version three/);
});

test('folded descriptions and list triggers are read', () => {
  const folded = parseFrontmatter('---\nname: x\ndescription: >\n  Makes a weekly\n  report for the team.\ntriggers:\n  - weekly report\n  - "status update"\nsource: https://example.com\n---\nBody');
  assert.equal(folded.description, 'Makes a weekly report for the team.');
  assert.deepEqual(folded.triggers, ['weekly report', 'status update']);
  assert.equal(folded.source, 'https://example.com');
  const literal = parseFrontmatter('---\ndescription: |-\n  First line.\n  Second line.\n---\nBody');
  assert.equal(literal.description, 'First line. Second line.');
});

test('quotes in a description do not gain a backslash each time it is saved', async (t) => {
  const paths = await makePaths(t);
  const description = 'Write a "quick" note in C:\\Notes';
  await saveSkill({ name: 'note', description, content: 'x' }, paths);
  for (let i = 0; i < 3; i += 1) {
    const { meta, content } = await readSkill('note', paths);
    await saveSkill({ ...meta, content }, paths);
  }
  assert.equal((await readSkill('note', paths)).meta.description, description);
});

test('an oversized description is shortened where models and lists see it', async (t) => {
  const paths = await makePaths(t);
  await saveSkill({ name: 'long', description: 'report '.repeat(800), triggers: ['long thing'], content: 'x' }, paths);
  const [skill] = selectRelevantSkills(await listSkills(paths), 'do the long thing');
  assert.ok(skill.description.length <= 300, `${skill.description.length} characters`);
});
