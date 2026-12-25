> [!IMPORTANT]
> **This repository has been archived and moved to the [agy-plugins](https://github.com/ankemp/agy-plugins) monorepo.**
> Ongoing development, releases, and installation instructions now live at [`ankemp/agy-plugins/plugins/agy-project-manager`](https://github.com/ankemp/agy-plugins/tree/main/plugins/agy-project-manager).

# AGY Project Manager (`agy-project-manager`)

Manage Antigravity project environments, git worktrees, local branches, and leftover disk cruft from a single-process MCP App plugin.

Antigravity stores project configurations in `~/.gemini/config/projects/*.json` and git worktrees in `~/.gemini/antigravity/worktrees/`. This plugin adds a **Projects** panel in both the left sidebar (`global`) and the side pane (`aux_pane`), backed by read-only agent tools and app-only mutation tools.

## Features

- **Project and multi-repo environment tree:** Lists user projects from `~/.gemini/config/projects/*.json` while automatically hiding internal `sidecar` projects, `default-cli-project.json`, and `outside-of-project.json`. Supports single-repo, multi-repo, and non-git folder environments.
- **Git status badges:** Inspects each worktree via `git status --porcelain=v2 --branch` and `git rev-list` to show `clean`, `dirty`, `unpushed`, `detached`, `missing`, `partial-missing`, or `non-git` states.
- **Safe environment and branch deletion:** Clean environments use a 1-click inline confirmation with an optional local-branch delete toggle (default off). Dirty, unpushed, or in-containment `non-git` environments require an explicit confirmation modal (`force: true`). Protected branches (`main`, `master`, `defaultBranch`, and detached HEAD) cannot be deleted, and unmerged `-d` failures surface a targeted `-D` recovery banner without rolling back completed worktree or JSON cleanup.
- **Strict read/write security split:** Agent-visible tools (`open_project_manager`, `list_projects`) are read-only. All state and destructive tools (`app_get_state`, `app_delete_environment`, `app_prune_orphans`, `app_cleanup_cruft`) set `visibility: ["app"]` so only UI actions can mutate disk or project JSONs.
- **Path containment and atomic JSON writes:** Enforces `realpathSync` containment under `~/.gemini/antigravity/worktrees/` and `~/.gemini/config/projects/`, unlinks out-of-containment `folderUri` entries from JSON without touching disk, and writes project JSONs via temp file + atomic `rename` with pre-write `mtimeMs` conflict detection.
- **Orphan and cruft cleanup:** Prunes missing environment entries, detects and removes unreferenced disk worktrees (via `git worktree remove` when the parent repo exists, or contained `rm -rf` with `force: true` when it does not), and cleans `*.json.bak.*` backups and empty worktree directories while ignoring `.DS_Store` and `.pnpm-store`.

## Tools & Entrypoints

| Tool | Visibility | Purpose |
|---|---|---|
| `open_project_manager` | Model + App | Opens the **Projects** UI in `global` (left sidebar) or `aux_pane` (side pane `+` menu) |
| `list_projects` | Model + App | Read-only summary of projects, environments, and cruft counts (`includeClean` filter) |
| `app_get_state` | App-only | Returns full project, worktree, and cruft state for the UI |
| `app_delete_environment` | App-only | Removes worktrees, updates project JSON atomically, and optionally deletes local branches |
| `app_prune_orphans` | App-only | Prunes missing environment entries or deletes unreferenced disk worktrees |
| `app_cleanup_cruft` | App-only | Deletes selected `*.json.bak.*` files and empty worktree directories |

## Installation

Requires Node.js `>=22`. The single-file UI bundle (`dist/app.html`) is pre-built and checked into the repository, and runtime dependencies (`@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, `zod`) are installed via `npm`. Both the Antigravity app and the `agy` CLI share plugins under `~/.gemini/config/plugins/`.

### Option 1: Install with the `agy` CLI (recommended)

```bash
agy plugin install https://github.com/ankemp/agy-project-manager
npm --prefix ~/.gemini/config/plugins/agy-project-manager install --omit=dev
```

Plugins installed from a GitHub URL do not auto-update. To pull future updates:

```bash
git -C ~/.gemini/config/plugins/agy-project-manager pull
npm --prefix ~/.gemini/config/plugins/agy-project-manager install --omit=dev
```

### Option 2: Clone and symlink (for local development)

Clone the repository anywhere on your machine, install dependencies, and symlink it into `~/.gemini/config/plugins/agy-project-manager`:

```bash
git clone https://github.com/ankemp/agy-project-manager.git /abs/path/to/agy-project-manager
cd /abs/path/to/agy-project-manager
npm install
mkdir -p ~/.gemini/config/plugins
ln -s /abs/path/to/agy-project-manager ~/.gemini/config/plugins/agy-project-manager
```

Use an **absolute source path** in `ln -s`, because relative symlink targets resolve from `~/.gemini/config/plugins/`. Keep the directory or symlink named `agy-project-manager` to match `plugin.json`, since Antigravity keys plugin configuration on the directory name and `mcp_config.json` resolves `${PLUGIN_ROOT}/src/server/index.mjs` from it.

### Activate and verify

- **Antigravity app:** Reload or restart the app if it was already open so it starts the `agy-project-manager_projects` MCP server. Open **Customizations** in the left sidebar to confirm **Project Manager** is enabled, then open **Projects** from the left sidebar or the side pane `+` menu.
- **`agy` CLI:** Verify the manifest and installed plugin from a terminal:

```bash
agy plugin list
agy plugin validate --strict ~/.gemini/config/plugins/agy-project-manager
```

## Layout

- `plugin.json`: Plugin manifest (`name`, `displayName`, `suggestedPrompts`, `assets/logo.svg`).
- `mcp_config.json`: Registers the `projects` MCP server (`src/server/index.mjs`).
- `src/core/`: Path containment (`paths.mjs`), atomic project JSON store (`projects-store.mjs`), git worktree and branch operations (`git-worktree.mjs`), cruft scanner (`cruft-scanner.mjs`), and orchestrated operations (`operations.mjs`).
- `src/server/`: MCP App server (`server.mjs`) and stdio entrypoint (`index.mjs`).
- `src/ui/` and `scripts/build-ui.mjs`: UI source (`template.html`, `styles.css`, `app.js`) bundled by `esbuild` into `dist/app.html`.
- `test/`: Unit and integration tests (`node:test`) running in isolated temporary directories.

## Development & Testing

```bash
# Rebuild the single-file MCP App UI bundle (dist/app.html)
npm run build:ui

# Run the full test suite (18 tests in isolated temp sandboxes)
npm test
```
