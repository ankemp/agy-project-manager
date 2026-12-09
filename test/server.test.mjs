import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createTestSandbox,
  createGitRepoWithWorktree,
  writeProjectJson,
  createConversationDb,
  writeAnnotationPbtxt,
} from './helpers.mjs';
import { pathToFileUri } from '../src/core/paths.mjs';
import {
  createMcpServer,
  handlePurgeArchivedConversationsTool,
  APP_RESOURCE_URI,
  APP_MIME_TYPE,
} from '../src/server/server.mjs';

const execFile = promisify(execFileCb);

async function connectTestPair(serverOptions) {
  const server = createMcpServer(serverOptions);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    server,
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('MCP server enforces app-only visibility on destructive tools, registers entrypoints, and serves UI resource', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');
    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'pulse', 'env1', { withRemote: true });
    await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'pulse',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }] },
      environments: { environments: [{ id: 'e1', name: 'env1', resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] } }] },
    });

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });

    try {
      const { tools } = await conn.client.listTools();
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

      // Entrypoints on open_project_manager
      assert.equal(byName.open_project_manager._meta?.ui?.resourceUri, APP_RESOURCE_URI);
      assert.deepEqual(byName.open_project_manager._meta?.['com.google.antigravity/ui']?.entrypoints, [
        { type: 'aux_pane', title: 'Projects' },
        { type: 'global', title: 'Projects' },
      ]);
      assert.equal(byName.list_projects._meta?.ui?.visibility, undefined);

      // All destructive/state tools strictly app-only
      for (const name of [
        'app_get_state',
        'app_delete_environment',
        'app_prune_orphans',
        'app_cleanup_cruft',
        'app_purge_archived_chats',
      ]) {
        assert.deepEqual(byName[name]._meta?.ui?.visibility, ['app'], `${name} must be app-only`);
      }

      // Antigravity qualifies plugin tools as mcp_<plugin>_<server>_<tool> and enforces ^[a-zA-Z0-9_-]{1,64}$
      for (const tool of tools) {
        const qualified = `mcp_agy-project-manager_projects_${tool.name}`;
        assert.match(
          qualified,
          /^[a-zA-Z0-9_-]{1,64}$/,
          `Qualified tool name "${qualified}" (${qualified.length} chars) must satisfy Antigravity's 64-char limit`,
        );
      }

      // Resource serves text/html;profile=mcp-app and re-reads from disk dynamically
      const { resources } = await conn.client.listResources();
      assert.ok(resources.some((r) => r.uri === APP_RESOURCE_URI && r.mimeType === APP_MIME_TYPE));

      const res = await conn.client.readResource({ uri: APP_RESOURCE_URI });
      assert.equal(res.contents[0].mimeType, APP_MIME_TYPE);
      assert.match(res.contents[0].text, /OK/);

      await fs.writeFile(htmlPath, '<!doctype html><html><body>UPDATED</body></html>');
      const res2 = await conn.client.readResource({ uri: APP_RESOURCE_URI });
      assert.match(res2.contents[0].text, /UPDATED/);

      // Entrypoint launch with empty {} succeeds and stays lightweight (< 1 MiB)
      const openRes = await conn.client.callTool({ name: 'open_project_manager', arguments: {} });
      assert.equal(openRes.isError ?? false, false);
      assert.equal(openRes.structuredContent.summary.projectCount, 1);
      assert.equal(openRes.structuredContent.projectFilter, null);
      assert.ok(Buffer.byteLength(JSON.stringify(openRes), 'utf8') < 1024 * 1024);

      const filteredOpen = await conn.client.callTool({
        name: 'open_project_manager',
        arguments: { projectFilter: 'pulse' },
      });
      assert.equal(filteredOpen.structuredContent.projectFilter, 'pulse');

      // Full state via app_get_state
      const stateRes = await conn.client.callTool({ name: 'app_get_state', arguments: {} });
      assert.equal(stateRes.structuredContent.projects[0].environments[0].state, 'clean');
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('list_projects defaults to includeClean=true and filters clean environments/projects when includeClean=false', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const cleanOnly = await createGitRepoWithWorktree(sb, 'alpha', 'env_clean', { withRemote: true });
    const mixedClean = await createGitRepoWithWorktree(sb, 'beta', 'beta_clean', { withRemote: true });
    const mixedDirtyWt = path.join(sb.worktreesDir, 'beta', 'beta_dirty');
    await execFile('git', ['-C', mixedClean.repoPath, 'worktree', 'add', '-b', 'beta_dirty', mixedDirtyWt, 'main']);
    await fs.writeFile(path.join(mixedDirtyWt, 'untracked.txt'), 'dirty');

    await writeProjectJson(sb.projectsDir, 'p-alpha.json', {
      id: 'p-alpha',
      name: 'alpha',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(cleanOnly.repoPath), defaultBranch: 'main' } }] },
      environments: { environments: [{ id: 'e-clean', name: 'env_clean', resources: { resources: [{ folderUri: pathToFileUri(cleanOnly.worktreePath) }] } }] },
    });

    await writeProjectJson(sb.projectsDir, 'p-beta.json', {
      id: 'p-beta',
      name: 'beta',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(mixedClean.repoPath), defaultBranch: 'main' } }] },
      environments: {
        environments: [
          { id: 'e-b1', name: 'beta_clean', resources: { resources: [{ folderUri: pathToFileUri(mixedClean.worktreePath) }] } },
          { id: 'e-b2', name: 'beta_dirty', resources: { resources: [{ folderUri: pathToFileUri(mixedDirtyWt) }] } },
        ],
      },
    });

    await fs.writeFile(path.join(sb.projectsDir, 'p-alpha.json.bak.123'), '{}');

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });

    try {
      const allRes = await conn.client.callTool({ name: 'list_projects', arguments: {} });
      assert.equal(allRes.isError ?? false, false);
      assert.equal(allRes.structuredContent.projects.length, 2);
      assert.equal(allRes.structuredContent.cruftCount, 1);

      const betaAll = allRes.structuredContent.projects.find((p) => p.id === 'p-beta');
      assert.equal(betaAll.environments.length, 2);
      assert.deepEqual(betaAll.environments[0], {
        id: 'e-b1',
        name: 'beta_clean',
        state: 'clean',
        worktreeCount: 1,
      });

      const filteredRes = await conn.client.callTool({
        name: 'list_projects',
        arguments: { includeClean: false },
      });
      assert.equal(filteredRes.isError ?? false, false);
      assert.equal(filteredRes.structuredContent.projects.length, 1);
      assert.equal(filteredRes.structuredContent.projects[0].id, 'p-beta');
      assert.deepEqual(filteredRes.structuredContent.projects[0].environments, [
        {
          id: 'e-b2',
          name: 'beta_dirty',
          state: 'dirty',
          worktreeCount: 1,
        },
      ]);
      assert.equal(filteredRes.structuredContent.cruftCount, 1);
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('app mutation tools validate mode-specific required fields and execute safely', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const { repoPath, worktreePath, branch } = await createGitRepoWithWorktree(sb, 'gamma', 'feat_one', { withRemote: true });
    // Create an unmerged commit on feat_one so branch -d fails with UNMERGED_BRANCH
    await fs.writeFile(path.join(worktreePath, 'feat.txt'), 'unmerged commit\n');
    await execFile('git', ['-C', worktreePath, 'add', 'feat.txt']);
    await execFile('git', ['-C', worktreePath, 'commit', '-m', 'Unmerged feature commit']);
    await execFile('git', ['-C', worktreePath, 'push', 'origin', branch]);
    await execFile('git', ['-C', worktreePath, 'branch', '--unset-upstream']);

    const missingPath = path.join(sb.worktreesDir, 'gamma', 'ghost_wt');
    const orphanWt = await createGitRepoWithWorktree(sb, 'delta', 'orphan_wt', { withRemote: true });
    const backupFile = path.join(sb.projectsDir, 'p1.json.bak.99999');
    const emptyDir = path.join(sb.worktreesDir, 'empty-uuid');
    await fs.writeFile(backupFile, '{}');
    await fs.mkdir(emptyDir, { recursive: true });

    const { mtimeMs } = await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'gamma',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }] },
      environments: {
        environments: [
          { id: 'e-feat', name: 'feat_one', resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] } },
          { id: 'e-miss', name: 'ghost_wt', resources: { resources: [{ folderUri: pathToFileUri(missingPath) }] } },
        ],
      },
    });

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });

    try {
      // 1. Validation failures
      const badDeleteNormal = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: { projectId: 'p1' },
      });
      assert.equal(badDeleteNormal.isError, true);

      const badDeleteBranch = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: { forceBranchOnly: true, repoPath },
      });
      assert.equal(badDeleteBranch.isError, true);

      const badPruneMissing = await conn.client.callTool({
        name: 'app_prune_orphans',
        arguments: { mode: 'missing-env', projectId: 'p1' },
      });
      assert.equal(badPruneMissing.isError, true);

      const badPruneOrphan = await conn.client.callTool({
        name: 'app_prune_orphans',
        arguments: { mode: 'unreferenced-worktree' },
      });
      assert.equal(badPruneOrphan.isError, true);

      const badCruftEmpty = await conn.client.callTool({
        name: 'app_cleanup_cruft',
        arguments: {},
      });
      assert.equal(badCruftEmpty.isError, true);

      const badCruftBlankPath = await conn.client.callTool({
        name: 'app_cleanup_cruft',
        arguments: { backupPaths: [''] },
      });
      assert.equal(badCruftBlankPath.isError, true);

      // 2. Valid app_delete_environment (clean worktree + deleteBranch -> UNMERGED_BRANCH) + forceBranchOnly
      const delRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          projectId: 'p1',
          envId: 'e-feat',
          expectedMtimeMs: mtimeMs,
          deleteBranch: true,
        },
      });
      assert.equal(delRes.isError ?? false, false);
      assert.equal(delRes.structuredContent.ok, true);
      assert.equal(delRes.structuredContent.worktreeRemoved, true);
      assert.equal(delRes.structuredContent.jsonUpdated, true);
      assert.equal(delRes.structuredContent.branchDeleteErrors.length, 1);
      assert.equal(delRes.structuredContent.branchDeleteErrors[0].code, 'UNMERGED_BRANCH');

      const forceBranchRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          forceBranchOnly: true,
          repoPath,
          branch,
          defaultBranch: 'main',
        },
      });
      assert.equal(forceBranchRes.isError ?? false, false);
      assert.equal(forceBranchRes.structuredContent.deleted, true);

      const protectedBranchRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          forceBranchOnly: true,
          repoPath,
          branch: 'main',
        },
      });
      assert.equal(protectedBranchRes.isError ?? false, false);
      assert.equal(protectedBranchRes.structuredContent.deleted, false);
      assert.equal(protectedBranchRes.structuredContent.errorCode, 'PROTECTED_BRANCH');

      // 3. Valid app_prune_orphans (missing-env and unreferenced-worktree)
      const pruneMissingRes = await conn.client.callTool({
        name: 'app_prune_orphans',
        arguments: {
          mode: 'missing-env',
          projectId: 'p1',
          envId: 'e-miss',
          expectedMtimeMs: delRes.structuredContent.newMtimeMs,
        },
      });
      assert.equal(pruneMissingRes.isError ?? false, false);
      assert.equal(pruneMissingRes.structuredContent.ok, true);
      assert.equal(pruneMissingRes.structuredContent.removed, true);

      const pruneOrphanRes = await conn.client.callTool({
        name: 'app_prune_orphans',
        arguments: {
          mode: 'unreferenced-worktree',
          worktreePath: orphanWt.worktreePath,
        },
      });
      assert.equal(pruneOrphanRes.isError ?? false, false);
      assert.equal(pruneOrphanRes.structuredContent.ok, true);
      assert.equal(pruneOrphanRes.structuredContent.removed, true);

      // 4. Valid app_cleanup_cruft
      const cruftRes = await conn.client.callTool({
        name: 'app_cleanup_cruft',
        arguments: {
          backupPaths: [backupFile],
          emptyDirPaths: [emptyDir],
        },
      });
      assert.equal(cruftRes.isError ?? false, false);
      assert.equal(cruftRes.structuredContent.deleted.length, 2);
      assert.equal(cruftRes.structuredContent.errors.length, 0);
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('app_purge_archived_chats supports dryRun preview and contained disk purge', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'epsilon', 'env1');
    await writeProjectJson(sb.projectsDir, 'p-eps.json', {
      id: 'p-eps',
      name: 'epsilon',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }] },
      environments: { environments: [{ id: 'e1', name: 'env1', resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] } }] },
    });

    const oldSec = Math.floor((Date.now() - 45 * 86_400_000) / 1000);
    createConversationDb(sb.rootDir, [
      {
        conversation_id: 'c-old-1',
        project_id: 'p-eps',
        parent_conversation_id: '',
        title: 'Old archived chat',
        last_modified_time: '2026-01-01 00:00:00+00:00',
        last_user_input_time: '2026-01-01 00:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(
      sb.rootDir,
      'c-old-1',
      `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
    );
    await fs.mkdir(path.join(sb.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(path.join(sb.rootDir, 'conversations', 'c-old-1.db'), Buffer.alloc(1024));
    await fs.mkdir(path.join(sb.rootDir, 'brain', 'c-old-1'), { recursive: true });
    await fs.writeFile(path.join(sb.rootDir, 'brain', 'c-old-1', 'notes.md'), Buffer.alloc(512));

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      antigravityDir: sb.rootDir,
      appHtmlPath: htmlPath,
      env: {},
    });

    try {
      const dryRes = await conn.client.callTool({
        name: 'app_purge_archived_chats',
        arguments: {
          projectId: 'p-eps',
          amount: 30,
          unit: 'days',
          dryRun: true,
        },
      });
      assert.equal(dryRes.isError ?? false, false);
      assert.equal(dryRes.structuredContent.ok, true);
      assert.equal(dryRes.structuredContent.dryRun, true);
      assert.equal(dryRes.structuredContent.matchedCount, 1);
      assert.equal(dryRes.structuredContent.deletedCount, 0);
      assert.ok(dryRes.structuredContent.matchedBytes > 0);

      const purgeRes = await conn.client.callTool({
        name: 'app_purge_archived_chats',
        arguments: {
          projectId: 'p-eps',
          amount: 30,
          unit: 'days',
          dryRun: false,
        },
      });
      assert.equal(purgeRes.isError ?? false, false);
      assert.equal(purgeRes.structuredContent.ok, true);
      assert.equal(purgeRes.structuredContent.dryRun, false);
      assert.equal(purgeRes.structuredContent.deletedCount, 1);
      assert.ok(purgeRes.structuredContent.freedBytes > 0);
      assert.equal(purgeRes.structuredContent.method, 'disk');
      await assert.rejects(() => fs.stat(path.join(sb.rootDir, 'conversations', 'c-old-1.db')));
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('list_projects parity includes archived cleanup projects, whitespace projectId is rejected, and partial purge errors report counts', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'zeta', 'env_clean', { withRemote: true });
    await writeProjectJson(sb.projectsDir, 'p-zeta.json', {
      id: 'p-zeta',
      name: 'zeta',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }] },
      environments: { environments: [{ id: 'e-z1', name: 'env_clean', resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] } }] },
    });

    const oldSec = Math.floor((Date.now() - 45 * 86_400_000) / 1000);
    createConversationDb(sb.rootDir, [
      {
        conversation_id: 'c-zeta-1',
        project_id: 'p-zeta',
        parent_conversation_id: '',
        title: 'Archived zeta chat',
        last_modified_time: '2026-01-01 00:00:00+00:00',
        last_user_input_time: '2026-01-01 00:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(
      sb.rootDir,
      'c-zeta-1',
      `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
    );

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      antigravityDir: sb.rootDir,
      appHtmlPath: htmlPath,
      env: {},
    });

    try {
      const allRes = await conn.client.callTool({
        name: 'list_projects',
        arguments: { includeClean: true },
      });
      assert.equal(allRes.isError ?? false, false);
      assert.equal(allRes.structuredContent.projects.length, 1);
      assert.equal(allRes.structuredContent.projects[0].hasCleanup, true);
      assert.equal(allRes.structuredContent.projects[0].archivedConversationCount, 1);
      assert.ok(allRes.content[0].text.includes('1 archived chats'));

      const filteredRes = await conn.client.callTool({
        name: 'list_projects',
        arguments: { includeClean: false },
      });
      assert.equal(filteredRes.isError ?? false, false);
      assert.equal(filteredRes.structuredContent.projects.length, 1);
      assert.equal(filteredRes.structuredContent.projects[0].id, 'p-zeta');
      assert.equal(filteredRes.structuredContent.projects[0].hasCleanup, true);
      assert.equal(filteredRes.structuredContent.projects[0].archivedConversationCount, 1);
      assert.deepEqual(filteredRes.structuredContent.projects[0].environments, []);

      const whitespaceRes = await conn.client.callTool({
        name: 'app_purge_archived_chats',
        arguments: {
          projectId: '   ',
          amount: 30,
          unit: 'days',
          dryRun: true,
        },
      });
      assert.equal(whitespaceRes.isError, true);

      const partialErrRes = await handlePurgeArchivedConversationsTool(
        { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir, antigravityDir: sb.rootDir, env: {} },
        { projectId: 'p-zeta', amount: 30, unit: 'days', dryRun: false },
        async () => ({
          ok: false,
          deletedCount: 2,
          freedBytes: 2048,
          errors: [{ conversationId: 'c3', message: 'EPERM' }],
        }),
      );
      assert.equal(partialErrRes.isError, true);
      assert.match(
        partialErrRes.content[0].text,
        /Purged 2 archived conversation\(s\) \(2048 bytes\), with 1 error\(s\): EPERM/,
      );
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});
