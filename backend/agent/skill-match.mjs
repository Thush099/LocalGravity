import { hasWord, keywords } from '../text-match.mjs';

/**
 * Score how relevant an installed skill is to a user message using trigger hits,
 * slug overlap, and description overlap.
 */
export function scoreSkillForMessage(skill, message) {
  // A file called report.pdf does not make the request about reports.
  const said = keywords(String(message || '').replace(/\S+\.[a-z0-9]{2,5}\b/gi, ' '));
  if (said.length === 0) return 0;

  let score = 0;
  for (const trigger of skill?.triggers || []) {
    const wanted = keywords(trigger);
    if (wanted.length > 0 && wanted.every((word) => hasWord(said, word))) score += 3 + wanted.length;
  }
  for (const word of keywords(skill?.slug || skill?.name)) {
    if (hasWord(said, word)) score += 2;
  }
  const overlap = keywords(skill?.description).filter((word) => word.length > 3 && hasWord(said, word)).length;
  score += Math.min(overlap, 5);
  // Something the user taught beats a built-in skill on an equal match.
  return score > 0 && !skill.isStarter ? score + 1 : score;
}

/**
 * Return the best matching skills for a message, highest score first.
 * A minimum score keeps generic chatter from surfacing irrelevant skills.
 */
export function selectRelevantSkills(skills = [], message = '', { limit = 2, minScore = 4 } = {}) {
  return skills
    .map((skill) => ({ skill, score: scoreSkillForMessage(skill, message) }))
    .filter((entry) => entry.score >= minScore)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return String(a.skill.slug).localeCompare(String(b.skill.slug));
    })
    .slice(0, Math.max(1, limit))
    .map((entry) => entry.skill);
}
