import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classifyCommand } from '../backend/tools/safety.mjs';

/** A throwaway home with a clean project, a project with an .env file, and a key. */
async function makeHome(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-everyday-')));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    process.env.HOME = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(path.join(home, file)), { recursive: true });
    await fs.writeFile(path.join(home, file), text);
  };
  await write('.ssh/id_test', 'KEY');
  await write('proj/src/app.js', 'x');
  await write('proj/notes.txt', 'x');
  await write('site/src/app.js', 'x');
  await write('site/.env', 'KEY=1');
  await fs.mkdir(path.join(home, 'linked'));
  await fs.symlink(path.join(home, '.ssh'), path.join(home, 'linked', 'keys'));
  const level = (command, folder = 'proj') => classifyCommand(command, [], { cwd: path.join(home, folder) }).level;
  return { home, level };
}

test('everyday read-only commands and combinations run without a question', async (t) => {
  const { level } = await makeHome(t);
  for (const command of [
    'ls | head',
    'ls -la | grep -i readme | wc -l',
    'ps aux | grep node',
    'ps aux | sort -nrk 3 | head -n 5',
    'cat notes.txt | sort | uniq -c | sort -rn | head -20',
    'cat notes.txt | tr a-z A-Z | cut -d, -f1',
    'find . -name "*.js" | wc -l',
    'pwd && ls',
    'pwd; ls -la; git status',
    'ls missing || echo "not there"',
    'ls missing 2>/dev/null',
    'ls missing 2>/dev/null || true',
    'cat notes.txt 2>&1 | tail -n 5',
    'which node && node --version',
    'cd src && ls',
    'cd ~/proj && git log --oneline -5 | head',
    'cd "$HOME/proj/src" && cat app.js && cd .. && cat notes.txt',
    'grep -n "a|b; c && d" notes.txt',
    "grep -E '^(a|b)$' notes.txt",
    'grep -rn x src',
    'grep -r x .',
    'grep -c x src/app.js notes.txt',
    'echo hello',
    'basename /a/b.txt',
    'dirname /a/b.txt',
    'realpath notes.txt',
    'readlink notes.txt',
    'diff notes.txt src/app.js',
    'diff -r src src',
    'cmp notes.txt src/app.js',
    'shasum -a 256 notes.txt',
    'md5 notes.txt',
    'vm_stat',
    "sed -n '10,20p' notes.txt",
    "sed -n '5,$p' notes.txt",
    'sort -t, -k2,2n notes.txt',
    'sort -u notes.txt',
    'uniq -c notes.txt',
    'git blame notes.txt',
    'git blame -L 10,20 notes.txt',
    'git -C ~/proj status',
    'git --no-pager log --oneline -5',
    'git ls-files',
    'git describe --tags',
    'git remote -v',
    'git stash list',
    'git tag',
    'git tag -l "v1*"',
    'node --version',
    'node -v',
    'npm --version',
    'python3 --version',
    'python3 -V',
    'git --version',
  ]) {
    assert.equal(level(command), 'readonly', command);
  }
});

test('look-alikes of everyday commands still ask', async (t) => {
  const { level } = await makeHome(t);
  for (const command of [
    'ls | sh',
    'ls | xargs rm',
    'ls | tee out.txt',
    'ls |& tee out.txt',
    'ls & rm a',
    'ls && rm a',
    'ls; rm a',
    'ls || rm a',
    'ls;',
    '&& ls',
    'ls | | head',
    'ls 2>errors.txt',
    'ls 2>/dev/null/../out.txt',
    'ls 2>/dev/nullx',
    'ls >/dev/disk9',
    'ls 2>&1 > out.txt',
    'ls2>/dev/null',
    'ls 2>&1out',
    'echo x > notes.txt',
    'echo $(rm a)',
    'echo $API_KEY',
    'echo x | cd src',
    'cd src | ls',
    'cd missing && cat notes.txt',
    'cd - && ls',
    'cd +1 && ls',
    'cd a b && ls',
    'cd s* && ls',
    'cd $OLDPWD && ls',
    '(cd src && ls)',
    'if true; then ls; fi',
    'sort -o out.txt notes.txt',
    'sort -ro out.txt notes.txt',
    'sort notes.txt -oout.txt',
    'sort --output=out.txt notes.txt',
    'sort --compress-program=./run.sh notes.txt',
    'sort *',
    'uniq notes.txt out.txt',
    'uniq *.txt',
    'echo x | uniq - out.txt',
    'uniq -c - out.txt',
    'uniq -- notes.txt out.txt',
    'uniq -- -a out.txt',
    'git describe --exec=x',
    'git describe --out=x',
    "sed -n 'w out.txt' notes.txt",
    "sed -n '1p;w out.txt' notes.txt",
    "sed -i '' 's/a/b/' notes.txt",
    "sed -n '1p' -i notes.txt",
    "sed 's/a/b/' notes.txt",
    'node --version x',
    'node app.js',
    './node --version',
    'yarn --version',
    'cargo --version',
    'go version',
    'npm install --version',
    'git -c core.fsmonitor=./run.sh status',
    'git -C',
    'git -C s* status',
    'git --exec-path=/tmp/x status',
    'git --git-dir=/tmp/x status',
    'git remote add x https://example.com',
    'git remote update',
    'git stash',
    'git stash drop',
    'git tag v2',
    'git tag -d v1',
    'git tag -l -d v1',
    'git tag -l --out=x',
    'git blame --out=x notes.txt',
  ]) {
    assert.notEqual(level(command), 'readonly', command);
    assert.notEqual(level(command), 'catastrophic', command);
  }
});

test('changing folder or repository inside a command is followed', async (t) => {
  const { home, level } = await makeHome(t);
  execFileSync('git', ['init', '-q'], { cwd: path.join(home, 'site') });
  execFileSync('git', ['config', 'core.fsmonitor', './run.sh'], { cwd: path.join(home, 'site') });
  for (const command of ['cd ../site && git status', 'git -C ../site status', 'git -C .. -C site status', 'pwd; cd ../site/src; ls; git log']) {
    assert.equal(level(command), 'risky', command);
  }
  for (const command of [
    'cd ~/.ssh && cat id_test',
    'cd ~; cat .ssh/id_test',
    'cd ../linked && cat keys/id_test',
    'cd ../linked/keys && cat id_test',
    'ls && cat ~/.ssh/id_test',
    'ls ~/.ssh | cat ~/.ssh/id_test',
    'git -C ~ diff --no-index /dev/null .ssh/id_test',
    'cd ../site && cat .env',
    'cat ../site/.env | head',
  ]) {
    assert.equal(level(command), 'private', command);
  }
  assert.equal(level('ls && cat ~/.localgravity/config.json'), 'blocked');
  assert.equal(level('cd ~ && cat .localgravity/config.json'), 'blocked');
});

test('a cd that is skipped or fails cannot hide where a command runs', async (t) => {
  const { home, level } = await makeHome(t);
  await fs.mkdir(path.join(home, 'locked'), { mode: 0o000 });
  await fs.writeFile(path.join(home, 'proj', 'src', 'id_test'), 'harmless');
  for (const command of [
    'cd ~/.ssh || cd ~/proj/src; cat id_test',
    'cd ~/.ssh; ls /nonexist && cd ~/proj/src; cat id_test',
    'cd ~/.ssh; cd ~/locked; cat ../proj/src/id_test id_test',
    'cd ~/.ssh && cd ~/locked && ls; cat id_test',
    'cd src; ls',
    'cd src || ls',
    'ls; cd src',
  ]) {
    assert.notEqual(level(command), 'readonly', command);
  }
  // Where the command says plainly what it opens, that still asks in every mode.
  assert.equal(level('cd ~/.ssh; cat id_test'), 'private');
  // Each step here only runs when the one before it worked.
  assert.equal(level('cd src && cat id_test && ls | head'), 'readonly');
  assert.equal(level('ls; pwd || ls'), 'readonly');
});

test('reading a whole folder asks when it holds keys or passwords', async (t) => {
  const { level } = await makeHome(t);
  for (const command of [
    'grep -r KEY ~',
    'grep -rn KEY ../site',
    'grep -R KEY ..',
    'grep -nr KEY /',
    'grep --recursive KEY ../site',
    'grep -d recurse KEY ../site',
    'grep --directories=recurse KEY ../site',
    'grep -r KEY ../*',
    'grep -r -e KEY ../site',
    'grep --color -r KEY ../site',
    'grep -rA 3 KEY ../site',
    'grep -r KEY ../linked',
    'cd ../site && grep -r KEY',
    'cd ../site && grep -r -e KEY',
    'cd ../site && grep -rA 3 KEY',
    'cd ../site && grep -r src',
    'ls | grep -r KEY ../site',
    'diff -r ../site src',
    'diff ~ src',
    'diff -r --to-file=../site src',
    'diff -r --from-file=../site src',
    'diff -r --from-file ../site src',
    'git diff --no-index src ../site',
    'git diff --no-index src ~',
  ]) {
    assert.equal(level(command), 'private', command);
  }
  assert.equal(level('grep -rn x src', 'site'), 'readonly');
  assert.equal(level('grep x src/app.js', 'site'), 'readonly');
  assert.equal(level('ls -R ~'), 'readonly');
});
