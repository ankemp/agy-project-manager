import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeContainedPath } from './paths.mjs';
import {
  loadProjectConversations,
  computeConversationDiskBytes,
  isSafeConversationId,
} from './conversations-store.mjs';

const DAY_MS = 86_400_000;
const UNIT_MS = {
  days: DAY_MS,
  weeks: 7 * DAY_MS,
  months: 30 * DAY_MS,
};

/**
 * Compute epoch millisecond cutoff for age-based conversation purging.
 * @param {number} amount
 * @param {'days' | 'weeks' | 'months'} unit
 * @param {number} [nowMs]
 * @returns {number}
 */
export function computeCutoffMs(amount, unit, nowMs = Date.now()) {
  if (!Number.isInteger(amount) || amount < 1 || amount > 3650) {
    throw new RangeError(`Invalid amount: ${String(amount)} (expected integer 1..3650)`);
  }
  if (typeof unit !== 'string' || !Object.hasOwn(UNIT_MS, unit)) {
    throw new RangeError(`Invalid unit: ${String(unit)} (expected days, weeks, or months)`);
  }
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`Invalid nowMs: ${String(nowMs)}`);
  }
  return nowMs - amount * UNIT_MS[unit];
}

/**
 * Attempt to delete a conversation via the running Antigravity Language Server Connect endpoint.
 * @param {string} conversationId
 * @param {{ lsAddress?: string, csrfToken?: string, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<{ ok: boolean, fallbackAllowed: boolean, error?: string }>}
 */
export async function deleteConversationViaService(conversationId, opts = {}) {
  if (!isSafeConversationId(conversationId)) {
    return {
      ok: false,
      fallbackAllowed: false,
      error: `INVALID_CONVERSATION_ID: ${String(conversationId)}`,
    };
  }

  const { lsAddress, csrfToken, fetchImpl = fetch } = opts || {};
  if (!lsAddress || !csrfToken) {
    return { ok: false, fallbackAllowed: true, error: 'LS_UNAVAILABLE' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, fallbackAllowed: true, error: 'FETCH_UNAVAILABLE' };
  }

  const normalizedAddress = String(lsAddress)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (!normalizedAddress) {
    return { ok: false, fallbackAllowed: true, error: 'LS_UNAVAILABLE' };
  }

  const url = `http://${normalizedAddress}/product.v1.ConversationService/DeleteConversation`;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': String(csrfToken),
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(10_000),
    });

    if (res?.ok) {
      return { ok: true, fallbackAllowed: false };
    }
    return {
      ok: false,
      fallbackAllowed: true,
      error: `HTTP_${res?.status ?? 'ERROR'}`,
    };
  } catch (err) {
    return {
      ok: false,
      fallbackAllowed: true,
      error: err?.message || String(err),
    };
  }
}

async function safeLstat(targetPath) {
  try {
    return await fs.lstat(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function measureDirectoryBytes(dirPath, rootDir) {
  const safeDir = assertSafeContainedPath(dirPath, rootDir);
  const entries = await fs.readdir(safeDir, { withFileTypes: true });
  let total = 0;

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const childPath = assertSafeContainedPath(path.join(safeDir, entry.name), rootDir);
    if (entry.isDirectory()) {
      total += await measureDirectoryBytes(childPath, rootDir);
    } else if (entry.isFile()) {
      const stat = await safeLstat(childPath);
      if (stat && !stat.isSymbolicLink() && stat.isFile()) {
        total += stat.size;
      }
    }
  }

  return total;
}

async function measurePathBytes(safePath, stat, rootDir) {
  if (stat.isSymbolicLink()) {
    return 0;
  }
  if (stat.isFile()) {
    return stat.size;
  }
  if (stat.isDirectory()) {
    return measureDirectoryBytes(safePath, rootDir);
  }
  return 0;
}

function buildCandidatePaths(antigravityDir, id) {
  return [
    path.join(antigravityDir, 'conversations', `${id}.db`),
    path.join(antigravityDir, 'conversations', `${id}.db-shm`),
    path.join(antigravityDir, 'conversations', `${id}.db-wal`),
    path.join(antigravityDir, 'annotations', `${id}.pbtxt`),
    path.join(antigravityDir, 'presence', `${id}.lock`),
    path.join(antigravityDir, 'brain', id),
  ];
}

/**
 * Safely delete all on-disk artifacts for the given conversation IDs inside antigravityDir.
 * @param {string} antigravityDir
 * @param {string[]} conversationIds
 * @returns {Promise<{ deletedPaths: string[], freedBytes: number, errors: Array<{ path: string, message: string }> }>}
 */
export async function deleteConversationFiles(antigravityDir, conversationIds) {
  const deletedPaths = [];
  let freedBytes = 0;
  const errors = [];

  if (!Array.isArray(conversationIds) || conversationIds.length === 0) {
    return { deletedPaths, freedBytes, errors };
  }
  if (typeof antigravityDir !== 'string' || !antigravityDir) {
    return {
      deletedPaths,
      freedBytes,
      errors: [{ path: String(antigravityDir ?? ''), message: 'antigravityDir is required' }],
    };
  }

  const uniqueIds = [];
  const seen = new Set();
  for (const id of conversationIds) {
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  for (const id of uniqueIds) {
    if (!isSafeConversationId(id)) {
      errors.push({ path: String(id), message: `Invalid conversation ID: ${String(id)}` });
      continue;
    }

    for (const candidate of buildCandidatePaths(antigravityDir, id)) {
      try {
        const safePath = assertSafeContainedPath(candidate, antigravityDir);
        const stat = await safeLstat(safePath);
        if (!stat) {
          continue;
        }
        const bytes = await measurePathBytes(safePath, stat, antigravityDir);
        await fs.rm(safePath, { recursive: true, force: true });
        deletedPaths.push(safePath);
        freedBytes += bytes;
      } catch (err) {
        errors.push({ path: candidate, message: err?.message || String(err) });
      }
    }
  }

  return { deletedPaths, freedBytes, errors };
}

function resolvePurgeMethod(serviceCount, diskCount) {
  if (serviceCount > 0 && diskCount > 0) return 'mixed';
  if (serviceCount > 0) return 'service';
  if (diskCount > 0) return 'disk';
  return 'none';
}

/**
 * Purge archived conversations for a project older than the specified age cutoff.
 * Prefers Language Server DeleteConversation and falls back to contained disk deletion when unavailable.
 *
 * @param {{ antigravityDir?: string, worktreesDir?: string }} config
 * @param {{
 *   projectId: string,
 *   amount: number,
 *   unit: 'days' | 'weeks' | 'months',
 *   dryRun?: boolean,
 *   nowMs?: number,
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch
 * }} params
 */
export async function purgeArchivedConversations(config = {}, params = {}) {
  const dryRun = Boolean(params?.dryRun);
  const projectId = typeof params?.projectId === 'string' ? params.projectId : '';
  const nowMs = params?.nowMs ?? Date.now();
  const env = params?.env ?? process.env;
  const fetchImpl = params?.fetchImpl ?? fetch;

  const cutoffMs = computeCutoffMs(params?.amount, params?.unit, nowMs);
  const antigravityDir =
    config?.antigravityDir || (config?.worktreesDir ? path.dirname(config.worktreesDir) : null);

  if (!antigravityDir) {
    return {
      ok: false,
      dryRun,
      projectId,
      cutoffMs,
      matchedCount: 0,
      matchedBytes: 0,
      skippedRunningCount: 0,
      deletedCount: 0,
      freedBytes: 0,
      method: 'none',
      errors: [{ conversationId: '', message: 'antigravityDir is required' }],
    };
  }

  if (!projectId) {
    return {
      ok: false,
      dryRun,
      projectId,
      cutoffMs,
      matchedCount: 0,
      matchedBytes: 0,
      skippedRunningCount: 0,
      deletedCount: 0,
      freedBytes: 0,
      method: 'none',
      errors: [{ conversationId: '', message: 'projectId is required' }],
    };
  }

  const conversationMap = await loadProjectConversations(antigravityDir);
  const projectSummary = conversationMap.get(projectId);
  if (!projectSummary) {
    return {
      ok: true,
      dryRun,
      projectId,
      cutoffMs,
      matchedCount: 0,
      matchedBytes: 0,
      skippedRunningCount: 0,
      deletedCount: 0,
      freedBytes: 0,
      method: 'none',
      errors: [],
    };
  }

  let skippedRunningCount = 0;
  const toPurge = [];
  for (const conv of projectSummary.archivedConversations) {
    if (conv.archivedAtMs === null || conv.archivedAtMs > cutoffMs) {
      continue;
    }
    if (conv.isRunning) {
      skippedRunningCount += 1;
      continue;
    }
    toPurge.push(conv);
  }

  const matchedCount = toPurge.length;
  const matchedBytes = toPurge.reduce((sum, conv) => sum + (conv.diskBytes || 0), 0);

  if (dryRun || matchedCount === 0) {
    return {
      ok: true,
      dryRun,
      projectId,
      cutoffMs,
      matchedCount,
      matchedBytes,
      skippedRunningCount,
      deletedCount: 0,
      freedBytes: 0,
      method: 'none',
      errors: [],
    };
  }

  const lsAddress = env?.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = env?.ANTIGRAVITY_CSRF_TOKEN;

  let serviceCount = 0;
  let diskCount = 0;
  let deletedCount = 0;
  let freedBytes = 0;
  const errors = [];

  for (const conv of toPurge) {
    const idsToDelete = [conv.id, ...(Array.isArray(conv.descendantIds) ? conv.descendantIds : [])];
    const safeIds = idsToDelete.filter((id) => isSafeConversationId(id));
    const preMeasuredBytes =
      typeof conv.diskBytes === 'number'
        ? conv.diskBytes
        : await computeConversationDiskBytes(antigravityDir, safeIds);

    const svcRes = await deleteConversationViaService(conv.id, {
      lsAddress,
      csrfToken,
      fetchImpl,
    });

    if (svcRes.ok) {
      deletedCount += 1;
      freedBytes += preMeasuredBytes;
      serviceCount += 1;
      continue;
    }

    if (!svcRes.fallbackAllowed) {
      errors.push({
        conversationId: conv.id,
        message: svcRes.error || 'Service deletion rejected without fallback',
      });
      continue;
    }

    const diskRes = await deleteConversationFiles(antigravityDir, idsToDelete);
    freedBytes += diskRes.freedBytes;
    if (diskRes.errors.length === 0) {
      deletedCount += 1;
      diskCount += 1;
    } else {
      if (diskRes.deletedPaths.length > 0) {
        diskCount += 1;
      }
      for (const err of diskRes.errors) {
        errors.push({
          conversationId: conv.id,
          message: `${err.path}: ${err.message}`,
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    dryRun,
    projectId,
    cutoffMs,
    matchedCount,
    matchedBytes,
    skippedRunningCount,
    deletedCount,
    freedBytes,
    method: resolvePurgeMethod(serviceCount, diskCount),
    errors,
  };
}
