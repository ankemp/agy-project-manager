import fs from 'node:fs/promises';
import path from 'node:path';
import {
  fileUriToPath,
  assertSafeContainedPath,
} from './paths.mjs';
import {
  listUserProjects,
  listAllReferencedWorktreePaths,
  readProjectFile,
  atomicUpdateProjectEnvironments,
} from './projects-store.mjs';
import {
  inspectWorktree,
  removeWorktree,
  pruneRepoWorktrees,
  deleteLocalBranch,
} from './git-worktree.mjs';
import {
  scanCruft,
  IGNORED_WORKTREE_ENTRIES,
  BACKUP_FILE_RE,
} from './cruft-scanner.mjs';
import { loadProjectConversations } from './conversations-store.mjs';
import { purgeArchivedConversations } from './conversations-purge.mjs';

export { purgeArchivedConversations };

function parseIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function buildProjectConversationPayload(rawConv) {
  if (!rawConv) {
    return {
      totalCount: 0,
      activeCount: 0,
      archivedCount: 0,
      archivedBytes: 0,
      lastUpdatedMs: null,
      lastPromptedMs: null,
      archivedConversations: [],
    };
  }
  return {
    totalCount: rawConv.totalCount,
    activeCount: rawConv.activeCount,
    archivedCount: rawConv.archivedCount,
    archivedBytes: rawConv.archivedBytes,
    lastUpdatedMs: rawConv.lastUpdatedMs,
    lastPromptedMs: rawConv.lastPromptedMs,
    archivedConversations: rawConv.archivedConversations.map(
      ({ archivedAtMs, diskBytes, isRunning }) => ({ archivedAtMs, diskBytes, isRunning }),
    ),
  };
}

async function resolveRealOrResolved(targetPath) {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function collectGitReposFromProject(project) {
  return (project.projectResources || []).filter((r) => r.type === 'git');
}

function collectAllGitRepos(projects) {
  return projects.flatMap((project) => collectGitReposFromProject(project));
}

function buildInvalidUriStatus(folderUri) {
  return {
    path: folderUri,
    exists: false,
    inContainment: false,
    state: 'error',
    branch: null,
    isDetached: false,
    isProtectedBranch: false,
    modifiedCount: 0,
    untrackedCount: 0,
    aheadCount: 0,
    behindCount: 0,
    hasUpstream: false,
    parentRepoPath: null,
    defaultBranch: null,
    error: `Invalid or non-file folderUri: ${folderUri}`,
    folderUri,
  };
}

function memberRequiresForce(wt) {
  if (!wt.inContainment) {
    return false;
  }
  return Boolean(
    wt.state === 'dirty' ||
      wt.state === 'unpushed' ||
      wt.state === 'non-git' ||
      wt.state === 'error' ||
      (wt.exists && !wt.parentRepoPath),
  );
}

function aggregateEnvironmentState(worktrees) {
  if (worktrees.length === 0) {
    return { state: 'clean', requiresForce: false };
  }

  const missingCount = worktrees.filter((w) => w.state === 'missing').length;
  if (missingCount === worktrees.length) {
    return { state: 'missing', requiresForce: false };
  }

  let state = 'clean';
  if (missingCount > 0) {
    state = 'partial-missing';
  } else if (worktrees.some((w) => w.state === 'dirty')) {
    state = 'dirty';
  } else if (worktrees.some((w) => w.state === 'unpushed')) {
    state = 'unpushed';
  } else if (worktrees.some((w) => w.state === 'non-git')) {
    state = 'non-git';
  } else if (worktrees.some((w) => w.state === 'error')) {
    state = 'error';
  }

  return {
    state,
    requiresForce: worktrees.some(memberRequiresForce),
  };
}

async function inspectEnvironmentMembers(folderUris, worktreesDir, projectRepos, referencedSet = null) {
  const worktrees = [];

  for (const folderUri of folderUris) {
    const fsPath = fileUriToPath(folderUri);
    if (!fsPath) {
      worktrees.push(buildInvalidUriStatus(folderUri));
      continue;
    }

    if (referencedSet) {
      referencedSet.add(path.resolve(fsPath));
      const real = await resolveRealOrResolved(fsPath);
      referencedSet.add(real);
    }

    const status = await inspectWorktree(fsPath, { worktreesDir, projectRepos });
    worktrees.push({
      ...status,
      folderUri,
    });
  }

  return worktrees;
}

async function updateProjectEnvResources(filePath, expectedMtimeMs, envId, urisToRemove) {
  let envRemoved = false;
  try {
    const updateRes = await atomicUpdateProjectEnvironments(
      filePath,
      expectedMtimeMs,
      (envs) => {
        const nextEnvs = [];
        for (const item of envs) {
          if (!item || typeof item !== 'object' || String(item.id ?? '') !== envId) {
            nextEnvs.push(item);
            continue;
          }

          const currentResources = Array.isArray(item?.resources?.resources)
            ? item.resources.resources
            : [];
          const remainingResources = currentResources.filter((res) => {
            const uri = res?.folderUri ?? res?.gitFolder?.folderUri;
            return !(typeof uri === 'string' && urisToRemove.has(uri));
          });

          if (remainingResources.length === 0) {
            envRemoved = true;
            continue;
          }

          nextEnvs.push({
            ...item,
            resources: {
              ...(item.resources && typeof item.resources === 'object' ? item.resources : {}),
              resources: remainingResources,
            },
          });
        }
        return nextEnvs;
      },
    );

    return {
      ok: true,
      envRemoved,
      newMtimeMs: updateRes.newMtimeMs,
    };
  } catch (err) {
    if (err?.code === 'MTIME_CONFLICT') {
      return { ok: false, envRemoved: false, error: 'MTIME_CONFLICT' };
    }
    throw err;
  }
}

async function findDefaultBranchForRepoPath(projectsDir, repoPath, targetBranch) {
  if (!projectsDir || !repoPath) {
    return null;
  }

  const projects = await listUserProjects(projectsDir);
  const targetReal = await resolveRealOrResolved(repoPath);
  const targetResolved = path.resolve(repoPath);
  let fallbackDefault = null;

  for (const project of projects) {
    for (const res of collectGitReposFromProject(project)) {
      if (!res.fsPath || !res.defaultBranch) continue;
      const resReal = await resolveRealOrResolved(res.fsPath);
      const resResolved = path.resolve(res.fsPath);
      if (resReal === targetReal || resResolved === targetResolved || resResolved === targetReal) {
        if (targetBranch && res.defaultBranch === targetBranch) {
          return res.defaultBranch;
        }
        if (!fallbackDefault) {
          fallbackDefault = res.defaultBranch;
        }
      }
    }
  }

  return fallbackDefault;
}

/**
 * Inspect all user projects, environments, worktrees, conversations, and cruft across AGY directories.
 * @param {{ projectsDir: string, worktreesDir: string, antigravityDir?: string }} config
 */
export async function getFullState({ projectsDir, worktreesDir, antigravityDir }) {
  const resolvedAntigravityDir = antigravityDir || (worktreesDir ? path.dirname(worktreesDir) : null);
  const [rawProjects, referencedWorktreePaths] = await Promise.all([
    listUserProjects(projectsDir),
    listAllReferencedWorktreePaths(projectsDir),
  ]);
  const userProjectIds = new Set(rawProjects.map((p) => p.id));
  const [conversationMap, inspectedProjects] = await Promise.all([
    loadProjectConversations(resolvedAntigravityDir, {
      projectIds: userProjectIds,
      includeBrainBytes: false,
    }),
    Promise.all(
      rawProjects.map(async (project) => {
        const projectRepos = collectGitReposFromProject(project);
        const environments = await Promise.all(
          project.environments.map(async (env) => {
            const worktrees = await inspectEnvironmentMembers(
              env.folderUris,
              worktreesDir,
              projectRepos,
              referencedWorktreePaths,
            );
            const { state, requiresForce } = aggregateEnvironmentState(worktrees);
            return {
              id: env.id,
              name: env.name,
              state,
              requiresForce,
              worktrees,
            };
          }),
        );
        return { project, environments };
      }),
    ),
  ]);

  const projects = [];

  let environmentCount = 0;
  let dirtyCount = 0;
  let unpushedCount = 0;
  let missingCount = 0;
  let archivedConversationCount = 0;
  let archivedConversationBytes = 0;

  for (const { project, environments } of inspectedProjects) {
    for (const env of environments) {
      environmentCount += 1;
      if (env.state === 'dirty') dirtyCount += 1;
      else if (env.state === 'unpushed') unpushedCount += 1;
      else if (env.state === 'missing' || env.state === 'partial-missing') missingCount += 1;
    }

    const conversations = buildProjectConversationPayload(conversationMap.get(project.id));
    archivedConversationCount += conversations.archivedCount;
    archivedConversationBytes += conversations.archivedBytes;

    const lastUpdatedMs =
      conversations.lastUpdatedMs ?? parseIsoMs(project.raw?.updatedAt) ?? project.mtimeMs;
    const lastPromptedMs = conversations.lastPromptedMs;
    const hasCleanup =
      conversations.archivedCount > 0 || environments.some((e) => e.state !== 'clean');

    projects.push({
      id: project.id,
      name: project.name,
      filePath: project.filePath,
      mtimeMs: project.mtimeMs,
      projectResources: project.projectResources,
      environments,
      conversations,
      lastUpdatedMs,
      lastPromptedMs,
      hasCleanup,
    });
  }

  const allProjectRepos = collectAllGitRepos(rawProjects);
  const cruft = await scanCruft({
    projectsDir,
    worktreesDir,
    referencedWorktreePaths,
    projectRepos: allProjectRepos,
  });

  const cruftCount =
    cruft.unreferencedWorktrees.length +
    cruft.backupFiles.length +
    cruft.emptyDirs.length;

  return {
    projects,
    cruft,
    summary: {
      projectCount: projects.length,
      environmentCount,
      dirtyCount,
      unpushedCount,
      missingCount,
      cruftCount,
      archivedConversationCount,
      archivedConversationBytes,
    },
  };
}

/**
 * Delete an environment's worktrees (or unlink out-of-containment folders), update project JSON atomically,
 * and optionally delete local branches without rolling back completed worktree/JSON removals.
 *
 * @param {{ projectsDir: string, worktreesDir: string }} config
 * @param {{ projectId: string, envId: string, expectedMtimeMs: number, force?: boolean, deleteBranch?: boolean }} params
 */
export async function deleteEnvironment(config, params) {
  const { projectsDir, worktreesDir } = config;
  const { projectId, envId, expectedMtimeMs, force = false, deleteBranch = false } = params;

  const projects = await listUserProjects(projectsDir);
  const project = projects.find((p) => p.id === projectId);
  if (!project) {
    return {
      ok: false,
      envRemoved: false,
      worktreeRemoved: false,
      jsonUpdated: false,
      results: [],
      branchDeleteErrors: [],
      error: `Project not found: ${projectId}`,
    };
  }

  let currentFile;
  try {
    currentFile = await readProjectFile(project.filePath);
  } catch (err) {
    return {
      ok: false,
      envRemoved: false,
      worktreeRemoved: false,
      jsonUpdated: false,
      results: [],
      branchDeleteErrors: [],
      error: err?.message || 'Failed to read project file',
    };
  }

  if (!Number.isFinite(expectedMtimeMs) || Math.abs(currentFile.mtimeMs - expectedMtimeMs) > 1) {
    return {
      ok: false,
      envRemoved: false,
      worktreeRemoved: false,
      jsonUpdated: false,
      results: [],
      branchDeleteErrors: [],
      error: 'MTIME_CONFLICT',
    };
  }

  const env = project.environments.find((e) => e.id === envId);
  if (!env) {
    return {
      ok: false,
      envRemoved: false,
      worktreeRemoved: false,
      jsonUpdated: false,
      results: [],
      branchDeleteErrors: [],
      error: `Environment not found: ${envId}`,
    };
  }

  const projectRepos = collectGitReposFromProject(project);
  const worktrees = await inspectEnvironmentMembers(env.folderUris, worktreesDir, projectRepos);

  if (worktrees.some(memberRequiresForce) && !force) {
    return {
      ok: false,
      requiresForce: true,
      envRemoved: false,
      worktreeRemoved: false,
      jsonUpdated: false,
      results: [],
      branchDeleteErrors: [],
      worktrees,
    };
  }

  const results = [];
  const succeededUris = new Set();
  const removedGitMembers = [];
  let worktreeRemoved = false;

  for (const wt of worktrees) {
    if (wt.state === 'missing') {
      if (wt.parentRepoPath) {
        await pruneRepoWorktrees(wt.parentRepoPath);
      }
      succeededUris.add(wt.folderUri);
      results.push({ folderUri: wt.folderUri, path: wt.path, succeeded: true });
      continue;
    }

    const fsPath = fileUriToPath(wt.folderUri);
    if (!fsPath) {
      results.push({
        folderUri: wt.folderUri,
        path: null,
        succeeded: false,
        error: wt.error || 'Unsupported folderUri',
      });
      continue;
    }

    if (!wt.inContainment) {
      succeededUris.add(wt.folderUri);
      results.push({
        folderUri: wt.folderUri,
        path: wt.path,
        succeeded: true,
        unlinkedOnly: true,
      });
      continue;
    }

    let containedPath;
    try {
      containedPath = assertSafeContainedPath(wt.path, worktreesDir);
    } catch (err) {
      results.push({
        folderUri: wt.folderUri,
        path: wt.path,
        succeeded: false,
        error: err?.message || 'Path outside containment',
      });
      continue;
    }

    if (wt.state === 'non-git' || !wt.parentRepoPath) {
      try {
        await fs.rm(containedPath, { recursive: true, force: true });
        succeededUris.add(wt.folderUri);
        worktreeRemoved = true;
        results.push({ folderUri: wt.folderUri, path: wt.path, succeeded: true });
      } catch (err) {
        results.push({
          folderUri: wt.folderUri,
          path: wt.path,
          succeeded: false,
          error: err?.message || String(err),
        });
      }
      continue;
    }

    const rmRes = await removeWorktree(containedPath, {
      parentRepoPath: wt.parentRepoPath,
      force: Boolean(force),
    });

    if (!rmRes.removed) {
      results.push({
        folderUri: wt.folderUri,
        path: wt.path,
        succeeded: false,
        error: rmRes.error || 'Failed to remove worktree',
      });
      continue;
    }

    succeededUris.add(wt.folderUri);
    worktreeRemoved = true;
    removedGitMembers.push(wt);
    results.push({ folderUri: wt.folderUri, path: wt.path, succeeded: true });
  }

  if (succeededUris.size === 0 && env.folderUris.length > 0) {
    return {
      ok: false,
      envRemoved: false,
      worktreeRemoved,
      jsonUpdated: false,
      results,
      branchDeleteErrors: [],
      error: results.find((r) => !r.succeeded)?.error || 'Failed to remove worktree(s)',
    };
  }

  const jsonRes = await updateProjectEnvResources(
    project.filePath,
    expectedMtimeMs,
    envId,
    succeededUris,
  );

  if (!jsonRes.ok) {
    return {
      ok: false,
      envRemoved: false,
      worktreeRemoved,
      jsonUpdated: false,
      results,
      branchDeleteErrors: [],
      error: jsonRes.error,
    };
  }

  const branchDeleteErrors = [];
  if (deleteBranch) {
    for (const wt of removedGitMembers) {
      if (!wt.branch || wt.isDetached || !wt.parentRepoPath) {
        continue;
      }
      const bRes = await deleteLocalBranch(wt.parentRepoPath, wt.branch, {
        force: Boolean(force),
        defaultBranch: wt.defaultBranch ?? null,
      });
      if (!bRes.deleted) {
        branchDeleteErrors.push({
          code: bRes.errorCode || 'GIT_ERROR',
          branch: wt.branch,
          repoPath: wt.parentRepoPath,
          defaultBranch: wt.defaultBranch ?? null,
          message: bRes.message || 'Failed to delete local branch',
        });
      }
    }
  }

  const allSucceeded = results.every((r) => r.succeeded);
  return {
    ok: allSucceeded,
    envRemoved: jsonRes.envRemoved,
    worktreeRemoved,
    jsonUpdated: true,
    newMtimeMs: jsonRes.newMtimeMs,
    results,
    branchDeleteErrors,
    ...(allSucceeded ? {} : { error: results.find((r) => !r.succeeded)?.error || 'Partial failure' }),
  };
}

/**
 * Force delete a local branch (`git branch -D`) after an UNMERGED_BRANCH error,
 * enforcing protected-branch checks including project defaultBranch lookup when omitted.
 *
 * @param {{ projectsDir: string, worktreesDir?: string }} config
 * @param {{ repoPath: string, branch: string, defaultBranch?: string | null }} params
 */
export async function forceDeleteBranch(config, params) {
  const { repoPath, branch, defaultBranch } = params;
  const projectDefaultBranch = await findDefaultBranchForRepoPath(
    config?.projectsDir,
    repoPath,
    branch,
  );

  if (branch && projectDefaultBranch && branch === projectDefaultBranch) {
    return {
      deleted: false,
      errorCode: 'PROTECTED_BRANCH',
      message: `Cannot delete protected branch "${branch}"`,
    };
  }

  return deleteLocalBranch(repoPath, branch, {
    force: true,
    defaultBranch: defaultBranch ?? projectDefaultBranch,
  });
}

async function pruneMissingEnv(config, params) {
  const { projectsDir, worktreesDir } = config;
  const { projectId, envId, expectedMtimeMs } = params;

  const projects = await listUserProjects(projectsDir);
  const project = projects.find((p) => p.id === projectId);
  if (!project) {
    return {
      ok: false,
      removed: false,
      jsonUpdated: false,
      branchDeleteErrors: [],
      error: `Project not found: ${projectId}`,
    };
  }

  let currentFile;
  try {
    currentFile = await readProjectFile(project.filePath);
  } catch (err) {
    return {
      ok: false,
      removed: false,
      jsonUpdated: false,
      branchDeleteErrors: [],
      error: err?.message || 'Failed to read project file',
    };
  }

  if (!Number.isFinite(expectedMtimeMs) || Math.abs(currentFile.mtimeMs - expectedMtimeMs) > 1) {
    return {
      ok: false,
      removed: false,
      jsonUpdated: false,
      branchDeleteErrors: [],
      error: 'MTIME_CONFLICT',
    };
  }

  const env = project.environments.find((e) => e.id === envId);
  if (!env) {
    return {
      ok: false,
      removed: false,
      jsonUpdated: false,
      branchDeleteErrors: [],
      error: `Environment not found: ${envId}`,
    };
  }

  const projectRepos = collectGitReposFromProject(project);
  const worktrees = await inspectEnvironmentMembers(env.folderUris, worktreesDir, projectRepos);
  const missingMembers = worktrees.filter((w) => w.state === 'missing');

  if (env.folderUris.length > 0 && missingMembers.length === 0) {
    return {
      ok: false,
      removed: false,
      jsonUpdated: false,
      branchDeleteErrors: [],
      error: 'Environment has no missing paths to prune',
    };
  }

  const missingUris = new Set(missingMembers.map((w) => w.folderUri));
  const jsonRes = await updateProjectEnvResources(
    project.filePath,
    expectedMtimeMs,
    envId,
    missingUris,
  );

  if (!jsonRes.ok) {
    return {
      ok: false,
      removed: false,
      jsonUpdated: false,
      branchDeleteErrors: [],
      error: jsonRes.error,
    };
  }

  const reposToPrune = new Set(
    missingMembers.map((w) => w.parentRepoPath).filter(Boolean),
  );
  for (const repoPath of reposToPrune) {
    await pruneRepoWorktrees(repoPath);
  }

  return {
    ok: true,
    removed: true,
    jsonUpdated: true,
    newMtimeMs: jsonRes.newMtimeMs,
    branchDeleteErrors: [],
  };
}

async function pruneUnreferencedWorktree(config, params) {
  const { projectsDir, worktreesDir } = config;
  const { worktreePath, force = false, deleteBranch = false } = params;

  let containedPath;
  try {
    containedPath = assertSafeContainedPath(worktreePath, worktreesDir);
  } catch (err) {
    return {
      ok: false,
      removed: false,
      branchDeleteErrors: [],
      error: err?.message || 'Path outside containment',
    };
  }

  const allRefs = await listAllReferencedWorktreePaths(projectsDir);
  if (allRefs.has(containedPath) || allRefs.has(path.resolve(worktreePath))) {
    return {
      ok: false,
      removed: false,
      branchDeleteErrors: [],
      error: 'Worktree is referenced by an active environment',
    };
  }

  const projects = await listUserProjects(projectsDir);
  const allProjectRepos = collectAllGitRepos(projects);
  const status = await inspectWorktree(containedPath, {
    worktreesDir,
    projectRepos: allProjectRepos,
  });

  if (!status.exists) {
    return {
      ok: false,
      removed: false,
      branchDeleteErrors: [],
      status,
      error: 'Worktree path does not exist',
    };
  }

  const needsForce =
    !status.parentRepoPath ||
    status.state === 'dirty' ||
    status.state === 'unpushed' ||
    status.state === 'non-git' ||
    status.state === 'error';

  if (needsForce && !force) {
    return {
      ok: false,
      requiresForce: true,
      removed: false,
      branchDeleteErrors: [],
      status,
    };
  }

  if (status.parentRepoPath && status.state !== 'non-git') {
    const rmRes = await removeWorktree(containedPath, {
      parentRepoPath: status.parentRepoPath,
      force: Boolean(force),
    });

    if (!rmRes.removed) {
      return {
        ok: false,
        removed: false,
        branchDeleteErrors: [],
        status,
        error: rmRes.error || 'Failed to remove worktree',
      };
    }

    const branchDeleteErrors = [];
    if (deleteBranch && status.branch && !status.isDetached) {
      const bRes = await deleteLocalBranch(status.parentRepoPath, status.branch, {
        force: Boolean(force),
        defaultBranch: status.defaultBranch ?? null,
      });
      if (!bRes.deleted) {
        branchDeleteErrors.push({
          code: bRes.errorCode || 'GIT_ERROR',
          branch: status.branch,
          repoPath: status.parentRepoPath,
          defaultBranch: status.defaultBranch ?? null,
          message: bRes.message || 'Failed to delete local branch',
        });
      }
    }

    return {
      ok: true,
      removed: true,
      branchDeleteErrors,
      status,
    };
  }

  // Fallback to contained rm -rf only when parent repo is missing or directory is non-git (force already verified).
  try {
    const verifiedPath = assertSafeContainedPath(containedPath, worktreesDir);
    await fs.rm(verifiedPath, { recursive: true, force: true });
  } catch (err) {
    return {
      ok: false,
      removed: false,
      branchDeleteErrors: [],
      status,
      error: err?.message || String(err),
    };
  }

  return {
    ok: true,
    removed: true,
    branchDeleteErrors: [],
    status,
  };
}

/**
 * Prune stale missing-path environment references or remove unreferenced worktrees on disk.
 * @param {{ projectsDir: string, worktreesDir: string }} config
 * @param {
 *   | { mode: 'missing-env', projectId: string, envId: string, expectedMtimeMs: number }
 *   | { mode: 'unreferenced-worktree', worktreePath: string, force?: boolean, deleteBranch?: boolean }
 * } params
 */
export async function pruneOrphans(config, params) {
  if (params?.mode === 'missing-env') {
    return pruneMissingEnv(config, params);
  }
  if (params?.mode === 'unreferenced-worktree') {
    return pruneUnreferencedWorktree(config, params);
  }
  return {
    ok: false,
    removed: false,
    branchDeleteErrors: [],
    error: `Unsupported pruneOrphans mode: ${String(params?.mode)}`,
  };
}

/**
 * Delete selected `.json.bak.<timestamp>` files in projectsDir and verified-empty directories in worktreesDir.
 * @param {{ projectsDir: string, worktreesDir: string }} config
 * @param {{ backupPaths?: string[], emptyDirPaths?: string[] }} params
 */
export async function cleanupCruft(config, params = {}) {
  const { projectsDir, worktreesDir } = config;
  const { backupPaths = [], emptyDirPaths = [] } = params || {};

  const deleted = [];
  const errors = [];

  for (const backupPath of backupPaths) {
    try {
      const safePath = assertSafeContainedPath(backupPath, projectsDir);
      if (!BACKUP_FILE_RE.test(path.basename(safePath))) {
        throw new Error(`Refusing to delete non-backup file: ${backupPath}`);
      }
      const stat = await fs.lstat(safePath);
      if (!stat.isFile()) {
        throw new Error(`Backup path is not a regular file: ${backupPath}`);
      }
      await fs.unlink(safePath);
      deleted.push(backupPath);
    } catch (err) {
      errors.push({ path: backupPath, message: err?.message || 'Failed to delete backup file' });
    }
  }

  const worktreesRootRealpath = await resolveRealOrResolved(worktreesDir);
  for (const emptyDirPath of emptyDirPaths) {
    try {
      const safePath = assertSafeContainedPath(emptyDirPath, worktreesDir);
      const relSegments = path.relative(worktreesRootRealpath, safePath).split(path.sep);
      const protectedSegment = relSegments.find((seg) => IGNORED_WORKTREE_ENTRIES.has(seg));
      if (protectedSegment) {
        throw new Error(`Refusing to delete protected entry: ${protectedSegment}`);
      }
      const stat = await fs.lstat(safePath);
      if (!stat.isDirectory()) {
        throw new Error(`Path is not a directory: ${emptyDirPath}`);
      }

      const entries = await fs.readdir(safePath, { withFileTypes: true });
      const nonDs = entries.filter((entry) => entry.name !== '.DS_Store');
      if (nonDs.length > 0) {
        throw new Error(`Directory is not empty: ${emptyDirPath}`);
      }

      const dsEntry = entries.find((entry) => entry.name === '.DS_Store');
      if (dsEntry && !dsEntry.isDirectory()) {
        await fs.unlink(path.join(safePath, '.DS_Store'));
      }

      await fs.rmdir(safePath);
      deleted.push(emptyDirPath);
    } catch (err) {
      errors.push({ path: emptyDirPath, message: err?.message || 'Failed to remove empty directory' });
    }
  }

  return { deleted, errors };
}
