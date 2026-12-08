export const SORT_MODES = Object.freeze(['last-updated', 'last-prompted', 'name']);

const DAY_MS = 86_400_000;
const UNIT_MS = {
  days: DAY_MS,
  weeks: 7 * DAY_MS,
  months: 30 * DAY_MS,
};

/**
 * Return true when needle is empty or matches any string value (needle must be lowercased).
 *
 * @param {string} needle
 * @param {...unknown} values
 * @returns {boolean}
 */
export function matchesQuery(needle, ...values) {
  if (!needle) return true;
  return values.some((v) => typeof v === 'string' && v.toLowerCase().includes(needle));
}

function compareNames(a, b) {
  return String(a?.name ?? '').localeCompare(String(b?.name ?? ''), undefined, {
    sensitivity: 'base',
  });
}

function numericOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function compareProjects(a, b, sortBy) {
  if (sortBy === 'name') {
    return compareNames(a, b);
  }

  if (sortBy === 'last-prompted') {
    const aPrompted = numericOrNull(a?.lastPromptedMs);
    const bPrompted = numericOrNull(b?.lastPromptedMs);
    if (aPrompted === null && bPrompted === null) {
      const aUpdated = numericOrNull(a?.lastUpdatedMs) ?? -Infinity;
      const bUpdated = numericOrNull(b?.lastUpdatedMs) ?? -Infinity;
      if (bUpdated !== aUpdated) return bUpdated - aUpdated;
      return compareNames(a, b);
    }
    if (aPrompted === null) return 1;
    if (bPrompted === null) return -1;
    if (bPrompted !== aPrompted) return bPrompted - aPrompted;
    return compareNames(a, b);
  }

  const aUpdated = numericOrNull(a?.lastUpdatedMs);
  const bUpdated = numericOrNull(b?.lastUpdatedMs);
  if (aUpdated === null && bUpdated === null) {
    return compareNames(a, b);
  }
  if (aUpdated === null) return 1;
  if (bUpdated === null) return -1;
  if (bUpdated !== aUpdated) return bUpdated - aUpdated;
  return compareNames(a, b);
}

/**
 * Filter projects by search text and cleanup/conversation toggles, then sort.
 *
 * @param {Array<object>} projects
 * @param {{
 *   filterText?: string,
 *   hideNoCleanup?: boolean,
 *   hideNoConversations?: boolean,
 *   sortBy?: 'last-updated' | 'last-prompted' | 'name'
 * }} [options]
 * @returns {Array<object>}
 */
export function filterAndSortProjects(projects, options = {}) {
  if (!Array.isArray(projects)) return [];
  const {
    filterText = '',
    hideNoCleanup = false,
    hideNoConversations = false,
    sortBy = 'last-updated',
  } = options || {};

  const needle = typeof filterText === 'string' ? filterText.trim().toLowerCase() : '';
  const filtered = [];

  for (const project of projects) {
    if (!project) continue;
    if (hideNoCleanup && !project.hasCleanup) continue;
    if (hideNoConversations && (project.conversations?.totalCount ?? 0) <= 0) continue;

    if (!needle) {
      filtered.push(project);
      continue;
    }

    if (matchesQuery(needle, project.name, project.id)) {
      filtered.push(project);
      continue;
    }

    const envs = Array.isArray(project.environments) ? project.environments : [];
    const matchingEnvs = envs.filter(
      (env) =>
        matchesQuery(needle, env.name, env.id, env.state) ||
        (Array.isArray(env.worktrees) &&
          env.worktrees.some((wt) => matchesQuery(needle, wt.branch, wt.path, wt.folderUri))),
    );
    if (matchingEnvs.length > 0) {
      filtered.push({ ...project, environments: matchingEnvs });
    }
  }

  const mode = SORT_MODES.includes(sortBy) ? sortBy : 'last-updated';
  filtered.sort((a, b) => compareProjects(a, b, mode));
  return filtered;
}

/**
 * Format an epoch millisecond timestamp as a compact relative time string.
 *
 * @param {number | null | undefined} ms
 * @param {number} [nowMs]
 * @returns {string}
 */
export function formatRelativeTime(ms, nowMs = Date.now()) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    return 'Never';
  }
  const diffMs = nowMs - ms;
  if (diffMs < 60_000) {
    return 'just now';
  }
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(diffMs / DAY_MS);
  if (days < 30) {
    return `${days}d ago`;
  }
  if (days < 365) {
    return `${Math.min(11, Math.floor(days / 30))}mo ago`;
  }
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

/**
 * Count archived conversations older than the given age cutoff and summarize bytes/skipped running items.
 *
 * @param {Array<{ archivedAtMs: number | null, diskBytes?: number, isRunning?: boolean }>} archivedConversations
 * @param {number} amount
 * @param {'days' | 'weeks' | 'months'} unit
 * @param {number} [nowMs]
 * @returns {{ count: number, bytes: number, skippedRunning: number }}
 */
export function countArchivedOlderThan(archivedConversations, amount, unit, nowMs = Date.now()) {
  if (
    !Array.isArray(archivedConversations) ||
    !Number.isInteger(amount) ||
    amount < 1 ||
    amount > 3650 ||
    typeof unit !== 'string' ||
    !Object.hasOwn(UNIT_MS, unit) ||
    !Number.isFinite(nowMs)
  ) {
    return { count: 0, bytes: 0, skippedRunning: 0 };
  }

  const cutoffMs = nowMs - amount * UNIT_MS[unit];
  let count = 0;
  let bytes = 0;
  let skippedRunning = 0;

  for (const conv of archivedConversations) {
    if (!conv || typeof conv.archivedAtMs !== 'number' || !Number.isFinite(conv.archivedAtMs)) {
      continue;
    }
    if (conv.archivedAtMs > cutoffMs) {
      continue;
    }
    if (conv.isRunning) {
      skippedRunning += 1;
      continue;
    }
    count += 1;
    if (typeof conv.diskBytes === 'number' && Number.isFinite(conv.diskBytes)) {
      bytes += conv.diskBytes;
    }
  }

  return { count, bytes, skippedRunning };
}
