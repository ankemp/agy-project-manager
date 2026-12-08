import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { isPathContained } from './paths.mjs';

const execFile = promisify(execFileCb);
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

export const PROTECTED_BRANCHES = new Set(['main', 'master']);

/**
 * Resolve realpath if target exists on disk; otherwise return null.
 * @param {string | null | undefined} targetPath
 * @returns {Promise<string | null>}
 */
async function tryRealpath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') {
    return null;
  }
  try {
    return await fs.realpath(targetPath);
  } catch {
    return null;
  }
}

/**
 * Run git with argument array (no shell interpolation).
 * @param {string[]} args
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
async function runGit(args) {
  return execFile('git', args, {
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
  });
}

/**
 * Find a matching project repo entry by realpath (or resolved path) to retrieve defaultBranch.
 * @param {string} repoRealPath
 * @param {Array<{ fsPath: string | null, defaultBranch: string | null }>} projectRepos
 * @returns {Promise<string | null>}
 */
async function findDefaultBranchForRepo(repoRealPath, projectRepos) {
  for (const repo of projectRepos) {
    if (!repo?.fsPath) continue;
    const candidateReal = await tryRealpath(repo.fsPath);
    if (candidateReal === repoRealPath || path.resolve(repo.fsPath) === repoRealPath) {
      return repo.defaultBranch ?? null;
    }
  }
  return null;
}

/**
 * Resolve the parent repository path and defaultBranch for a git worktree.
 * Reads `<worktreePath>/.git` (`gitdir: ...`) when present, verifying it points to a
 * `.../worktrees/<name>` directory, walking up 3 levels for standard `.git` repos or
 * 2 levels for bare repos, and verifying `HEAD` exists in the parent repo.
 * Falls back to matching `projectRepos` by parent directory basename when missing on disk.
 *
 * @param {string} worktreePath
 * @param {Array<{ fsPath: string | null, defaultBranch: string | null }>} [projectRepos]
 * @returns {Promise<{ parentRepoPath: string | null, defaultBranch: string | null }>}
 */
export async function resolveParentRepo(worktreePath, projectRepos = []) {
  const repos = Array.isArray(projectRepos) ? projectRepos : [];

  let worktreeStat;
  try {
    worktreeStat = await fs.stat(worktreePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      const parentDirName = path.basename(path.dirname(path.resolve(worktreePath)));
      const matched = repos.find((repo) => repo?.fsPath && path.basename(repo.fsPath) === parentDirName);
      if (!matched) {
        return { parentRepoPath: null, defaultBranch: null };
      }
      const matchedRealPath = await tryRealpath(matched.fsPath);
      return {
        parentRepoPath: matchedRealPath,
        defaultBranch: matched.defaultBranch ?? null,
      };
    }
    return { parentRepoPath: null, defaultBranch: null };
  }

  if (!worktreeStat.isDirectory()) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const dotGitPath = path.join(worktreePath, '.git');
  let dotGitStat;
  try {
    dotGitStat = await fs.lstat(dotGitPath);
  } catch {
    return { parentRepoPath: null, defaultBranch: null };
  }

  if (!dotGitStat.isFile()) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  let content;
  try {
    content = await fs.readFile(dotGitPath, 'utf8');
  } catch {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const match = content.match(/^gitdir:\s*(.+)$/m);
  if (!match) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const rawGitDir = match[1].trim();
  if (!rawGitDir) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const resolvedGitDir = path.isAbsolute(rawGitDir)
    ? path.resolve(rawGitDir)
    : path.resolve(worktreePath, rawGitDir);

  try {
    await fs.access(resolvedGitDir);
  } catch {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const worktreesParentDir = path.dirname(resolvedGitDir);
  if (path.basename(worktreesParentDir) !== 'worktrees') {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const gitCommonDir = path.dirname(worktreesParentDir);
  const isStandardRepo = path.basename(gitCommonDir) === '.git';
  const parentCandidate = isStandardRepo
    ? path.resolve(resolvedGitDir, '..', '..', '..')
    : path.resolve(resolvedGitDir, '..', '..');

  const parentRepoPath = await tryRealpath(parentCandidate);
  if (!parentRepoPath) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const headCandidates = isStandardRepo
    ? [path.join(parentRepoPath, '.git', 'HEAD'), path.join(parentRepoPath, 'HEAD')]
    : [path.join(parentRepoPath, 'HEAD'), path.join(parentRepoPath, '.git', 'HEAD')];

  let hasHead = false;
  for (const headPath of headCandidates) {
    try {
      await fs.access(headPath);
      hasHead = true;
      break;
    } catch {
      // Try next candidate
    }
  }
  if (!hasHead) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const defaultBranch = await findDefaultBranchForRepo(parentRepoPath, repos);
  return { parentRepoPath, defaultBranch };
}

/**
 * Parse `git status --porcelain=v2 --branch` stdout.
 * @param {string} stdout
 */
function parseGitStatusPorcelainV2(stdout) {
  let branch = null;
  let isDetached = false;
  let hasUpstream = false;
  let aheadCount = 0;
  let behindCount = 0;
  let modifiedCount = 0;
  let untrackedCount = 0;
  let isInitial = false;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      if (line.slice('# branch.oid '.length).trim() === '(initial)') {
        isInitial = true;
      }
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      if (head === '(detached)') {
        isDetached = true;
        branch = null;
      } else {
        isDetached = false;
        branch = head;
      }
    } else if (line.startsWith('# branch.upstream ')) {
      hasUpstream = true;
    } else if (line.startsWith('# branch.ab ')) {
      const abMatch = line.match(/\+(\d+)\s+-(\d+)/);
      if (abMatch) {
        aheadCount = Number(abMatch[1]);
        behindCount = Number(abMatch[2]);
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ')) {
      modifiedCount += 1;
    } else if (line.startsWith('? ')) {
      untrackedCount += 1;
    }
  }

  return {
    branch,
    isDetached,
    hasUpstream,
    aheadCount,
    behindCount,
    modifiedCount,
    untrackedCount,
    isInitial,
  };
}

/**
 * Build a default WorktreeStatus object for a given state and overrides.
 * @param {string} resolvedPath
 * @param {boolean} inContainment
 * @param {'clean' | 'dirty' | 'unpushed' | 'missing' | 'non-git' | 'error'} state
 * @param {Partial<Record<string, unknown>>} [overrides]
 */
function buildStatus(resolvedPath, inContainment, state, overrides = {}) {
  return {
    path: resolvedPath,
    exists: true,
    inContainment,
    state,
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
    ...overrides,
  };
}

/**
 * Inspect a worktree path and classify its git/filesystem status.
 * @param {string} worktreePath
 * @param {{ worktreesDir: string, projectRepos?: Array<{ fsPath: string | null, defaultBranch: string | null }> }} [options]
 */
export async function inspectWorktree(worktreePath, options = {}) {
  const { worktreesDir = '', projectRepos = [] } = options;
  const resolvedPath = path.resolve(worktreePath);
  const inContainment = Boolean(worktreesDir && isPathContained(resolvedPath, worktreesDir));

  let stat;
  try {
    stat = await fs.stat(resolvedPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      const { parentRepoPath, defaultBranch } = await resolveParentRepo(resolvedPath, projectRepos);
      return buildStatus(resolvedPath, inContainment, 'missing', {
        exists: false,
        parentRepoPath,
        defaultBranch,
      });
    }

    return buildStatus(resolvedPath, inContainment, 'error', {
      exists: false,
      error: err?.message || 'Failed to stat worktree path',
    });
  }

  if (!stat.isDirectory()) {
    return buildStatus(resolvedPath, inContainment, 'non-git');
  }

  // Require an explicit .git entry inside worktreePath so parent git repos are never matched accidentally.
  try {
    await fs.lstat(path.join(resolvedPath, '.git'));
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return buildStatus(resolvedPath, inContainment, 'non-git');
    }
  }

  const { parentRepoPath, defaultBranch } = await resolveParentRepo(resolvedPath, projectRepos);

  let statusStdout;
  try {
    ({ stdout: statusStdout } = await runGit([
      '-C',
      resolvedPath,
      'status',
      '--porcelain=v2',
      '--branch',
    ]));
  } catch (err) {
    const errMsg = (err?.stderr || err?.message || 'git status failed').trim();
    return buildStatus(resolvedPath, inContainment, 'error', {
      parentRepoPath,
      defaultBranch,
      error: errMsg,
    });
  }

  const parsed = parseGitStatusPorcelainV2(statusStdout);
  let aheadCount = parsed.aheadCount;

  if (!parsed.hasUpstream && !parsed.isInitial) {
    try {
      const { stdout: revStdout } = await runGit([
        '-C',
        resolvedPath,
        'rev-list',
        '--count',
        'HEAD',
        '--not',
        '--remotes',
      ]);
      const count = Number.parseInt(revStdout.trim(), 10);
      aheadCount = Number.isFinite(count) && count >= 0 ? count : 0;
    } catch {
      aheadCount = 0;
    }
  }

  const isProtectedBranch = Boolean(
    !parsed.isDetached &&
      parsed.branch &&
      (PROTECTED_BRANCHES.has(parsed.branch) || (defaultBranch && parsed.branch === defaultBranch)),
  );

  let state = 'clean';
  if (parsed.modifiedCount + parsed.untrackedCount > 0) {
    state = 'dirty';
  } else if (aheadCount > 0) {
    state = 'unpushed';
  }

  return buildStatus(resolvedPath, inContainment, state, {
    branch: parsed.branch,
    isDetached: parsed.isDetached,
    isProtectedBranch,
    modifiedCount: parsed.modifiedCount,
    untrackedCount: parsed.untrackedCount,
    aheadCount,
    behindCount: parsed.behindCount,
    hasUpstream: parsed.hasUpstream,
    parentRepoPath,
    defaultBranch,
  });
}

/**
 * Remove a git worktree via its parent repository.
 * @param {string} worktreePath
 * @param {{ parentRepoPath: string, force?: boolean }} options
 * @returns {Promise<{ removed: boolean, error?: string }>}
 */
export async function removeWorktree(worktreePath, options) {
  const { parentRepoPath, force = false } = options || {};
  if (!parentRepoPath) {
    return { removed: false, error: 'Missing parentRepoPath' };
  }
  try {
    await runGit([
      '-C',
      parentRepoPath,
      'worktree',
      'remove',
      ...(force ? ['--force'] : []),
      worktreePath,
    ]);
    return { removed: true };
  } catch (err) {
    return {
      removed: false,
      error: (err?.stderr || err?.message || 'Failed to remove worktree').trim(),
    };
  }
}

/**
 * Prune stale worktree administrative metadata in a parent repository.
 * @param {string} parentRepoPath
 * @returns {Promise<{ pruned: boolean, error?: string }>}
 */
export async function pruneRepoWorktrees(parentRepoPath) {
  if (!parentRepoPath) {
    return { pruned: false, error: 'Missing parentRepoPath' };
  }
  try {
    await runGit(['-C', parentRepoPath, 'worktree', 'prune']);
    return { pruned: true };
  } catch (err) {
    return {
      pruned: false,
      error: (err?.stderr || err?.message || 'Failed to prune worktrees').trim(),
    };
  }
}

/**
 * Safely delete a local branch in parentRepoPath.
 * Never permits deleting `main`, `master`, `defaultBranch`, or detached HEAD.
 * Distinguishes `not fully merged` errors as `UNMERGED_BRANCH`.
 *
 * @param {string} parentRepoPath
 * @param {string} branch
 * @param {{ force?: boolean, defaultBranch?: string | null }} [options]
 * @returns {Promise<{ deleted: boolean, errorCode?: 'PROTECTED_BRANCH' | 'UNMERGED_BRANCH' | 'GIT_ERROR', message?: string }>}
 */
export async function deleteLocalBranch(parentRepoPath, branch, options = {}) {
  const { force = false, defaultBranch = null } = options;

  if (!branch || typeof branch !== 'string' || branch === '(detached)') {
    return {
      deleted: false,
      errorCode: 'PROTECTED_BRANCH',
      message: 'Cannot delete detached HEAD or empty branch name',
    };
  }

  if (PROTECTED_BRANCHES.has(branch) || (defaultBranch && branch === defaultBranch)) {
    return {
      deleted: false,
      errorCode: 'PROTECTED_BRANCH',
      message: `Cannot delete protected branch "${branch}"`,
    };
  }

  if (!parentRepoPath) {
    return {
      deleted: false,
      errorCode: 'GIT_ERROR',
      message: 'Missing parentRepoPath',
    };
  }

  try {
    await runGit(['-C', parentRepoPath, 'branch', force ? '-D' : '-d', '--', branch]);
    return { deleted: true };
  } catch (err) {
    const message = (err?.stderr || err?.message || 'Failed to delete branch').trim();
    if (/not fully merged/i.test(message)) {
      return {
        deleted: false,
        errorCode: 'UNMERGED_BRANCH',
        message,
      };
    }
    return {
      deleted: false,
      errorCode: 'GIT_ERROR',
      message,
    };
  }
}
