import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  applyHostFonts,
} from '@modelcontextprotocol/ext-apps';
import {
  matchesQuery,
  filterAndSortProjects,
  formatRelativeTime,
  countArchivedOlderThan,
} from './project-view-utils.mjs';

const app = new App({ name: 'AGY Project Manager', version: '0.2.0' }, {});

const state = {
  loading: true,
  refreshing: false,
  busyKey: null,
  error: null,
  data: null,
  filterText: '',
  userEditedFilter: false,
  hideNoCleanup: false,
  hideNoConversations: false,
  sortBy: 'last-updated',
  collapsedProjects: new Set(),
  inlineConfirm: null,
  modal: null,
  branchErrors: [],
  cruftOpen: false,
  selectedBackups: new Set(),
  selectedEmptyDirs: new Set(),
  toast: null,
  lastFocusEl: null,
};

let toastTimer = null;
let toastSeq = 0;

const dom = {
  summaryPills: document.getElementById('summary-pills'),
  cruftJumpBtn: document.getElementById('cruft-jump-btn'),
  cruftBadgeCount: document.getElementById('cruft-badge-count'),
  refreshBtn: document.getElementById('refresh-btn'),
  filterInput: document.getElementById('filter-input'),
  filterClearBtn: document.getElementById('filter-clear-btn'),
  toggleHideNoCleanup: document.getElementById('toggle-hide-no-cleanup'),
  toggleHideNoConversations: document.getElementById('toggle-hide-no-conversations'),
  sortSelect: document.getElementById('sort-select'),
  bannersRegion: document.getElementById('banners-region'),
  toastRegion: document.getElementById('toast-region'),
  contentRegion: document.getElementById('content-region'),
  confirmModal: document.getElementById('confirm-modal'),
  modalPanel: document.getElementById('modal-panel'),
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null || val === false) continue;
    if (key === 'className') {
      node.className = val;
    } else if (key === 'textContent') {
      node.textContent = String(val);
    } else if (key === 'checked' || key === 'disabled') {
      node[key] = Boolean(val);
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else {
      node.setAttribute(key, String(val));
    }
  }
  const childList = Array.isArray(children) ? children : [children];
  for (const child of childList) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function applyHostThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

function showToast(text, tone = 'success') {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastSeq += 1;
  state.toast = { id: toastSeq, text, tone };
  renderToast();
  toastTimer = setTimeout(() => {
    state.toast = null;
    renderToast();
  }, 4500);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes ?? 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function unreferencedNeedsForce(wt) {
  return Boolean(
    !wt.parentRepoPath ||
      wt.state === 'dirty' ||
      wt.state === 'unpushed' ||
      wt.state === 'non-git' ||
      wt.state === 'error',
  );
}

function getBranchDeletePolicy(worktrees) {
  const gitPresent = (worktrees || []).filter(
    (wt) => wt.exists && wt.inContainment && wt.state !== 'non-git',
  );
  if (gitPresent.length === 0) {
    return { showCheckbox: false, disabled: true, label: '', tooltip: '' };
  }

  const withRepo = gitPresent.filter((wt) => Boolean(wt.parentRepoPath));
  const deletable = withRepo.filter(
    (wt) => Boolean(wt.branch) && !wt.isDetached && !wt.isProtectedBranch,
  );

  if (deletable.length > 0) {
    const branches = Array.from(new Set(deletable.map((wt) => wt.branch)));
    const label =
      branches.length === 1
        ? `Delete local branch '${branches[0]}'`
        : `Delete local branches (${branches.join(', ')})`;
    const hasProtected = withRepo.some((wt) => wt.isProtectedBranch || wt.isDetached || !wt.branch);
    const tooltip = hasProtected
      ? 'Protected branches (main, master, defaultBranch) and detached HEADs will be kept.'
      : '';
    return { showCheckbox: true, disabled: false, label, tooltip };
  }

  const missingRepoOnly = withRepo.length === 0;
  if (missingRepoOnly) {
    return {
      showCheckbox: true,
      disabled: true,
      label: 'Delete local branch (parent repo missing)',
      tooltip: 'Parent git repository is missing on disk; local branch cannot be deleted.',
    };
  }

  const protectedNames = Array.from(
    new Set(withRepo.filter((wt) => wt.isProtectedBranch && wt.branch).map((wt) => wt.branch)),
  );
  const detachedOnly = withRepo.every((wt) => wt.isDetached || !wt.branch);

  if (protectedNames.length > 0) {
    return {
      showCheckbox: true,
      disabled: true,
      label: `Delete local branch '${protectedNames.join(', ')}' (protected)`,
      tooltip: 'Protected branches (main, master, defaultBranch) cannot be deleted.',
    };
  }

  if (detachedOnly) {
    return {
      showCheckbox: true,
      disabled: true,
      label: 'Delete local branch (detached HEAD)',
      tooltip: 'Detached HEAD has no local branch to delete.',
    };
  }

  return {
    showCheckbox: true,
    disabled: true,
    label: 'Delete local branch (unavailable)',
    tooltip: 'Protected branch or detached HEAD cannot be deleted.',
  };
}

function addBranchErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return;
  for (const err of errors) {
    const id = `${err.repoPath || ''}::${err.branch || ''}`;
    const existing = state.branchErrors.find((item) => item.id === id);
    const nextItem = {
      id,
      code: err.code || 'GIT_ERROR',
      branch: err.branch || '',
      repoPath: err.repoPath || '',
      defaultBranch: err.defaultBranch ?? null,
      message: err.message || 'Failed to delete local branch',
      busy: false,
    };
    if (existing) {
      Object.assign(existing, nextItem);
    } else {
      state.branchErrors.push(nextItem);
    }
  }
}

function syncCruftSelections(cruft) {
  const validBackups = new Set((cruft?.backupFiles || []).map((b) => b.path));
  const validDirs = new Set((cruft?.emptyDirs || []).map((d) => d.path));
  state.selectedBackups = new Set(
    Array.from(state.selectedBackups).filter((p) => validBackups.has(p)),
  );
  state.selectedEmptyDirs = new Set(
    Array.from(state.selectedEmptyDirs).filter((p) => validDirs.has(p)),
  );
}

async function fetchState({ silent = false, preserveError = false } = {}) {
  if (!state.data && !silent) {
    state.loading = true;
  } else {
    state.refreshing = true;
  }
  if (!preserveError) state.error = null;
  renderHeaderControls();
  if (!state.data) renderContent();

  try {
    const res = await app.callServerTool({ name: 'app_get_state', arguments: {} });
    if (res?.isError) {
      throw new Error(res?.content?.[0]?.text || 'Failed to load project state');
    }
    if (!res?.structuredContent || typeof res.structuredContent !== 'object') {
      throw new Error('Invalid empty state response from server');
    }
    state.data = res.structuredContent;
    syncCruftSelections(state.data?.cruft);
  } catch (err) {
    if (!preserveError || !state.error) {
      state.error = err?.message || 'Failed to fetch AGY project state';
    }
  } finally {
    state.loading = false;
    state.refreshing = false;
    render();
  }
}

function closeActiveOverlay() {
  if (state.busyKey) return;
  if (state.modal) {
    state.modal = null;
    renderModal();
    if (state.lastFocusEl && typeof state.lastFocusEl.focus === 'function') {
      state.lastFocusEl.focus();
    }
    state.lastFocusEl = null;
    return;
  }
  if (state.inlineConfirm) {
    state.inlineConfirm = null;
    renderContent();
  }
}

function openModal(modalData, triggerEl = null) {
  state.lastFocusEl =
    triggerEl instanceof HTMLElement
      ? triggerEl
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  state.inlineConfirm = null;
  state.modal = modalData;
  renderModal();
  const cancelBtn = document.getElementById('modal-cancel-btn');
  if (cancelBtn) cancelBtn.focus();
}

async function handlePruneMissingEnv(project, env) {
  const key = `prune-env:${project.id}:${env.id}`;
  state.busyKey = key;
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_prune_orphans',
      arguments: {
        mode: 'missing-env',
        projectId: project.id,
        envId: env.id,
        expectedMtimeMs: project.mtimeMs,
      },
    });
    const sc = res?.structuredContent || {};
    if (sc.error === 'MTIME_CONFLICT') {
      state.error = 'Project JSON was modified externally. Refreshed latest state — please retry.';
      await fetchState({ silent: true, preserveError: true });
      return;
    }
    if (res?.isError || !sc.ok) {
      state.error = sc.error || res?.content?.[0]?.text || 'Failed to prune missing environment';
      return;
    }
    addBranchErrors(sc.branchDeleteErrors);
    showToast(`Pruned missing environment '${env.name}'.`);
    await fetchState({ silent: true });
  } catch (err) {
    state.error = err?.message || 'Failed to prune missing environment';
  } finally {
    state.busyKey = null;
    render();
  }
}

async function submitDeleteEnvironment({ projectId, envId, envName, expectedMtimeMs, force, deleteBranch }) {
  const key = `del-env:${projectId}:${envId}`;
  state.busyKey = key;
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_delete_environment',
      arguments: {
        projectId,
        envId,
        expectedMtimeMs,
        force: Boolean(force),
        deleteBranch: Boolean(deleteBranch),
      },
    });
    const sc = res?.structuredContent || {};

    if (sc.error === 'MTIME_CONFLICT') {
      state.modal = null;
      state.inlineConfirm = null;
      state.error = 'Project JSON was modified externally. Refreshed latest state — please retry.';
      await fetchState({ silent: true, preserveError: true });
      return;
    }

    if (sc.requiresForce) {
      const project = state.data?.projects?.find((p) => p.id === projectId);
      const env = project?.environments?.find((e) => e.id === envId);
      state.busyKey = null;
      openModal({
        kind: 'env',
        projectId,
        envId,
        projectName: project?.name || '',
        envName: envName || env?.name || envId,
        expectedMtimeMs,
        worktrees: sc.worktrees || env?.worktrees || [],
        deleteBranch: Boolean(deleteBranch),
      });
      return;
    }

    addBranchErrors(sc.branchDeleteErrors);

    if (res?.isError || (!sc.ok && !sc.jsonUpdated)) {
      state.modal = null;
      state.error = sc.error || res?.content?.[0]?.text || `Failed to delete environment '${envName}'.`;
      return;
    }

    state.modal = null;
    state.inlineConfirm = null;
    if (!sc.ok && sc.error) {
      state.error = `Partial failure: ${sc.error}`;
    } else if (sc.branchDeleteErrors?.length) {
      showToast(`Removed environment '${envName}'; branch deletion needs attention.`, 'warning');
    } else {
      showToast(`Deleted environment '${envName}'.`);
    }
    await fetchState({ silent: true, preserveError: Boolean(!sc.ok && sc.error) });
  } catch (err) {
    state.modal = null;
    state.error = err?.message || `Failed to delete environment '${envName}'.`;
  } finally {
    state.busyKey = null;
    render();
    if (state.modal) {
      const cancelBtn = document.getElementById('modal-cancel-btn');
      if (cancelBtn) cancelBtn.focus();
    }
  }
}

async function submitDeleteUnreferencedWorktree({ worktree, force, deleteBranch }) {
  const key = `del-orphan:${worktree.path}`;
  state.busyKey = key;
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_prune_orphans',
      arguments: {
        mode: 'unreferenced-worktree',
        worktreePath: worktree.path,
        force: Boolean(force),
        deleteBranch: Boolean(deleteBranch),
      },
    });
    const sc = res?.structuredContent || {};

    if (sc.requiresForce) {
      state.busyKey = null;
      openModal({
        kind: 'unreferenced',
        worktree: { ...worktree, ...(sc.status || {}) },
        deleteBranch: Boolean(deleteBranch),
      });
      return;
    }

    addBranchErrors(sc.branchDeleteErrors);

    if (res?.isError || !sc.ok) {
      state.modal = null;
      state.error = sc.error || res?.content?.[0]?.text || 'Failed to remove unreferenced worktree';
      return;
    }

    state.modal = null;
    state.inlineConfirm = null;
    const label = `${worktree.repoDirName}/${worktree.envDirName}`;
    if (sc.branchDeleteErrors?.length) {
      showToast(`Removed worktree '${label}'; branch deletion needs attention.`, 'warning');
    } else {
      showToast(`Removed unreferenced worktree '${label}'.`);
    }
    await fetchState({ silent: true });
  } catch (err) {
    state.modal = null;
    state.error = err?.message || 'Failed to remove unreferenced worktree';
  } finally {
    state.busyKey = null;
    render();
    if (state.modal) {
      const cancelBtn = document.getElementById('modal-cancel-btn');
      if (cancelBtn) cancelBtn.focus();
    }
  }
}

async function handleForceDeleteBranch(item) {
  item.busy = true;
  state.error = null;
  renderBanners();

  try {
    const res = await app.callServerTool({
      name: 'app_delete_environment',
      arguments: {
        forceBranchOnly: true,
        repoPath: item.repoPath,
        branch: item.branch,
        defaultBranch: item.defaultBranch ?? null,
      },
    });
    const sc = res?.structuredContent || {};
    if (res?.isError || !sc.deleted) {
      item.busy = false;
      item.message = sc.message || res?.content?.[0]?.text || 'Failed to force delete branch';
      renderBanners();
      return;
    }

    state.branchErrors = state.branchErrors.filter((entry) => entry.id !== item.id);
    showToast(`Force deleted branch '${item.branch}'.`);
    renderBanners();
  } catch (err) {
    item.busy = false;
    item.message = err?.message || 'Failed to force delete branch';
    renderBanners();
  }
}

async function handleCleanupCruft(backupPaths, emptyDirPaths) {
  if (backupPaths.length === 0 && emptyDirPaths.length === 0) return;
  state.busyKey = 'cleanup-cruft';
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_cleanup_cruft',
      arguments: {
        backupPaths,
        emptyDirPaths,
      },
    });
    const sc = res?.structuredContent || {};
    if (res?.isError) {
      state.error = sc.error || res?.content?.[0]?.text || 'Failed to clean cruft items';
      return;
    }

    const deletedCount = Array.isArray(sc.deleted) ? sc.deleted.length : 0;
    const errors = Array.isArray(sc.errors) ? sc.errors : [];
    if (errors.length > 0) {
      state.error = `Cleaned ${deletedCount} item(s), with ${errors.length} error(s): ${errors
        .map((e) => e.message)
        .join('; ')}`;
    } else {
      showToast(`Cleaned ${deletedCount} cruft item(s).`);
    }
    await fetchState({ silent: true, preserveError: errors.length > 0 });
  } catch (err) {
    state.error = err?.message || 'Failed to clean cruft items';
  } finally {
    state.busyKey = null;
    render();
  }
}

const PURGE_PRESETS = [
  { label: '7 days', amount: 7, unit: 'days' },
  { label: '30 days', amount: 30, unit: 'days' },
  { label: '90 days', amount: 90, unit: 'days' },
  { label: '6 months', amount: 6, unit: 'months' },
];

function parsePurgeAmount(rawValue) {
  if (typeof rawValue === 'number') {
    return Number.isInteger(rawValue) && rawValue >= 1 && rawValue <= 3650 ? rawValue : null;
  }
  const trimmed = String(rawValue ?? '').trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isInteger(num) && num >= 1 && num <= 3650 ? num : null;
}

function purgeUnitLabel(amount, unit) {
  return amount === 1 ? unit.slice(0, -1) : unit;
}

async function submitPurgeArchived(project, amount, unit) {
  if (!project?.id) return;
  const parsedAmount = parsePurgeAmount(amount);
  if (parsedAmount === null || !['days', 'weeks', 'months'].includes(unit)) {
    return;
  }

  const key = `purge:${project.id}`;
  state.busyKey = key;
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_purge_archived_conversations',
      arguments: {
        projectId: project.id,
        amount: parsedAmount,
        unit,
        dryRun: false,
      },
    });
    const sc = res?.structuredContent || {};
    const errorMsgs = Array.isArray(sc.errors)
      ? sc.errors.map((e) => e?.message).filter(Boolean)
      : [];

    state.modal = null;
    state.lastFocusEl = null;
    renderModal();

    if (res?.isError || !sc.ok || errorMsgs.length > 0) {
      const deletedCount = sc.deletedCount ?? 0;
      const freedBytes = sc.freedBytes ?? 0;
      state.error =
        errorMsgs.length > 0
          ? deletedCount > 0
            ? `Purged ${deletedCount} archived conversation(s) (${formatBytes(freedBytes)} freed), with ${errorMsgs.length} error(s): ${errorMsgs.join('; ')}`
            : `Failed to purge archived conversations: ${errorMsgs.join('; ')}`
          : sc.error || res?.content?.[0]?.text || 'Failed to purge archived conversations';
      await fetchState({ silent: true, preserveError: true });
      return;
    }

    const deletedCount = sc.deletedCount ?? 0;
    const freedBytes = sc.freedBytes ?? 0;
    await fetchState({ silent: true });
    showToast(
      `Purged ${deletedCount} archived conversation(s) (${formatBytes(freedBytes)} freed).`,
      'success',
    );
  } catch (err) {
    state.modal = null;
    state.lastFocusEl = null;
    renderModal();
    state.error = err?.message || 'Failed to purge archived conversations';
    await fetchState({ silent: true, preserveError: true });
  } finally {
    state.busyKey = null;
    render();
  }
}

function worktreeMetricsSummary(wt) {
  const parts = [];
  if (wt.modifiedCount > 0) parts.push(`${wt.modifiedCount} modified`);
  if (wt.untrackedCount > 0) parts.push(`${wt.untrackedCount} untracked`);
  if (wt.aheadCount > 0) parts.push(`${wt.aheadCount} unpushed`);
  if (wt.behindCount > 0) parts.push(`${wt.behindCount} behind`);
  if (wt.exists && wt.inContainment && !wt.parentRepoPath && wt.state !== 'non-git') {
    parts.push('parent repo missing');
  }
  return parts;
}

function renderBadge(stateName, text = stateName) {
  return el('span', { className: `badge badge-${stateName}`, textContent: text });
}

function renderWorktreeDetails(wt) {
  const metrics = worktreeMetricsSummary(wt);
  const branchText = wt.isDetached
    ? 'detached HEAD'
    : wt.branch
      ? wt.branch
      : wt.state === 'non-git'
        ? 'non-git folder'
        : null;

  return el('div', { className: 'worktree-item' }, [
    el('div', { className: 'worktree-top' }, [
      renderBadge(wt.state),
      branchText ? el('span', { className: 'mono', textContent: branchText }) : null,
      wt.isDetached ? renderBadge('info', 'detached') : null,
      wt.isProtectedBranch ? renderBadge('info', 'protected') : null,
      !wt.inContainment && wt.exists
        ? renderBadge('info', 'Unlinks from JSON only; folder on disk is kept')
        : null,
      ...metrics.map((m) => el('span', { className: 'hint-text stat-num', textContent: m })),
      wt.error ? el('span', { className: 'hint-text', textContent: wt.error }) : null,
    ]),
    el('span', {
      className: 'path-text mono',
      title: wt.path || wt.folderUri,
      textContent: wt.path || wt.folderUri,
    }),
  ]);
}

function renderBranchToggle(policy, checked, onChange, disabled) {
  if (!policy.showCheckbox) return null;
  const isDisabled = disabled || policy.disabled;
  return el(
    'label',
    {
      className: `checkbox-label${isDisabled ? ' is-disabled' : ''}`,
      title: policy.tooltip || undefined,
    },
    [
      el('input', {
        type: 'checkbox',
        checked: !isDisabled && checked,
        disabled: isDisabled,
        title: policy.tooltip || undefined,
        onChange: (e) => onChange(e.target.checked),
      }),
      el('span', { textContent: policy.label }),
    ],
  );
}

function renderInlineConfirm({ worktrees, deleteBranch, onToggleBranch, onConfirm, onCancel, busy }) {
  const policy = getBranchDeletePolicy(worktrees);
  return el('div', { className: 'inline-confirm' }, [
    renderBranchToggle(policy, deleteBranch, onToggleBranch, busy),
    el('div', { className: 'inline-confirm-actions' }, [
      el('span', {
        className: 'hint-text',
        textContent: worktrees.some((w) => w.exists && !w.inContainment)
          ? 'Out-of-containment folders will only be unlinked from JSON.'
          : 'Press Confirm Delete to remove worktree and update project JSON.',
      }),
      el('div', { className: 'env-actions' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-xs',
          disabled: busy,
          textContent: 'Cancel',
          onClick: onCancel,
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-danger btn-xs',
          disabled: busy,
          textContent: busy ? 'Deleting...' : 'Confirm Delete',
          onClick: onConfirm,
        }),
      ]),
    ]),
  ]);
}

function renderEnvironmentRow(project, env) {
  const isConfirming =
    state.inlineConfirm?.kind === 'env' &&
    state.inlineConfirm.projectId === project.id &&
    state.inlineConfirm.envId === env.id;
  const busy =
    state.busyKey === `del-env:${project.id}:${env.id}` ||
    state.busyKey === `prune-env:${project.id}:${env.id}`;
  const anyBusy = Boolean(state.busyKey);

  const branches = Array.from(
    new Set(
      env.worktrees
        .map((w) => (w.isDetached ? 'detached' : w.branch))
        .filter(Boolean),
    ),
  );
  const allUnlinkedOnly =
    env.worktrees.length > 0 && env.worktrees.every((w) => w.exists && !w.inContainment);

  let actionBtn;
  if (env.state === 'missing') {
    actionBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-xs',
      disabled: anyBusy,
      textContent: busy ? 'Pruning...' : 'Prune',
      title: 'Remove stale missing-path environment reference from project JSON',
      onClick: () => handlePruneMissingEnv(project, env),
    });
  } else {
    actionBtn = el('button', {
      type: 'button',
      className: env.requiresForce ? 'btn btn-danger btn-xs' : 'btn btn-secondary btn-xs',
      disabled: anyBusy,
      textContent: busy ? 'Working...' : 'Delete',
      onClick: () => {
        if (env.requiresForce) {
          openModal({
            kind: 'env',
            projectId: project.id,
            envId: env.id,
            projectName: project.name,
            envName: env.name,
            expectedMtimeMs: project.mtimeMs,
            worktrees: env.worktrees,
            deleteBranch: false,
          });
        } else {
          state.inlineConfirm = {
            kind: 'env',
            projectId: project.id,
            envId: env.id,
            deleteBranch: false,
          };
          renderContent();
        }
      },
    });
  }

  return el('div', { className: 'env-row' }, [
    el('div', { className: 'env-main' }, [
      el('div', { className: 'env-info' }, [
        el('div', { className: 'env-title-line' }, [
          el('span', { className: 'env-name', textContent: env.name }),
          renderBadge(env.state),
          env.worktrees.length > 1
            ? el('span', {
                className: 'badge badge-info',
                textContent: `${env.worktrees.length} worktrees`,
              })
            : null,
          allUnlinkedOnly
            ? renderBadge('info', 'Unlinks from JSON only; folder on disk is kept')
            : null,
        ]),
        el('div', { className: 'env-meta-line' }, [
          branches.length > 0
            ? el('span', { className: 'mono', textContent: branches.join(', ') })
            : null,
        ]),
      ]),
      el('div', { className: 'env-actions' }, [actionBtn]),
    ]),
    el(
      'div',
      { className: 'worktree-sublist' },
      env.worktrees.map((wt) => renderWorktreeDetails(wt)),
    ),
    isConfirming
      ? renderInlineConfirm({
          worktrees: env.worktrees,
          deleteBranch: state.inlineConfirm.deleteBranch,
          busy,
          onToggleBranch: (checked) => {
            if (state.inlineConfirm) state.inlineConfirm.deleteBranch = checked;
          },
          onCancel: () => {
            state.inlineConfirm = null;
            renderContent();
          },
          onConfirm: () =>
            submitDeleteEnvironment({
              projectId: project.id,
              envId: env.id,
              envName: env.name,
              expectedMtimeMs: project.mtimeMs,
              force: false,
              deleteBranch: state.inlineConfirm?.deleteBranch ?? false,
            }),
        })
      : null,
  ]);
}

function renderProjectMetaBar(project) {
  const convs = project.conversations || {
    totalCount: 0,
    activeCount: 0,
    archivedCount: 0,
    archivedBytes: 0,
    archivedConversations: [],
  };
  const convLabel = convs.totalCount === 1 ? '1 conv' : `${convs.totalCount} convs`;
  const archivedLabel =
    convs.archivedCount > 0
      ? `${convs.archivedCount} archived (${formatBytes(convs.archivedBytes)})`
      : null;

  const isPromptedSort = state.sortBy === 'last-prompted';
  const relTs = formatRelativeTime(isPromptedSort ? project.lastPromptedMs : project.lastUpdatedMs);
  const tsPrefix = isPromptedSort ? 'Prompted' : 'Updated';
  const tsText = relTs === 'Never' ? `${tsPrefix}: Never` : `${tsPrefix} ${relTs}`;

  return el('div', { className: 'project-meta-bar' }, [
    el('div', { className: 'project-meta-stats' }, [
      el('span', { className: 'project-meta-item', textContent: convLabel }),
      archivedLabel ? el('span', { className: 'project-meta-item', textContent: archivedLabel }) : null,
      el('span', { className: 'project-meta-item', textContent: tsText }),
    ]),
    convs.archivedCount > 0
      ? el('div', { className: 'project-meta-actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            disabled: Boolean(state.busyKey),
            textContent: 'Purge archived…',
            onClick: (e) => {
              e.stopPropagation();
              openModal(
                { kind: 'purge-archived', project, amount: 30, unit: 'days' },
                e.currentTarget,
              );
            },
          }),
        ])
      : null,
  ]);
}

function renderProjectCard(project) {
  const isCollapsed = state.collapsedProjects.has(project.id);
  const dirtyCount = project.environments.filter((e) => e.state === 'dirty').length;
  const unpushedCount = project.environments.filter((e) => e.state === 'unpushed').length;
  const missingCount = project.environments.filter(
    (e) => e.state === 'missing' || e.state === 'partial-missing',
  ).length;

  return el('article', { className: 'project-card' }, [
    el(
      'button',
      {
        type: 'button',
        className: 'project-header',
        'aria-expanded': String(!isCollapsed),
        onClick: () => {
          if (state.collapsedProjects.has(project.id)) {
            state.collapsedProjects.delete(project.id);
          } else {
            state.collapsedProjects.add(project.id);
          }
          renderContent();
        },
      },
      [
        el('div', { className: 'project-header-left' }, [
          el('span', {
            className: `chevron${isCollapsed ? '' : ' chevron-open'}`,
            'aria-hidden': 'true',
            textContent: '▶',
          }),
          el('span', { className: 'project-name', textContent: project.name }),
          el('span', {
            className: 'count-pill',
            textContent: String(project.environments.length),
          }),
        ]),
        el('div', { className: 'project-badges' }, [
          dirtyCount > 0 ? renderBadge('dirty', `${dirtyCount} dirty`) : null,
          unpushedCount > 0 ? renderBadge('unpushed', `${unpushedCount} unpushed`) : null,
          missingCount > 0 ? renderBadge('missing', `${missingCount} missing`) : null,
        ]),
      ],
    ),
    renderProjectMetaBar(project),
    !isCollapsed
      ? project.environments.length > 0
        ? el(
            'div',
            { className: 'env-list' },
            project.environments.map((env) => renderEnvironmentRow(project, env)),
          )
        : el('div', { className: 'env-row' }, [
            el('span', { className: 'hint-text', textContent: 'No active environments.' }),
          ])
      : null,
  ]);
}

function renderUnreferencedWorktreeRow(wt) {
  const isConfirming =
    state.inlineConfirm?.kind === 'unreferenced' &&
    state.inlineConfirm.worktreePath === wt.path;
  const needsForce = unreferencedNeedsForce(wt);
  const busy = state.busyKey === `del-orphan:${wt.path}`;
  const anyBusy = Boolean(state.busyKey);
  const metrics = worktreeMetricsSummary(wt);

  return el('div', { className: 'cruft-row' }, [
    el('div', { className: 'env-main' }, [
      el('div', { className: 'env-info' }, [
        el('div', { className: 'env-title-line' }, [
          el('span', {
            className: 'env-name',
            textContent: `${wt.repoDirName}/${wt.envDirName}`,
          }),
          renderBadge(wt.state),
          wt.branch ? el('span', { className: 'mono', textContent: wt.branch }) : null,
          wt.isDetached ? el('span', { className: 'mono', textContent: 'detached HEAD' }) : null,
          wt.isDetached ? renderBadge('info', 'detached') : null,
          wt.isProtectedBranch ? renderBadge('info', 'protected') : null,
          ...metrics.map((m) => el('span', { className: 'hint-text stat-num', textContent: m })),
        ]),
        wt.error ? el('div', { className: 'hint-text', textContent: wt.error }) : null,
        el('span', { className: 'path-text mono', title: wt.path, textContent: wt.path }),
      ]),
      el('div', { className: 'env-actions' }, [
        el('button', {
          type: 'button',
          className: needsForce ? 'btn btn-danger btn-xs' : 'btn btn-secondary btn-xs',
          disabled: anyBusy,
          textContent: busy ? 'Working...' : 'Delete',
          onClick: () => {
            if (needsForce) {
              openModal({
                kind: 'unreferenced',
                worktree: wt,
                deleteBranch: false,
              });
            } else {
              state.inlineConfirm = {
                kind: 'unreferenced',
                worktreePath: wt.path,
                deleteBranch: false,
              };
              renderContent();
            }
          },
        }),
      ]),
    ]),
    isConfirming
      ? renderInlineConfirm({
          worktrees: [wt],
          deleteBranch: state.inlineConfirm.deleteBranch,
          busy,
          onToggleBranch: (checked) => {
            if (state.inlineConfirm) state.inlineConfirm.deleteBranch = checked;
          },
          onCancel: () => {
            state.inlineConfirm = null;
            renderContent();
          },
          onConfirm: () =>
            submitDeleteUnreferencedWorktree({
              worktree: wt,
              force: false,
              deleteBranch: state.inlineConfirm?.deleteBranch ?? false,
            }),
        })
      : null,
  ]);
}

function renderCruftSection(cruft, needle) {
  const unref = (cruft?.unreferencedWorktrees || []).filter((w) =>
    matchesQuery(needle, w.repoDirName, w.envDirName, w.branch, w.path),
  );
  const backups = (cruft?.backupFiles || []).filter((b) =>
    matchesQuery(needle, b.name, b.path),
  );
  const emptyDirs = (cruft?.emptyDirs || []).filter((d) =>
    matchesQuery(needle, d.name, d.path),
  );

  const totalCount =
    (cruft?.unreferencedWorktrees?.length || 0) +
    (cruft?.backupFiles?.length || 0) +
    (cruft?.emptyDirs?.length || 0);

  const selectedCount = state.selectedBackups.size + state.selectedEmptyDirs.size;
  const selectableCount = (cruft?.backupFiles?.length || 0) + (cruft?.emptyDirs?.length || 0);
  const busy = state.busyKey === 'cleanup-cruft';
  const anyBusy = Boolean(state.busyKey);

  return el('section', { id: 'cruft-section', className: 'cruft-section' }, [
    el(
      'button',
      {
        type: 'button',
        className: 'cruft-header',
        'aria-expanded': String(state.cruftOpen),
        onClick: () => {
          state.cruftOpen = !state.cruftOpen;
          renderContent();
        },
      },
      [
        el('div', { className: 'cruft-header-left' }, [
          el('span', {
            className: `chevron${state.cruftOpen ? ' chevron-open' : ''}`,
            'aria-hidden': 'true',
            textContent: '▶',
          }),
          el('span', { className: 'project-name', textContent: 'Orphans & Disk Cruft' }),
          el('span', { className: 'count-pill', textContent: String(totalCount) }),
        ]),
        el('div', { className: 'project-badges' }, [
          cruft?.unreferencedWorktrees?.length
            ? el('span', {
                className: 'badge badge-info',
                textContent: `${cruft.unreferencedWorktrees.length} unreferenced`,
              })
            : null,
          cruft?.backupFiles?.length
            ? el('span', {
                className: 'badge badge-info',
                textContent: `${cruft.backupFiles.length} backups`,
              })
            : null,
          cruft?.emptyDirs?.length
            ? el('span', {
                className: 'badge badge-info',
                textContent: `${cruft.emptyDirs.length} empty dirs`,
              })
            : null,
        ]),
      ],
    ),
    state.cruftOpen
      ? el('div', { className: 'cruft-body' }, [
          totalCount === 0
            ? el('div', {
                className: 'hint-text',
                textContent: 'No orphaned worktrees, backup files, or empty directories found.',
              })
            : null,

          unref.length > 0
            ? el('div', { className: 'cruft-group' }, [
                el('div', { className: 'cruft-group-header' }, [
                  el('h2', {
                    className: 'cruft-group-title',
                    textContent: `Unreferenced Disk Worktrees (${unref.length})`,
                  }),
                ]),
                el(
                  'div',
                  { className: 'cruft-list' },
                  unref.map((wt) => renderUnreferencedWorktreeRow(wt)),
                ),
              ])
            : null,

          selectableCount > 0
            ? el('div', { className: 'cruft-toolbar' }, [
                el('div', { className: 'env-actions' }, [
                  el('button', {
                    type: 'button',
                    className: 'btn btn-ghost btn-xs',
                    disabled: anyBusy,
                    textContent: 'Select All',
                    onClick: () => {
                      for (const b of backups) state.selectedBackups.add(b.path);
                      for (const d of emptyDirs) state.selectedEmptyDirs.add(d.path);
                      renderContent();
                    },
                  }),
                  el('button', {
                    type: 'button',
                    className: 'btn btn-ghost btn-xs',
                    disabled: anyBusy || selectedCount === 0,
                    textContent: 'Clear Selection',
                    onClick: () => {
                      state.selectedBackups.clear();
                      state.selectedEmptyDirs.clear();
                      renderContent();
                    },
                  }),
                ]),
                el('div', { className: 'env-actions' }, [
                  el('button', {
                    type: 'button',
                    className: 'btn btn-secondary btn-xs',
                    disabled: anyBusy || selectedCount === 0,
                    textContent: busy ? 'Cleaning...' : `Clean Selected (${selectedCount})`,
                    onClick: () =>
                      handleCleanupCruft(
                        Array.from(state.selectedBackups),
                        Array.from(state.selectedEmptyDirs),
                      ),
                  }),
                  el('button', {
                    type: 'button',
                    className: 'btn btn-danger btn-xs',
                    disabled: anyBusy,
                    textContent: busy ? 'Cleaning...' : `Clean All (${selectableCount})`,
                    onClick: () =>
                      handleCleanupCruft(
                        (cruft?.backupFiles || []).map((b) => b.path),
                        (cruft?.emptyDirs || []).map((d) => d.path),
                      ),
                  }),
                ]),
              ])
            : null,

          backups.length > 0
            ? el('div', { className: 'cruft-group' }, [
                el('div', { className: 'cruft-group-header' }, [
                  el('h2', {
                    className: 'cruft-group-title',
                    textContent: `Project JSON Backups (${backups.length})`,
                  }),
                ]),
                el(
                  'div',
                  { className: 'cruft-list' },
                  backups.map((b) =>
                    el('div', { className: 'cruft-row' }, [
                      el('div', { className: 'cruft-check-row' }, [
                        el('label', { className: 'checkbox-label' }, [
                          el('input', {
                            type: 'checkbox',
                            checked: state.selectedBackups.has(b.path),
                            disabled: anyBusy,
                            onChange: (e) => {
                              if (e.target.checked) state.selectedBackups.add(b.path);
                              else state.selectedBackups.delete(b.path);
                              renderContent();
                            },
                          }),
                          el('span', { className: 'mono', textContent: b.name }),
                        ]),
                        el('span', {
                          className: 'hint-text stat-num',
                          textContent: formatBytes(b.sizeBytes),
                        }),
                      ]),
                    ]),
                  ),
                ),
              ])
            : null,

          emptyDirs.length > 0
            ? el('div', { className: 'cruft-group' }, [
                el('div', { className: 'cruft-group-header' }, [
                  el('h2', {
                    className: 'cruft-group-title',
                    textContent: `Empty Worktree Directories (${emptyDirs.length})`,
                  }),
                ]),
                el(
                  'div',
                  { className: 'cruft-list' },
                  emptyDirs.map((d) =>
                    el('div', { className: 'cruft-row' }, [
                      el('div', { className: 'cruft-check-row' }, [
                        el('label', { className: 'checkbox-label' }, [
                          el('input', {
                            type: 'checkbox',
                            checked: state.selectedEmptyDirs.has(d.path),
                            disabled: anyBusy,
                            onChange: (e) => {
                              if (e.target.checked) state.selectedEmptyDirs.add(d.path);
                              else state.selectedEmptyDirs.delete(d.path);
                              renderContent();
                            },
                          }),
                          el('span', { className: 'mono', textContent: d.name }),
                        ]),
                      ]),
                    ]),
                  ),
                ),
              ])
            : null,
        ])
      : null,
  ]);
}

function renderHeaderControls() {
  const summary = state.data?.summary;
  dom.cruftBadgeCount.textContent = String(summary?.cruftCount ?? 0);
  dom.refreshBtn.disabled = state.loading || state.refreshing || Boolean(state.busyKey);
  dom.refreshBtn.textContent = state.refreshing ? 'Refreshing...' : 'Refresh';

  if (dom.filterInput.value !== state.filterText) {
    dom.filterInput.value = state.filterText;
  }
  dom.filterClearBtn.classList.toggle('hidden', state.filterText.length === 0);
  if (dom.toggleHideNoCleanup) {
    dom.toggleHideNoCleanup.setAttribute('aria-pressed', String(state.hideNoCleanup));
  }
  if (dom.toggleHideNoConversations) {
    dom.toggleHideNoConversations.setAttribute('aria-pressed', String(state.hideNoConversations));
  }
  if (dom.sortSelect && dom.sortSelect.value !== state.sortBy) {
    dom.sortSelect.value = state.sortBy;
  }

  const pills = [];
  if (summary) {
    pills.push(el('span', { className: 'badge badge-info', textContent: `${summary.projectCount} projects` }));
    pills.push(el('span', { className: 'badge badge-info', textContent: `${summary.environmentCount} envs` }));
    if (summary.dirtyCount > 0) {
      pills.push(el('span', { className: 'badge badge-dirty', textContent: `${summary.dirtyCount} dirty` }));
    }
    if (summary.unpushedCount > 0) {
      pills.push(el('span', { className: 'badge badge-unpushed', textContent: `${summary.unpushedCount} unpushed` }));
    }
    if (summary.missingCount > 0) {
      pills.push(el('span', { className: 'badge badge-missing', textContent: `${summary.missingCount} missing` }));
    }
  }
  dom.summaryPills.replaceChildren(...pills);
}

function renderBanners() {
  const banners = [];

  if (state.error) {
    banners.push(
      el('div', { className: 'banner banner-danger', role: 'alert' }, [
        el('div', { className: 'banner-head' }, [
          el('span', { className: 'banner-title', textContent: 'Operation Error' }),
          el('div', { className: 'banner-actions' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-xs',
              disabled: state.loading || state.refreshing || Boolean(state.busyKey),
              textContent: 'Retry Refresh',
              onClick: () => fetchState({ silent: true }),
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-ghost btn-xs',
              textContent: 'Dismiss',
              onClick: () => {
                state.error = null;
                renderBanners();
              },
            }),
          ]),
        ]),
        el('div', { className: 'banner-body', textContent: state.error }),
      ]),
    );
  }

  if (state.branchErrors.length > 0) {
    banners.push(
      el('div', { className: 'banner banner-warning', role: 'status' }, [
        el('div', { className: 'banner-head' }, [
          el('span', {
            className: 'banner-title',
            textContent: `Worktree removed, but ${state.branchErrors.length} local branch(es) could not be deleted safely`,
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            textContent: 'Dismiss',
            onClick: () => {
              state.branchErrors = [];
              renderBanners();
            },
          }),
        ]),
        el(
          'ul',
          { className: 'branch-error-list' },
          state.branchErrors.map((item) =>
            el('li', { className: 'branch-error-item' }, [
              el('div', { className: 'branch-error-meta' }, [
                el('div', {}, [
                  el('strong', { className: 'mono', textContent: item.branch }),
                  el('span', { className: 'hint-text', textContent: ` (${item.code})` }),
                ]),
                el('div', { className: 'hint-text', textContent: item.message }),
              ]),
              el('div', { className: 'banner-actions' }, [
                item.code === 'UNMERGED_BRANCH'
                  ? el('button', {
                      type: 'button',
                      className: 'btn btn-danger btn-xs',
                      disabled: Boolean(item.busy),
                      textContent: item.busy ? 'Deleting...' : 'Force Delete Branch (-D)',
                      onClick: () => handleForceDeleteBranch(item),
                    })
                  : null,
                el('button', {
                  type: 'button',
                  className: 'btn btn-ghost btn-xs',
                  disabled: Boolean(item.busy),
                  textContent: 'Dismiss',
                  onClick: () => {
                    state.branchErrors = state.branchErrors.filter((entry) => entry.id !== item.id);
                    renderBanners();
                  },
                }),
              ]),
            ]),
          ),
        ),
      ]),
    );
  }

  dom.bannersRegion.replaceChildren(...banners);
}

function renderToast() {
  if (!state.toast) {
    dom.toastRegion.replaceChildren();
    return;
  }
  const toneClass = state.toast.tone === 'warning' ? 'banner-warning' : '';
  dom.toastRegion.replaceChildren(
    el('div', { className: `toast ${toneClass}` }, [
      el('span', { textContent: state.toast.text }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        textContent: 'Dismiss',
        onClick: () => {
          state.toast = null;
          renderToast();
        },
      }),
    ]),
  );
}

function renderContent() {
  if (state.loading && !state.data) {
    dom.contentRegion.replaceChildren(
      el('div', { className: 'skeleton-stack', 'aria-label': 'Loading projects' }, [
        el('div', { className: 'skeleton-card' }),
        el('div', { className: 'skeleton-card' }),
        el('div', { className: 'skeleton-card' }),
      ]),
    );
    return;
  }

  if (!state.data) {
    dom.contentRegion.replaceChildren(
      el('div', { className: 'empty-state' }, [
        el('div', { className: 'empty-state-title', textContent: 'Unable to load projects' }),
        el('p', {
          className: 'hint-text',
          textContent: 'Check the error banner above and click Retry Refresh.',
        }),
      ]),
    );
    return;
  }

  const allProjects = state.data.projects || [];
  const needle = state.filterText.trim().toLowerCase();
  const hasActiveFilters = Boolean(needle) || state.hideNoCleanup || state.hideNoConversations;
  const projects = filterAndSortProjects(allProjects, {
    filterText: state.filterText,
    hideNoCleanup: state.hideNoCleanup,
    hideNoConversations: state.hideNoConversations,
    sortBy: state.sortBy,
  });
  const nodes = [];

  if (projects.length === 0) {
    const emptyTitle =
      allProjects.length > 0 && hasActiveFilters
        ? needle
          ? 'No matching projects or environments'
          : 'No projects match active filters'
        : 'No Antigravity user projects found';
    const emptyHint =
      allProjects.length > 0 && hasActiveFilters
        ? needle
          ? `No results matched "${state.filterText}" with the current filter settings.`
          : 'Try turning off one of the active filter toggles.'
        : 'Projects appear here when created in ~/.gemini/config/projects/.';

    nodes.push(
      el('div', { className: 'empty-state' }, [
        el('div', { className: 'empty-state-title', textContent: emptyTitle }),
        el('div', { className: 'hint-text', textContent: emptyHint }),
        allProjects.length > 0 && hasActiveFilters
          ? el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              textContent: 'Reset filters',
              onClick: () => {
                state.userEditedFilter = true;
                state.filterText = '';
                state.hideNoCleanup = false;
                state.hideNoConversations = false;
                renderHeaderControls();
                renderContent();
              },
            })
          : null,
      ]),
    );
  } else {
    nodes.push(
      el(
        'div',
        { className: 'projects-list' },
        projects.map((project) => renderProjectCard(project)),
      ),
    );
  }

  nodes.push(renderCruftSection(state.data.cruft, needle));
  dom.contentRegion.replaceChildren(...nodes);
}

function renderPurgeArchivedModal(modal) {
  const project =
    state.data?.projects?.find((p) => p.id === modal.project?.id) ?? modal.project;
  const archivedConversations = project?.conversations?.archivedConversations || [];
  if (!['days', 'weeks', 'months'].includes(modal.unit)) {
    modal.unit = 'days';
  }
  modal.amount = parsePurgeAmount(modal.amount);

  const busy = state.busyKey === `purge:${project.id}`;

  const previewSummaryEl = el('div', { className: 'purge-preview-count' });
  const previewWarningEl = el('div', { className: 'purge-preview-warning hidden' });
  const submitBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger btn-sm',
    onClick: () => submitPurgeArchived(project, modal.amount, modal.unit),
  });

  const amountInput = el('input', {
    id: 'purge-amount-input',
    type: 'number',
    className: 'purge-amount-input',
    min: '1',
    max: '3650',
    step: '1',
    inputmode: 'numeric',
    'aria-label': 'Age threshold amount',
    disabled: busy,
    onInput: (e) => {
      modal.amount = parsePurgeAmount(e.target.value);
      syncPurgeUi();
    },
  });
  amountInput.value = modal.amount === null ? '' : String(modal.amount);

  const unitSelect = el(
    'select',
    {
      id: 'purge-unit-select',
      className: 'purge-unit-select',
      'aria-label': 'Age threshold unit',
      disabled: busy,
      onChange: (e) => {
        modal.unit = e.target.value;
        syncPurgeUi();
      },
    },
    [
      el('option', { value: 'days', textContent: 'days' }),
      el('option', { value: 'weeks', textContent: 'weeks' }),
      el('option', { value: 'months', textContent: 'months' }),
    ],
  );
  unitSelect.value = modal.unit;

  const presetButtons = PURGE_PRESETS.map((preset) => {
    const btn = el('button', {
      type: 'button',
      className: 'filter-chip',
      disabled: busy,
      textContent: preset.label,
      onClick: () => {
        modal.amount = preset.amount;
        modal.unit = preset.unit;
        amountInput.value = String(preset.amount);
        unitSelect.value = preset.unit;
        syncPurgeUi();
      },
    });
    return { preset, btn };
  });

  function syncPurgeUi() {
    for (const { preset, btn } of presetButtons) {
      const isSelected = modal.amount === preset.amount && modal.unit === preset.unit;
      btn.setAttribute('aria-pressed', String(isSelected));
    }

    const preview = countArchivedOlderThan(archivedConversations, modal.amount, modal.unit);

    if (modal.amount === null) {
      previewSummaryEl.textContent =
        'Enter a whole number between 1 and 3650 to preview matching archived conversations.';
      previewWarningEl.classList.add('hidden');
      previewWarningEl.textContent = '';
    } else {
      const convWord = preview.count === 1 ? 'conversation' : 'conversations';
      const cutoffText = `${modal.amount} ${purgeUnitLabel(modal.amount, modal.unit)}`;
      if (preview.count === 0) {
        previewSummaryEl.textContent = `0 archived conversations older than ${cutoffText} match.`;
      } else {
        previewSummaryEl.textContent = `${preview.count} archived ${convWord} older than ${cutoffText} (~${formatBytes(preview.bytes)} to recover)`;
      }
      if (preview.skippedRunning > 0) {
        const skipWord = preview.skippedRunning === 1 ? 'conversation' : 'conversations';
        previewWarningEl.textContent = `${preview.skippedRunning} running archived ${skipWord} will be skipped.`;
        previewWarningEl.classList.remove('hidden');
      } else {
        previewWarningEl.classList.add('hidden');
        previewWarningEl.textContent = '';
      }
    }

    const submitWord = preview.count === 1 ? 'conversation' : 'conversations';
    submitBtn.textContent = busy ? 'Purging...' : `Purge ${preview.count} ${submitWord}`;
    submitBtn.disabled = busy || modal.amount === null || preview.count === 0;
  }

  syncPurgeUi();

  dom.modalPanel.replaceChildren(
    el('div', { className: 'modal-header' }, [
      el('h2', {
        id: 'modal-title',
        className: 'modal-title',
        textContent: `Purge archived conversations — ${project.name}`,
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        disabled: busy,
        'aria-label': 'Close dialog',
        textContent: 'Esc',
        onClick: closeActiveOverlay,
      }),
    ]),
    el('div', { className: 'purge-presets', role: 'group', 'aria-label': 'Age presets' }, [
      ...presetButtons.map((entry) => entry.btn),
    ]),
    el('div', { className: 'purge-form-row' }, [
      el('label', {
        className: 'purge-form-label',
        for: 'purge-amount-input',
        textContent: 'Older than',
      }),
      amountInput,
      unitSelect,
    ]),
    el('div', { className: 'purge-preview', 'aria-live': 'polite' }, [
      previewSummaryEl,
      previewWarningEl,
      el('div', {
        className: 'hint-text',
        textContent: 'Active conversations are never affected. Deletion is permanent.',
      }),
    ]),
    el('div', { className: 'modal-footer' }, [
      el('button', {
        id: 'modal-cancel-btn',
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        disabled: busy,
        textContent: 'Cancel',
        onClick: closeActiveOverlay,
      }),
      submitBtn,
    ]),
  );
}

function renderModal() {
  const modal = state.modal;
  if (!modal) {
    dom.confirmModal.classList.add('hidden');
    dom.modalPanel.replaceChildren();
    return;
  }

  dom.confirmModal.classList.remove('hidden');

  if (modal.kind === 'purge-archived') {
    renderPurgeArchivedModal(modal);
    return;
  }

  const isEnv = modal.kind === 'env';
  const worktrees = isEnv ? modal.worktrees : [modal.worktree];
  const busy = isEnv
    ? state.busyKey === `del-env:${modal.projectId}:${modal.envId}`
    : state.busyKey === `del-orphan:${modal.worktree.path}`;
  const policy = getBranchDeletePolicy(worktrees);

  const title = isEnv
    ? `Force Delete '${modal.envName}'?`
    : `Force Delete '${modal.worktree.repoDirName}/${modal.worktree.envDirName}'?`;

  const description = isEnv
    ? `Project '${modal.projectName}' contains worktree state that requires force confirmation before permanent removal.`
    : !modal.worktree.parentRepoPath
      ? 'Parent repository is missing on disk. Force delete will permanently remove this directory with rm -rf inside worktrees containment.'
      : 'This unreferenced worktree has uncommitted, unpushed, or non-git changes that will be permanently lost.';

  dom.modalPanel.replaceChildren(
    el('div', { className: 'modal-header' }, [
      el('h2', { id: 'modal-title', className: 'modal-title', textContent: title }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        disabled: busy,
        'aria-label': 'Close dialog',
        textContent: 'Esc',
        onClick: closeActiveOverlay,
      }),
    ]),
    el('div', { className: 'hint-text', textContent: description }),
    el(
      'div',
      { className: 'modal-worktrees' },
      worktrees.map((wt) => {
        const metrics = worktreeMetricsSummary(wt);
        const branchLabel = wt.isDetached ? 'detached HEAD' : wt.branch || wt.state;
        return el('div', { className: 'modal-wt-card' }, [
          el('div', { className: 'worktree-top' }, [
            renderBadge(wt.state),
            el('span', { className: 'mono', textContent: branchLabel }),
            wt.isDetached ? renderBadge('info', 'detached') : null,
            !wt.inContainment && wt.exists
              ? renderBadge('info', 'Unlinks from JSON only; folder on disk is kept')
              : null,
          ]),
          metrics.length > 0
            ? el('div', { className: 'hint-text stat-num', textContent: metrics.join(' · ') })
            : !wt.inContainment && wt.exists
              ? el('div', {
                  className: 'hint-text',
                  textContent: 'Out-of-containment folder (unlinks from JSON only; folder on disk is kept).',
                })
              : wt.state === 'error'
                ? null
                : el('div', {
                    className: 'hint-text',
                    textContent:
                      wt.state === 'non-git'
                        ? 'Non-git directory inside containment (will be deleted with rm -rf).'
                        : wt.state === 'missing'
                          ? 'Missing on disk (stale git worktree metadata will be pruned).'
                          : 'No modified, untracked, or unpushed changes.',
                  }),
          wt.error ? el('div', { className: 'hint-text', textContent: wt.error }) : null,
          el('span', {
            className: 'path-text mono',
            title: wt.path || wt.folderUri,
            textContent: wt.path || wt.folderUri,
          }),
        ]);
      }),
    ),
    renderBranchToggle(
      policy,
      modal.deleteBranch,
      (checked) => {
        if (state.modal) state.modal.deleteBranch = checked;
      },
      busy,
    ),
    el('div', { className: 'modal-footer' }, [
      el('button', {
        id: 'modal-cancel-btn',
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        disabled: busy,
        textContent: 'Cancel',
        onClick: closeActiveOverlay,
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-danger btn-sm',
        disabled: busy,
        textContent: busy ? 'Force Deleting...' : 'Force Delete',
        onClick: () => {
          if (isEnv) {
            submitDeleteEnvironment({
              projectId: modal.projectId,
              envId: modal.envId,
              envName: modal.envName,
              expectedMtimeMs: modal.expectedMtimeMs,
              force: true,
              deleteBranch: modal.deleteBranch,
            });
          } else {
            submitDeleteUnreferencedWorktree({
              worktree: modal.worktree,
              force: true,
              deleteBranch: modal.deleteBranch,
            });
          }
        },
      }),
    ]),
  );
}

function render() {
  renderHeaderControls();
  renderBanners();
  renderToast();
  renderContent();
  renderModal();
}

function wireEvents() {
  dom.refreshBtn.addEventListener('click', () => {
    fetchState({ silent: true });
  });

  dom.cruftJumpBtn.addEventListener('click', () => {
    state.cruftOpen = true;
    renderContent();
    const target = document.getElementById('cruft-section');
    if (target) {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    }
  });

  dom.filterInput.addEventListener('input', (e) => {
    state.userEditedFilter = true;
    state.filterText = e.target.value;
    renderHeaderControls();
    renderContent();
  });

  dom.filterClearBtn.addEventListener('click', () => {
    state.userEditedFilter = true;
    state.filterText = '';
    renderHeaderControls();
    renderContent();
    dom.filterInput.focus();
  });

  if (dom.toggleHideNoCleanup) {
    dom.toggleHideNoCleanup.addEventListener('click', () => {
      state.hideNoCleanup = !state.hideNoCleanup;
      renderHeaderControls();
      renderContent();
    });
  }

  if (dom.toggleHideNoConversations) {
    dom.toggleHideNoConversations.addEventListener('click', () => {
      state.hideNoConversations = !state.hideNoConversations;
      renderHeaderControls();
      renderContent();
    });
  }

  if (dom.sortSelect) {
    dom.sortSelect.addEventListener('change', (e) => {
      state.sortBy = e.target.value;
      renderHeaderControls();
      renderContent();
    });
  }

  dom.confirmModal.addEventListener('click', (e) => {
    if (e.target === dom.confirmModal) {
      closeActiveOverlay();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (state.modal || state.inlineConfirm)) {
      e.preventDefault();
      closeActiveOverlay();
    }
  });
}

async function init() {
  wireEvents();
  render();

  // Register MCP App handlers before calling app.connect() so no initial notification is missed.
  app.ontoolinput = (params) => {
    const pf = params?.arguments?.projectFilter;
    if (typeof pf === 'string' && !state.userEditedFilter) {
      state.filterText = pf;
      render();
    }
  };

  app.ontoolresult = (result) => {
    const pf = result?.structuredContent?.projectFilter;
    if (typeof pf === 'string' && !state.userEditedFilter) {
      state.filterText = pf;
      render();
    }
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostThemeContext(ctx);
  };

  try {
    await app.connect();
    applyHostThemeContext(app.getHostContext());
    await fetchState();
  } catch (err) {
    state.loading = false;
    state.error = err?.message || 'Failed to connect to MCP Apps host';
    render();
  }
}

init();
