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

async function sumDirectoryBytes(safeDir, rootDir) {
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
    total += await measureArtifactBytes(childPath, rootDir);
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
      return await sumDirectoryBytes(safePath, antigravityDir);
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

async function hasOnDiskArtifact(antigravityDir, id) {
  const candidates = [
    path.join(antigravityDir, 'conversations', `${id}.db`),
    path.join(antigravityDir, 'brain', id),
    path.join(antigravityDir, 'annotations', `${id}.pbtxt`),
  ];

  for (const candidate of candidates) {
    try {
      const stat = await safeLstat(candidate);
      if (!stat || stat.isSymbolicLink()) {
        continue;
      }
      assertSafeContainedPath(candidate, antigravityDir);
      return true;
    } catch (err) {
      if (isIgnoredArtifactError(err)) {
        continue;
      }
      throw err;
    }
  }
  return false;
}

async function readAnnotation(antigravityDir, id) {
  const candidate = path.join(antigravityDir, 'annotations', `${id}.pbtxt`);
  try {
    const stat = await safeLstat(candidate);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      return { archived: false, archivedAtMs: null, title: null };
    }
    const annotationPath = assertSafeContainedPath(candidate, antigravityDir);
    const text = await fs.readFile(annotationPath, 'utf8');
    return parseAnnotationPbtxt(text);
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return { archived: false, archivedAtMs: null, title: null };
    }
    throw err;
  }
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

/**
 * Load read-only conversation inventory grouped by projectId from Antigravity's SQLite DB and annotations.
 * @param {string} antigravityDir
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
export async function loadProjectConversations(antigravityDir) {
  const result = new Map();
  if (!antigravityDir) {
    return result;
  }

  const dbData = readConversationDbRows(antigravityDir);
  if (!dbData) {
    return result;
  }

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

  for (const row of summaryRows) {
    const id = typeof row.conversation_id === 'string' ? row.conversation_id : '';
    const projectId = typeof row.project_id === 'string' ? row.project_id : '';
    const parentId =
      typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id : '';

    if (!id || !projectId || parentId || !isSafeConversationId(id)) {
      continue;
    }

    if (!(await hasOnDiskArtifact(antigravityDir, id))) {
      continue;
    }

    const descendantIds = collectDescendantIds(id, childrenByParent);
    const annotation = await readAnnotation(antigravityDir, id);
    const lastModifiedMs = parseSqliteTimestampMs(row.last_modified_time);
    const lastUserInputMs = parseSqliteTimestampMs(row.last_user_input_time);

    const summary = getOrCreateProjectSummary(result, projectId);
    summary.totalCount += 1;
    summary.lastUpdatedMs = maxTimestamp(summary.lastUpdatedMs, lastModifiedMs);
    summary.lastPromptedMs = maxTimestamp(summary.lastPromptedMs, lastUserInputMs);

    if (annotation.archived) {
      summary.archivedCount += 1;
      const archivedAtMs = annotation.archivedAtMs ?? lastModifiedMs;
      const safeIds = [id, ...descendantIds.filter((descId) => isSafeConversationId(descId))];
      const diskBytes = await computeConversationDiskBytes(antigravityDir, safeIds);
      const isRunning =
        isRowRunning(row) || descendantIds.some((descId) => isRowRunning(byId.get(descId)));

      summary.archivedBytes += diskBytes;
      summary.archivedConversations.push({
        id,
        title: annotation.title || (typeof row.title === 'string' && row.title) || id,
        archivedAtMs,
        lastModifiedMs,
        diskBytes,
        subagentCount: descendantIds.length,
        descendantIds,
        isRunning,
      });
    } else {
      summary.activeCount += 1;
    }
  }

  return result;
}
