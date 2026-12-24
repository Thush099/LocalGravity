/**
 * Workspace tabs: quick-switch shortcuts to project folders, shown in the agent
 * workspace header so hopping between repositories is one click instead of a
 * folder-picker round trip. Pure rules only — DOM wiring lives in ui/app.js.
 *
 * Tabs are folder paths, most-recently-used first, capped at
 * WORKSPACE_TAB_LIMIT so the strip never overflows the header.
 */

export const WORKSPACE_TAB_LIMIT = 8;

/** Normalize a folder path for tab identity: trimmed, no trailing slash. */
export function normalizeTabPath(path) {
  if (typeof path !== 'string') return '';
  const trimmed = path.trim();
  if (!trimmed) return '';
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

/**
 * The short label for a tab: the folder's own name ("lattice"), or "~" for the
 * home workspace (empty path).
 */
export function workspaceTabLabel(path) {
  const normalized = normalizeTabPath(path);
  if (!normalized) return '~';
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] || '/';
}

/**
 * Record a folder as used, most recent first. An existing tab moves to the
 * front instead of duplicating; overflow beyond WORKSPACE_TAB_LIMIT drops the
 * least recently used tab.
 */
export function addWorkspaceTab(tabs, path) {
  const normalized = normalizeTabPath(path);
  const current = Array.isArray(tabs) ? tabs.map(normalizeTabPath).filter(Boolean) : [];
  if (!normalized) return current;
  return [normalized, ...current.filter((tab) => tab !== normalized)].slice(0, WORKSPACE_TAB_LIMIT);
}

/** Remove one folder's tab, keeping the rest in order. */
export function removeWorkspaceTab(tabs, path) {
  const normalized = normalizeTabPath(path);
  return (Array.isArray(tabs) ? tabs : []).filter((tab) => normalizeTabPath(tab) !== normalized);
}

/** Restore a stored tab list (JSON string or array) into a clean path list. */
export function parseWorkspaceTabs(stored) {
  let raw = stored;
  if (typeof stored === 'string') {
    try {
      raw = JSON.parse(stored);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const normalized = normalizeTabPath(item);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= WORKSPACE_TAB_LIMIT) break;
    }
  }
  return out;
}
