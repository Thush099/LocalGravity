/**
 * Popover surfaces (theme picker, model switcher, verify history) and the open/close
 * rules they share: which header button toggles which popover, and what the Escape key
 * should close and where focus returns. Kept framework-free (no DOM access) so the
 * keyboard behaviour is unit-testable; the DOM wiring lives in ui/app.js.
 */

/** Every popover surface and the header button that toggles it. */
export const POPOVERS = [
  { popover: 'theme-popover', trigger: 'theme-toggle-btn' },
  { popover: 'model-popover', trigger: 'model-picker-btn' },
  { popover: 'verify-history-popover', trigger: 'verify-history-btn' },
];

/**
 * What pressing Escape should do given the popovers currently open: close all of them
 * and return focus to the trigger of the first open one (registry order), so a keyboard
 * user lands back where they started. With nothing open the plan is empty and focus
 * stays put. Ids that name no popover are ignored.
 */
export function escapeClosePlan(openIds = []) {
  const open = new Set(openIds);
  const opened = POPOVERS.filter((entry) => open.has(entry.popover));
  return {
    close: opened.map((entry) => entry.popover),
    focusTrigger: opened.length > 0 ? opened[0].trigger : null,
  };
}

/**
 * The index to move focus to when a navigation key is pressed in a popover of `count`
 * items while on `current`. Down/Right moves forward and Up/Left moves back, both
 * wrapping so a keyboard user can reach every item without leaving the menu; Home and
 * End jump straight to the first and last item. With nothing focused yet (`current` < 0)
 * Down lands on the first item and Up on the last. An unknown key or an empty menu
 * leaves the index unchanged.
 */
export function nextFocusIndex(current, count, key) {
  if (count <= 0) return current;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  const forward = key === 'ArrowDown' || key === 'ArrowRight';
  const back = key === 'ArrowUp' || key === 'ArrowLeft';
  if (!forward && !back) return current;
  if (current < 0) return forward ? 0 : count - 1;
  const delta = forward ? 1 : -1;
  return (current + delta + count) % count;
}

/**
 * Pure model-list filter: whether a model row should show for a filter query. Blank
 * queries show everything (the list stays intact until the user types); otherwise the
 * query matches case-insensitively as a substring of the model name. Kept pure so the
 * popover filtering is unit-testable.
 */
export function modelMatchesFilter(name, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return true;
  return String(name ?? '').toLowerCase().includes(q);
}

/**
 * Which visible row Enter should activate while a popover's filter box has focus, as an
 * offset into the visible rows (-1 when none are visible). A blank filter confirms the
 * row that is already selected, so Enter can never switch models by accident; once the
 * user has typed, Enter picks the top match — the "type, then ↵" flow.
 */
export function enterPickOffset(visibleCount, selectedOffset, query) {
  if (visibleCount <= 0) return -1;
  const q = String(query ?? '').trim();
  const hasSelected = Number.isInteger(selectedOffset) && selectedOffset >= 0 && selectedOffset < visibleCount;
  if (!q && hasSelected) return selectedOffset;
  return 0;
}
