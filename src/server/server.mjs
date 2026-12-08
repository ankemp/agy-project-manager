import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getDefaultConfigPaths } from '../core/paths.mjs';
import {
  getFullState,
  deleteEnvironment,
  forceDeleteBranch,
  pruneOrphans,
  cleanupCruft,
  purgeArchivedConversations,
} from '../core/operations.mjs';

export const APP_RESOURCE_URI = 'ui://project-manager/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const DEFAULT_APP_HTML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../dist/app.html',
);

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

const OPEN_MANAGER_META = {
  ui: { resourceUri: APP_RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Projects' },
      { type: 'global', title: 'Projects' },
    ],
  },
};

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function toolResult(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function validationError(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { ok: false, error: message },
  };
}

function formatSummaryText(summary) {
  const archivedSuffix =
    (summary.archivedConversationCount ?? 0) > 0
      ? `, ${summary.archivedConversationCount} archived chats`
      : '';
  return (
    `AGY Project Manager: ${summary.projectCount} projects, ` +
    `${summary.environmentCount} environments ` +
    `(${summary.dirtyCount} dirty, ${summary.unpushedCount} unpushed, ${summary.missingCount} missing), ` +
    `${summary.cruftCount} cruft items${archivedSuffix}.`
  );
}

function resolveAppHtmlPath(options) {
  return options?.appHtmlPath || process.env.PROJECT_MANAGER_APP_HTML || DEFAULT_APP_HTML_PATH;
}

async function handleDeleteEnvironmentTool(config, args) {
  if (args.forceBranchOnly === true) {
    if (!isNonEmptyString(args.repoPath) || !isNonEmptyString(args.branch)) {
      return validationError('forceBranchOnly requires non-empty repoPath and branch.');
    }
    const res = await forceDeleteBranch(config, {
      repoPath: args.repoPath,
      branch: args.branch,
      defaultBranch: args.defaultBranch ?? null,
    });
    const text = res.deleted
      ? `Force deleted branch "${args.branch}".`
      : res.message || `Failed to force delete branch "${args.branch}".`;
    return toolResult(text, { ok: res.deleted, ...res });
  }

  if (
    !isNonEmptyString(args.projectId) ||
    !isNonEmptyString(args.envId) ||
    !isFiniteNumber(args.expectedMtimeMs)
  ) {
    return validationError('deleteEnvironment requires projectId, envId, and expectedMtimeMs.');
  }

  const res = await deleteEnvironment(config, {
    projectId: args.projectId,
    envId: args.envId,
    expectedMtimeMs: args.expectedMtimeMs,
    force: args.force,
    deleteBranch: args.deleteBranch,
  });

  let text;
  if (res.ok) {
    text = res.envRemoved
      ? `Removed environment ${args.envId}.`
      : `Updated environment ${args.envId}.`;
  } else if (res.requiresForce) {
    text = `Environment ${args.envId} requires force confirmation before deletion.`;
  } else {
    text = res.error || `Failed to delete environment ${args.envId}.`;
  }

  return toolResult(text, res);
}

async function handlePruneOrphansTool(config, args) {
  if (args.mode === 'missing-env') {
    if (
      !isNonEmptyString(args.projectId) ||
      !isNonEmptyString(args.envId) ||
      !isFiniteNumber(args.expectedMtimeMs)
    ) {
      return validationError('mode "missing-env" requires projectId, envId, and expectedMtimeMs.');
    }

    const res = await pruneOrphans(config, {
      mode: 'missing-env',
      projectId: args.projectId,
      envId: args.envId,
      expectedMtimeMs: args.expectedMtimeMs,
    });
    const text = res.ok
      ? `Pruned missing environment references for ${args.envId}.`
      : res.error || `Failed to prune environment ${args.envId}.`;
    return toolResult(text, res);
  }

  if (!isNonEmptyString(args.worktreePath)) {
    return validationError('mode "unreferenced-worktree" requires non-empty worktreePath.');
  }

  const res = await pruneOrphans(config, {
    mode: 'unreferenced-worktree',
    worktreePath: args.worktreePath,
    force: args.force,
    deleteBranch: args.deleteBranch,
  });

  let text;
  if (res.ok) {
    text = `Removed unreferenced worktree ${args.worktreePath}.`;
  } else if (res.requiresForce) {
    text = `Worktree ${args.worktreePath} requires force confirmation before removal.`;
  } else {
    text = res.error || `Failed to remove unreferenced worktree ${args.worktreePath}.`;
  }
  return toolResult(text, res);
}

async function handleCleanupCruftTool(config, args) {
  if (args.backupPaths === undefined && args.emptyDirPaths === undefined) {
    return validationError('At least one of backupPaths or emptyDirPaths must be provided.');
  }

  const res = await cleanupCruft(config, {
    backupPaths: args.backupPaths ?? [],
    emptyDirPaths: args.emptyDirPaths ?? [],
  });
  const text = `Cleaned ${res.deleted.length} cruft item(s) with ${res.errors.length} error(s).`;
  return toolResult(text, res);
}

/**
 * Execute the app_purge_archived_conversations tool and format partial-failure or success output.
 *
 * @param {{ projectsDir?: string, worktreesDir?: string, antigravityDir?: string, env?: Record<string, string | undefined> }} config
 * @param {{ projectId: string, amount: number, unit: 'days' | 'weeks' | 'months', dryRun?: boolean }} args
 * @param {typeof purgeArchivedConversations} [purgeFn]
 */
export async function handlePurgeArchivedConversationsTool(
  config,
  args,
  purgeFn = purgeArchivedConversations,
) {
  const res = await purgeFn(config, {
    projectId: args.projectId,
    amount: args.amount,
    unit: args.unit,
    dryRun: args.dryRun ?? false,
    env: config.env,
  });

  let text;
  if (!res.ok) {
    if (res.deletedCount > 0) {
      const errCount = res.errors?.length ?? 0;
      text = `Purged ${res.deletedCount} archived conversation(s) (${res.freedBytes} bytes), with ${errCount} error(s): ${res.errors?.[0]?.message || 'unknown error'}`;
    } else {
      text =
        res.errors?.[0]?.message ||
        `Failed to purge archived conversations for ${args.projectId}.`;
    }
  } else if (res.dryRun) {
    text = `Preview: ${res.matchedCount} archived conversation(s) matched (${res.matchedBytes} bytes).`;
  } else {
    text = `Purged ${res.deletedCount} archived conversation(s) (${res.freedBytes} bytes via ${res.method}).`;
  }

  return {
    content: [{ type: 'text', text }],
    structuredContent: res,
    isError: !res.ok,
  };
}

/**
 * Create and configure the AGY Project Manager MCP server with read-only agent tools,
 * app-only mutation/state tools, and the single-file MCP App UI resource.
 *
 * @param {{
 *   projectsDir?: string,
 *   worktreesDir?: string,
 *   antigravityDir?: string,
 *   appHtmlPath?: string,
 *   env?: Record<string, string | undefined>
 * }} [options]
 * @returns {McpServer}
 */
export function createMcpServer(options = {}) {
  const defaults = getDefaultConfigPaths();
  const config = {
    projectsDir: options.projectsDir || defaults.projectsDir,
    worktreesDir: options.worktreesDir || defaults.worktreesDir,
    antigravityDir:
      options.antigravityDir ||
      (options.worktreesDir ? path.dirname(options.worktreesDir) : defaults.antigravityDir),
    env: options.env ?? process.env,
  };

  const server = new McpServer({
    name: 'agy-project-manager',
    version: '0.2.0',
  });

  server.registerResource(
    'project-manager-app',
    APP_RESOURCE_URI,
    {
      title: 'AGY Project Manager',
      description: 'Interactive UI for inspecting AGY projects, environments, worktrees, and cruft.',
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async (uri) => {
      const htmlPath = resolveAppHtmlPath(options);
      const html = await fs.readFile(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: APP_MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      };
    },
  );

  server.registerTool(
    'open_project_manager',
    {
      title: 'Projects',
      description: 'Open the AGY Project Manager UI and return a lightweight summary of projects, environments, and cruft.',
      inputSchema: {
        projectFilter: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
      _meta: OPEN_MANAGER_META,
    },
    async (args) => {
      const state = await getFullState(config);
      const projectFilter = args?.projectFilter ?? null;
      return toolResult(formatSummaryText(state.summary), {
        summary: state.summary,
        projectFilter,
      });
    },
  );

  server.registerTool(
    'list_projects',
    {
      title: 'List Projects',
      description: 'Read-only summary of AGY user projects and their environments.',
      inputSchema: {
        includeClean: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const state = await getFullState(config);
      const includeClean = args?.includeClean ?? true;
      const projects = state.projects
        .map((project) => {
          const envs = includeClean
            ? project.environments
            : project.environments.filter((env) => env.state !== 'clean');
          return {
            id: project.id,
            name: project.name,
            hasCleanup: project.hasCleanup,
            archivedConversationCount: project.conversations?.archivedCount ?? 0,
            environments: envs.map((env) => ({
              id: env.id,
              name: env.name,
              state: env.state,
              worktreeCount: env.worktrees.length,
            })),
          };
        })
        .filter((project) => includeClean || project.environments.length > 0 || project.hasCleanup);

      const text =
        `${formatSummaryText(state.summary)} ` +
        `Returned ${projects.length} project(s) (includeClean=${includeClean}).`;

      return toolResult(text, {
        summary: state.summary,
        projects,
        cruftCount: state.summary.cruftCount,
      });
    },
  );

  server.registerTool(
    'app_get_state',
    {
      title: 'Get Full Project State',
      description: 'Fetch full project, environment, worktree, and cruft state for the MCP App UI.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
      _meta: APP_ONLY_META,
    },
    async () => {
      const state = await getFullState(config);
      return toolResult(formatSummaryText(state.summary), state);
    },
  );

  server.registerTool(
    'app_delete_environment',
    {
      title: 'Delete Environment',
      description: 'Delete an environment and its worktrees (or force-delete an unmerged branch) from the MCP App UI.',
      inputSchema: {
        projectId: z.string().optional(),
        envId: z.string().optional(),
        expectedMtimeMs: z.number().optional(),
        force: z.boolean().optional(),
        deleteBranch: z.boolean().optional(),
        forceBranchOnly: z.boolean().optional(),
        repoPath: z.string().optional(),
        branch: z.string().optional(),
        defaultBranch: z.string().nullable().optional(),
      },
      annotations: { destructiveHint: true },
      _meta: APP_ONLY_META,
    },
    (args) => handleDeleteEnvironmentTool(config, args),
  );

  server.registerTool(
    'app_prune_orphans',
    {
      title: 'Prune Orphans',
      description: 'Prune missing environment references or remove unreferenced disk worktrees from the MCP App UI.',
      inputSchema: {
        mode: z.enum(['missing-env', 'unreferenced-worktree']),
        projectId: z.string().optional(),
        envId: z.string().optional(),
        expectedMtimeMs: z.number().optional(),
        worktreePath: z.string().optional(),
        force: z.boolean().optional(),
        deleteBranch: z.boolean().optional(),
      },
      annotations: { destructiveHint: true },
      _meta: APP_ONLY_META,
    },
    (args) => handlePruneOrphansTool(config, args),
  );

  server.registerTool(
    'app_cleanup_cruft',
    {
      title: 'Cleanup Cruft',
      description: 'Delete selected project JSON backup files and empty worktree directories from the MCP App UI.',
      inputSchema: {
        backupPaths: z.array(z.string().min(1)).optional(),
        emptyDirPaths: z.array(z.string().min(1)).optional(),
      },
      annotations: { destructiveHint: true },
      _meta: APP_ONLY_META,
    },
    (args) => handleCleanupCruftTool(config, args),
  );

  server.registerTool(
    'app_purge_archived_conversations',
    {
      title: 'Purge Archived Conversations',
      description: 'Preview or permanently delete archived conversations older than a threshold for a project from the MCP App UI.',
      inputSchema: {
        projectId: z.string().trim().min(1),
        amount: z.number().int().min(1).max(3650),
        unit: z.enum(['days', 'weeks', 'months']),
        dryRun: z.boolean().optional().default(false),
      },
      annotations: { destructiveHint: true },
      _meta: APP_ONLY_META,
    },
    (args) => handlePurgeArchivedConversationsTool(config, args),
  );

  return server;
}
