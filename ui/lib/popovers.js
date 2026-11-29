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
