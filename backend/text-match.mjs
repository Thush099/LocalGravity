// Patterns and saved text may use American spelling. Without this, "organise my downloads"
// missed the file-moving tools that "organize my downloads" gets.
const BRITISH_SPELLING_RE =
  /\b((?:re)?(?:organ|summar|human|optim|priorit|categor|minim|maxim|custom|synchron|visual))is(e|ed|es|er|ing|ation)\b/gi;

export function normaliseSpelling(text) {
  return String(text || '')
    .replace(BRITISH_SPELLING_RE, '$1iz$2')
    .replace(/\banalys(e|ed|es|ing)\b/gi, 'analyz$1');
}

// Words that say nothing about the subject. A skill or fact must match on something else.
const FILLER = new Set(
  ('a an and are as at be been by can could did do does for from get give had has have how i if in into is it its just let me my need of ' +
    'on or our please should so some tell that the their them then there these they this those to up us use want was we were what when where which who ' +
    'whose why will with would you your make write turn new about').split(' ')
);

/** Reduce a word to a rough root so "reports", "reporting" and "report" compare equal. */
function stem(word) {
  return word
    .replace(/ies$/, 'y')
    .replace(/(.{4})ly$/, '$1')
    .replace(/(?:ing|ed)$/, (ending, at) => (at >= 4 ? '' : ending))
    .replace(/([^s]{2})s$/, '$1')
    .replace(/e$/, '');
}

/** The distinct meaningful words of a text, stemmed. */
export function keywords(text) {
  const plain = normaliseSpelling(text)
    .toLowerCase()
    .replace(/colour/g, 'color')
    .replace(/(\w)-(?=\w)/g, '$1 ');
  return [...new Set((plain.match(/[a-z0-9]+/g) || []).filter((word) => !FILLER.has(word)).map(stem))];
}

/** Equal, or one typing slip apart (a missing, extra, wrong or swapped letter) in a longer word. */
function sameWord(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end += 1;
  const restA = a.slice(start, a.length - end);
  const restB = b.slice(start, b.length - end);
  return (restA.length <= 1 && restB.length <= 1) || (restA.length === 2 && restB === restA[1] + restA[0]);
}

export function hasWord(words, word) {
  return words.some((candidate) => sameWord(candidate, word));
}
