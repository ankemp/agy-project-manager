import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createTestSandbox, writeProjectJson } from './helpers.mjs';
import { fileUriToPath, pathToFileUri, isPathContained, assertSafeContainedPath } from '../src/core/paths.mjs';
import {
  listUserProjects,
  listAllReferencedWorktreePaths,
  atomicUpdateProjectEnvironments,
} from '../src/core/projects-store.mjs';

test('assertSafeContainedPath allows nested path and rejects traversal, root itself, and symlink escape', async () => {
  const sb = await createTestSandbox();
  try {
    const inside = path.join(sb.worktreesDir, 'repo', 'env1');
    await fs.mkdir(inside, { recursive: true });
    assert.equal(isPathContained(inside, sb.worktreesDir), true);
    assert.throws(() => assertSafeContainedPath(sb.worktreesDir, sb.worktreesDir), { code: 'PATH_OUTSIDE_ROOT' });
    assert.throws(() => assertSafeContainedPath(path.join(sb.worktreesDir, '..', 'repos'), sb.worktreesDir), { code: 'PATH_OUTSIDE_ROOT' });

    const outside = path.join(sb.rootDir, 'outside-secret');
    await fs.mkdir(outside, { recursive: true });
    const escapeLink = path.join(sb.worktreesDir, 'escape-link');
    await fs.symlink(outside, escapeLink);
    assert.equal(isPathContained(escapeLink, sb.worktreesDir), false);
    assert.throws(() => assertSafeContainedPath(escapeLink, sb.worktreesDir), { code: 'PATH_OUTSIDE_ROOT' });
  } finally {
    await sb.cleanup();
  }
});

test('listUserProjects excludes sidecar, default-cli-project, outside-of-project, and .bak files; parses multi-repo & non-git resources', async () => {
  const sb = await createTestSandbox();
  try {
    await writeProjectJson(sb.projectsDir, 'default-cli-project.json', { id: 'default-cli-project', name: 'CLI Project' });
    await writeProjectJson(sb.projectsDir, 'outside-of-project.json', { id: 'outside-of-project', name: 'Outside' });
    await writeProjectJson(sb.projectsDir, 'sidecar-1.json', { id: 'sidecar-1', name: 'Todo', sidecar: { sidecarId: 'agy-todo/panel' } });
    await fs.writeFile(path.join(sb.projectsDir, 'abc.json.bak.1788357560'), '{}');
    await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'poc-hosting',
      settings: { sandboxMode: 'strict' },
      projectResources: {
        resources: [
          { gitFolder: { folderUri: pathToFileUri('/tmp/repo-a'), defaultBranch: 'main' } },
          { folderUri: pathToFileUri('/tmp/local-b') }
        ]
      },
      environments: {
        environments: [
          {
            id: 'e1',
            name: 'feat_x',
            resources: { resources: [{ folderUri: pathToFileUri('/tmp/wt-a') }, { folderUri: pathToFileUri('/tmp/wt-b') }] }
          }
        ]
      }
    });

    const projects = await listUserProjects(sb.projectsDir);
    assert.equal(projects.length, 1);
    assert.equal(projects[0].id, 'p1');
    assert.equal(projects[0].projectResources.length, 2);
    assert.equal(projects[0].projectResources[0].type, 'git');
    assert.equal(projects[0].projectResources[0].defaultBranch, 'main');
    assert.equal(projects[0].projectResources[1].type, 'folder');
    assert.equal(projects[0].environments[0].folderUris.length, 2);
    assert.equal(fileUriToPath(projects[0].environments[0].folderUris[0]), '/tmp/wt-a');
  } finally {
    await sb.cleanup();
  }
});

test('atomicUpdateProjectEnvironments preserves unmanaged fields, updates updatedAt, and rejects on mtime conflict', async () => {
  const sb = await createTestSandbox();
  try {
    const { filePath, mtimeMs } = await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'pulse',
      isWorkspaceOnly: false,
      settings: { permissionPreset: 'strict' },
      permissionGrants: { v2Migrated: true },
      environments: { environments: [{ id: 'e1', name: 'env1', resources: { resources: [] } }] }
    });

    const res = await atomicUpdateProjectEnvironments(filePath, mtimeMs, () => []);
    assert.equal(res.updated, true);
    const saved = JSON.parse(await fs.readFile(filePath, 'utf8'));
    assert.deepEqual(saved.settings, { permissionPreset: 'strict' });
    assert.deepEqual(saved.permissionGrants, { v2Migrated: true });
    assert.deepEqual(saved.environments.environments, []);
    assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T/);

    // Stale mtimeMs must fail with MTIME_CONFLICT
    await assert.rejects(
      () => atomicUpdateProjectEnvironments(filePath, mtimeMs - 5000, () => []),
      { code: 'MTIME_CONFLICT' }
    );
  } finally {
    await sb.cleanup();
  }
});

test('listUserProjects skips corrupt JSON and dangling symlinks; listAllReferencedWorktreePaths includes internal projects; NaN mtimeMs throws MTIME_CONFLICT', async () => {
  const sb = await createTestSandbox();
  try {
    await fs.writeFile(path.join(sb.projectsDir, 'corrupt.json'), '{bad');
    await fs.symlink(path.join(sb.projectsDir, 'does-not-exist.json'), path.join(sb.projectsDir, 'dangling.json'));
    const sidecarWt = path.join(sb.worktreesDir, 'sidecar-repo', 'env_sc');
    await fs.mkdir(sidecarWt, { recursive: true });
    await writeProjectJson(sb.projectsDir, 'sidecar.json', {
      id: 'sc1', name: 'Sidecar', sidecar: { sidecarId: 'agy-todo/panel' },
      environments: { environments: [{ id: 'e_sc', name: 'env_sc', resources: { resources: [{ folderUri: pathToFileUri(sidecarWt) }] } }] }
    });
    const { filePath } = await writeProjectJson(sb.projectsDir, 'good.json', {
      id: 'g1', name: 'good', environments: { environments: [] }
    });

    const projects = await listUserProjects(sb.projectsDir);
    assert.equal(projects.length, 1);
    assert.equal(projects[0].id, 'g1');

    const refs = await listAllReferencedWorktreePaths(sb.projectsDir);
    assert.equal(refs.has(await fs.realpath(sidecarWt)), true);

    await assert.rejects(() => atomicUpdateProjectEnvironments(filePath, NaN, (e) => e), { code: 'MTIME_CONFLICT' });
    await assert.rejects(() => atomicUpdateProjectEnvironments(filePath, undefined, (e) => e), { code: 'MTIME_CONFLICT' });
  } finally {
    await sb.cleanup();
  }
});
