import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classifyCommand } from '../backend/tools/safety.mjs';
import { evaluateToolSafety } from '../backend/tools/registry.mjs';

// Everything here is only classified. No command in this file is ever run.

/** A throwaway home with the usual folders and a project two levels down. */
async function makeHome(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-delete-')));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    process.env.HOME = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  for (const folder of ['Documents/letters', 'Desktop', 'Downloads', 'Library/Caches/foo', '.npm', 'flat/dist', 'work/proj/sub', 'work/proj/dist', 'work/proj/Library/Caches/foo']) {
    await fs.mkdir(path.join(home, folder), { recursive: true });
  }
  for (const file of ['notes.txt', 'work/proj/notes.txt', 'work/proj/a.tmp']) await fs.writeFile(path.join(home, file), 'x');
  await fs.symlink(path.join(home, 'Documents'), path.join(home, 'work', 'proj', 'link'));
  const level = (command, folder = 'work/proj') => classifyCommand(command, [], { cwd: path.join(home, folder) }).level;
  return { home, level };
}

test('wiping home, its main folders, a disk or the system is refused', async (t) => {
  const { level } = await makeHome(t);
  for (const command of [
    'cd ~ && rm -rf *',
    'cd && rm -rf *',
    'cd ~/Documents; rm -rf *',
    'rm -rf ~/*',
    'rm -rf "$HOME"/*',
    'find ~ -delete',
    'rm -rf ~/Documents',
    'rm -rf ~/Documents/',
    'rm -rf ~/documents',
    'rm -rf ~/Documents/*',
    'rm ~/Documents/*',
    'rm -rf ~/Doc*',
    'rm -rf ~/*/*',
    'rm -rf ~/.*',
    'rm -rf ../../Documents',
    'rm -rf ~/{Documents,Desktop}',
    'rm -rf -- ~/Documents',
    'rm -fr build ~/Documents',
    'rm -rf "$HOME/Library"',
    'rm -rf "$HOME/Library/Mobile Documents"',
    '\\rm -rf ~',
    '"rm" -rf ~',
    '/bin/rm -rf ~',
    'env rm -rf ~',
    'FOO=1 rm -rf ~',
    'command rm -rf ~',
    'exec rm -rf ~',
    'time rm -rf ~',
    'nohup rm -rf ~ &',
    'nice -n 5 rm -rf ~',
    'sudo rm -rf ~/Documents',
    'xargs rm -rf ~',
    'ls & rm -rf ~',
    'ls\nrm -rf ~',
    'ls \\\n && rm -rf ~',
    '(rm -rf ~)',
    '(cd ~ && rm -rf *)',
    '{ rm -rf ~; }',
    'f() { rm -rf ~; }; f',
    'if true; then rm -rf ~; fi',
    'case a in a) rm -rf ~;; esac',
    'sh -c "rm -rf ~"',
    'zsh -lc "cd ~ && rm -rf *"',
    "bash -c 'ls; rm -rf ~/Documents'",
    'eval "rm -rf ~"',
    'eval rm -rf ~',
    'echo $(rm -rf ~)',
    'echo "$(ls)"; rm -rf ~',
    'echo "`rm -rf ~`"',
    "echo $'it\\'s'; rm -rf ~",
    'cat <(rm -rf ~)',
    'rm -rf ~ 2>/dev/null',
    'rm -rf ~ > "log file.txt"',
    '2>/dev/null rm -rf ~',
    'rm -rf $(cat list) ~',
    'cd ~; ls; rm -rf *',
    'cd ~ || ls; rm -rf *',
    'cd ~; cd sub; rm -rf *',
    'pushd ~ && rm -rf *',
    'rm -rf link/',
    'rm -rf link/*',
    'cd link && rm -rf *',
    'find ~/Documents -type f -delete',
    'find ~/* -delete',
    'find link/ -delete',
    'find ~ -exec rm -rf {} +',
    'find ~ -name "*.tmp" -delete',
    'find ~/Downloads -delete -name "*.dmg"',
    'find ~/Downloads -name "*" -delete',
    'find ~/Downloads -name "*.dmg" -o -type f -delete',
    "find ~ -exec sh -c 'rm -rf \"$1\"' _ {} \\;",
    'rm -rf /',
    'rm -rf /*',
    'rm -rf /Users/*',
    'rm -rf /Users/someone',
    'rm -rf /usr',
    'rm -rf /usr/bin',
    'rm -rf /etc/*',
    'rm -rf /private',
    'rm -rf "/Library/Application Support"',
    'rm -rf /System/Library',
    'rm -rf /Volumes/Backup',
    'cd / && rm -rf *',
  ]) {
    assert.equal(level(command), 'catastrophic', command);
  }
  for (const command of ['rm -rf *', 'rm -rf .', 'rm -rf ./*', 'rm -rf *(D)', 'find . -delete', 'cd missing; rm -rf *', 'rm -rf Documents']) {
    assert.equal(level(command, '.'), 'catastrophic', `in home: ${command}`);
  }
  assert.equal(level('rm -rf *', 'Documents'), 'catastrophic');
});

test('ordinary deletes follow the usual rule wherever the server runs', async (t) => {
  const { level } = await makeHome(t);
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  for (const serverFolder of ['/', previous]) {
    process.chdir(serverFolder);
    for (const command of [
      'rm -rf *',
      'rm -rf ./*',
      'rm -rf dist',
      'rm -rf ./build node_modules',
      'rm -rf Library/Caches/foo',
      'rm -rf ~/Library/Caches/foo',
      'rm -rf ~/work/proj/dist',
      'cd sub && rm -rf *',
      'cd sub; rm -rf *',
      '(cd sub && rm -rf *)',
      'mkdir x && cd x && rm -rf *',
      'cd ~/work/proj && rm -rf *',
      'cd ~ && cd work/proj && rm -rf dist',
      'rm -rf dist && npm run build > log.txt 2>&1',
      'rm -rf dist 2>/dev/null',
      'rm -rf {dist,build}',
      'rm -rf "a b"',
      'rm notes.txt',
      'rm ~/notes.txt',
      'rm -f *.tmp',
      'rm -rf link',
      'sh -c "rm -rf dist"',
      'env rm -rf dist',
      '[ -d dist ] && rm -rf dist',
      'find . -name "*.tmp" -delete',
      'find . -type f -delete',
      'find sub -exec rm {} +',
      'rm -rf /tmp/lg-scratch',
      'rm -rf /usr/local/lib/node_modules/foo',
      'rm -rf build/../dist',
      'git commit -m "rm -rf ~ was a bad idea; rm it"',
      "git commit -m 'stop $(rm -rf ~)'",
      'npm run clean # do not rm -rf ~',
    ]) {
      assert.equal(level(command), 'risky', command);
    }
    // A project directly inside home is still a project.
    assert.equal(level('rm -rf *', 'flat'), 'risky');
    assert.equal(level('rm -rf dist', 'flat'), 'risky');
  }
  assert.equal(level('echo "rm -rf ~"'), 'readonly');
  assert.equal(level('grep -n "rm -rf" notes.txt'), 'readonly');
});

test('a delete with an unclear target asks every time', async (t) => {
  const { home, level } = await makeHome(t);
  for (const command of [
    'rm -rf $DIR',
    'rm -rf "$BUILD"/*',
    'rm -rf dist $OTHER',
    'rm -rf $(cat list)',
    'rm -rf dist `cat list`',
    'rm -rf',
    'ls | xargs rm -rf',
    'cat list | xargs -I {} rm {}',
    'cd $DIR && rm -rf *',
    'cd - && rm -rf dist',
    'cd $DIR && sh -c "rm -rf dist"',
    'cd sub; rm -rf "$PWD"/dist',
    'cd **/x && rm -rf dist',
    'popd; rm -rf dist',
    'for f in *.log; do rm "$f"; done',
    'D=~/Documents; rm -rf $D',
    'find $DIR -delete',
    'sh -c "rm -rf $DIR"',
    'echo "rm -rf dist" | sh',
    'trap "rm -rf $TMP" EXIT',
    `python3 -c "import shutil; shutil.rmtree('dist')"`,
    `node -e "fs.rmSync('dist', { recursive: true })"`,
    'rm -rf dist"',
    // Clear, but a whole folder of the user's, so worth one look.
    'rm -rf ~/flat',
    'rm -rf ~/.npm',
    'rm -rf ~/flat/*',
    'cd ~/flat && rm -rf *',
    'find ~/Downloads -name "*.dmg" -delete',
  ]) {
    assert.equal(level(command), 'unclear', command);
  }
  // Giving up on a long line keeps what was already found.
  assert.equal(level(`rm -rf ~/Documents; ${'cd a; '.repeat(100)}`), 'catastrophic');
  const decide = (command, context) =>
    evaluateToolSafety({ name: 'run_command', args: { command } }, { cwd: path.join(home, 'work/proj'), ...context }).decision;
  const inEachMode = (command) =>
    [{ safetyMode: 'ask' }, { safetyMode: 'auto' }, { isHeadless: true }, { isHeadless: true, allowAutoRun: true }]
      .map((context) => decide(command, context))
      .join(' ');
  assert.equal(inEachMode('rm -rf $DIR'), 'ask ask block block');
  assert.equal(inEachMode('rm -rf *'), 'ask allow block allow');
  assert.equal(inEachMode('rm -rf ~/Documents'), 'block block block block');
});

test('judging a very long command stays quick', () => {
  const page = '<p class="x">it\'s (fine) & `ok` {a,b} $(no)</p>'.repeat(4000);
  for (const command of [`cat > page.html <<EOF\n${page}\nEOF`, `rm -rf ${'{a,b}'.repeat(90)}`, `rm -rf ${'x '.repeat(50000)}`, '('.repeat(50000), 'cd a; '.repeat(5000)]) {
    const started = Date.now();
    classifyCommand(command);
    assert.ok(Date.now() - started < 5000, command.slice(0, 40));
  }
});

test('moving or overwriting home or a main folder asks every time', async (t) => {
  const { level } = await makeHome(t);
  for (const command of ['mv ~ /tmp/old', 'mv ~/Documents /tmp', 'sudo mv ~/Desktop /tmp', 'cd ~ && mv * /tmp', 'mv -f ~/Library /tmp', 'rsync -a --delete empty/ ~/Documents/', 'mv -t /tmp ~/Documents']) {
    assert.equal(level(command), 'unclear', command);
  }
  for (const command of ['rsync -a --delete empty/ ~/', 'rsync -a --delete-after empty/ ~', 'rsync --del -a empty/ /']) {
    assert.equal(level(command), 'catastrophic', command);
  }
  for (const command of ['mv notes.txt sub/', 'mv ~/notes.txt ~/Documents/', 'mv sub dist', 'rsync -a sub/ dist/', 'rsync -a ~/Documents/ /tmp/copy/', 'rsync -a --delete sub/ dist/']) {
    assert.equal(level(command), 'risky', command);
  }
});

test('a line too long to check in time asks instead', async (t) => {
  const { level } = await makeHome(t);
  const started = Date.now();
  assert.equal(level(`rm ${'x '.repeat(50_000)}`), 'unclear');
  assert.equal(level(`echo ${'"a" '.repeat(50_000)}`), 'unclear');
  assert.ok(Date.now() - started < 1000, 'the server must not freeze');
});
