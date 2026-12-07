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

/**
 * List user projects from projectsDir, excluding internal/sidecar/backup files.
 * @param {string} projectsDir
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function listUserProjects(projectsDir) {
  let entries;
  try {
    entries = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const projects = [];
  for (const entry of entries) {
    if (!(entry.isFile() || entry.isSymbolicLink())) {
      continue;
    }
    if (!entry.name.endsWith('.json') || EXCLUDED_PROJECT_FILES.has(entry.name)) {
      continue;
    }

    const filePath = path.join(projectsDir, entry.name);
    const { data, mtimeMs } = await readProjectFile(filePath);
    if (!data || typeof data !== 'object' || Boolean(data.sidecar)) {
      continue;
    }

    const fallbackId = path.basename(entry.name, '.json');
    const id = String(data.id ?? fallbackId);
    const name = String(data.name ?? id);

    projects.push({
      id,
      name,
      filePath,
      mtimeMs,
      projectResources: parseProjectResources(data),
      environments: parseEnvironments(data),
      raw: data,
    });
  }

  projects.sort((a, b) => a.name.localeCompare(b.name));
  return projects;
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
  if (Math.abs(stat.mtimeMs - expectedMtimeMs) > 1) {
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
