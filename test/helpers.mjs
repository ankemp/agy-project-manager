import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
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

export function createConversationDb(antigravityDir, rows = [], parentRows = []) {
  fsSync.mkdirSync(antigravityDir, { recursive: true });
  const dbPath = path.join(antigravityDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        project_id TEXT,
        parent_conversation_id TEXT,
        title TEXT,
        last_modified_time TEXT,
        last_user_input_time TEXT,
        status TEXT,
        not_fully_idle INTEGER
      );
      CREATE TABLE IF NOT EXISTS conversation_parents (
        conversation_id TEXT,
        parent_id TEXT
      );
    `);

    const insertSummary = db.prepare(`
      INSERT OR REPLACE INTO conversation_summaries (
        conversation_id,
        project_id,
        parent_conversation_id,
        title,
        last_modified_time,
        last_user_input_time,
        status,
        not_fully_idle
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const row of rows) {
      insertSummary.run(
        row.conversation_id ?? '',
        row.project_id ?? '',
        row.parent_conversation_id ?? '',
        row.title ?? '',
        row.last_modified_time ?? '',
        row.last_user_input_time ?? '',
        row.status ?? '',
        row.not_fully_idle ?? 0
      );
    }

    const insertParent = db.prepare(`
      INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)
    `);
    for (const parentRow of parentRows) {
      insertParent.run(parentRow.conversation_id ?? '', parentRow.parent_id ?? '');
    }
  } finally {
    db.close();
  }
}

export async function writeAnnotationPbtxt(antigravityDir, id, text) {
  const annotationsDir = path.join(antigravityDir, 'annotations');
  await fs.mkdir(annotationsDir, { recursive: true });
  await fs.writeFile(path.join(annotationsDir, `${id}.pbtxt`), text, 'utf8');
}
