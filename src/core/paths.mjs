import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Resolve default AGY configuration directories, allowing env overrides.
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ projectsDir: string, worktreesDir: string, antigravityDir: string }}
 */
export function getDefaultConfigPaths(env = process.env) {
  const home = os.homedir();
  return {
    projectsDir: env.AGY_PROJECTS_DIR || path.join(home, '.gemini', 'config', 'projects'),
    worktreesDir: env.AGY_WORKTREES_DIR || path.join(home, '.gemini', 'antigravity', 'worktrees'),
    antigravityDir: env.AGY_ANTIGRAVITY_DIR || path.join(home, '.gemini', 'antigravity'),
  };
}

/**
 * Convert a file:// URI into a filesystem path, returning null for non-file URIs.
 * @param {string} uri
 * @returns {string | null}
 */
export function fileUriToPath(uri) {
  if (typeof uri !== 'string' || !uri) {
    return null;
  }
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'file:') {
      return null;
    }
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

/**
 * Convert a filesystem path into a canonical file:// URI.
 * @param {string} fsPath
 * @returns {string}
 */
export function pathToFileUri(fsPath) {
  return pathToFileURL(path.resolve(fsPath)).href;
}

/**
 * Resolve the realpath of targetPath or its deepest existing ancestor.
 * Fails closed (returns null) on dangling symlinks or unresolvable ancestors.
 * @param {string} targetPath
 * @returns {string | null}
 */
function resolveTargetRealpath(targetPath) {
  let current = path.resolve(targetPath);
  const trailing = [];

  while (true) {
    try {
      const realAncestor = fs.realpathSync(current);
      return trailing.length > 0 ? path.join(realAncestor, ...trailing) : realAncestor;
    } catch (err) {
      // Do not walk past a dangling symlink; fail closed so symlink escapes cannot hide behind ENOENT.
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          return null;
        }
      } catch {
        // Segment does not exist on disk yet.
      }

      if (err?.code !== 'ENOENT') {
        return null;
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      trailing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Check whether targetPath is strictly contained inside rootDir after realpath resolution.
 * Rejects rootDir itself, prefix collisions (e.g. /worktrees-other), and symlink escapes.
 * @param {string} targetPath
 * @param {string} rootDir
 * @returns {boolean}
 */
export function isPathContained(targetPath, rootDir) {
  if (typeof targetPath !== 'string' || typeof rootDir !== 'string' || !targetPath || !rootDir) {
    return false;
  }

  let resolvedRoot;
  try {
    resolvedRoot = fs.realpathSync(path.resolve(rootDir));
  } catch {
    return false;
  }

  const resolvedTarget = resolveTargetRealpath(targetPath);
  if (!resolvedTarget) {
    return false;
  }

  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  return resolvedTarget.startsWith(rootPrefix);
}

/**
 * Assert that targetPath is strictly contained within rootDir and return its resolved path.
 * @param {string} targetPath
 * @param {string} rootDir
 * @returns {string}
 */
export function assertSafeContainedPath(targetPath, rootDir) {
  if (!isPathContained(targetPath, rootDir)) {
    const err = new Error(`Path is outside containment root: ${targetPath}`);
    err.code = 'PATH_OUTSIDE_ROOT';
    throw err;
  }
  return resolveTargetRealpath(targetPath);
}
