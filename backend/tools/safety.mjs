import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Verbs that only read, whatever flags they are given. A verb with flags that write, set
// or fetch belongs in RESTRICTED_VERBS below instead.
const READONLY_VERBS = new Set([
  'ls',
  'll',
  'pwd',
  'whoami',
  'id',
  'date',
  'df',
  'du',
  'which',
  'whereis',
  'type',
  'mdfind',
  'stat',
  'wc',
  'head',
  'tail',
  'cat',
  'sw_vers',
  'uname',
  'system_profiler',
  'uptime',
]);

const SAFE_GIT_SUBVERBS = new Set(['status', 'log', 'diff', 'show', 'rev-parse']);
const SAFE_GIT_BRANCH_FLAGS = new Set([
  '--list',
  '-l',
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '--show-current',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
]);
const SAFE_OLLAMA_SUBVERBS = new Set(['list', 'ps', 'show', '--version']);
const SIPS_READ_FLAGS = new Set(['-g', '--getProperty', '-X', '--xml', '-1', '--oneLine']);
// `--output=<file>` writes the patch to disk, and `--ext-diff` / `--textconv` run helpers
// named by the repository. Git also accepts any unambiguous shortening of a long flag.
const GIT_WRITE_OR_EXEC_FLAGS = ['--output', '--ext-diff', '--textconv'];
const FIND_READ_FLAGS =
  /^-(?:i?name|i?path|i?wholename|i?regex|i?lname|type|size|empty|[amcB](?:time|min)|[acm]?newer|newer[aBcm][aBcmt]|maxdepth|mindepth|depth|d|print0?|ls|prune|quit|not|and|or|a|o|user|group|uid|gid|nouser|nogroup|perm|links|inum|samefile|flags|xattr|xattrname|true|false|follow|mount|xdev|[HLPEXsx]+|\d.*)$/;
const FFPROBE_READ_FLAGS =
  /^-(?:v|loglevel|hide_banner|show_(?:format|streams|entries|frames|packets|chapters|programs|error)|select_streams|of|print_format|output_format|pretty|unit|prefix|sexagesimal|byte_binary_prefix|count_frames|count_packets|read_intervals|i|version)$/;
const SYSCTL_READ_FLAGS = /^-[AabdehilNnoqXx]+$/;
const MDLS_READ_FLAGS = /^-(?:name|raw|nullMarker)$/;

const CATASTROPHIC_PATTERNS = [
  { re: /(?:^|[\s;|&`(])sudo\s+[^\n]*rm\b.*(?:\/|\*|~|\$HOME)/i, reason: 'Privileged recursive/broad delete is blocked.' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: 'Fork bomb pattern is permanently blocked.' },
  { re: /diskutil\s+(?:eraseDisk|eraseVolume|apfs\s+delete)/i, reason: 'Disk erasure command is permanently blocked.' },
  { re: /(?:^|[\s;|&`])(?:mkfs(?:\.\w+)?|newfs_\w+|dd\s+[^\n]*\bof=\/dev\/)/i, reason: 'Raw disk formatting/writing is permanently blocked.' },
  { re: /(?:chmod|chown)\s+[^\n]*-R\s+[^\n]*\s+(?:\/+|~|\$HOME)(?:\s|$)/i, reason: 'Recursive permission change on root/home is blocked.' },
];

// `$HOME`, `${HOME}`, and shell parameter expansions of it (`${HOME:-/tmp}`,
// `${HOME%/*}`) all name the home directory. Canonicalize them like `~` so a
// broad delete cannot decay to a relative path that merely asks for approval.
const HOME_VAR_RE = /^\$(?:HOME\b|\{HOME(?=[}:%#/^,:?=+~@-])[^}]*\})/;

const DANGEROUS_ROOT_TARGET_RE = /^(?:\/+\*?|\.\.?|~\/*\*?|~\/\.\*|\$HOME\/*\*?|\$\{HOME\}\/*\*?|\/Users(?:\/\*|\/[A-Za-z0-9_.-]+)?\/*\*?|\/System\S*|\/Applications\S*|\/Library\S*)$/;

/**
 * Resolve a delete target the way the shell would before the danger check. Without
 * this, `rm -rf /Users/me/../..` (which deletes /Users) or `rm -rf /usr/../..`
 * only decayed to "risky" and could be approved, while the same root spelled
 * directly is permanently blocked.
 */
function canonicalDeleteTarget(token) {
  let value = token;
  if (value === '~' || value.startsWith('~/')) {
    value = expandUserPath(value);
  } else if (HOME_VAR_RE.test(value)) {
    value = expandUserPath('~' + value.replace(HOME_VAR_RE, ''));
  }
  const absolute = path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
  return path.resolve(absolute);
}

function isDangerousDeleteTarget(token) {
  return DANGEROUS_ROOT_TARGET_RE.test(token) || DANGEROUS_ROOT_TARGET_RE.test(canonicalDeleteTarget(token));
}

function isCatastrophicTokenized(segmentTokens) {
  if (segmentTokens.length === 0) return null;
  const verb = path.basename(segmentTokens[0]);

  if (verb === 'rm') {
    const flags = segmentTokens.filter((t) => t.startsWith('-') && t !== '-');
    const hasRecursiveOrForce = flags.some(
      (f) => /^-[a-zA-Z]*[rRfF]/.test(f) || f === '--recursive' || f === '--force'
    );
    const targets = segmentTokens.slice(1).filter((t) => !t.startsWith('-'));
    if (hasRecursiveOrForce && targets.some(isDangerousDeleteTarget)) {
      return 'Catastrophic recursive deletion target is permanently blocked.';
    }
  }

  if (verb === 'find') {
    const hasDelete = segmentTokens.includes('-delete') || /-(?:exec|execdir)\b/.test(segmentTokens.join(' ')) && segmentTokens.includes('rm');
    const targets = segmentTokens.slice(1).filter((t) => !t.startsWith('-') && t !== '!' && t !== '(' && t !== ')');
    if (hasDelete && targets.some(isDangerousDeleteTarget)) {
      return 'Catastrophic find deletion on root/home is permanently blocked.';
    }
  }

  return null;
}

function splitCommandSegments(command) {
  // Split roughly on shell separators so quoted/prefixed catastrophic rm/find patterns are inspected per command
  return command
    .split(/(?:&&|\|\||[;\n|]|`\s*|\$\(|\=\()/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Split a command into the words zsh would pass to it, or return null when any part could
 * become something this parser cannot see: substitution, redirection, chaining, brace
 * expansion, glob qualifiers, unknown variables, unfinished quotes. Each word keeps the
 * position of its first unquoted wildcard (-1 for none).
 */
function parsePlainWords(command, cwd) {
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(command)) return null;
  const variables = { HOME: os.homedir(), PWD: cwd };
  const words = [];
  let word = null;
  let quote = '';
  const add = (text) => {
    word ??= { text: '', glob: -1 };
    word.text += text;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      else add(ch);
      continue;
    }
    if (ch === '`') return null;
    if (ch === '$') {
      if (quote && command[i + 1] === '"') {
        add(ch);
        continue;
      }
      const variable = /^\$(?:(HOME|PWD)|\{(HOME|PWD)\})(?=[/\s"']|$)/.exec(command.slice(i, i + 8));
      if (!variable) return null;
      add(variables[variable[1] || variable[2]]);
      i += variable[0].length - 1;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= command.length) return null;
      // Inside double quotes a backslash is itself unless it escapes something special.
      if (quote && !'$`"\\'.includes(command[i + 1])) add(ch);
      else add(command[++i]);
      continue;
    }
    if (quote) {
      if (ch === '"') quote = '';
      else add(ch);
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      add('');
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (word) words.push(word);
      word = null;
      continue;
    }
    // Empty quotes in front (`""~`) still leave the shell at the start of the word.
    if (!word?.text) {
      if (ch === '=' || ch === '#') return null;
      if (ch === '~') {
        if (!/^(?:[/ \t]|$)/.test(command.slice(i + 1, i + 2))) return null;
        add(variables.HOME);
        continue;
      }
    }
    if (!/[\w\-.,/:@%+=~^!#*?[\]]/.test(ch) && ch <= '\x7f') return null;
    if ('*?['.includes(ch) && (word?.glob ?? -1) === -1) {
      add('');
      word.glob = word.text.length;
    }
    add(ch);
  }
  if (quote) return null;
  if (word) words.push(word);
  return words;
}

function tokenizeCommand(command) {
  const tokens = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/** True when a wildcard could expand to a file named like a flag, such as `-delete`. */
function mayExpandToFlag(word) {
  return word.glob === 0 || (word.glob > 0 && word.text.startsWith('-'));
}

/** The same check for verbs whose risky flags never contain a dot, so `*.jpg` is fine. */
function hasFlagWildcard(args) {
  return args.some((word) => mayExpandToFlag(word) && !/^\*\.\w+$/.test(word.text));
}

const onlyFlags = (args, allowed) => args.every(({ text }) => !text.startsWith('-') || allowed.test(text));

// Settings that make git itself start a program while it only reads.
const GIT_PROGRAM_SETTING = /(?:^|\])[ \t]*(?:external|command|textconv|clean|smudge|process|program)[ \t]*(?:=|$)|\[include/im;

/**
 * Whether the repository around `cwd` names a program in its own settings or has the hook
 * git runs after refreshing the index. An unpacked archive can carry both, and then even
 * `git status` would run them.
 */
function gitRepoRunsPrograms(cwd) {
  const read = (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    // A folder can itself be a bare repository, with its settings beside its files.
    const bare = fs.existsSync(path.join(dir, 'HEAD')) && fs.existsSync(path.join(dir, 'objects'));
    if (bare || fs.existsSync(dotGit)) {
      const link = bare ? '' : read(dotGit).match(/^gitdir:\s*(.+)$/m)?.[1];
      const gitDir = bare ? dir : link ? path.resolve(dir, link.trim()) : dotGit;
      const commonDir = path.resolve(gitDir, read(path.join(gitDir, 'commondir')).trim());
      const settings = `${read(path.join(commonDir, 'config'))}\n${read(path.join(gitDir, 'config.worktree'))}`;
      const setting = (key) => settings.match(new RegExp(`(?:^|\\])[ \\t]*${key}[ \\t]*=[ \\t]*(.*)$`, 'im'))?.[1].trim();
      const monitor = setting('fsmonitor');
      if (GIT_PROGRAM_SETTING.test(settings) || (monitor && !/^(?:true|false)$/i.test(monitor))) return true;
      const hooksPath = setting('hookspath');
      const hooksDir = hooksPath ? expandUserPath(hooksPath, dir) : path.join(commonDir, 'hooks');
      if (fs.existsSync(path.join(hooksDir, 'post-index-change'))) return true;
    }
    if (dir === path.dirname(dir)) return false;
  }
}

function restrictGit(args, cwd) {
  const sub = args[0]?.text || '';
  const rest = args.slice(1);
  if (sub === 'branch') {
    if (!rest.every(({ text }) => SAFE_GIT_BRANCH_FLAGS.has(text))) return 'Mutating git branch command requires approval.';
  } else if (!SAFE_GIT_SUBVERBS.has(sub)) {
    return 'Mutating git command requires approval.';
  }
  const pathsAt = rest.findIndex(({ text }) => text === '--');
  const options = pathsAt === -1 ? rest : rest.slice(0, pathsAt);
  const risky = options.find((word) => {
    const flag = word.text.split('=')[0];
    if (mayExpandToFlag(word)) return true;
    // `--text` is its own harmless flag, not a shortening of `--textconv`.
    return flag.length > 2 && flag !== '--text' && GIT_WRITE_OR_EXEC_FLAGS.some((name) => name.startsWith(flag));
  });
  if (risky) return `git ${risky.text} can write a file or run an external helper and requires approval.`;
  return gitRepoRunsPrograms(cwd) ? "This repository's own git settings run a program, so git needs approval here." : null;
}

/** True for a `ps` argument that also prints each process's environment. */
function showsEnvironment({ text }, index, args) {
  if (/^-[a-zA-Z]*E/.test(text)) return true;
  const previous = args[index - 1]?.text || '';
  return /^[a-zA-Z]*e[a-zA-Z]*$/.test(text) && !/^-?[a-zA-Z]*[oOGgUutp]$/.test(previous);
}

// Verbs that read with some flags and do more with others. Each check returns the reason
// to ask, or null when this use only reads.
const RESTRICTED_VERBS = {
  git: restrictGit,
  find: (args) =>
    onlyFlags(args, FIND_READ_FLAGS) && !hasFlagWildcard(args)
      ? null
      : 'find with an action such as -exec or -delete requires approval.',
  sips: (args) => {
    const flags = args.filter(({ text }) => text.startsWith('-'));
    return flags.length > 0 && flags.every(({ text }) => SIPS_READ_FLAGS.has(text)) && !hasFlagWildcard(args)
      ? null
      : 'sips image modification requires approval.';
  },
  ollama: (args) =>
    SAFE_OLLAMA_SUBVERBS.has(args[0]?.text) ? null : 'Ollama model modification requires approval.',
  ffprobe: (args) =>
    onlyFlags(args, FFPROBE_READ_FLAGS) && !hasFlagWildcard(args) && !args.some(({ text }) => /^[a-z][a-z0-9+.-]+:/i.test(text))
      ? null
      : 'ffprobe with an output file, a filter or a web address requires approval.',
  mdls: (args) =>
    onlyFlags(args, MDLS_READ_FLAGS) && !hasFlagWildcard(args) ? null : 'mdls writing a file requires approval.',
  file: (args) =>
    args.some(({ text }) => /^-[a-zA-Z]*C/.test(text) || text.startsWith('--c')) || hasFlagWildcard(args)
      ? 'file compiling a magic database requires approval.'
      : null,
  sysctl: (args) =>
    onlyFlags(args, SYSCTL_READ_FLAGS) && !args.some((word) => word.text.includes('=') || word.glob !== -1)
      ? null
      : 'Changing a system setting requires approval.',
  ps: (args) => (args.some(showsEnvironment) ? 'Process environments can hold secrets, so this requires approval.' : null),
};

/**
 * Classify a shell command as catastrophic, risky, or readonly. `cwd` is the folder the
 * command would run in.
 */
export function classifyCommand(command, extraAllowedVerbs = [], { cwd = os.homedir() } = {}) {
  // Trim only what the shell ignores: a non-breaking space, say, is part of a word to it.
  const raw = String(command || '').replace(/^[ \t\n]+|[ \t\n]+$/g, '');
  if (!raw) {
    return { level: 'risky', reason: 'Empty command requires confirmation.' };
  }

  for (const rule of CATASTROPHIC_PATTERNS) {
    if (rule.re.test(raw)) {
      return { level: 'catastrophic', reason: rule.reason };
    }
  }

  for (const segment of splitCommandSegments(raw)) {
    const segTokens = tokenizeCommand(segment);
    const catReason = isCatastrophicTokenized(segTokens);
    if (catReason) {
      return { level: 'catastrophic', reason: catReason };
    }
  }

  const words = parsePlainWords(raw, cwd);
  if (!words) {
    return { level: 'risky', reason: 'Shell chaining, redirection, expansion or substitution requires approval.' };
  }
  return classifyPlainWords(words, extraAllowedVerbs, cwd);
}

/** Classify one simple command, already split into plain words. */
function classifyPlainWords(words, extraAllowedVerbs, cwd) {
  const verb = words[0]?.text || '';
  const args = words.slice(1);
  const restriction = Object.hasOwn(RESTRICTED_VERBS, verb) ? RESTRICTED_VERBS[verb](args, cwd) : undefined;
  if (restriction) return { level: 'risky', reason: restriction };
  if (restriction === null || READONLY_VERBS.has(verb) || extraAllowedVerbs.includes(verb)) {
    return { level: 'readonly', reason: `Read-only command (${verb}).` };
  }
  return { level: 'risky', reason: `Command "${verb}" may modify state or invoke external tools.` };
}

export function expandUserPath(targetPath, baseCwd) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  if (targetPath === '~') return os.homedir();
  if (targetPath.startsWith('~/')) return path.join(os.homedir(), targetPath.slice(2));
  // Relative paths resolve against the session's working directory (baseCwd), not the
  // server's process.cwd(), so the model's "src/app.js" lands where the user is working.
  return path.resolve(baseCwd || process.cwd(), targetPath);
}

/**
 * Determine whether a file write targets LocalGravity's internal skills/knowledge directories.
 */
export function classifyFileWrite(targetPath, skillsDir, knowledgeDir) {
  const resolved = path.resolve(expandUserPath(targetPath));
  const allowedRoots = [skillsDir, knowledgeDir].filter(Boolean).map((d) => path.resolve(d));
  const insideManaged = allowedRoots.some(
    (root) => resolved === root || resolved.startsWith(root + path.sep)
  );
  return { autoAllowInAskMode: insideManaged };
}
