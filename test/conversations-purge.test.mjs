import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeCutoffMs,
  deleteConversationViaService,
  deleteConversationFiles,
  purgeArchivedConversations,
} from '../src/core/conversations-purge.mjs';
import { loadProjectConversations } from '../src/core/conversations-store.mjs';
import { createTestSandbox, createConversationDb, writeAnnotationPbtxt } from './helpers.mjs';

test('computeCutoffMs calculates days, weeks, and months accurately and rejects invalid inputs', () => {
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  assert.equal(computeCutoffMs(7, 'days', now), now - 7 * 86_400_000);
  assert.equal(computeCutoffMs(2, 'weeks', now), now - 14 * 86_400_000);
  assert.equal(computeCutoffMs(1, 'months', now), now - 30 * 86_400_000);
  assert.throws(() => computeCutoffMs(0, 'days', now));
  assert.throws(() => computeCutoffMs(3651, 'days', now));
  assert.throws(() => computeCutoffMs(1.5, 'days', now));
  assert.throws(() => computeCutoffMs(1, 'years', now));
});

test('deleteConversationViaService follows decision table for missing creds, 2xx, 4xx/5xx, and network errors', async () => {
  const missingCreds = await deleteConversationViaService('c-1', {});
  assert.equal(missingCreds.ok, false);
  assert.equal(missingCreds.fallbackAllowed, true);
  assert.equal(missingCreds.error, 'LS_UNAVAILABLE');

  const invalidId = await deleteConversationViaService('../evil', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
  });
  assert.equal(invalidId.ok, false);
  assert.equal(invalidId.fallbackAllowed, false);

  let capturedUrl = '';
  let capturedInit = null;
  const okRes = await deleteConversationViaService('c-1', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'secret-tok',
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return { ok: true, status: 200 };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.fallbackAllowed, false);
  assert.equal(
    capturedUrl,
    'http://127.0.0.1:9999/product.v1.ConversationService/DeleteConversation'
  );
  assert.equal(capturedInit.method, 'POST');
  assert.equal(capturedInit.headers['Content-Type'], 'application/json');
  assert.equal(capturedInit.headers['Connect-Protocol-Version'], '1');
  assert.equal(capturedInit.headers['x-antigravity-csrf-token'], 'secret-tok');
  assert.deepEqual(JSON.parse(capturedInit.body), { conversationId: 'c-1' });

  const errStatus = await deleteConversationViaService('c-1', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.equal(errStatus.ok, false);
  assert.equal(errStatus.fallbackAllowed, true);

  const netErr = await deleteConversationViaService('c-1', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.fallbackAllowed, true);
  assert.match(netErr.error, /ECONNREFUSED/);
});

test('deleteConversationFiles rejects path traversal IDs without deleting outside antigravityDir', async () => {
  const sandbox = await createTestSandbox();
  try {
    const outsideFile = path.join(sandbox.rootDir, 'keep.txt');
    await fs.writeFile(outsideFile, 'safe', 'utf8');

    const res = await deleteConversationFiles(sandbox.rootDir, ['../escape', 'nested/id', '..', '.']);
    assert.equal(res.deletedPaths.length, 0);
    assert.equal(res.errors.length, 4);
    await fs.access(outsideFile);
  } finally {
    await sandbox.cleanup();
  }
});

test('purgeArchivedConversations respects cutoff, skips running conversations, supports dryRun, prefers service, and falls back to disk', async () => {
  const sandbox = await createTestSandbox();
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const oldSec = Math.floor((now - 45 * 86_400_000) / 1000);
  const recentSec = Math.floor((now - 5 * 86_400_000) / 1000);
  try {
    createConversationDb(sandbox.rootDir, [
      {
        conversation_id: 'c-old',
        project_id: 'proj-1',
        parent_conversation_id: '',
        title: 'Old archived',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '2026-10-01 00:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-old-sub',
        project_id: 'proj-1',
        parent_conversation_id: 'c-old',
        title: 'Old subagent',
        last_modified_time: '2026-10-01 00:01:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-old-running',
        project_id: 'proj-1',
        parent_conversation_id: '',
        title: 'Running archived',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        not_fully_idle: 1,
      },
      {
        conversation_id: 'c-recent',
        project_id: 'proj-1',
        parent_conversation_id: '',
        title: 'Recent archived',
        last_modified_time: '2026-12-03 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-old', `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`);
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-old-running', `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`);
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-recent', `archived:true archival_status_timestamp:{seconds:${recentSec} nanos:0}`);
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(path.join(sandbox.rootDir, 'conversations', 'c-old.db'), Buffer.alloc(2048));
    await fs.writeFile(path.join(sandbox.rootDir, 'conversations', 'c-old-sub.db'), Buffer.alloc(1024));
    await fs.mkdir(path.join(sandbox.rootDir, 'brain', 'c-old'), { recursive: true });
    await fs.writeFile(path.join(sandbox.rootDir, 'brain', 'c-old', 'a.md'), Buffer.alloc(512));

    // 1. Dry run
    const dry = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      { projectId: 'proj-1', amount: 30, unit: 'days', dryRun: true, nowMs: now, env: {} }
    );
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.matchedCount, 1);
    assert.equal(dry.skippedRunningCount, 1);
    assert.equal(dry.deletedCount, 0);
    assert.equal(dry.method, 'none');
    assert.ok(dry.matchedBytes >= 3584);

    // 2. Service path when env vars present
    const calls = [];
    const svcRes = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      {
        projectId: 'proj-1',
        amount: 30,
        unit: 'days',
        dryRun: false,
        nowMs: now,
        env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
        fetchImpl: async (url, init) => {
          calls.push({ url, body: JSON.parse(init.body) });
          return { ok: true, status: 200 };
        },
      }
    );
    assert.equal(svcRes.ok, true);
    assert.equal(svcRes.method, 'service');
    assert.equal(svcRes.deletedCount, 1);
    assert.ok(svcRes.freedBytes >= 3584);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.conversationId, 'c-old');

    // 3. Disk fallback when LS env vars absent
    const diskRes = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      { projectId: 'proj-1', amount: 30, unit: 'days', dryRun: false, nowMs: now, env: {} }
    );
    assert.equal(diskRes.ok, true);
    assert.equal(diskRes.method, 'disk');
    assert.equal(diskRes.deletedCount, 1);
    assert.ok(diskRes.freedBytes >= 3584);
    await assert.rejects(() => fs.stat(path.join(sandbox.rootDir, 'conversations', 'c-old.db')));
    await assert.rejects(() => fs.stat(path.join(sandbox.rootDir, 'conversations', 'c-old-sub.db')));
    await assert.rejects(() => fs.stat(path.join(sandbox.rootDir, 'brain', 'c-old')));
    // conversation_summaries.db remains intact, and reloading omits the purged conversation
    const dbStat = await fs.stat(path.join(sandbox.rootDir, 'conversation_summaries.db'));
    assert.ok(dbStat.size > 0);
    const reloaded = await loadProjectConversations(sandbox.rootDir);
    assert.equal(reloaded.get('proj-1')?.archivedConversations.some((c) => c.id === 'c-old'), false);
    assert.equal(reloaded.get('proj-1')?.activeCount ?? 0, 0);
  } finally {
    await sandbox.cleanup();
  }
});

test('purgeArchivedConversations reports mixed method when service succeeds for one and falls back to disk for another', async () => {
  const sandbox = await createTestSandbox();
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const oldSec = Math.floor((now - 45 * 86_400_000) / 1000);
  try {
    createConversationDb(sandbox.rootDir, [
      {
        conversation_id: 'c-svc',
        project_id: 'proj-mix',
        parent_conversation_id: '',
        title: 'Service deleted',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-disk',
        project_id: 'proj-mix',
        parent_conversation_id: '',
        title: 'Disk fallback',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-svc', `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`);
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-disk', `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`);
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(path.join(sandbox.rootDir, 'conversations', 'c-svc.db'), Buffer.alloc(1000));
    await fs.writeFile(path.join(sandbox.rootDir, 'conversations', 'c-disk.db'), Buffer.alloc(2000));

    const res = await purgeArchivedConversations(
      { worktreesDir: sandbox.worktreesDir },
      {
        projectId: 'proj-mix',
        amount: 30,
        unit: 'days',
        dryRun: false,
        nowMs: now,
        env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
        fetchImpl: async (_url, init) => {
          const { conversationId } = JSON.parse(init.body);
          if (conversationId === 'c-svc') {
            return { ok: true, status: 200 };
          }
          return { ok: false, status: 503 };
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.method, 'mixed');
    assert.equal(res.deletedCount, 2);
    assert.ok(res.freedBytes >= 3000);
    await fs.access(path.join(sandbox.rootDir, 'conversations', 'c-svc.db'));
    await assert.rejects(() => fs.stat(path.join(sandbox.rootDir, 'conversations', 'c-disk.db')));
  } finally {
    await sandbox.cleanup();
  }
});

test('deleteConversationViaService preserves https:// scheme and defaults bare address to http://', async () => {
  const calledUrls = [];
  const httpsRes = await deleteConversationViaService('c-https', {
    lsAddress: 'https://127.0.0.1:8443/',
    csrfToken: 'tok',
    fetchImpl: async (url) => {
      calledUrls.push(url);
      return { ok: true, status: 200 };
    },
  });
  assert.equal(httpsRes.ok, true);
  assert.equal(
    calledUrls[0],
    'https://127.0.0.1:8443/product.v1.ConversationService/DeleteConversation'
  );
  assert.ok(calledUrls[0].startsWith('https://127.0.0.1:8443/'));

  const httpRes = await deleteConversationViaService('c-http', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async (url) => {
      calledUrls.push(url);
      return { ok: true, status: 200 };
    },
  });
  assert.equal(httpRes.ok, true);
  assert.equal(
    calledUrls[1],
    'http://127.0.0.1:9999/product.v1.ConversationService/DeleteConversation'
  );
});

test('deleteConversationFiles skips internal symlinks inside antigravityDir without deleting targets', async () => {
  const sandbox = await createTestSandbox();
  try {
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    const targetPath = path.join(sandbox.rootDir, 'conversations', 'keep-me.db');
    await fs.writeFile(targetPath, 'important-db-data', 'utf8');
    const symlinkPath = path.join(sandbox.rootDir, 'conversations', 'c-symlink.db');
    await fs.symlink(targetPath, symlinkPath);

    const res = await deleteConversationFiles(sandbox.rootDir, ['c-symlink']);
    assert.equal(res.errors.length, 0);
    assert.equal(res.deletedPaths.length, 0);
    assert.equal(res.freedBytes, 0);
    assert.equal(await fs.readFile(targetPath, 'utf8'), 'important-db-data');
  } finally {
    await sandbox.cleanup();
  }
});

test('deleteConversationFiles preserves annotations/<id>.pbtxt if an earlier artifact fails to delete', async () => {
  const sandbox = await createTestSandbox();
  try {
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.mkdir(path.join(sandbox.rootDir, 'annotations'), { recursive: true });
    const dbPath = path.join(sandbox.rootDir, 'conversations', 'c-partial.db');
    const pbtxtPath = path.join(sandbox.rootDir, 'annotations', 'c-partial.pbtxt');
    await fs.writeFile(dbPath, Buffer.alloc(256));
    await fs.writeFile(pbtxtPath, 'archived:true', 'utf8');

    const res = await deleteConversationFiles(sandbox.rootDir, ['c-partial'], {
      rmImpl: async (targetPath, options) => {
        if (targetPath.endsWith('c-partial.db')) {
          throw new Error('EPERM: locked');
        }
        return fs.rm(targetPath, options);
      },
    });

    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0].message, /EPERM: locked/);
    assert.equal(await fs.readFile(pbtxtPath, 'utf8'), 'archived:true');
    await fs.access(dbPath);
  } finally {
    await sandbox.cleanup();
  }
});
