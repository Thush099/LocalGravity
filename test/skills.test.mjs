import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import {
  parseFrontmatter,
  syncStarterSkills,
  listSkills,
  readSkill,
  saveSkill,
  deleteSkill,
  importExternalSkills,
  importSkillFromUrl,
  normalizeSkillUrl,
  refreshSkillFromUrl,
  syncStarterSkillsFrom,
} from '../backend/skills-engine.mjs';

test('skills engine syncs starters without clobbering edits, rejects path traversal, and imports skills', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-skills-'));
  const paths = getRuntimePaths(tmpHome);

  const synced = await syncStarterSkills(paths);
  assert.ok(synced.includes('mac-organizer'));
  assert.ok(synced.includes('video-editor'));
  assert.ok(synced.includes('photo-editor'));
  assert.ok(synced.includes('humanizer'));
  assert.ok(synced.includes('skill-creator'));

  await saveSkill(
    {
      name: 'mac-organizer',
      description: 'Custom user override',
      triggers: ['clean'],
      content: '# Custom rules',
    },
    paths
  );
  await syncStarterSkills(paths);
  const reloaded = await readSkill('mac-organizer', paths);
  assert.equal(reloaded.meta.description, 'Custom user override');

  await assert.rejects(() => saveSkill({ name: '../evil', description: 'x', content: 'y' }, paths));
  await assert.rejects(() =>
    saveSkill(
      {
        name: 'valid-skill',
        description: 'ok',
        content: 'body',
        extraFiles: { '../../etc/passwd': 'nope' },
      },
      paths
    )
  );

  const parsed = parseFrontmatter(
    '---\nname: demo\ndescription: A demo\ntriggers: ["a", "b"]\n---\nBody'
  );
  assert.deepEqual(parsed.triggers, ['a', 'b']);

  const extDir = path.join(tmpHome, 'ext-skills');
  await fs.mkdir(path.join(extDir, 'custom-ext'), { recursive: true });
  await fs.writeFile(
    path.join(extDir, 'custom-ext', 'SKILL.md'),
    '---\nname: custom-ext\ndescription: Imported\n---\nSteps'
  );
  const imported = await importExternalSkills(extDir, ['custom-ext'], paths);
  assert.deepEqual(imported, ['custom-ext']);
  assert.ok((await listSkills(paths)).some((s) => s.name === 'custom-ext'));
  assert.equal(await deleteSkill('custom-ext', paths), true);

  // Deleting a starter skill must keep it deleted across future syncStarterSkills calls
  assert.equal(await deleteSkill('humanizer', paths), true);
  await syncStarterSkills(paths);
  assert.equal(await readSkill('humanizer', paths), null);

  // Remote SKILL.md import: GitHub blob URLs normalize, frontmatter is parsed, slug is derived
  assert.equal(
    normalizeSkillUrl('https://github.com/owner/repo/blob/main/skills/remote/SKILL.md'),
    'https://raw.githubusercontent.com/owner/repo/main/skills/remote/SKILL.md'
  );
  const remoteMarkdown =
    '---\nname: Remote Skill\ndescription: Imported from a URL\ntriggers: ["remote", "import"]\n---\n\n# Remote workflow\n\n1. Do the thing.';
  let remoteVersion = 1;
  const remoteFetch = async () =>
    new Response(
      remoteVersion === 1 ? remoteMarkdown : remoteMarkdown.replace('Do the thing.', 'Do the new thing.')
    );
  const remote = await importSkillFromUrl('https://github.com/owner/repo/blob/main/skills/remote/SKILL.md', {
    fetchFn: remoteFetch,
    paths,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(remote.slug, 'remote-skill');
  assert.equal(remote.description, 'Imported from a URL');
  const remoteReloaded = await readSkill('remote-skill', paths);
  assert.match(remoteReloaded.content, /Remote workflow/);
  assert.equal(
    remoteReloaded.meta.source,
    'https://raw.githubusercontent.com/owner/repo/main/skills/remote/SKILL.md'
  );

  // A URL whose file name carries malformed percent-encoding must not sink an
  // otherwise valid import: the frontmatter name supplies the slug.
  const mangledMarkdown =
    '---\nname: Mangled Skill\ndescription: Import survives a broken URL name\n---\n\n# Mangled\n\n1. Still importable.';
  const mangled = await importSkillFromUrl('https://example.com/skills/bad%E0%A4%A.md', {
    fetchFn: async () => new Response(mangledMarkdown),
    paths,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(mangled.slug, 'mangled-skill');
  assert.match((await readSkill('mangled-skill', paths)).content, /Still importable/);
  assert.equal(await deleteSkill('mangled-skill', paths), true);

  // Refreshing re-downloads from the stored source URL and updates the instructions
  remoteVersion = 2;
  const refreshed = await refreshSkillFromUrl('remote-skill', {
    fetchFn: remoteFetch,
    paths,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(refreshed.slug, 'remote-skill');
  assert.match((await readSkill('remote-skill', paths)).content, /Do the new thing/);
  assert.equal(await deleteSkill('remote-skill', paths), true);

  // Unsafe or non-http URLs are rejected before any network call
  let fetched = false;
  const noFetch = async () => {
    fetched = true;
    return new Response('nope');
  };
  await assert.rejects(() =>
    importSkillFromUrl('file:///etc/passwd', { fetchFn: noFetch, paths })
  );
  await assert.rejects(() =>
    importSkillFromUrl('http://127.0.0.1:8787/SKILL.md', { fetchFn: noFetch, paths })
  );
  assert.equal(fetched, false);

  await fs.rm(tmpHome, { recursive: true, force: true });
});

test('starter sync updates untouched skills, preserves user edits, and honors deletions', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-starter-sync-'));
  const paths = getRuntimePaths(path.join(tmpHome, 'runtime'));
  const starterDir = path.join(tmpHome, 'starter');
  const starterSkillDir = path.join(starterDir, 'evolving-skill');

  const writeStarter = async (version) => {
    await fs.mkdir(starterSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(starterSkillDir, 'SKILL.md'),
      `---\nname: evolving-skill\ndescription: Starter version ${version}\ntriggers: ["evolve"]\n---\n\n# Version ${version}\n`,
      'utf8'
    );
  };

  await writeStarter('one');
  assert.deepEqual(await syncStarterSkillsFrom(starterDir, paths), ['evolving-skill']);
  assert.match((await readSkill('evolving-skill', paths)).content, /Version one/);

  // An untouched starter copy picks up shipped improvements.
  await writeStarter('two');
  assert.deepEqual(await syncStarterSkillsFrom(starterDir, paths), ['evolving-skill']);
  assert.match((await readSkill('evolving-skill', paths)).content, /Version two/);

  // A user-edited starter is never overwritten.
  await saveSkill(
    { name: 'evolving-skill', description: 'My version', triggers: ['mine'], content: '# Mine' },
    paths
  );
  await writeStarter('three');
  assert.deepEqual(await syncStarterSkillsFrom(starterDir, paths), []);
  assert.match((await readSkill('evolving-skill', paths)).content, /Mine/);

  // Deleting a starter keeps it deleted on later syncs.
  assert.equal(await deleteSkill('evolving-skill', paths), true);
  await syncStarterSkillsFrom(starterDir, paths);
  assert.equal(await readSkill('evolving-skill', paths), null);

  await fs.rm(tmpHome, { recursive: true, force: true });
});
