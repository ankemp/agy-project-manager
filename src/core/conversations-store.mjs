import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertSafeContainedPath } from './paths.mjs';

const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Validate that a conversation ID is safe for path construction (no separators or traversal).
 * @param {unknown} id
 * @returns {boolean}
 */
export function isSafeConversationId(id) {
  return (
    typeof id === 'string' &&
    SAFE_CONVERSATION_ID_RE.test(id) &&
    id !== '.' &&
    id !== '..'
  );
}

function assertSafeConversationId(id) {
  if (!isSafeConversationId(id)) {
    const err = new Error(`Invalid conversation ID: ${String(id)}`);
    err.code = 'INVALID_CONVERSATION_ID';
    throw err;
  }
}

function unescapePbtxtString(raw) {
  return raw.replace(/\\(.)/g, (_, ch) => {
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    if (ch === 'r') return '\r';
    return ch;
  });
}

/**
 * Parse a conversation annotation `.pbtxt` file for archival status, timestamp, and title.
 * @param {string} text
 * @returns {{ archived: boolean, archivedAtMs: number | null, title: string | null }}
 */
export function parseAnnotationPbtxt(text) {
  if (typeof text !== 'string' || !text) {
    return { archived: false, archivedAtMs: null, title: null };
  }

  const titleMatch = text.match(/title:\s*"((?:\\.|[^"\\])*)"/);
  const title = titleMatch ? unescapePbtxtString(titleMatch[1]) : null;

  const stripped = text.replace(/"(?:\\.|[^"\\])*"/g, '""');
  const archived = /(?:^|\s)archived:\s*true(?:\s|$)/.test(stripped);
  const tsMatch = stripped.match(
    /archival_status_timestamp:\s*\{[^}]*seconds:\s*(\d+)(?:[^}]*nanos:\s*(\d+))?[^}]*\}/
  );

  let archivedAtMs = null;
  if (archived && tsMatch) {
    const seconds = Number(tsMatch[1]);
    const nanos = Number(tsMatch[2] ?? 0);
    const ms = seconds * 1000 + Math.floor(nanos / 1e6);
    if (Number.isFinite(ms)) {
      archivedAtMs = ms;
    }
  }

  return { archived, archivedAtMs, title };
}

/**
 * Parse a SQLite microsecond UTC timestamp string into epoch milliseconds.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseSqliteTimestampMs(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const match = trimmed.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/
  );
  if (!match) {
    const fallback = Date.parse(trimmed);
    return !Number.isFinite(fallback) || fallback <= 0 ? null : fallback;
  }

  const [, datePart, timePart, fracPart, tzPart] = match;
  const msPart = fracPart ? `.${fracPart.slice(0, 3).padEnd(3, '0')}` : '';
  const tz = tzPart || 'Z';
  const parsed = Date.parse(`${datePart}T${timePart}${msPart}${tz}`);
  return !Number.isFinite(parsed) || parsed <= 0 ? null : parsed;
}

const IGNORED_ARTIFACT_ERROR_CODES = new Set([
  'PATH_OUTSIDE_ROOT',
  'EACCES',
  'EISDIR',
  'ELOOP',
  'ENOENT',
  'ENOTDIR',
]);

function isIgnoredArtifactError(err) {
  return Boolean(err && IGNORED_ARTIFACT_ERROR_CODES.has(err.code));
}

/**
 * Build candidate on-disk artifact paths for a conversation ID, ordered with data artifacts
 * first and the archival annotation file last.
 * @param {string} antigravityDir
 * @param {string} id
 * @returns {string[]}
 */
export function buildConversationArtifactPaths(antigravityDir, id) {
  assertSafeConversationId(id);
  return [
    path.join(antigravityDir, 'conversations', `${id}.db`),
    path.join(antigravityDir, 'conversations', `${id}.db-shm`),
    path.join(antigravityDir, 'conversations', `${id}.db-wal`),
    path.join(antigravityDir, 'presence', `${id}.lock`),
    path.join(antigravityDir, 'brain', id),
    path.join(antigravityDir, 'annotations', `${id}.pbtxt`),
  ];
}

/**
 * Call lstat on targetPath, returning null on ENOENT or ENOTDIR.
 * @param {string} targetPath
 * @returns {Promise<import('node:fs').Stats | null>}
 */
export async function safeLstat(targetPath) {
  try {
    return await fs.lstat(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

async function mapPool(items, limit, fn) {
  if (items.length === 0) {
    return;
  }
  const workerCount = Math.min(limit, items.length);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await fn(items[idx], idx);
      }
    }),
  );
}

async function sumDirectoryBytes(safeDir) {
  let entries;
  try {
    entries = await fs.readdir(safeDir, { withFileTypes: true });
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return 0;
    }
    throw err;
  }

  let total = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const childPath = path.join(safeDir, entry.name);
    if (entry.isDirectory()) {
      total += await sumDirectoryBytes(childPath);
    } else if (entry.isFile()) {
      try {
        const stat = await safeLstat(childPath);
        if (stat && !stat.isSymbolicLink() && stat.isFile()) {
          total += stat.size;
        }
      } catch (err) {
        if (!isIgnoredArtifactError(err)) {
          throw err;
        }
      }
    }
  }
  return total;
}

/**
 * Measure on-disk byte size for a candidate artifact inside antigravityDir without following symlinks.
 * @param {string} candidatePath
 * @param {string} antigravityDir
 * @returns {Promise<number>}
 */
export async function measureArtifactBytes(candidatePath, antigravityDir) {
  let lexicalStat;
  try {
    lexicalStat = await safeLstat(candidatePath);
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return 0;
    }
    throw err;
  }

  if (!lexicalStat || lexicalStat.isSymbolicLink()) {
    return 0;
  }

  try {
    const safePath = assertSafeContainedPath(candidatePath, antigravityDir);
    if (lexicalStat.isFile()) {
      return lexicalStat.size;
    }
    if (lexicalStat.isDirectory()) {
      return await sumDirectoryBytes(safePath);
    }
    return 0;
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return 0;
    }
    throw err;
  }
}

/**
 * Compute total on-disk byte size across conversations, annotations, presence locks, and brain dirs.
 * @param {string} antigravityDir
 * @param {string[]} conversationIds
 * @returns {Promise<number>}
 */
export async function computeConversationDiskBytes(antigravityDir, conversationIds) {
  if (!Array.isArray(conversationIds) || conversationIds.length === 0) {
    return 0;
  }

  const uniqueIds = [];
  const seen = new Set();
  for (const id of conversationIds) {
    assertSafeConversationId(id);
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  let rootStat;
  try {
    rootStat = await fs.stat(antigravityDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return 0;
    }
    throw err;
  }
  if (!rootStat.isDirectory()) {
    return 0;
  }

  let totalBytes = 0;
  for (const id of uniqueIds) {
    for (const candidate of buildConversationArtifactPaths(antigravityDir, id)) {
      totalBytes += await measureArtifactBytes(candidate, antigravityDir);
    }
  }

  return totalBytes;
}

function readConversationDbRows(antigravityDir) {
  const dbPath = path.join(antigravityDir, 'conversation_summaries.db');
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    const summaryRows = db
      .prepare(
        `SELECT
          conversation_id,
          project_id,
          parent_conversation_id,
          title,
          last_modified_time,
          last_user_input_time,
          status,
          not_fully_idle
        FROM conversation_summaries`
      )
      .all();

    let parentRows = [];
    try {
      parentRows = db
        .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
        .all();
    } catch {
      parentRows = [];
    }

    return { summaryRows, parentRows };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors on read-only DB handle.
      }
    }
  }
}

function addChildEdge(childrenByParent, parentId, childId) {
  if (!parentId || !childId) {
    return;
  }
  let set = childrenByParent.get(parentId);
  if (!set) {
    set = new Set();
    childrenByParent.set(parentId, set);
  }
  set.add(childId);
}

function collectDescendantIds(rootId, childrenByParent) {
  const visited = new Set([rootId]);
  const queue = [rootId];
  const descendants = [];

  while (queue.length > 0) {
    const current = queue.shift();
    const children = childrenByParent.get(current);
    if (!children) {
      continue;
    }
    for (const childId of children) {
      if (!visited.has(childId)) {
        visited.add(childId);
        descendants.push(childId);
        queue.push(childId);
      }
    }
  }

  return descendants;
}

function isRowRunning(row) {
  return Boolean(
    row &&
      (row.status === 'CASCADE_RUN_STATUS_RUNNING' ||
        row.not_fully_idle === 1 ||
        row.not_fully_idle === true)
  );
}

function maxTimestamp(current, candidate) {
  if (candidate === null || candidate === undefined) {
    return current;
  }
  if (current === null || current === undefined) {
    return candidate;
  }
  return Math.max(current, candidate);
}

function getOrCreateProjectSummary(map, projectId) {
  let summary = map.get(projectId);
  if (!summary) {
    summary = {
      totalCount: 0,
      activeCount: 0,
      archivedCount: 0,
      archivedBytes: 0,
      lastUpdatedMs: null,
      lastPromptedMs: null,
      archivedConversations: [],
    };
    map.set(projectId, summary);
  }
  return summary;
}

async function indexSubdir(antigravityDir, subName) {
  const candidate = path.join(antigravityDir, subName);
  try {
    const stat = await safeLstat(candidate);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      return { dirPath: null, files: new Set(), entries: new Set() };
    }
    const safeDir = assertSafeContainedPath(candidate, antigravityDir);
    const dirents = await fs.readdir(safeDir, { withFileTypes: true });
    const files = new Set();
    const entries = new Set();
    for (const d of dirents) {
      if (d.isSymbolicLink()) {
        continue;
      }
      entries.add(d.name);
      if (d.isFile()) {
        files.add(d.name);
      }
    }
    return { dirPath: safeDir, files, entries };
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return { dirPath: null, files: new Set(), entries: new Set() };
    }
    throw err;
  }
}

async function prepareArtifactIndex(antigravityDir) {
  const [conversations, annotations, brain, presence] = await Promise.all([
    indexSubdir(antigravityDir, 'conversations'),
    indexSubdir(antigravityDir, 'annotations'),
    indexSubdir(antigravityDir, 'brain'),
    indexSubdir(antigravityDir, 'presence'),
  ]);
  return { conversations, annotations, brain, presence };
}

async function statFileBytesFast(dirPath, fileName) {
  if (!dirPath) {
    return 0;
  }
  try {
    const stat = await safeLstat(path.join(dirPath, fileName));
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      return 0;
    }
    return stat.size;
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return 0;
    }
    throw err;
  }
}

async function measureIndexedConversationBytes(index, safeIds, includeBrainBytes) {
  let total = 0;
  for (const id of safeIds) {
    const dbName = `${id}.db`;
    if (index.conversations.files.has(dbName)) {
      total += await statFileBytesFast(index.conversations.dirPath, dbName);
    }
    const shmName = `${id}.db-shm`;
    if (index.conversations.files.has(shmName)) {
      total += await statFileBytesFast(index.conversations.dirPath, shmName);
    }
    const walName = `${id}.db-wal`;
    if (index.conversations.files.has(walName)) {
      total += await statFileBytesFast(index.conversations.dirPath, walName);
    }
    const lockName = `${id}.lock`;
    if (index.presence.files.has(lockName)) {
      total += await statFileBytesFast(index.presence.dirPath, lockName);
    }
    const annName = `${id}.pbtxt`;
    if (index.annotations.files.has(annName)) {
      total += await statFileBytesFast(index.annotations.dirPath, annName);
    }
    if (includeBrainBytes && index.brain.entries.has(id) && index.brain.dirPath) {
      const brainPath = path.join(index.brain.dirPath, id);
      try {
        const stat = await safeLstat(brainPath);
        if (stat && !stat.isSymbolicLink()) {
          if (stat.isDirectory()) {
            total += await sumDirectoryBytes(brainPath);
          } else if (stat.isFile()) {
            total += stat.size;
          }
        }
      } catch (err) {
        if (!isIgnoredArtifactError(err)) {
          throw err;
        }
      }
    }
  }
  return total;
}

/**
 * Load read-only conversation inventory grouped by projectId from Antigravity's SQLite DB and annotations.
 * @param {string} antigravityDir
 * @param {{ includeBrainBytes?: boolean, projectId?: string | null, projectIds?: Set<string> | null }} [options]
 * @returns {Promise<Map<string, {
 *   totalCount: number,
 *   activeCount: number,
 *   archivedCount: number,
 *   archivedBytes: number,
 *   lastUpdatedMs: number | null,
 *   lastPromptedMs: number | null,
 *   archivedConversations: Array<{
 *     id: string,
 *     title: string,
 *     archivedAtMs: number | null,
 *     lastModifiedMs: number | null,
 *     diskBytes: number,
 *     subagentCount: number,
 *     descendantIds: string[],
 *     isRunning: boolean
 *   }>
 * }>>}
 */
export async function loadProjectConversations(antigravityDir, options = {}) {
  const result = new Map();
  if (!antigravityDir) {
    return result;
  }

  const {
    includeBrainBytes = true,
    projectId: filterProjectId = null,
    projectIds: filterProjectIds = null,
  } = options || {};

  const dbData = readConversationDbRows(antigravityDir);
  if (!dbData) {
    return result;
  }

  const artifactIndex = await prepareArtifactIndex(antigravityDir);
  const { summaryRows, parentRows } = dbData;
  const byId = new Map();
  const childrenByParent = new Map();

  for (const row of summaryRows) {
    const id = typeof row.conversation_id === 'string' ? row.conversation_id : '';
    if (!id) {
      continue;
    }
    byId.set(id, row);
    if (typeof row.parent_conversation_id === 'string' && row.parent_conversation_id) {
      addChildEdge(childrenByParent, row.parent_conversation_id, id);
    }
  }

  for (const parentRow of parentRows) {
    const childId = typeof parentRow.conversation_id === 'string' ? parentRow.conversation_id : '';
    const parentId = typeof parentRow.parent_id === 'string' ? parentRow.parent_id : '';
    addChildEdge(childrenByParent, parentId, childId);
  }

  const topLevelRows = [];
  for (const row of summaryRows) {
    const id = typeof row.conversation_id === 'string' ? row.conversation_id : '';
    const projectId = typeof row.project_id === 'string' ? row.project_id : '';
    const parentId =
      typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id : '';

    if (!id || !projectId || parentId || !isSafeConversationId(id)) {
      continue;
    }
    if (filterProjectId && projectId !== filterProjectId) {
      continue;
    }
    if (filterProjectIds && !filterProjectIds.has(projectId)) {
      continue;
    }

    const hasArtifact =
      artifactIndex.conversations.files.has(`${id}.db`) ||
      artifactIndex.brain.entries.has(id) ||
      artifactIndex.annotations.files.has(`${id}.pbtxt`);
    if (!hasArtifact) {
      continue;
    }

    topLevelRows.push({ row, id, projectId });
  }

  const annotationsById = new Map();
  const rowsWithAnn = topLevelRows.filter(({ id }) =>
    artifactIndex.annotations.files.has(`${id}.pbtxt`),
  );
  await mapPool(rowsWithAnn, 64, async ({ id }) => {
    if (!artifactIndex.annotations.dirPath) {
      return;
    }
    const annPath = path.join(artifactIndex.annotations.dirPath, `${id}.pbtxt`);
    try {
      const text = await fs.readFile(annPath, 'utf8');
      annotationsById.set(id, parseAnnotationPbtxt(text));
    } catch (err) {
      if (!isIgnoredArtifactError(err)) {
        throw err;
      }
    }
  });

  const archivedWork = [];
  for (const { row, id, projectId } of topLevelRows) {
    const annotation = annotationsById.get(id) || {
      archived: false,
      archivedAtMs: null,
      title: null,
    };
    const lastModifiedMs = parseSqliteTimestampMs(row.last_modified_time);
    const lastUserInputMs = parseSqliteTimestampMs(row.last_user_input_time);

    const summary = getOrCreateProjectSummary(result, projectId);
    summary.totalCount += 1;
    summary.lastUpdatedMs = maxTimestamp(summary.lastUpdatedMs, lastModifiedMs);
    summary.lastPromptedMs = maxTimestamp(summary.lastPromptedMs, lastUserInputMs);

    if (annotation.archived) {
      summary.archivedCount += 1;
      const descendantIds = collectDescendantIds(id, childrenByParent);
      const archivedAtMs = annotation.archivedAtMs ?? lastModifiedMs;
      const safeIds = [id, ...descendantIds.filter((descId) => isSafeConversationId(descId))];
      const isRunning =
        isRowRunning(row) || descendantIds.some((descId) => isRowRunning(byId.get(descId)));

      const entry = {
        id,
        title: annotation.title || (typeof row.title === 'string' && row.title) || id,
        archivedAtMs,
        lastModifiedMs,
        diskBytes: 0,
        subagentCount: descendantIds.length,
        descendantIds,
        isRunning,
      };
      summary.archivedConversations.push(entry);
      archivedWork.push({ summary, entry, safeIds });
    } else {
      summary.activeCount += 1;
    }
  }

  await mapPool(archivedWork, 64, async ({ summary, entry, safeIds }) => {
    const diskBytes = await measureIndexedConversationBytes(
      artifactIndex,
      safeIds,
      includeBrainBytes,
    );
    entry.diskBytes = diskBytes;
    summary.archivedBytes += diskBytes;
  });

  return result;
}
