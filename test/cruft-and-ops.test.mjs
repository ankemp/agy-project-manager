import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { createTestSandbox, createGitRepoWithWorktree, writeProjectJson, createConversationDb, writeAnnotationPbtxt } from './helpers.mjs';
import { pathToFileUri } from '../src/core/paths.mjs';
import { scanCruft } from '../src/core/cruft-scanner.mjs';
import {
  getFullState,
  deleteEnvironment,
  forceDeleteBranch,
  pruneOrphans,
  cleanupCruft,
} from '../src/core/operations.mjs';

const execFile = promisify(execFileCb);

test('scanCruft finds unreferenced worktrees, .bak files, and empty dirs while ignoring .pnpm-store and hidden-file dirs', async () => {
  const sb = await createTestSandbox();
  try {
    await createGitRepoWithWorktree(sb, 'butler', 'orphan_wt', { withRemote: true });
    await fs.writeFile(path.join(sb.projectsDir, '1107.json.bak.1788357560'), '{}');
    await fs.mkdir(path.join(sb.worktreesDir, 'empty-uuid-1'), { recursive: true });
    await fs.mkdir(path.join(sb.worktreesDir, '.pnpm-store'), { recursive: true });
    await fs.mkdir(path.join(sb.worktreesDir, 'has-hidden'), { recursive: true });
    await fs.writeFile(path.join(sb.worktreesDir, 'has-hidden', '.env'), 'SECRET=1');

    const state = await getFullState({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir });
    assert.equal(state.cruft.unreferencedWorktrees.length, 1);
    assert.equal(state.cruft.unreferencedWorktrees[0].repoDirName, 'butler');
    assert.equal(state.cruft.unreferencedWorktrees[0].envDirName, 'orphan_wt');
    assert.equal(state.cruft.backupFiles.length, 1);
    assert.deepEqual(state.cruft.emptyDirs.map((d) => d.name), ['empty-uuid-1']);
    assert.equal(state.summary.cruftCount, 3);

    const cleaned = await cleanupCruft(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { backupPaths: [state.cruft.backupFiles[0].path], emptyDirPaths: [state.cruft.emptyDirs[0].path] },
    );
    assert.equal(cleaned.deleted.length, 2);
    assert.equal(cleaned.errors.length, 0);

    // .pnpm-store and non-empty hidden-file dir remain untouched; cleanupCruft refuses both
    await fs.access(path.join(sb.worktreesDir, '.pnpm-store'));
    await fs.access(path.join(sb.worktreesDir, 'has-hidden', '.env'));

    const refused = await cleanupCruft(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      {
        emptyDirPaths: [
          path.join(sb.worktreesDir, '.pnpm-store'),
          path.join(sb.worktreesDir, 'has-hidden'),
        ],
      },
    );
    assert.equal(refused.deleted.length, 0);
    assert.equal(refused.errors.length, 2);
  } finally {
    await sb.cleanup();
  }
});

test('mixed-state multi-repo env (1 missing + 1 dirty) requires force and succeeds cleanly with force: true', async () => {
  const sb = await createTestSandbox();
  try {
    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'poc-dev', 'audit_env', { withRemote: true });
    await fs.writeFile(path.join(worktreePath, 'dirty.txt'), 'uncommitted');
    const missingUri = pathToFileUri(path.join(sb.worktreesDir, 'poc-hosting', 'audit_env'));
    const { filePath, mtimeMs } = await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'poc-hosting',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }] },
      environments: {
        environments: [{ id: 'e1', name: 'audit_env', resources: { resources: [{ folderUri: missingUri }, { folderUri: pathToFileUri(worktreePath) }] } }],
      },
    });

    const state = await getFullState({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir });
    assert.equal(state.projects[0].environments[0].state, 'partial-missing');
    assert.equal(state.projects[0].environments[0].requiresForce, true);

    // Without force -> must refuse without mutating JSON or disk
    const blocked = await deleteEnvironment(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { projectId: 'p1', envId: 'e1', expectedMtimeMs: mtimeMs, force: false },
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.requiresForce, true);
    assert.equal(blocked.envRemoved, false);
    assert.equal(blocked.jsonUpdated, false);
    await fs.access(worktreePath);
    const jsonBefore = JSON.parse(await fs.readFile(filePath, 'utf8'));
    assert.equal(jsonBefore.environments.environments.length, 1);

    // With force -> prunes missing + force-removes dirty + drops env from JSON
    const ok = await deleteEnvironment(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { projectId: 'p1', envId: 'e1', expectedMtimeMs: mtimeMs, force: true },
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.envRemoved, true);
    assert.equal(ok.worktreeRemoved, true);
    assert.equal(ok.jsonUpdated, true);
    await assert.rejects(() => fs.access(worktreePath));
    const jsonAfter = JSON.parse(await fs.readFile(filePath, 'utf8'));
    assert.equal(jsonAfter.environments.environments.length, 0);
  } finally {
    await sb.cleanup();
  }
});

test('out-of-containment folderUri unlinks from JSON without deleting disk; in-containment non-git requires force', async () => {
  const sb = await createTestSandbox();
  try {
    const outsideDir = path.join(sb.rootDir, 'keep-me');
    await fs.mkdir(outsideDir, { recursive: true });
    const insideNonGit = path.join(sb.worktreesDir, 'plain', 'nogit_env');
    await fs.mkdir(insideNonGit, { recursive: true });
    const { mtimeMs } = await writeProjectJson(sb.projectsDir, 'p2.json', {
      id: 'p2',
      name: 'mixed',
      environments: {
        environments: [
          { id: 'e_out', name: 'outside', resources: { resources: [{ folderUri: pathToFileUri(outsideDir) }] } },
          { id: 'e_in', name: 'inside_nogit', resources: { resources: [{ folderUri: pathToFileUri(insideNonGit) }] } },
        ],
      },
    });

    const outRes = await deleteEnvironment(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { projectId: 'p2', envId: 'e_out', expectedMtimeMs: mtimeMs, force: false },
    );
    assert.equal(outRes.ok, true);
    assert.equal(outRes.envRemoved, true);
    assert.equal(outRes.results[0].unlinkedOnly, true);
    await fs.access(outsideDir); // still exists on disk!

    const afterState = await getFullState({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir });
    const newMtime = afterState.projects[0].mtimeMs;

    const noForce = await deleteEnvironment(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { projectId: 'p2', envId: 'e_in', expectedMtimeMs: newMtime, force: false },
    );
    assert.equal(noForce.ok, false);
    assert.equal(noForce.requiresForce, true);

    const forced = await deleteEnvironment(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { projectId: 'p2', envId: 'e_in', expectedMtimeMs: newMtime, force: true },
    );
    assert.equal(forced.ok, true);
    await assert.rejects(() => fs.access(insideNonGit));
  } finally {
    await sb.cleanup();
  }
});

test('unreferenced worktree with missing parent repo requires force and falls back to contained rm -rf', async () => {
  const sb = await createTestSandbox();
  try {
    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'dead-repo', 'orphan1', { withRemote: true });
    await fs.rm(repoPath, { recursive: true, force: true }); // parent repo gone!

    const blocked = await pruneOrphans(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { mode: 'unreferenced-worktree', worktreePath, force: false },
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.requiresForce, true);

    const forced = await pruneOrphans(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { mode: 'unreferenced-worktree', worktreePath, force: true },
    );
    assert.equal(forced.ok, true);
    assert.equal(forced.removed, true);
    await assert.rejects(() => fs.access(worktreePath));
  } finally {
    await sb.cleanup();
  }
});

test('unmerged branch partial-failure recovery in deleteEnvironment and pruneOrphans + forceDeleteBranch defaultBranch lookup', async () => {
  const sb = await createTestSandbox();
  try {
    // Repo 1: clean worktree with pushed-but-unmerged commit on branch, custom defaultBranch 'develop'
    const { repoPath, worktreePath, branch } = await createGitRepoWithWorktree(sb, 'svc', 'feat_unmerged', { withRemote: true });
    await execFile('git', ['-C', repoPath, 'branch', 'develop', 'main']);
    await fs.writeFile(path.join(worktreePath, 'feature.txt'), 'unmerged work');
    await execFile('git', ['-C', worktreePath, 'add', 'feature.txt']);
    await execFile('git', ['-C', worktreePath, 'commit', '-m', 'feature commit']);
    await execFile('git', ['-C', worktreePath, 'push', 'origin', branch]);
    await execFile('git', ['-C', worktreePath, 'branch', '--unset-upstream']);

    const { mtimeMs } = await writeProjectJson(sb.projectsDir, 'p_unmerged.json', {
      id: 'p_unmerged',
      name: 'svc',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'develop' } }] },
      environments: {
        environments: [{ id: 'e_unmerged', name: 'feat_unmerged', resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] } }],
      },
    });

    const config = { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir };

    // deleteEnvironment with force: false, deleteBranch: true -> removes worktree & JSON, returns UNMERGED_BRANCH error with defaultBranch
    const delRes = await deleteEnvironment(config, {
      projectId: 'p_unmerged',
      envId: 'e_unmerged',
      expectedMtimeMs: mtimeMs,
      force: false,
      deleteBranch: true,
    });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.envRemoved, true);
    assert.equal(delRes.worktreeRemoved, true);
    assert.equal(delRes.jsonUpdated, true);
    assert.equal(delRes.branchDeleteErrors.length, 1);
    assert.equal(delRes.branchDeleteErrors[0].code, 'UNMERGED_BRANCH');
    assert.equal(delRes.branchDeleteErrors[0].branch, branch);
    assert.equal(delRes.branchDeleteErrors[0].defaultBranch, 'develop');
    assert.equal(delRes.branchDeleteErrors[0].repoPath, await fs.realpath(repoPath));
    await assert.rejects(() => fs.access(worktreePath));

    // forceDeleteBranch protects custom defaultBranch when omitted from params (looked up via projectsDir)
    const protRes = await forceDeleteBranch(config, { repoPath, branch: 'develop' });
    assert.equal(protRes.deleted, false);
    assert.equal(protRes.errorCode, 'PROTECTED_BRANCH');

    // forceDeleteBranch deletes the unmerged feature branch
    const forceBranchRes = await forceDeleteBranch(config, {
      repoPath: delRes.branchDeleteErrors[0].repoPath,
      branch: delRes.branchDeleteErrors[0].branch,
      defaultBranch: delRes.branchDeleteErrors[0].defaultBranch,
    });
    assert.equal(forceBranchRes.deleted, true);

    // Now test unreferenced-worktree pruneOrphans partial-failure recovery with unmerged branch
    const orphanWtPath = path.join(sb.worktreesDir, 'svc', 'orphan_unmerged');
    await execFile('git', ['-C', repoPath, 'worktree', 'add', '-b', 'orphan_unmerged', orphanWtPath, 'main']);
    await execFile('git', ['-C', orphanWtPath, 'push', '-u', 'origin', 'orphan_unmerged']);
    await fs.writeFile(path.join(orphanWtPath, 'o.txt'), 'unmerged orphan');
    await execFile('git', ['-C', orphanWtPath, 'add', 'o.txt']);
    await execFile('git', ['-C', orphanWtPath, 'commit', '-m', 'orphan unmerged commit']);
    await execFile('git', ['-C', orphanWtPath, 'push', 'origin', 'orphan_unmerged']);
    await execFile('git', ['-C', orphanWtPath, 'branch', '--unset-upstream']);

    const pruneRes = await pruneOrphans(config, {
      mode: 'unreferenced-worktree',
      worktreePath: orphanWtPath,
      force: false,
      deleteBranch: true,
    });
    assert.equal(pruneRes.ok, true);
    assert.equal(pruneRes.removed, true);
    assert.equal(pruneRes.branchDeleteErrors.length, 1);
    assert.equal(pruneRes.branchDeleteErrors[0].code, 'UNMERGED_BRANCH');
    assert.equal(pruneRes.branchDeleteErrors[0].branch, 'orphan_unmerged');
    assert.equal(pruneRes.branchDeleteErrors[0].defaultBranch, 'develop');

    // Force delete the orphan's unmerged branch omitting defaultBranch
    const forceOrphanBranch = await forceDeleteBranch(config, {
      repoPath: pruneRes.branchDeleteErrors[0].repoPath,
      branch: 'orphan_unmerged',
    });
    assert.equal(forceOrphanBranch.deleted, true);
  } finally {
    await sb.cleanup();
  }
});

test('deleteEnvironment rejects stale mtimeMs with MTIME_CONFLICT before touching disk or JSON; pruneOrphans missing-env cleans stale JSON', async () => {
  const sb = await createTestSandbox();
  try {
    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'app', 'clean_env', { withRemote: true });
    const missingUri = pathToFileUri(path.join(sb.worktreesDir, 'app', 'gone_env'));
    const { mtimeMs } = await writeProjectJson(sb.projectsDir, 'p_ops.json', {
      id: 'p_ops',
      name: 'app',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }] },
      environments: {
        environments: [
          { id: 'e_clean', name: 'clean_env', resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] } },
          { id: 'e_missing', name: 'gone_env', resources: { resources: [{ folderUri: missingUri }] } },
        ],
      },
    });

    const config = { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir };

    // Stale mtimeMs -> MTIME_CONFLICT without removing worktree
    const stale = await deleteEnvironment(config, {
      projectId: 'p_ops',
      envId: 'e_clean',
      expectedMtimeMs: mtimeMs - 5000,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.error, 'MTIME_CONFLICT');
    await fs.access(worktreePath);

    // Prune missing-env with current mtimeMs
    const pruned = await pruneOrphans(config, {
      mode: 'missing-env',
      projectId: 'p_ops',
      envId: 'e_missing',
      expectedMtimeMs: mtimeMs,
    });
    assert.equal(pruned.ok, true);
    assert.equal(pruned.removed, true);
    assert.equal(pruned.jsonUpdated, true);
    assert.deepEqual(pruned.branchDeleteErrors, []);

    const state = await getFullState(config);
    assert.equal(state.projects[0].environments.length, 1);
    assert.equal(state.projects[0].environments[0].id, 'e_clean');

    // Direct scanCruft check confirms clean_env is referenced and not listed as cruft
    const referenced = new Set([await fs.realpath(worktreePath)]);
    const directCruft = await scanCruft({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      referencedWorktreePaths: referenced,
    });
    assert.equal(directCruft.unreferencedWorktrees.length, 0);
  } finally {
    await sb.cleanup();
  }
});

test('active empty env dir is excluded from cruft.emptyDirs; non-numeric .bak is detected; .pnpm-store subdirs are rejected by cleanupCruft', async () => {
  const sb = await createTestSandbox();
  try {
    const activeEmpty = path.join(sb.worktreesDir, 'repoA', 'active_empty');
    await fs.mkdir(activeEmpty, { recursive: true });
    await writeProjectJson(sb.projectsDir, 'p_empty.json', {
      id: 'p_empty', name: 'empty-proj',
      environments: { environments: [{ id: 'e1', name: 'active_empty', resources: { resources: [{ folderUri: pathToFileUri(activeEmpty) }] } }] }
    });
    await fs.writeFile(path.join(sb.projectsDir, 'p_empty.json.bak.manual'), '{}');
    const pnpmSub = path.join(sb.worktreesDir, '.pnpm-store', 'empty-sub');
    await fs.mkdir(pnpmSub, { recursive: true });

    const state = await getFullState({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir });
    assert.equal(state.cruft.emptyDirs.some(d => d.path === activeEmpty), false);
    assert.equal(state.cruft.backupFiles.some(b => b.name === 'p_empty.json.bak.manual'), true);

    const res = await cleanupCruft({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir }, { emptyDirPaths: [pnpmSub] });
    assert.equal(res.deleted.length, 0);
    assert.equal(res.errors.length, 1);
    await fs.access(pnpmSub);
  } finally {
    await sb.cleanup();
  }
});

test('out-of-containment dirty repo unlinks with force: false; pruneUnreferencedWorktree refuses active worktree; forceDeleteBranch enforces project defaultBranch; summary.missingCount includes partial-missing', async () => {
  const sb = await createTestSandbox();
  try {
    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'pulse', 'active_wt', { withRemote: true });
    await fs.writeFile(path.join(repoPath, 'dirty.txt'), 'dirty');
    const missingUri = pathToFileUri(path.join(sb.worktreesDir, 'other', 'gone'));
    const { mtimeMs } = await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1', name: 'pulse',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'develop' } }] },
      environments: {
        environments: [
          { id: 'e_out_dirty', name: 'out_dirty', resources: { resources: [{ folderUri: pathToFileUri(repoPath) }] } },
          { id: 'e_partial', name: 'partial', resources: { resources: [{ folderUri: missingUri }, { folderUri: pathToFileUri(worktreePath) }] } }
        ]
      }
    });

    const state = await getFullState({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir });
    assert.equal(state.summary.missingCount, 1);

    // pruneUnreferencedWorktree must refuse active_wt
    const refused = await pruneOrphans({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir }, { mode: 'unreferenced-worktree', worktreePath, force: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.removed, false);
    await fs.access(worktreePath);

    // out-of-containment dirty repo must unlink with force: false without touching disk
    const outRes = await deleteEnvironment({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir }, { projectId: 'p1', envId: 'e_out_dirty', expectedMtimeMs: mtimeMs, force: false });
    assert.equal(outRes.ok, true);
    assert.equal(outRes.envRemoved, true);
    await fs.access(repoPath);

    // forceDeleteBranch must still protect project's defaultBranch ('develop') even if caller passes 'other'
    const protRes = await forceDeleteBranch({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir }, { repoPath, branch: 'develop', defaultBranch: 'other' });
    assert.equal(protRes.deleted, false);
    assert.equal(protRes.errorCode, 'PROTECTED_BRANCH');
  } finally {
    await sb.cleanup();
  }
});

test('getFullState attaches per-project conversations, timestamps, hasCleanup, and archived conversation summary metrics', async () => {
  const sb = await createTestSandbox();
  try {
    const cleanWt = path.join(sb.worktreesDir, 'clean-repo', 'main_wt');
    await fs.mkdir(cleanWt, { recursive: true });
    // Create two projects: one with conversations (1 active + 1 archived), one with zero conversations
    await writeProjectJson(sb.projectsDir, 'p_with_conv.json', {
      id: 'p_with_conv',
      name: 'With Conversations',
      updatedAt: '2026-10-01T00:00:00.000Z',
      environments: { environments: [] },
    });
    await writeProjectJson(sb.projectsDir, 'p_no_conv.json', {
      id: 'p_no_conv',
      name: 'No Conversations',
      updatedAt: '2026-11-15T08:30:00.000Z',
      environments: { environments: [] },
    });

    createConversationDb(sb.rootDir, [
      {
        conversation_id: 'c-act',
        project_id: 'p_with_conv',
        parent_conversation_id: '',
        title: 'Active',
        last_modified_time: '2026-12-08 10:00:00.000000+00:00',
        last_user_input_time: '2026-12-08 09:45:00.000000+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-arch',
        project_id: 'p_with_conv',
        parent_conversation_id: '',
        title: 'Archived',
        last_modified_time: '2026-11-01 05:00:00.000000+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(
      sb.rootDir,
      'c-arch',
      'title:"Archived" archived:true archival_status_timestamp:{seconds:1793509200 nanos:0}',
    );
    await fs.mkdir(path.join(sb.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(path.join(sb.rootDir, 'conversations', 'c-act.db'), Buffer.alloc(100));
    await fs.writeFile(path.join(sb.rootDir, 'conversations', 'c-arch.db'), Buffer.alloc(1500));

    // Omit antigravityDir to verify default path.dirname(worktreesDir) isolation
    const state = await getFullState({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir });
    const withConv = state.projects.find((p) => p.id === 'p_with_conv');
    const noConv = state.projects.find((p) => p.id === 'p_no_conv');

    assert.ok(withConv);
    assert.equal(withConv.conversations.totalCount, 2);
    assert.equal(withConv.conversations.activeCount, 1);
    assert.equal(withConv.conversations.archivedCount, 1);
    assert.ok(withConv.conversations.archivedBytes >= 1500);
    assert.equal(withConv.conversations.archivedConversations.length, 1);
    assert.equal('descendantIds' in withConv.conversations.archivedConversations[0], false);
    assert.deepEqual(
      Object.keys(withConv.conversations.archivedConversations[0]).sort(),
      ['archivedAtMs', 'diskBytes', 'isRunning'],
    );
    assert.equal(withConv.lastUpdatedMs, Date.parse('2026-12-08T10:00:00.000Z'));
    assert.equal(withConv.lastPromptedMs, Date.parse('2026-12-08T09:45:00.000Z'));
    assert.equal(withConv.hasCleanup, true);

    assert.ok(noConv);
    assert.equal(noConv.conversations.totalCount, 0);
    assert.equal(noConv.conversations.archivedCount, 0);
    assert.equal(noConv.lastUpdatedMs, Date.parse('2026-11-15T08:30:00.000Z'));
    assert.equal(noConv.lastPromptedMs, null);
    assert.equal(noConv.hasCleanup, false);

    assert.equal(state.summary.archivedConversationCount, 1);
    assert.equal(state.summary.archivedConversationBytes, withConv.conversations.archivedBytes);
  } finally {
    await sb.cleanup();
  }
});
