import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRuntimePaths } from '../state/paths.mjs';

// Places under the home folder that hold keys, passwords or tokens. Opening one always
// asks, because a page or file the model reads could otherwise have it sent elsewhere.
const PRIVATE_HOME_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.netrc',
  '.git-credentials',
  '.config/gh',
  '.config/gcloud',
  'Library/Keychains',
  // Commands typed in the past often include keys.
  '.zsh_history',
  '.zsh_sessions',
  '.bash_history',
  '.python_history',
  '.node_repl_history',
];
// Project passwords. The example files are meant to be shared and hold no real ones.
const ENV_FILE = /^\.env(?!\.(?:example|sample|template|dist)$)(?:\..+)?$/;

const KEY_FILE = /\.(?:pem|key|p12|pfx)$|^id_(?:rsa|dsa|ecdsa|ed25519)$/;

// Files that macOS, the shell or git runs without being asked, so a change to one acts
// long after the approval that made it.
const STARTUP_HOME_PATHS = [
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.zlogout',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.gitconfig',
  '.config/git/config',
  'Library/LaunchAgents',
];
const GIT_STARTUP_PATH = /\/\.git$|\.git\/(?:.*\/)?(?:hooks(?:\/|$)|config(?:\.worktree)?$)/;

export const SETTINGS_BLOCK_REASON =
  "LocalGravity's settings file holds the user's API keys, so tools cannot open it. Settings are changed in the app.";

/** Resolve symlinks for as much of a path as exists. */
function realPath(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(realPath(parent), path.basename(target));
  }
}

/** A path as written and the place its symlinks lead to, in lower case like macOS compares. */
const bothForms = (target) => [path.resolve(target), realPath(target)].map((form) => form.toLowerCase());
const homeForms = (names) => names.flatMap((name) => bothForms(path.join(os.homedir(), name)));
const isInside = (forms, roots) => forms.some((form) => roots.some((root) => form === root || form.startsWith(root + path.sep)));

/** Whether a file is private by its name alone, wherever it is. */
function isPrivateFile(target) {
  const name = path.basename(target).toLowerCase();
  if (!KEY_FILE.test(name)) return ENV_FILE.test(name);
  // Keynote presentations end in .key too. They are zip files or folders.
  return !name.endsWith('.key') || !(isFolder(target) || startsWith(target, 'PK'));
}

function startsWith(file, text) {
  let handle;
  try {
    // Opening a pipe would wait for ever.
    if (!fs.statSync(file).isFile()) return false;
    handle = fs.openSync(file, 'r');
    const start = Buffer.alloc(text.length);
    fs.readSync(handle, start, 0, start.length, 0);
    return start.toString('latin1') === text;
  } catch {
    return false;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

/** Whether writing to a path changes something that later runs without being asked. */
export function runsLater(target) {
  const forms = bothForms(target);
  return isInside(forms, homeForms(STARTUP_HOME_PATHS)) || forms.some((form) => GIT_STARTUP_PATH.test(form));
}

/** Messages, browsing history and sign-in cookies are databases under ~/Library. */
export const isLibraryPath = (target) => isInside(bothForms(target), homeForms(['Library']));

/**
 * Build a check that names what a path would open: 'settings' for LocalGravity's own
 * settings, 'private' for keys, passwords and typed history, null for everything else.
 */
export function privatePathMatcher({ cwd = os.homedir(), dataDir } = {}) {
  const settingsDirs = [getRuntimePaths().root, dataDir].filter(Boolean).flatMap(bothForms);
  // Files that a move replaced are kept beside the settings, and may have been private.
  const privateRoots = [...homeForms(PRIVATE_HOME_PATHS), ...settingsDirs.map((dir) => path.join(dir, 'replaced-files'))];
  return (target) => {
    // Not normalised first: `link/..` means the parent of where the link leads.
    const forms = bothForms(path.isAbsolute(target) ? target : `${cwd}/${target}`);
    if (forms.some((form) => settingsDirs.includes(path.dirname(form)) && /^\.?config\.json/.test(path.basename(form)))) {
      return 'settings';
    }
    return isInside(forms, privateRoots) || forms.some(isPrivateFile) ? 'private' : null;
  };
}

// Verbs that only read, whatever flags they are given. A verb with flags that write, set
// or fetch belongs in RESTRICTED_VERBS below instead.
const READONLY_VERBS = new Set([
  'ls',
  'll',
  'pwd',
  'whoami',
  'id',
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
  'vm_stat',
  'true',
  'echo',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'grep',
  'egrep',
  'fgrep',
  'cut',
  'tr',
  'diff',
  'cmp',
  'md5',
  'shasum',
  // Only reached when parseCommands could follow where it leads.
  'cd',
]);

// Asking one of these for its version is harmless. Tools that let the current folder pick
// which program answers, such as yarn, go and cargo, are left out.
const VERSION_VERBS = new Set([
  'node', 'npm', 'python', 'python3', 'pip', 'pip3', 'git', 'docker', 'brew', 'sqlite3', 'gh', 'curl', 'make', 'clang', 'gcc',
]);
const SHORT_VERSION_FLAGS = { node: '-v', npm: '-v', python: '-V', python3: '-V', ffmpeg: '-version' };

const SAFE_GIT_SUBVERBS = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'blame', 'ls-files']);
const GIT_DESCRIBE_FLAGS = /^--(?:tags|all|long|always|dirty|contains|exact-match|first-parent|(?:abbrev|match|exclude|candidates)=.*)$/;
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
// `--output=<file>` writes the patch to disk, `--ext-diff` / `--textconv` run helpers named
// by the repository, and `--submodule` runs git again inside another one. Git also accepts any unambiguous shortening of a long flag.
const GIT_WRITE_OR_EXEC_FLAGS = ['--output', '--ext-diff', '--textconv', '--submodule'];
const FIND_READ_FLAGS =
  /^-(?:i?name|i?path|i?wholename|i?regex|i?lname|type|size|empty|[amcB](?:time|min)|[acm]?newer|newer[aBcm][aBcmt]|maxdepth|mindepth|depth|d|print0?|ls|prune|quit|not|and|or|a|o|user|group|uid|gid|nouser|nogroup|perm|links|inum|samefile|flags|xattr|xattrname|true|false|follow|mount|xdev|[HLPEXsx]+|\d.*)$/;
const FFPROBE_READ_FLAGS =
  /^-(?:v|loglevel|hide_banner|show_(?:format|streams|entries|frames|packets|chapters|programs|error)|select_streams|of|print_format|output_format|pretty|unit|prefix|sexagesimal|byte_binary_prefix|count_frames|count_packets|read_intervals|i|version)$/;
const SYSCTL_READ_FLAGS = /^-[AabdehilNnoqXx]+$/;
const SORT_READ_FLAGS = /^-[bdfghimnrsuVcC]*(?:[kt].*)?$/;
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
 * Split a command line at `|`, `&&`, `||` and `;`, leaving out redirections that only hide
 * or merge messages. Returns null at any other redirection or a background `&`. Everything
 * else is left for parsePlainWords to judge.
 */
function splitPlainCommands(line) {
  const parts = [{ text: '', piped: false, before: '' }];
  let quote = '';
  let startsWord = true;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const part = parts.at(-1);
    if (ch === '\\' && quote !== "'") {
      part.text += ch + (line[++i] ?? '');
      startsWord = false;
      continue;
    }
    if (!quote) {
      const redirect = startsWord && /^(?:[12]?>\/dev\/null|2>&1)(?=[ \t|;&]|$)/.exec(line.slice(i));
      if (redirect) {
        i += redirect[0].length - 1;
        continue;
      }
      if (ch === '<' || ch === '>') return null;
      if ('|&;'.includes(ch)) {
        const doubled = line[i + 1] === ch;
        if (ch === '&' ? !doubled : line[i + 1] === '&') return null;
        const piped = ch === '|' && !doubled;
        part.piped ||= piped;
        parts.push({ text: '', piped, before: doubled ? ch + ch : ch });
        if (doubled) i++;
        startsWord = true;
        continue;
      }
    }
    if (quote ? ch === quote : ch === '"' || ch === "'") quote = quote ? '' : ch;
    part.text += ch;
    startsWord = !quote && (ch === ' ' || ch === '\t');
  }
  return parts;
}

export const isFolder = (target) => fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false;

/**
 * Read a command line as a list of simple commands, each with its words and the folder it
 * would run in, following `cd` and `git -C`. Returns null when any part is unclear, and
 * `sure: false` when a `cd` could be skipped or fail and leave later parts in another folder.
 */
function parseCommands(line, startCwd) {
  const parts = splitPlainCommands(line);
  if (!parts) return null;
  let cwd = startCwd;
  const commands = [];
  for (const { text, piped } of parts) {
    let words = parsePlainWords(text, cwd);
    if (!words?.length) return null;
    let folder = cwd;
    if (words[0].text === 'cd') {
      const target = words[1] ?? { text: os.homedir(), glob: -1 };
      if (piped || words.length > 2 || target.glob !== -1 || /^[-+]/.test(target.text)) return null;
      // The shell starts in the real folder, then keeps the names of links it goes through.
      folder = path.resolve(commands.some(({ words: [verb] }) => verb.text === 'cd') ? cwd : realPath(cwd), target.text);
      if (!isFolder(folder)) return null;
      cwd = folder;
    }
    while (words[0].text === 'git' && words.length > 1) {
      const [, option, value] = words;
      if (option.text === '--no-pager') words = [words[0], ...words.slice(2)];
      else if (option.text === '-C' && value?.glob === -1) {
        folder = realPath(path.isAbsolute(value.text) ? value.text : `${folder}/${value.text}`);
        words = [words[0], ...words.slice(3)];
      } else break;
    }
    commands.push({ words, cwd: folder });
  }
  // Only `&&` stops at a cd that failed.
  const changesFolder = commands.some(({ words: [verb] }) => verb.text === 'cd');
  return { commands, sure: !changesFolder || parts.every(({ before }) => ['', '&&', '|'].includes(before)) };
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

// Verbs that print names and sizes but never what is inside a file.
const NAMES_ONLY_VERBS = new Set([
  'ls', 'll', 'stat', 'du', 'df', 'find', 'which', 'whereis', 'type', 'wc', 'mdls', 'mdfind', 'sips', 'ffprobe', 'cd', 'echo',
  'basename', 'dirname', 'realpath', 'readlink',
]);
const MAX_WILDCARD_PATHS = 5000;

/** The files a wildcard could open, or null when there are too many to check. */
function expandWildcards(target) {
  let found = [''];
  for (const part of target.split('/').slice(1)) {
    if (part.includes('**')) return null;
    if (!/[*?[]/.test(part)) {
      found = found.map((dir) => `${dir}/${part}`);
      continue;
    }
    // A bracket set counts as "anything", which can only match more than the shell would.
    const source = part.replace(/\[.*\]|[*?.+^${}()|[\]\\]/g, (match) =>
      match === '?' ? '.' : match === '*' || match.length > 1 ? '.*' : `\\${match}`
    );
    const pattern = new RegExp(`^${source}$`, 'i');
    found = found.flatMap((dir) => {
      try {
        return fs
          .readdirSync(dir || '/')
          .filter((name) => pattern.test(name) && (!name.startsWith('.') || /^[.[]/.test(part)))
          .map((name) => `${dir}/${name}`);
      } catch {
        return [];
      }
    });
    if (found.length > MAX_WILDCARD_PATHS) return null;
  }
  return found;
}

/** The paths a word names, or null when there are too many to check. */
function wordPaths({ text, glob }, cwd) {
  const absolute = path.isAbsolute(text) ? text : `${cwd}/${text}`;
  return glob === -1 ? [absolute] : expandWildcards(absolute);
}

/** Paths attached to a flag or name: `--file=path`, `-fpath`, or `HEAD:path` for git. */
function attachedPaths({ text }, cwd) {
  const parts = ['=', ':'].filter((mark) => text.includes(mark)).map((mark) => text.slice(text.indexOf(mark) + 1));
  if (/^-[^-]./.test(text)) parts.push(text.slice(2));
  return parts.filter(Boolean).flatMap((part) => wordPaths({ text: part, glob: -1 }, cwd));
}

/** What the paths a word could name would open: 'settings', 'private' or null. */
function privateWord(word, matcher, cwd) {
  const paths = wordPaths(word, cwd);
  if (!paths) return 'private';
  const kinds = [...paths, ...attachedPaths(word, cwd)].map(matcher);
  return kinds.includes('settings') ? 'settings' : kinds.find(Boolean) || null;
}

const GREP_RECURSES = /^-[a-zA-Z]*[rRd]|^--(?:r|di|de)/;
const GREP_TAKES_VALUE = /^-[a-zA-Z]*[ABCDdefm]$|^--\w[^=]*$/;

/** The folders whose every file a command would read. */
function foldersRead([verb, ...args], cwd) {
  let named = args;
  const folders = [];
  if (/^[ef]?grep$/.test(verb.text)) {
    if (!args.some(({ text }) => GREP_RECURSES.test(text))) return [];
    // Without a path after the pattern, grep reads this folder. A word that may belong to
    // the flag before it does not count as either.
    const plain = args.filter(({ text }, i) => !text.startsWith('-') && !GREP_TAKES_VALUE.test(args[i - 1]?.text || ''));
    if (plain.length < 2) folders.push(cwd);
  } else if (verb.text === 'git' && args[0]?.text === 'diff') {
    // Two paths, or --no-index, compare files on disk instead of what git has recorded.
    named = args.slice(1);
    const onDisk = named.filter((word) => wordPaths(word, cwd)?.some((target) => fs.existsSync(target)));
    if (onDisk.length < 2 && !named.some(({ text }) => text.startsWith('--no-i'))) return [];
  } else if (verb.text !== 'diff') {
    return [];
  }
  return [...folders, ...named.flatMap((word) => [...(wordPaths(word, cwd) || []), ...attachedPaths(word, cwd)]).filter(isFolder)];
}

/** Whether a folder holds private files at any depth, or too many files to be sure. */
function holdsPrivateFiles(top, matcher) {
  if (matcher(top) || isInside(homeForms(PRIVATE_HOME_PATHS), bothForms(top))) return true;
  let left = MAX_WILDCARD_PATHS;
  const pending = [top];
  while (pending.length > 0) {
    const folder = pending.pop();
    let entries;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    left -= entries.length;
    if (left < 0) return true;
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) pending.push(full);
      if (entry.isSymbolicLink() && isFolder(full)) return true;
      if ((entry.isSymbolicLink() || /^\.?config\.json/i.test(entry.name) || isPrivateFile(full)) && matcher(full)) return true;
    }
  }
  return false;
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

// Settings that make git itself start a program while it only reads. A partial clone is
// here because reading a missing object fetches it with the program the remote names.
const GIT_PROGRAM_SETTING =
  /(?:^|\])[ \t]*(?:external|command|textconv|clean|smudge|process|program|uploadpack|partialclone|promisor|vcs)[ \t]*(?:=|$)|(?:^|\])[ \t]*submodule[ \t]*=[ \t]*"?diff|\[include|[\w-]::/im;
// The file mode an index stores for another repository, such as a submodule.
const GITLINK_MODE = 0xe000;

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** Paths of the other repositories an index records, or null when it cannot be read here. */
function indexedRepositories(gitDir) {
  let index;
  try {
    index = fs.readFileSync(path.join(gitDir, 'index'));
  } catch {
    return [];
  }
  try {
    if (fs.readdirSync(gitDir).some((name) => name.startsWith('sharedindex.'))) return null;
    const mode = Buffer.alloc(4);
    mode.writeUInt32BE(GITLINK_MODE);
    if (!index.includes(mode)) return [];
    // Version 4 shortens names, and SHA-256 repositories use longer entries.
    if (index.readUInt32BE(4) > 3 || /objectformat/i.test(readText(path.join(gitDir, 'config')))) return null;
    const found = [];
    let at = 12;
    for (let left = index.readUInt32BE(8); left > 0; left--) {
      const nameAt = at + (index.readUInt16BE(at + 60) & 0x4000 ? 64 : 62);
      const end = index.indexOf(0, nameAt);
      if (end === -1) return null;
      if (index.readUInt32BE(at + 24) === GITLINK_MODE) found.push(index.toString('utf8', nameAt, end));
      at += Math.ceil((end - at + 1) / 8) * 8;
    }
    return found;
  } catch {
    return null;
  }
}

/**
 * Whether the repository at exactly `dir` names a program in its settings, has the hook git
 * runs after refreshing the index, or records another repository that does: git status and
 * diff look inside those and follow their settings too. Anything unclear counts as yes.
 */
function repositoryRunsPrograms(dir, depth = 0) {
  const dotGit = path.join(dir, '.git');
  // A folder can itself be a bare repository, with its settings beside its files.
  const bare = fs.existsSync(path.join(dir, 'HEAD')) && fs.existsSync(path.join(dir, 'objects'));
  if (!bare && !fs.existsSync(dotGit)) return false;
  if (depth > 8) return true;
  const link = bare ? '' : readText(dotGit).match(/^gitdir:\s*(.+)$/m)?.[1];
  const gitDir = bare ? dir : link ? path.resolve(dir, link.trim()) : dotGit;
  const commonDir = path.resolve(gitDir, readText(path.join(gitDir, 'commondir')).trim());
  const settings = `${readText(path.join(commonDir, 'config'))}\n${readText(path.join(gitDir, 'config.worktree'))}`;
  if (GIT_PROGRAM_SETTING.test(settings)) return true;

  const values = (key) =>
    [...settings.matchAll(new RegExp(`(?:^|\\])[ \\t]*${key}[ \\t]*=[ \\t]*(.*)$`, 'gim'))].map((match) => match[1].trim());
  if (values('fsmonitor').some((value) => !/^(?:true|false)$/i.test(value))) return true;
  const hooks = values('hookspath');
  const worktrees = values('worktree');
  if ([...hooks, ...worktrees].some((value) => /["\\;#]/.test(value))) return true;
  const tops = worktrees.length > 0 ? worktrees.map((value) => path.resolve(gitDir, value)) : [dir];
  const hookDirs = hooks.length > 0 ? tops.flatMap((top) => hooks.map((value) => expandUserPath(value, top))) : [path.join(commonDir, 'hooks')];
  if (hookDirs.some((hookDir) => fs.existsSync(path.join(hookDir, 'post-index-change')))) return true;

  const inside = indexedRepositories(gitDir);
  return !inside || inside.some((name) => tops.some((top) => repositoryRunsPrograms(path.join(top, name), depth + 1)));
}

/**
 * Whether git, run in `cwd`, could start a program just by reading. An unpacked archive can
 * carry such settings, and git skips a broken inner repository, so every level is checked.
 */
export function gitRepoRunsPrograms(cwd) {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (repositoryRunsPrograms(dir)) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

// Subcommands that only list when used this way.
const GIT_LISTS = {
  branch: (texts) => texts.every((text) => SAFE_GIT_BRANCH_FLAGS.has(text)),
  describe: (texts) => texts.every((text) => !text.startsWith('-') || GIT_DESCRIBE_FLAGS.test(text)),
  remote: (texts) => texts.every((text) => text === '-v' || text === '--verbose'),
  stash: (texts) => texts[0] === 'list',
  tag: (texts) => texts.length === 0 || (/^(?:-l|--list)$/.test(texts[0]) && !texts.slice(1).some((text) => text.startsWith('-'))),
};

function restrictGit(args, cwd) {
  const sub = args[0]?.text || '';
  const rest = args.slice(1);
  if (Object.hasOwn(GIT_LISTS, sub)) {
    if (!GIT_LISTS[sub](rest.map(({ text }) => text))) return `This use of git ${sub} requires approval.`;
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
  date: (args) => {
    const texts = args.map(({ text }) => text);
    let isDryRun = false;
    let at = 0;
    // Options end at the first plain word, which would be the new time.
    for (; /^-[^-]/.test(texts[at] || ''); at++) {
      const flags = /^-([ujR]*)(?:([Irvf])(.*))?$/.exec(texts[at]);
      if (!flags) return 'Setting the clock requires approval.';
      isDryRun ||= flags[1].includes('j');
      if (/[rvf]/.test(flags[2] || '') && !flags[3]) at++;
    }
    return isDryRun || texts.slice(at).every((text) => text.startsWith('+')) ? null : 'Setting the clock requires approval.';
  },
  sort: (args) =>
    onlyFlags(args, SORT_READ_FLAGS) && !args.some(mayExpandToFlag) ? null : 'sort writing a file requires approval.',
  // A second plain word is a file that uniq writes. A lone `-` counts as one, and after `--`
  // everything does.
  uniq: (args) =>
    args.filter(({ text }) => text === '-' || !text.startsWith('-')).length <= 1 &&
    args.every(({ text, glob }) => glob === -1 && text !== '--')
      ? null
      : 'uniq writing a file requires approval.',
  sed: ([flag, script, ...files]) =>
    flag?.text === '-n' &&
    /^\d+(?:,(?:\d+|\$))?p$/.test(script?.text || '') &&
    !files.some((word) => word.text.startsWith('-') || mayExpandToFlag(word))
      ? null
      : 'sed other than printing lines, as in sed -n 1,20p, requires approval.',
  ps: (args) => (args.some(showsEnvironment) ? 'Process environments can hold secrets, so this requires approval.' : null),
};

/**
 * Classify a shell command: 'catastrophic' and 'blocked' never run, 'private' always asks,
 * 'risky' asks unless the user chose to auto-run, 'readonly' just runs. `cwd` is the folder
 * the command would run in, `dataDir` the app's own data folder.
 */
export function classifyCommand(command, extraAllowedVerbs = [], { cwd = os.homedir(), dataDir } = {}) {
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

  const { commands, sure } = parseCommands(raw, cwd) || {};
  const opening = commands?.filter(({ words }) => !NAMES_ONLY_VERBS.has(words[0].text));
  const matcher = privatePathMatcher({ cwd, dataDir });
  const opened = (opening || []).flatMap(({ words, cwd: folder }) => [
    ...(words[0].text === 'git' ? [matcher(folder)] : []),
    ...words.map((word) => privateWord(word, matcher, folder)),
  ]);
  if (opened.includes('settings') || (opening?.length !== 0 && raw.toLowerCase().includes('.localgravity/config.json'))) {
    return { level: 'blocked', reason: SETTINGS_BLOCK_REASON };
  }
  if (!commands) {
    return { level: 'risky', reason: 'Shell chaining, redirection, expansion or substitution requires approval.' };
  }
  const opensPrivate = { level: 'private', reason: 'This opens a file that can hold keys or passwords.' };
  if (!sure) {
    return opened.includes('private')
      ? opensPrivate
      : { level: 'risky', reason: 'A cd joined with ; or || may not take effect, so this requires approval. Join the parts with && instead.' };
  }
  const verdicts = commands.map((simple) => classifyPlainWords(simple.words, extraAllowedVerbs, simple.cwd));
  const risky = verdicts.find(({ level }) => level !== 'readonly');
  if (risky) return risky;
  if (opened.includes('private')) return opensPrivate;
  if (opening.some(({ words, cwd: folder }) => foldersRead(words, folder).some((dir) => holdsPrivateFiles(dir, matcher)))) {
    return {
      level: 'private',
      reason: 'This reads a whole folder that holds keys or passwords, or is too large to check. search_files leaves those out.',
    };
  }
  return verdicts[0];
}

/** Classify one simple command, already split into plain words. */
function classifyPlainWords(words, extraAllowedVerbs, cwd) {
  const verb = words[0]?.text || '';
  const args = words.slice(1);
  const asksVersion =
    args.length === 1 &&
    (args[0].text === SHORT_VERSION_FLAGS[verb] || (args[0].text === '--version' && VERSION_VERBS.has(verb)));
  const restriction = asksVersion ? null : Object.hasOwn(RESTRICTED_VERBS, verb) ? RESTRICTED_VERBS[verb](args, cwd) : undefined;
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
  // Real paths, so a link inside a managed folder cannot reach outside it.
  const resolved = realPath(path.resolve(expandUserPath(targetPath)));
  const allowedRoots = [skillsDir, knowledgeDir].filter(Boolean).map((d) => realPath(path.resolve(d)));
  const insideManaged = allowedRoots.some(
    (root) => resolved === root || resolved.startsWith(root + path.sep)
  );
  return { autoAllowInAskMode: insideManaged };
}
