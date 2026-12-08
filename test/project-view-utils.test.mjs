import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SORT_MODES,
  matchesQuery,
  filterAndSortProjects,
  formatRelativeTime,
  countArchivedOlderThan,
} from '../src/ui/project-view-utils.mjs';

const sampleProjects = [
  {
    id: 'p-clean',
    name: 'Alpha Clean',
    lastUpdatedMs: 1000,
    lastPromptedMs: null,
    hasCleanup: false,
    environments: [{ id: 'e1', name: 'main', state: 'clean', worktrees: [] }],
    conversations: { totalCount: 0, activeCount: 0, archivedCount: 0, archivedBytes: 0, archivedConversations: [] },
  },
  {
    id: 'p-dirty',
    name: 'Beta Dirty',
    lastUpdatedMs: 3000,
    lastPromptedMs: 2500,
    hasCleanup: true,
    environments: [{ id: 'e2', name: 'feat', state: 'dirty', worktrees: [{ branch: 'feat/login', path: '/wt/feat', folderUri: 'file:///wt/feat' }] }],
    conversations: { totalCount: 2, activeCount: 2, archivedCount: 0, archivedBytes: 0, archivedConversations: [] },
  },
  {
    id: 'p-archived',
    name: 'Gamma Archived',
    lastUpdatedMs: 2000,
    lastPromptedMs: 4000,
    hasCleanup: true,
    environments: [],
    conversations: { totalCount: 5, activeCount: 1, archivedCount: 4, archivedBytes: 4096, archivedConversations: [] },
  },
];

test('SORT_MODES exposes expected sort options', () => {
  assert.deepEqual(SORT_MODES, ['last-updated', 'last-prompted', 'name']);
});

test('filterAndSortProjects sorts by last-updated (default), last-prompted (nulls last), and name', () => {
  assert.deepEqual(
    filterAndSortProjects(sampleProjects, { sortBy: 'last-updated' }).map((p) => p.id),
    ['p-dirty', 'p-archived', 'p-clean']
  );
  assert.deepEqual(
    filterAndSortProjects(sampleProjects).map((p) => p.id),
    ['p-dirty', 'p-archived', 'p-clean']
  );
  assert.deepEqual(
    filterAndSortProjects(sampleProjects, { sortBy: 'last-prompted' }).map((p) => p.id),
    ['p-archived', 'p-dirty', 'p-clean']
  );
  assert.deepEqual(
    filterAndSortProjects(sampleProjects, { sortBy: 'name' }).map((p) => p.id),
    ['p-clean', 'p-dirty', 'p-archived']
  );
});

test('filterAndSortProjects applies hideNoCleanup, hideNoConversations, and filterText filters', () => {
  assert.deepEqual(
    filterAndSortProjects(sampleProjects, { hideNoCleanup: true, sortBy: 'name' }).map((p) => p.id),
    ['p-dirty', 'p-archived']
  );
  assert.deepEqual(
    filterAndSortProjects(sampleProjects, { hideNoConversations: true, sortBy: 'name' }).map((p) => p.id),
    ['p-dirty', 'p-archived']
  );
  assert.deepEqual(
    filterAndSortProjects(sampleProjects, { filterText: 'feat/login', sortBy: 'name' }).map((p) => p.id),
    ['p-dirty']
  );
});

test('countArchivedOlderThan computes matching count, bytes, skippedRunning, and returns zeros on invalid input', () => {
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const convs = [
    { id: '1', archivedAtMs: now - 40 * 86_400_000, diskBytes: 1000, isRunning: false },
    { id: '2', archivedAtMs: now - 40 * 86_400_000, diskBytes: 500, isRunning: true },
    { id: '3', archivedAtMs: now - 5 * 86_400_000, diskBytes: 2000, isRunning: false },
    { id: '4', archivedAtMs: null, diskBytes: 800, isRunning: false },
  ];
  assert.deepEqual(countArchivedOlderThan(convs, 30, 'days', now), {
    count: 1,
    bytes: 1000,
    skippedRunning: 1,
  });
  assert.deepEqual(countArchivedOlderThan(convs, 1, 'months', now), {
    count: 1,
    bytes: 1000,
    skippedRunning: 1,
  });
  assert.deepEqual(countArchivedOlderThan(convs, 1, 'weeks', now), {
    count: 1,
    bytes: 1000,
    skippedRunning: 1,
  });
  assert.deepEqual(countArchivedOlderThan(convs, Number.NaN, 'days', now), {
    count: 0,
    bytes: 0,
    skippedRunning: 0,
  });
  assert.deepEqual(countArchivedOlderThan(convs, 0, 'days', now), {
    count: 0,
    bytes: 0,
    skippedRunning: 0,
  });
  assert.deepEqual(countArchivedOlderThan(convs, 30, 'invalid', now), {
    count: 0,
    bytes: 0,
    skippedRunning: 0,
  });
  assert.deepEqual(countArchivedOlderThan(null, 30, 'days', now), {
    count: 0,
    bytes: 0,
    skippedRunning: 0,
  });
});

test('formatRelativeTime formats null and relative intervals', () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  assert.equal(formatRelativeTime(null, now), 'Never');
  assert.equal(formatRelativeTime(now - 30_000, now), 'just now');
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5m ago');
  assert.equal(formatRelativeTime(now - 3 * 3_600_000, now), '3h ago');
  assert.equal(formatRelativeTime(now - 5 * 86_400_000, now), '5d ago');
});

test('formatRelativeTime handles 360-364 days without returning 0y ago', () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  assert.equal(formatRelativeTime(now - 360 * 86_400_000, now), '11mo ago');
  assert.equal(formatRelativeTime(now - 362 * 86_400_000, now), '11mo ago');
  assert.equal(formatRelativeTime(now - 364 * 86_400_000, now), '11mo ago');
  assert.equal(formatRelativeTime(now - 365 * 86_400_000, now), '1y ago');
});

test('matchesQuery is exported and performs case-insensitive matching', () => {
  assert.equal(matchesQuery('', 'anything'), true);
  assert.equal(matchesQuery('foo', 'Bar', 'my-FOO-repo'), true);
  assert.equal(matchesQuery('baz', 'Bar', null), false);
});
