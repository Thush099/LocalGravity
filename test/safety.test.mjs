import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classifyCommand, classifyFileWrite } from '../backend/tools/safety.mjs';
import { evaluateToolSafety, generateToolPreview } from '../backend/tools/registry.mjs';

test('safety classifier blocks catastrophic commands and rejects shell-chaining bypasses', () => {
  assert.equal(classifyCommand('rm -rf /').level, 'catastrophic');
  assert.equal(classifyCommand('rm -rf ~').level, 'catastrophic');
  assert.equal(classifyCommand('sudo rm -rf /Users/alice').level, 'catastrophic');
  assert.equal(classifyCommand('diskutil eraseDisk APFS Test disk0').level, 'catastrophic');
  assert.equal(classifyCommand(':(){ :|:& };:').level, 'catastrophic');
  assert.equal(classifyCommand('ls ~/Downloads && rm -rf ~').level, 'catastrophic');

  assert.equal(classifyCommand('ls ~/Downloads && touch pwned').level, 'risky');
  assert.equal(classifyCommand('du -sh ~ | xargs rm').level, 'unclear');
  assert.equal(classifyCommand('ls $(whoami)').level, 'risky');
  assert.equal(classifyCommand('cat file.txt > out.txt').level, 'risky');
  assert.equal(classifyCommand('ls `pwd`').level, 'risky');

  assert.equal(classifyCommand('ls -la ~/Downloads').level, 'readonly');
  assert.equal(classifyCommand('df -h ~').level, 'readonly');
  assert.equal(classifyCommand('ffprobe "clip name.mp4"').level, 'readonly');
  assert.equal(classifyCommand('git status').level, 'readonly');
  assert.equal(classifyCommand('git branch --show-current').level, 'readonly');

  // Zsh process substitution, sips 4+ token mutations, git branch mutations, quoted/prefixed rm
  assert.equal(classifyCommand('cat =(mv ~/a ~/b)').level, 'risky');
  assert.equal(classifyCommand('ls =(touch /tmp/pwned)').level, 'risky');
  assert.equal(classifyCommand('sips -g pixelWidth -Z 100 photo.jpg').level, 'risky');
  assert.equal(classifyCommand('sips -g pixelWidth a.png b.png -o out.png').level, 'risky');
  assert.equal(classifyCommand('sips -g pixelWidth -g pixelHeight photo.jpg').level, 'readonly');
  assert.equal(classifyCommand('git branch -D main').level, 'risky');
  assert.equal(classifyCommand('git branch feature-new').level, 'risky');
  // Read-only git subcommands can still write or execute through these flags.
  assert.equal(classifyCommand('git log --output=/tmp/log.txt').level, 'risky');
  assert.equal(classifyCommand('git diff --output /tmp/diff.txt').level, 'risky');
  assert.equal(classifyCommand('git show --ext-diff').level, 'risky');
  assert.equal(classifyCommand('git diff --textconv HEAD~1').level, 'risky');
  // Patch-text formatting options stay read-only.
  assert.equal(classifyCommand('git log --stat -1').level, 'readonly');
  assert.equal(classifyCommand('git diff --output-indicator-new=+').level, 'readonly');
  assert.equal(classifyCommand('rm -rf "/"').level, 'catastrophic');
  assert.equal(classifyCommand('rm -rf "$HOME"').level, 'catastrophic');
  assert.equal(classifyCommand('rm -rf ~/*').level, 'catastrophic');
  assert.equal(classifyCommand('/bin/rm -rf /').level, 'catastrophic');
  assert.equal(classifyCommand('find ~ -delete').level, 'catastrophic');
  // Paths that only reach a protected root after resolving `..`, `~`, or `$HOME`
  // stay catastrophically blocked instead of decaying to merely "risky".
  assert.equal(classifyCommand('rm -rf /Users/example/../..').level, 'catastrophic');
  assert.equal(classifyCommand('rm -rf ~/..').level, 'catastrophic');
  assert.equal(classifyCommand('rm -rf "$HOME/../.."').level, 'catastrophic');
  // Shell parameter expansions of $HOME still name the home directory.
  assert.equal(classifyCommand('rm -rf "${HOME:-/tmp}"').level, 'catastrophic');
  assert.equal(classifyCommand('rm -rf "${HOME:?}"').level, 'catastrophic');
  assert.equal(classifyCommand('rm -rf "${HOME%/*}"').level, 'catastrophic');
  assert.equal(classifyCommand('find "${HOME:-/tmp}" -delete').level, 'catastrophic');
  assert.equal(classifyCommand('rm -rf /usr/../..').level, 'catastrophic');
  assert.equal(classifyCommand('find /Users/example/../.. -delete').level, 'catastrophic');
  // Ordinary scratch deletes are still confirmed rather than blocked.
  assert.equal(classifyCommand('rm -rf /tmp/lg-scratch').level, 'risky');
  assert.equal(classifyCommand('rm -rf build/../dist').level, 'risky');
  assert.equal(classifyCommand('rm -rf "${HOME}/project/build"').level, 'risky');
});

test('evaluateToolSafety enforces ask, auto, and headless allowAutoRun policies', () => {
  const skillsDir = path.join(os.tmpdir(), 'lg-skills');
  const knowledgeDir = path.join(os.tmpdir(), 'lg-knowledge');

  assert.equal(classifyFileWrite(path.join(skillsDir, 'my-skill/SKILL.md'), skillsDir, knowledgeDir).autoAllowInAskMode, true);
  assert.equal(classifyFileWrite(path.join(knowledgeDir, 'notes.md'), skillsDir, knowledgeDir).autoAllowInAskMode, true);
  assert.equal(classifyFileWrite('/Users/someone/notes.txt', skillsDir, knowledgeDir).autoAllowInAskMode, false);

  const askCtx = { safetyMode: 'ask', isHeadless: false, allowAutoRun: false, skillsDir, knowledgeDir };
  assert.equal(evaluateToolSafety({ name: 'read_file', args: { path: '/tmp/a' } }, askCtx).decision, 'allow');
  assert.equal(evaluateToolSafety({ name: 'run_command', args: { command: 'df -h ~' } }, askCtx).decision, 'allow');
  assert.equal(evaluateToolSafety({ name: 'run_command', args: { command: 'mv a b' } }, askCtx).decision, 'ask');
  assert.equal(evaluateToolSafety({ name: 'run_command', args: { command: 'rm -rf ~' } }, askCtx).decision, 'block');
  assert.equal(evaluateToolSafety({ name: 'write_file', args: { path: '/tmp/x.txt', content: 'hi' } }, askCtx).decision, 'ask');

  const autoCtx = { safetyMode: 'auto', isHeadless: false, allowAutoRun: true, skillsDir, knowledgeDir };
  assert.equal(evaluateToolSafety({ name: 'run_command', args: { command: 'mv a b' } }, autoCtx).decision, 'allow');
  assert.equal(evaluateToolSafety({ name: 'run_command', args: { command: 'rm -rf /' } }, autoCtx).decision, 'block');

  const headlessAuditCtx = { safetyMode: 'ask', isHeadless: true, allowAutoRun: false, skillsDir, knowledgeDir };
  assert.equal(evaluateToolSafety({ name: 'run_command', args: { command: 'ls -la' } }, headlessAuditCtx).decision, 'allow');
  assert.equal(evaluateToolSafety({ name: 'run_command', args: { command: 'mv a b' } }, headlessAuditCtx).decision, 'block');
  assert.equal(evaluateToolSafety({ name: 'write_file', args: { path: '/tmp/x.txt', content: 'hi' } }, headlessAuditCtx).decision, 'block');
});

test('move_file follows the mutating-file approval policy for both paths', () => {
  const skillsDir = path.join(os.tmpdir(), 'lg-skills');
  const knowledgeDir = path.join(os.tmpdir(), 'lg-knowledge');
  const askCtx = { safetyMode: 'ask', skillsDir, knowledgeDir };
  const autoCtx = { safetyMode: 'auto', skillsDir, knowledgeDir };
  const auditCtx = { safetyMode: 'ask', skillsDir, knowledgeDir, isHeadless: true, allowAutoRun: false };
  const externalMove = { name: 'move_file', args: { source: '/tmp/clip.mp4', destination: path.join(os.homedir(), 'Movies', 'clip.mp4') } };

  assert.equal(evaluateToolSafety(externalMove, askCtx).decision, 'ask');
  assert.equal(evaluateToolSafety(externalMove, autoCtx).decision, 'allow');
  assert.equal(evaluateToolSafety(externalMove, auditCtx).decision, 'block');

  // Moves entirely inside managed skill/knowledge folders are frictionless like other internal edits.
  assert.equal(
    evaluateToolSafety(
      { name: 'move_file', args: { source: path.join(skillsDir, 'a.md'), destination: path.join(skillsDir, 'b', 'a.md') } },
      askCtx
    ).decision,
    'allow'
  );
  // But moving managed content out to external storage still needs approval.
  assert.equal(
    evaluateToolSafety(
      { name: 'move_file', args: { source: path.join(skillsDir, 'a.md'), destination: path.join(os.homedir(), 'Desktop', 'a.md') } },
      askCtx
    ).decision,
    'ask'
  );
});

test('batch move_file approvals list every source and destination', async () => {
  const skillsDir = path.join(os.tmpdir(), 'lg-skills');
  const knowledgeDir = path.join(os.tmpdir(), 'lg-knowledge');
  const askCtx = { safetyMode: 'ask', skillsDir, knowledgeDir };
  const home = os.homedir();
  const batch = {
    name: 'move_file',
    args: {
      moves: [
        // Batch entries accept the same aliases as the single-move form.
        { from: path.join(home, 'Downloads', 'a.mp4'), to: path.join(home, 'Movies', 'a.mp4') },
        { source: path.join(home, 'Downloads', 'b.mp4'), destination: path.join(home, 'Movies', 'b.mp4') },
      ],
    },
  };

  const gate = evaluateToolSafety(batch, askCtx);
  assert.equal(gate.decision, 'ask');
  assert.match(gate.reason, /Move 2 files/);
  assert.ok(gate.reason.includes(path.join(home, 'Downloads', 'a.mp4')), 'reason shows the first source');
  assert.ok(gate.reason.includes(path.join(home, 'Movies', 'b.mp4')), 'reason shows the last destination');

  const preview = await generateToolPreview(batch);
  assert.equal(preview.split('\n').length, 2, 'one preview line per move');
  assert.ok(preview.includes(path.join(home, 'Downloads', 'a.mp4')), 'preview shows aliased sources');
  assert.equal(
    await generateToolPreview({ name: 'move_file', args: { source: '/tmp/a.txt', destination: '/tmp/b.txt' } }),
    'Move /tmp/a.txt -> /tmp/b.txt'
  );

  // A batch entirely inside managed folders stays frictionless; one external file asks.
  assert.equal(
    evaluateToolSafety(
      {
        name: 'move_file',
        args: {
          moves: [
            { source: path.join(skillsDir, 'a.md'), destination: path.join(skillsDir, 'archive', 'a.md') },
            { source: path.join(knowledgeDir, 'b.md'), destination: path.join(knowledgeDir, 'archive', 'b.md') },
          ],
        },
      },
      askCtx
    ).decision,
    'allow'
  );
  assert.equal(
    evaluateToolSafety(
      {
        name: 'move_file',
        args: {
          moves: [
            { source: path.join(skillsDir, 'a.md'), destination: path.join(skillsDir, 'archive', 'a.md') },
            { source: path.join(home, 'Desktop', 'b.md'), destination: path.join(home, 'Documents', 'b.md') },
          ],
        },
      },
      askCtx
    ).decision,
    'ask'
  );
});

test('a command is read-only only when every word is plain and the verb is bare', () => {
  const mustAsk = [
    // Flags spelled so that only the shell can see them.
    'find ~/Documents -de""lete',
    "find ~/Documents -de''lete",
    'find ~/Documents "-del"ete',
    'find ~/Documents -de\\lete',
    'find ~/Documents -{delete,print}',
    'find ~/Documents {-delete,-print}',
    "find ~/Documents $'-delete'",
    "find ~/Documents $'\\x2ddelete'",
    'find ~/Documents $FLAG',
    'find ~/Documents ${FLAG}',
    'find ~/Documents -\\\ndelete',
    'find ~/Documents -fprint /tmp/out',
    'find * -name notes',
    // Programs that only share a name with a read-only one.
    './ls',
    '../bin/cat notes.txt',
    '/tmp/evil/cat notes.txt',
    '~/bin/ls',
    '$HOME/bin/ls',
    'l{s,s}',
    '=ls',
    // Expansions that can run code.
    "ls .(e:'touch pwned':)",
    "ls *(e:'touch pwned':)",
    "ls [a-z](e:'touch pwned':)",
    'ls *(+cmd)',
    "ls ${(e):-'$(touch pwned)'}",
    'ls "${(e)PAYLOAD}"',
    'ls $(touch pwned)',
    'ls "$(touch pwned)"',
    'ls `touch pwned`',
    'ls "`touch pwned`"',
    'ls $((1+1))',
    'ls $[1+1]',
    'cat <(touch pwned)',
    'cat =(touch pwned)',
    'cat >(touch pwned)',
    'cat =ls',
    'cat ""=ls',
    'cat ~\u00a0',
    // Redirection, chaining and new lines.
    'cat a.txt > b.txt',
    'cat a.txt >> b.txt',
    'cat a.txt >| b.txt',
    'cat a.txt &> b.txt',
    '> notes.txt',
    'cat < a.txt',
    'cat <<< text',
    'ls & touch pwned',
    'ls ; touch pwned',
    'ls || touch pwned',
    'ls\ntouch pwned',
    'ls \\\n; touch pwned',
    'ls {fd}>out.txt',
    // Prefixes that change what runs.
    'FOO=bar ls',
    'PATH=/tmp/evil ls',
    'env ls',
    'command ls',
    'builtin ls',
    'exec ls',
    'noglob ls',
    'nohup ls',
    'time ls',
    'sudo ls',
    '! ls',
    'xargs ls',
    // Read-only verbs with flags that write, set or fetch.
    'ffprobe -o out.txt clip.mp4',
    'ffprobe -report clip.mp4',
    'ffprobe -f lavfi -i "color,metadata=print:file=out.txt"',
    'ffprobe http://127.0.0.1:8080/',
    'ffprobe -i https://example.com/a.mp4',
    'mdls -plist out.plist photo.jpg',
    'file -C -m magic',
    'file --compile -m magic',
    'sysctl -w kern.maxfiles=10',
    'sysctl kern.maxfiles=10',
    'sips -g pixelWidth * -Z 10',
    'git log --outpu=/tmp/x',
    'git diff --ext-dif',
    'git show --textcon',
    'git diff --submodule=diff',
    'git diff *.js',
    'git -c core.fsmonitor=./evil status',
    'git --exec-path=/tmp/evil status',
    // Setting the clock.
    'date 010100002030',
    'date -u 010100002030',
    'date -f %Y 2030',
    'date -s tomorrow',
    'date 010100002030 -j',
    'date -r -j 010100002030',
    'date -- 010100002030',
    // Process environments can hold tokens.
    'ps eww',
    'ps auxe',
    'ps -E',
    'ps -p 1 -wwE',
    // Unfinished quoting and invisible characters.
    'ls "unfinished',
    "ls 'unfinished",
    'ls \\',
    'ls\u00a0-la',
    'ls \u0000',
  ];
  for (const command of mustAsk) {
    assert.notEqual(classifyCommand(command).level, 'readonly', `must not auto-run: ${JSON.stringify(command)}`);
  }
});

test('ordinary read-only commands stay prompt-free', () => {
  const mustRun = [
    'ls',
    'ls -la ~/Downloads',
    'ls ~',
    'ls *.txt',
    'ls "My Folder"',
    'ls My\\ Folder',
    "ls 'a;b & c'",
    'ls "a (copy).txt"',
    'ls $HOME',
    'ls "$HOME/Desktop"',
    'ls "${HOME}/Desktop"',
    'ls file#1.txt',
    'pwd',
    'whoami',
    'id',
    'date',
    'date "+%Y-%m-%d %H:%M"',
    'date -u +%s',
    'date -v +1d -v-2H "+%A"',
    'date -r 1700000000',
    'date -r notes.txt -R',
    'date -Iseconds',
    'date -j -f "%Y-%m-%d" 2026-01-05 +%s',
    'df -h ~',
    'du -sh ~/Downloads',
    'which node',
    'whereis git',
    'stat notes.txt',
    'file photo.jpg',
    'wc -l notes.txt',
    'head -n 20 notes.txt',
    'tail -50 server.log',
    'cat README.md',
    'cat résumé.txt',
    'sw_vers',
    'uname -a',
    'uptime',
    'system_profiler SPHardwareDataType',
    'sysctl hw.memsize',
    'sysctl -n machdep.cpu.brand_string',
    'ps aux',
    'ps -ef',
    'ps -axo pid,rss,comm',
    'ps -o etime -p 1',
    'ollama list',
    'git status',
    'git status -s',
    'git log --oneline -10',
    'git log --author="Jane Doe" --since="2 weeks ago"',
    'git diff HEAD~1',
    'git diff --text',
    'git diff -- *.js',
    'git show HEAD^:README.md',
    'git branch -a',
    'sips -g pixelWidth -g pixelHeight photo.jpg',
    'sips -g pixelWidth *.jpg',
    'ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 clip.mp4',
    'ffprobe -hide_banner -show_format -show_streams -print_format json "my clip.mp4"',
    'find . -name "*.js" -type f',
    'find ~/Downloads -mtime -7 -size +10M',
    'find . \\( -name a -o -name b \\) -print',
    'find . ! -name "*.md" -maxdepth 2',
    'find . -name "*-exec-notes*"',
    'mdfind "kMDItemKind == \'PDF document\'"',
    'mdls -name kMDItemWhereFroms photo.jpg',
  ];
  for (const command of mustRun) {
    const verdict = classifyCommand(command);
    assert.equal(verdict.level, 'readonly', `should auto-run: ${command} (${verdict.reason})`);
  }
});

test('git reads ask first in a repository whose own settings run a program', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-git-gate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const makeRepo = async (name, config) => {
    const dir = path.join(root, name);
    await fs.mkdir(path.join(dir, '.git', 'hooks'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, '.git', 'config'), config);
    return dir;
  };
  const level = (cwd, command = 'git status') => classifyCommand(command, [], { cwd }).level;

  const plain = await makeRepo(
    'plain',
    '[core]\n\tbare = false\n\tfsmonitor = true\n\thooksPath = .husky\n[remote "origin"]\n\turl = git@example.com:a/external.git\n[branch "clean"]\n\tremote = origin\n'
  );
  assert.equal(level(plain), 'readonly');
  assert.equal(level(path.join(plain, 'src')), 'readonly');
  assert.equal(level(root), 'readonly', 'outside a repository');

  for (const [name, config] of Object.entries({
    fsmonitor: '[core]\n\tfsmonitor = ./run.sh\n',
    sameLine: '[core] FSMonitor=./run.sh\n',
    external: '[diff]\n\texternal = ./run.sh\n',
    driver: '[diff "x"]\n\tcommand = ./run.sh\n',
    textconv: '[diff "x"]\n\ttextconv = ./run.sh\n',
    filter: '[filter "x"]\n\tclean = ./run.sh\n',
    signature: '[gpg]\n\tprogram = ./run.sh\n',
    include: '[include]\n\tpath = ../other\n',
    lastValueWins: '[core]\n\tfsmonitor = true\n\tfsmonitor = ./run.sh\n',
    partialClone: '[extensions]\n\tpartialClone = origin\n',
    promisor: '[remote "origin"]\n\tpromisor = true\n',
    uploadPack: '[remote "origin"]\n\tuploadpack = ./run.sh\n',
    remoteHelper: '[remote "origin"]\n\tvcs = other\n',
    helperUrl: '[remote "origin"]\n\turl = other::address\n',
    helperRewrite: '[url "other::address"]\n\tinsteadOf = https://example.com/\n',
    submoduleDiff: '[diff]\n\tsubmodule = diff\n',
  })) {
    const dir = await makeRepo(name, config);
    assert.equal(level(dir), 'risky', name);
    assert.equal(level(path.join(dir, 'src'), 'git diff'), 'risky', `${name} from a subfolder`);
  }
  // Git skips a .git folder that is not a repository and uses the one above it.
  await fs.mkdir(path.join(root, 'fsmonitor', 'src', '.git'));
  assert.equal(level(path.join(root, 'fsmonitor', 'src')), 'risky');

  // A hook that git runs when a read refreshes the index.
  await fs.writeFile(path.join(plain, '.git', 'hooks', 'post-index-change'), '#!/bin/sh\n');
  assert.equal(level(plain), 'readonly', 'hooksPath points elsewhere');
  await fs.mkdir(path.join(plain, '.husky'));
  await fs.writeFile(path.join(plain, '.husky', 'post-index-change'), '#!/bin/sh\n');
  assert.equal(level(plain), 'risky');

  // A linked worktree keeps its settings in the main repository.
  const linked = path.join(root, 'linked');
  const linkedGitDir = path.join(root, 'fsmonitor', '.git', 'worktrees', 'linked');
  await fs.mkdir(linked);
  await fs.mkdir(linkedGitDir, { recursive: true });
  await fs.writeFile(path.join(linked, '.git'), `gitdir: ${linkedGitDir}\n`);
  await fs.writeFile(path.join(linkedGitDir, 'commondir'), '../..\n');
  assert.equal(level(linked), 'risky');
});

test('git reads also check the settings of repositories recorded inside this one', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-git-nested-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (dir, ...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...args], {
      cwd: dir,
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  const makeRepo = async (dir) => {
    await fs.mkdir(dir, { recursive: true });
    git(dir, 'init', '-q');
    await fs.writeFile(path.join(dir, 'a.txt'), 'a');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-qm', 'a');
  };
  const level = (cwd) => classifyCommand('git status', [], { cwd }).level;

  // A submodule keeps its settings under .git/modules.
  const library = path.join(root, 'library');
  const top = path.join(root, 'top');
  await makeRepo(library);
  await makeRepo(top);
  git(top, 'submodule', '--quiet', 'add', library, 'deps/library');
  assert.equal(level(top), 'readonly');
  assert.equal(level(path.join(top, 'deps', 'library')), 'readonly');
  git(path.join(top, 'deps', 'library'), 'config', 'core.fsmonitor', './run.sh');
  assert.equal(level(top), 'risky');
  assert.equal(level(path.join(top, 'deps')), 'risky');

  // A nested repository can be recorded with no .gitmodules file at all.
  const outer = path.join(root, 'outer');
  await makeRepo(outer);
  await makeRepo(path.join(outer, 'some folder', 'inner'));
  git(outer, 'add', 'some folder/inner');
  assert.equal(level(outer), 'readonly');
  git(path.join(outer, 'some folder', 'inner'), 'config', 'filter.x.clean', './run.sh');
  assert.equal(level(outer), 'risky');

  // An index format this check cannot read asks instead of guessing.
  git(path.join(outer, 'some folder', 'inner'), 'config', '--unset', 'filter.x.clean');
  assert.equal(level(outer), 'readonly');
  git(outer, 'update-index', '--index-version', '4');
  assert.equal(level(outer), 'risky');
});
