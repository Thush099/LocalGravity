import test from 'node:test';
import assert from 'node:assert/strict';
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
  assert.equal(classifyCommand('du -sh ~ | xargs rm').level, 'risky');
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
