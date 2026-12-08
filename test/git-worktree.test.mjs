import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { createTestSandbox, createGitRepoWithWorktree } from './helpers.mjs';
import {
  PROTECTED_BRANCHES,
  resolveParentRepo,
  inspectWorktree,
  removeWorktree,
  pruneRepoWorktrees,
  deleteLocalBranch,
} from '../src/core/git-worktree.mjs';

const execFile = promisify(execFileCb);

test('inspectWorktree detects clean, dirty, unpushed, missing, and non-git states', async () => {
  const sb = await createTestSandbox();
  try {
    const { repoPath, worktreePath, branch } = await createGitRepoWithWorktree(sb, 'pulse', 'env_clean', { withRemote: true });
    const clean = await inspectWorktree(worktreePath, { worktreesDir: sb.worktreesDir, projectRepos: [{ fsPath: repoPath, defaultBranch: 'main' }] });
    assert.equal(clean.state, 'clean');
    assert.equal(clean.branch, branch);
    assert.equal(clean.isProtectedBranch, false);
    assert.equal(clean.isDetached, false);
    assert.equal(clean.hasUpstream, true);
    assert.equal(clean.inContainment, true);
    assert.equal(clean.defaultBranch, 'main');
    assert.equal(clean.parentRepoPath, await fs.realpath(repoPath));

    // Add untracked file -> dirty
    await fs.writeFile(path.join(worktreePath, 'untracked.txt'), 'hello');
    const dirty = await inspectWorktree(worktreePath, { worktreesDir: sb.worktreesDir });
    assert.equal(dirty.state, 'dirty');
    assert.equal(dirty.untrackedCount, 1);

    // Commit it without pushing -> unpushed
    await execFile('git', ['-C', worktreePath, 'add', 'untracked.txt']);
    await execFile('git', ['-C', worktreePath, 'commit', '-m', 'local commit']);
    const unpushed = await inspectWorktree(worktreePath, { worktreesDir: sb.worktreesDir });
    assert.equal(unpushed.state, 'unpushed');
    assert.equal(unpushed.aheadCount, 1);

    // Local-only branch without upstream -> still detects unpushed commits via rev-list
    const { repoPath: noRemoteRepo, worktreePath: noRemoteWt } = await createGitRepoWithWorktree(sb, 'localonly', 'env_local', { withRemote: false });
    await fs.writeFile(path.join(noRemoteWt, 'local.txt'), 'data');
    await execFile('git', ['-C', noRemoteWt, 'add', 'local.txt']);
    await execFile('git', ['-C', noRemoteWt, 'commit', '-m', 'unpushed local']);
    const noUpstream = await inspectWorktree(noRemoteWt, { worktreesDir: sb.worktreesDir, projectRepos: [{ fsPath: noRemoteRepo, defaultBranch: 'main' }] });
    assert.equal(noUpstream.hasUpstream, false);
    assert.equal(noUpstream.state, 'unpushed');
    assert.ok(noUpstream.aheadCount >= 1);

    // Detached HEAD -> isDetached: true, branch: null, isProtectedBranch: false
    await execFile('git', ['-C', worktreePath, 'checkout', '--detach', 'HEAD']);
    const detached = await inspectWorktree(worktreePath, { worktreesDir: sb.worktreesDir });
    assert.equal(detached.isDetached, true);
    assert.equal(detached.branch, null);
    assert.equal(detached.isProtectedBranch, false);

    // Missing path -> missing (with parentRepo fallback from projectRepos)
    const missing = await inspectWorktree(path.join(sb.worktreesDir, 'pulse', 'gone'), { worktreesDir: sb.worktreesDir, projectRepos: [{ fsPath: repoPath, defaultBranch: 'main' }] });
    assert.equal(missing.state, 'missing');
    assert.equal(missing.exists, false);
    assert.equal(missing.parentRepoPath, await fs.realpath(repoPath));
    assert.equal(missing.defaultBranch, 'main');

    // Non-git dir -> non-git
    const nonGitDir = path.join(sb.worktreesDir, 'plain', 'env_nogit');
    await fs.mkdir(nonGitDir, { recursive: true });
    const nonGit = await inspectWorktree(nonGitDir, { worktreesDir: sb.worktreesDir });
    assert.equal(nonGit.state, 'non-git');
    assert.equal(nonGit.exists, true);

    // Relative gitdir in .git file still resolves parentRepoPath
    const relWt = path.join(sb.worktreesDir, 'pulse', 'env_rel');
    await fs.mkdir(relWt, { recursive: true });
    const relGitDir = path.relative(relWt, path.join(repoPath, '.git', 'worktrees', 'env_clean'));
    await fs.writeFile(path.join(relWt, '.git'), `gitdir: ${relGitDir}\n`, 'utf8');
    const resolvedRel = await resolveParentRepo(relWt, [{ fsPath: repoPath, defaultBranch: 'main' }]);
    assert.equal(resolvedRel.parentRepoPath, await fs.realpath(repoPath));
    assert.equal(resolvedRel.defaultBranch, 'main');
  } finally {
    await sb.cleanup();
  }
});

test('deleteLocalBranch protects main/master/defaultBranch and distinguishes -d UNMERGED_BRANCH vs -D', async () => {
  const sb = await createTestSandbox();
  try {
    assert.equal(PROTECTED_BRANCHES.has('main'), true);
    assert.equal(PROTECTED_BRANCHES.has('master'), true);

    const { repoPath, worktreePath, branch } = await createGitRepoWithWorktree(sb, 'pulse', 'env_unmerged', { withRemote: true });
    await fs.writeFile(path.join(worktreePath, 'f.txt'), 'work');
    await execFile('git', ['-C', worktreePath, 'add', 'f.txt']);
    await execFile('git', ['-C', worktreePath, 'commit', '-m', 'unmerged']);

    const rem = await removeWorktree(worktreePath, { parentRepoPath: repoPath, force: true });
    assert.equal(rem.removed, true);

    const prot = await deleteLocalBranch(repoPath, 'main', { force: true, defaultBranch: 'main' });
    assert.equal(prot.deleted, false);
    assert.equal(prot.errorCode, 'PROTECTED_BRANCH');

    const protMaster = await deleteLocalBranch(repoPath, 'master', { force: true, defaultBranch: 'main' });
    assert.equal(protMaster.deleted, false);
    assert.equal(protMaster.errorCode, 'PROTECTED_BRANCH');

    const protCustomDefault = await deleteLocalBranch(repoPath, 'develop', { force: true, defaultBranch: 'develop' });
    assert.equal(protCustomDefault.deleted, false);
    assert.equal(protCustomDefault.errorCode, 'PROTECTED_BRANCH');

    const safeDel = await deleteLocalBranch(repoPath, branch, { force: false, defaultBranch: 'main' });
    assert.equal(safeDel.deleted, false);
    assert.equal(safeDel.errorCode, 'UNMERGED_BRANCH');

    const forceDel = await deleteLocalBranch(repoPath, branch, { force: true, defaultBranch: 'main' });
    assert.equal(forceDel.deleted, true);

    const pruned = await pruneRepoWorktrees(repoPath);
    assert.equal(pruned.pruned, true);
  } finally {
    await sb.cleanup();
  }
});

test('resolveParentRepo handles bare parent repo and rejects non-worktree gitdir; detached HEAD with local commit is unpushed', async () => {
  const sb = await createTestSandbox();
  try {
    // Bare repo + linked worktree
    const bareRepo = path.join(sb.reposDir, 'bare-app.git');
    await fs.mkdir(bareRepo, { recursive: true });
    await execFile('git', ['init', '--bare', bareRepo]);
    const seed = path.join(sb.reposDir, 'seed');
    await fs.mkdir(seed, { recursive: true });
    await execFile('git', ['init', '-b', 'main', seed]);
    await execFile('git', ['-C', seed, 'config', 'user.email', 't@t.dev']);
    await execFile('git', ['-C', seed, 'config', 'user.name', 'Test']);
    await fs.writeFile(path.join(seed, 'a.txt'), 'a');
    await execFile('git', ['-C', seed, 'add', '.']);
    await execFile('git', ['-C', seed, 'commit', '-m', 'init']);
    await execFile('git', ['-C', seed, 'remote', 'add', 'origin', bareRepo]);
    await execFile('git', ['-C', seed, 'push', '-u', 'origin', 'main']);

    const bareWt = path.join(sb.worktreesDir, 'bare-app', 'wt1');
    await fs.mkdir(path.dirname(bareWt), { recursive: true });
    await execFile('git', ['-C', bareRepo, 'worktree', 'add', '-b', 'wt1', bareWt, 'main']);
    const bareRes = await resolveParentRepo(bareWt);
    assert.equal(bareRes.parentRepoPath, await fs.realpath(bareRepo));

    // Submodule-style non-worktree .git pointer must NOT resolve to parent
    const fakeSub = path.join(sb.worktreesDir, 'sub', 'mod1');
    const fakeModules = path.join(sb.reposDir, 'host', '.git', 'modules', 'mod1');
    await fs.mkdir(fakeSub, { recursive: true });
    await fs.mkdir(fakeModules, { recursive: true });
    await fs.writeFile(path.join(fakeSub, '.git'), `gitdir: ${fakeModules}\n`);
    const subRes = await resolveParentRepo(fakeSub);
    assert.equal(subRes.parentRepoPath, null);

    // Detached HEAD with local commit -> unpushed
    const { worktreePath } = await createGitRepoWithWorktree(sb, 'pulse', 'det_wt', { withRemote: true });
    await execFile('git', ['-C', worktreePath, 'checkout', '--detach']);
    await fs.writeFile(path.join(worktreePath, 'd.txt'), 'detached commit');
    await execFile('git', ['-C', worktreePath, 'add', 'd.txt']);
    await execFile('git', ['-C', worktreePath, 'commit', '-m', 'detached local']);
    const detStatus = await inspectWorktree(worktreePath, { worktreesDir: sb.worktreesDir });
    assert.equal(detStatus.isDetached, true);
    assert.equal(detStatus.state, 'unpushed');
    assert.equal(detStatus.aheadCount, 1);
  } finally {
    await sb.cleanup();
  }
});
