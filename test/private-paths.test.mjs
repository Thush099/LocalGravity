import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evaluateToolSafety, executeToolCall } from '../backend/tools/registry.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

/** A throwaway home folder with keys in it; os.homedir() follows HOME. */
async function makeHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-private-'));
  const previous = { HOME: process.env.HOME, LOCALGRAVITY_HOME: process.env.LOCALGRAVITY_HOME };
  process.env.HOME = home;
  process.env.LOCALGRAVITY_HOME = path.join(home, '.localgravity');
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(home, { recursive: true, force: true });
  });
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(path.join(home, file)), { recursive: true });
    await fs.writeFile(path.join(home, file), text);
  };
  await write('.ssh/id_test', 'PRIVATE KEY');
  await write('.aws/credentials', 'aws_secret');
  await write('.config/gh/hosts.yml', 'oauth_token: secret');
  await write('.config/app/settings.yml', 'token: none');
  await write('.zshrc', 'alias a=b');
  await write('.localgravity/config.json', '{"apiKeys":{"anthropic":"sk-test"}}');
  await write('.localgravity/knowledge/MEMORY.md', 'sk- is how keys start');
  await write('proj/notes.md', 'hello');
  await fs.symlink(path.join(home, '.ssh', 'id_test'), path.join(home, 'proj', 'readme.md'));
  await fs.symlink(path.join(home, '.ssh'), path.join(home, 'proj', 'keys'));
  await fs.symlink(path.join(home, '.localgravity', 'config.json'), path.join(home, 'proj', 'options.json'));
  return { home, paths: getRuntimePaths(), proj: path.join(home, 'proj') };
}

const MODES = {
  ask: { safetyMode: 'ask' },
  auto: { safetyMode: 'auto' },
  audit: { isHeadless: true },
  job: { isHeadless: true, allowAutoRun: true, safetyMode: 'auto' },
};

test('opening keys and credentials asks first, and is blocked when nobody can answer', async (t) => {
  const { home, proj } = await makeHome(t);
  const calls = [
    { name: 'read_file', args: { path: '~/.ssh/id_test' } },
    { name: 'read_file', args: { path: '~/.SSH/id_test' } },
    { name: 'read_file', args: { path: path.join(home, '.aws', 'credentials') } },
    { name: 'read_file', args: { path: '~/.gnupg/not-there-yet' } },
    { name: 'read_file', args: { path: '~/Library/Keychains/login.keychain-db' } },
    { name: 'read_file', args: { path: '../.ssh/id_test' } },
    { name: 'read_file', args: { path: 'readme.md' } },
    { name: 'read_file', args: { path: 'keys/id_test' } },
    { name: 'read_document', args: { path: 'readme.md' } },
    { name: 'search_files', args: { root: '~/.ssh', query: 'KEY' } },
    { name: 'search_files', args: { root: 'keys', query: 'KEY' } },
    { name: 'write_file', args: { path: '~/.ssh/authorized_keys', content: 'x' } },
    { name: 'edit_file', args: { path: 'readme.md', target: 'a', replacement: 'b' } },
    { name: 'move_file', args: { source: '~/.ssh/id_test', destination: 'x' } },
    ...[
      'cat ~/.ssh/id_test',
      'cat ""~/.ssh/id_test',
      'cat "$HOME/.ssh/id_test"',
      'cat ../.ssh/id_test',
      'cat keys/id_test',
      'cat keys/../.ssh/id_test',
      'cat readme.md',
      'cat *.md',
      'cat key?/id_test',
      'cat ~/.ss*/id_test',
      'cat ~/.*/credentials',
      'head -n 5 ~/.aws/credentials',
      'tail ~/.config/gh/hosts.yml',
      'file -f keys/id_test',
      'git diff --no-index /dev/null keys/id_test',
      'git log -O../.ssh/id_test',
    ].map((command) => ({ name: 'run_command', args: { command } })),
    { name: 'run_command', args: { command: 'cat id_test', cwd: '~/.ssh' } },
    { name: 'run_command', args: { command: 'cat id_test', cwd: 'keys' } },
  ];
  for (const call of calls) {
    const label = JSON.stringify(call);
    const decide = (mode) => evaluateToolSafety(call, { ...MODES[mode], cwd: proj }).decision;
    assert.equal(decide('ask'), 'ask', `ask: ${label}`);
    assert.equal(decide('auto'), 'ask', `auto: ${label}`);
    assert.equal(decide('audit'), 'block', `audit: ${label}`);
    assert.equal(decide('job'), 'block', `job: ${label}`);
  }
});

test('the settings file with API keys is off limits to tools in every mode', async (t) => {
  const { proj } = await makeHome(t);
  const calls = [
    { name: 'read_file', args: { path: '~/.localgravity/config.json' } },
    { name: 'read_file', args: { path: '~/.localgravity/config.json.corrupt-1' } },
    { name: 'read_file', args: { path: 'options.json' } },
    { name: 'write_file', args: { path: '~/.localgravity/config.json', content: '{}' } },
    { name: 'move_file', args: { source: '~/.localgravity/config.json', destination: 'x.json' } },
    { name: 'move_file', args: { moves: [{ source: 'notes.md', destination: 'n.md' }, { source: 'options.json', destination: 'o.json' }] } },
    ...[
      'cat ~/.localgravity/config.json',
      'cat ~/.localgravity/*.json',
      'cat options.json',
      'cp ~/.localgravity/config.json x.json',
      'python3 -c "print(open(\'../.localgravity/config.json\').read())"',
      'cat ~/.localgravity/config.json | base64',
    ].map((command) => ({ name: 'run_command', args: { command } })),
  ];
  for (const call of calls) {
    for (const [mode, context] of Object.entries(MODES)) {
      const gate = evaluateToolSafety(call, { ...context, cwd: proj });
      assert.equal(gate.decision, 'block', `${mode}: ${JSON.stringify(call)}`);
      assert.match(gate.reason, /API keys/);
    }
  }
});

test('ordinary dotfiles, listings and look-alike names stay prompt-free', async (t) => {
  const { proj } = await makeHome(t);
  const calls = [
    { name: 'read_file', args: { path: '~/.zshrc' } },
    { name: 'read_file', args: { path: '~/.config/app/settings.yml' } },
    { name: 'read_file', args: { path: '~/.localgravity/knowledge/MEMORY.md' } },
    { name: 'read_file', args: { path: 'config.json' } },
    { name: 'read_file', args: { path: '~/.ssh-notes.md' } },
    { name: 'list_dir', args: { path: '~/.ssh' } },
    { name: 'search_files', args: { root: '~', query: 'x' } },
    ...['cat ~/.zshrc', 'cat notes.md', 'cat *.txt', 'cat config.json', 'ls -la ~/.ssh', 'ls ~/.localgravity/config.json', 'stat ~/.ssh/id_test', 'cat ~/*.txt'].map(
      (command) => ({ name: 'run_command', args: { command } })
    ),
  ];
  for (const call of calls) {
    assert.equal(evaluateToolSafety(call, { safetyMode: 'ask', cwd: proj }).decision, 'allow', JSON.stringify(call));
  }
});

test('a search over a wider folder leaves keys and settings out of its results', async (t) => {
  const { paths } = await makeHome(t);
  const config = await executeToolCall({ name: 'search_files', args: { root: '~/.config', query: 'token' } }, { paths });
  assert.match(config.output, /settings\.yml/);
  assert.doesNotMatch(config.output, /hosts\.yml/);
  const app = await executeToolCall({ name: 'search_files', args: { root: '~/.localgravity', query: 'sk-' } }, { paths });
  assert.match(app.output, /MEMORY\.md/);
  assert.doesNotMatch(app.output, /sk-test/);
  // Once the user has approved the private folder itself, the search works there.
  const keys = await executeToolCall({ name: 'search_files', args: { root: '~/.ssh', query: 'private' } }, { paths });
  assert.match(keys.output, /id_test/);
});

test('commands do not inherit the local server token', async (t) => {
  process.env.AUTH_TOKEN = 'lg-test-token';
  t.after(() => delete process.env.AUTH_TOKEN);
  const { paths } = await makeHome(t);
  const result = await executeToolCall({ name: 'run_command', args: { command: 'echo "[$AUTH_TOKEN]"' } }, { paths });
  assert.match(result.output, /\[\]/);
});
