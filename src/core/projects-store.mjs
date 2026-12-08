import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileUriToPath } from './paths.mjs';

export const EXCLUDED_PROJECT_FILES = new Set([
  'default-cli-project.json',
  'outside-of-project.json',
]);

/**
 * Read and parse a single project JSON file along with its mtimeMs.
 * @param {string} filePath
 * @returns {Promise<{ data: Record<string, unknown>, mtimeMs: number }>}
 */
export async function readProjectFile(filePath) {
  const [stat, raw] = await Promise.all([
    fs.stat(filePath),
    fs.readFile(filePath, 'utf8'),
  ]);
  return {
    data: JSON.parse(raw),
    mtimeMs: stat.mtimeMs,
  };
}

function parseProjectResources(data) {
  const items = Array.isArray(data?.projectResources?.resources)
    ? data.projectResources.resources
    : [];

  const parsed = [];
  for (const item of items) {
    if (typeof item?.gitFolder?.folderUri === 'string') {
      parsed.push({
        type: 'git',
        folderUri: item.gitFolder.folderUri,
        fsPath: fileUriToPath(item.gitFolder.folderUri),
        defaultBranch: item.gitFolder.defaultBranch ?? null,
      });
    } else if (typeof item?.folderUri === 'string') {
      parsed.push({
        type: 'folder',
        folderUri: item.folderUri,
        fsPath: fileUriToPath(item.folderUri),
        defaultBranch: null,
      });
    }
  }
  return parsed;
}

function parseEnvironments(data) {
  const envs = Array.isArray(data?.environments?.environments)
    ? data.environments.environments
    : [];

  return envs
    .filter((env) => env && typeof env === 'object')
    .map((env) => {
      const resources = Array.isArray(env?.resources?.resources)
        ? env.resources.resources
        : [];
      const folderUris = resources
        .map((r) => r?.folderUri ?? r?.gitFolder?.folderUri)
        .filter((uri) => typeof uri === 'string');

      return {
        id: String(env.id ?? ''),
        name: String(env.name ?? ''),
        folderUris,
      };
    });
}

async function readProjectEntries(projectsDir, { excludeInternal = false } = {}) {
  let entries;
  try {
    entries = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const results = [];
  for (const entry of entries) {
    if (!(entry.isFile() || entry.isSymbolicLink()) || !entry.name.endsWith('.json')) {
      continue;
    }
    if (excludeInternal && EXCLUDED_PROJECT_FILES.has(entry.name)) {
      continue;
    }

    const filePath = path.join(projectsDir, entry.name);
    let parsed;
    try {
      parsed = await readProjectFile(filePath);
    } catch {
      continue;
    }

    const { data, mtimeMs } = parsed;
    if (!data || typeof data !== 'object') {
      continue;
    }
    if (excludeInternal && Boolean(data.sidecar)) {
      continue;
    }

    results.push({ name: entry.name, filePath, data, mtimeMs });
  }

  return results;
}

/**
 * List user projects from projectsDir, excluding internal/sidecar/backup files.
 * Skips unreadable/corrupt JSON files and dangling symlinks.
 * @param {string} projectsDir
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function listUserProjects(projectsDir) {
  const entries = await readProjectEntries(projectsDir, { excludeInternal: true });
  const projects = entries.map(({ name: entryName, filePath, data, mtimeMs }) => {
    const fallbackId = path.basename(entryName, '.json');
    const id = String(data.id ?? fallbackId);
    const name = String(data.name ?? id);

    return {
      id,
      name,
      filePath,
      mtimeMs,
      projectResources: parseProjectResources(data),
      environments: parseEnvironments(data),
      raw: data,
    };
  });

  projects.sort((a, b) => a.name.localeCompare(b.name));
  return projects;
}

/**
 * Collect all worktree filesystem paths referenced by ANY *.json project file
 * (including internal sidecar, default-cli-project.json, and outside-of-project.json).
 * @param {string} projectsDir
 * @returns {Promise<Set<string>>}
 */
export async function listAllReferencedWorktreePaths(projectsDir) {
  const entries = await readProjectEntries(projectsDir, { excludeInternal: false });
  const referenced = new Set();

  for (const { data } of entries) {
    for (const env of parseEnvironments(data)) {
      for (const uri of env.folderUris) {
        const fsPath = fileUriToPath(uri);
        if (!fsPath) continue;
        referenced.add(path.resolve(fsPath));
        try {
          referenced.add(await fs.realpath(fsPath));
        } catch {
          // Path may not exist on disk yet/anymore; resolved path is already recorded.
        }
      }
    }
  }

  return referenced;
}

/**
 * Atomically update environments.environments in a project JSON file after verifying mtimeMs.
 * Preserves all unmanaged top-level keys and updates updatedAt.
 * @param {string} filePath
 * @param {number} expectedMtimeMs
 * @param {(envs: Array<Record<string, unknown>>) => Array<Record<string, unknown>>} mutateEnvs
 * @returns {Promise<{ updated: boolean, newMtimeMs: number, data: Record<string, unknown> }>}
 */
export async function atomicUpdateProjectEnvironments(filePath, expectedMtimeMs, mutateEnvs) {
  const stat = await fs.stat(filePath);
  if (!Number.isFinite(expectedMtimeMs) || Math.abs(stat.mtimeMs - expectedMtimeMs) > 1) {
    const err = new Error(`Project file modified externally: ${filePath}`);
    err.code = 'MTIME_CONFLICT';
    throw err;
  }

  const rawText = await fs.readFile(filePath, 'utf8');
  const data = JSON.parse(rawText);
  const currentEnvs = Array.isArray(data?.environments?.environments)
    ? data.environments.environments
    : [];

  const nextEnvs = mutateEnvs(structuredClone(currentEnvs));
  const next = {
    ...data,
    environments: {
      ...(data.environments && typeof data.environments === 'object' ? data.environments : {}),
      environments: nextEnvs,
    },
    updatedAt: new Date().toISOString(),
  };

  const tmpPath = `${filePath}.tmp.${randomBytes(6).toString('hex')}`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf8');
    await fs.rename(tmpPath, filePath);
    const newStat = await fs.stat(filePath);
    return {
      updated: true,
      newMtimeMs: newStat.mtimeMs,
      data: next,
    };
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}
