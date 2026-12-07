import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

export async function createTestSandbox() {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-pm-test-'));
  const projectsDir = path.join(rootDir, 'projects');
  const worktreesDir = path.join(rootDir, 'worktrees');
  const reposDir = path.join(rootDir, 'repos');

  await Promise.all([
    fs.mkdir(projectsDir, { recursive: true }),
    fs.mkdir(worktreesDir, { recursive: true }),
    fs.mkdir(reposDir, { recursive: true }),
  ]);

  return {
    rootDir,
    projectsDir,
    worktreesDir,
    reposDir,
    cleanup: () => fs.rm(rootDir, { recursive: true, force: true }),
  };
}

export async function writeProjectJson(projectsDir, filename, obj) {
  const filePath = path.join(projectsDir, filename);
  await fs.writeFile(filePath, JSON.stringify(obj, null, 2), 'utf8');
  const stat = await fs.stat(filePath);
  return { filePath, mtimeMs: stat.mtimeMs };
}

export async function createGitRepoWithWorktree(sandbox, repoName, worktreeName, opts = {}) {
  const { withRemote = false } = opts;
  const repoPath = path.join(sandbox.reposDir, repoName);
  const worktreePath = path.join(sandbox.worktreesDir, repoName, worktreeName);
  const branch = worktreeName;

  await fs.mkdir(repoPath, { recursive: true });
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });

  await execFile('git', ['-C', repoPath, 'init', '-b', 'main']);
  await execFile('git', ['-C', repoPath, 'config', 'user.email', 'test@example.com']);
  await execFile('git', ['-C', repoPath, 'config', 'user.name', 'Test User']);

  await fs.writeFile(path.join(repoPath, 'README.md'), `# ${repoName}\n`, 'utf8');
  await execFile('git', ['-C', repoPath, 'add', 'README.md']);
  await execFile('git', ['-C', repoPath, 'commit', '-m', 'Initial commit']);

  let bareRemotePath;
  if (withRemote) {
    bareRemotePath = path.join(sandbox.rootDir, 'remotes', `${repoName}.git`);
    await fs.mkdir(path.dirname(bareRemotePath), { recursive: true });
    await execFile('git', ['init', '--bare', '-b', 'main', bareRemotePath]);
    await execFile('git', ['-C', repoPath, 'remote', 'add', 'origin', bareRemotePath]);
    await execFile('git', ['-C', repoPath, 'push', '-u', 'origin', 'main']);
  }

  await execFile('git', ['-C', repoPath, 'worktree', 'add', '-b', branch, worktreePath, 'main']);

  if (withRemote) {
    await execFile('git', ['-C', worktreePath, 'push', '-u', 'origin', branch]);
  }

  return {
    repoPath,
    worktreePath,
    branch,
    ...(bareRemotePath ? { bareRemotePath } : {}),
  };
}
