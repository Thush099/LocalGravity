/**
 * The text one automation card shows, with every field coerced.
 *
 * `automations.json` is a plain file users can edit by hand and old records may lack a name,
 * a prompt, or any run history. Rendering used to read `a.prompt.slice(...)` straight into the
 * card template, so one malformed record threw inside the map and left the whole Automations
 * list blank — every other automation included. Pure and unit-tested.
 */
const PREVIEW_LIMIT = 140;

export function automationCard(record = {}) {
  const a = record && typeof record === 'object' ? record : {};
  const prompt = String(a.prompt ?? '');
  const name = String(a.name ?? '').trim() || 'Untitled automation';
  const preview = prompt.length > PREVIEW_LIMIT ? `${prompt.slice(0, PREVIEW_LIMIT)}...` : prompt;

  const ranAt = a.lastRunAt ? new Date(a.lastRunAt) : null;
  const hasRun = ranAt !== null && !Number.isNaN(ranAt.getTime());
  const status = String(a.lastRunStatus ?? '').trim() || 'unknown';
  return {
    name,
    preview,
    lastRun: hasRun ? `Last run: ${ranAt.toLocaleString()} (${status})` : 'Never run yet',
    // Only a run that reported a reason gets a second line; a bare "error" is already in
    // the status above and repeating it says nothing.
    failure: String(a.lastRunError ?? '').trim(),
    scheduled: Boolean(a.schedule && a.schedule.enabled),
    frequency: String(a.schedule?.frequency ?? ''),
  };
}
