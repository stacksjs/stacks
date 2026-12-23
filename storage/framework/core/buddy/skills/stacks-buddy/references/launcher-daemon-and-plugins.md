# Buddy Launcher, Daemon, Architecture, Custom Commands, and Doctor Reference

## Contents
- [One buddy for every project (launcher & project registry)](#one-buddy-for-every-project-launcher--project-registry)
- [Background daemon, generation review, and menu-bar tray](#background-daemon-generation-review-and-menu-bar-tray)
- [Lazy command architecture, startup flow, and plugins](#lazy-command-architecture-startup-flow-and-plugins)
- [Adding custom commands (`app/Commands/`, `app/Commands.ts`, `buddy.config.ts`)](#adding-custom-commands-appcommands-appcommandsts-buddyconfigts)
- [Project health & hygiene (`buddy doctor`)](#project-health--hygiene-buddy-doctor)

## One buddy for every project (launcher & project registry)

Installed globally (`bun add -g @stacksjs/buddy`), `launcher.ts` settles two things before any command module loads:
1. **Which project:** `--project <name|path>` (or `-p` on built-ins that declare it as the project), else the nearest ancestor accepted by `isProjectRoot`. Zero or ambiguous matches refuse rather than guess. The selector is consumed before the command starts in the project root.
2. **Whose code runs it:** If the target project has its own Buddy installed, the process is replaced with that project's CLI so it runs on the pinned framework version. A project with nothing installed can still run `buddy install` or `buddy support:install --sdk-only` (uses Pantry when `pantry.lock` exists).

The published executable boots Bun with `--config=/dev/null --no-install` (`src/runtime-flags.ts`) so the visiting launcher skips the project's preloads, then restarts under the project's `bunfig.toml` when running the project's own CLI.

Machine-level commands never delegate to a project: `new`, `create`, `projects`, `projects:*`, `cd`, `daemon`, `daemon:*`, `dashboard`, `tray`.

```bash
buddy projects                 # machine projects, most recently used first (-q/--quiet, --json)
buddy projects:add [path]      # register current or given directory
buddy projects:remove <name>   # alias: projects:forget
buddy projects:scan [dir]      # discover projects on disk (uses findStacksProjects() in @stacksjs/utils)
buddy projects:prune           # drop missing directories
buddy cd <name>                # print path (--eval for shell function)
buddy admin [project]          # open background admin panel (alias: buddy dashboard; --no-open, --stop)
buddy tray                     # native macOS menu-bar app (Craft)
buddy daemon                   # show background daemon status (daemon:start|stop|restart|logs --lines)
```

Projects join `~/.stacks/projects/<id>.json` automatically on first run (`noteProjectUsed`), except git worktrees and temp directories (`isTransientCheckout`); `projects:add` / `registerProject` register anything. Read via `listProjects()` (`{ includeMissing: true }` for all) and `findProject()` from `@stacksjs/path` rather than scanning disk.

## Background daemon, generation review, and menu-bar tray

- The daemon (`core/actions/src/daemon/`) launches project dashboards via `./buddy dev:admin` on reserved ports and watches projects with `generation.enabled: true` in `config/buddy.json`, running one project-local `generate:project` worker at a time (`imports`, `migrations`, `types` switches; `generation.autoCommit` defaults `false`). It loads no project code and exits when idle. Client helpers: `openProjectDashboard()` and `daemonStatus()` in `@stacksjs/actions/daemon/client`.
- `generation.commitApproval: true` (takes precedence over `autoCommit`) sends a macOS notification when generated files are ready; `buddy generate:review` shows diffs before committing; `buddy daemon:status` lists pending reviews. Approval mode protects local edits and preserves passing outputs when another generator fails.
- `buddy tray` runs a Craft popover + STX view over a private loopback server (quitting leaves the daemon running). Overview samples CPU/memory while visible; Pantry pane uses `ts-pantry/desktop` and `ts-pantry/catalog` (Keychain credentials).

## Lazy command architecture, startup flow, and plugins

- `lazy-commands.ts` maps command names to `{ path, exportName }` (`CommandLoader`) and loads only the invoked command (5s timeout per command):
  - Functions: `loadCommand`, `loadCommands`, `loadCommandGroup`, `loadAllCommands`, `getCommandsToLoad`, `getCommandNames`.
  - Groups: `minimal` (`version`, `help`), `development` (`dev`, `build`, `test`, `lint`), `database` (`migrate`, `seed`, `fresh`), `scaffolding` (`make`, `generate`), `deployment` (`deploy`, `release`, `cloud`), `info` (`about`, `doctor`, `list`).
- Startup flow (`cli.ts`): parse args -> skip setup for minimal commands -> check `APP_KEY` -> load lazy + `app/Commands/` commands -> show interactive TTY select menu when invoked with no args -> execute.
- Commands skipping `APP_KEY` check: `build`, `lint`, `lint:fix`, `test`, `test:types`, `test:unit`, `test:feature`, `typecheck`, `types:fix`, `types:generate`, `clean`, `fresh`, `about`, `doctor`, `setup`, `setup:ai`, `setup:ssl`, `setup:oh-my-zsh`, `deploy`.
- Optional config (`buddy.config.ts`, `buddy.config.js`, `.buddy.config.ts`, `.buddy.config.js`, validated with `validateConfig()`):

```typescript
interface BuddyConfig {
  theme?: 'default' | 'dracula' | 'nord' | 'solarized' | 'monokai'
  emoji?: boolean
  commands?: Array<(cli: CLI) => void>
  defaultFlags?: { verbose?: boolean, quiet?: boolean, debug?: boolean }
  aliases?: Record<string, string>
  plugins?: Array<BuddyPlugin | string>
}

interface BuddyPlugin {
  name: string
  version?: string
  setup: (cli: CLI) => void | Promise<void>
  hooks?: {
    beforeCommand?: (context: any) => void | Promise<void>
    afterCommand?: (context: any) => void | Promise<void>
  }
}
```

## Adding custom commands (`app/Commands/`, `app/Commands.ts`, `buddy.config.ts`)

### Method 1: Drop a `.ts` file in `app/Commands/` (preferred; nested dirs supported)
```typescript
// Declarative (options inferred from flag definitions)
import { defineCommand } from '@stacksjs/cli'

export default defineCommand({
  name: 'inspire',
  description: 'Display inspirational quote',
  aliases: ['insp'],
  options: { '--two, -t': { description: 'Show two quotes', default: false } },
  handle(options) {
    console.log(randomQuote())
    if (options.two) console.log(randomQuote())
  },
})

// Imperative (multi-command file or cli.on())
export default defineCommand((buddy) => {
  buddy.command('inspire', 'Display inspirational quote').action(() => {})
})

// Optional file exports:
export const aliases = ['emails', 'mail']
export const enabled = false
```

### Method 2: `app/Commands.ts` (optional overlay for order/aliases/disabling)
```typescript
import { defineCommands } from '@stacksjs/cli'

export default defineCommands({
  'inspire': 'Inspire',
  'deploy-hooks': { file: 'DeployHooks', enabled: true, aliases: ['dh'] },
  'disabled-cmd': { file: 'Disabled', enabled: false },
})
```

### Method 3: `buddy.config.ts`
Register inline `(cli) => cli.command(...)` callbacks or `aliases: { r: 'release', dep: 'deploy' }`.

## Project health & hygiene (`buddy doctor`)

`./buddy doctor` audits runtime readiness (Bun, SQLite, `APP_KEY`, DB/cache/queue/mail probes, migration ledger, free dev ports, framework default parity) and static hygiene:
- **Route hygiene:** multi-line inline route handlers in `routes/*.ts`, commented-only scaffold files (e.g. `routes/users.ts`), unthrottled public auth/password POST routes, relative `../storage/framework/defaults` imports in `routes/*.ts` or `app/Routes.ts`.
- **Test setup:** warns on legacy `setupTestEnvironment()` instead of `await bootTestEnvironment()` in `tests/setup.ts`.
- **Dependency hygiene:** `devDependencies` duplicating `better-dx`, Bun `catalog:` protocol entries, missing `linker = "hoisted"` in `bunfig.toml`, scaffold placeholder metadata in `package.json`.
- **Native shims:** warns when `app/Support/` or `resources/data/` duplicates `@stacksjs/auth/cookie` (`authCookie.ts`), `@stacksjs/forms/spam` (`signup-guard.ts`), `route.health()` (`health.ts`), or `@stacksjs/hq/connect-return` (`connect-return.ts`).
- **Auto-imports parity:** checks every `@stacksjs/defaults/*` export in `storage/framework/auto-imports/*.ts` exists in installed `@stacksjs/defaults`.
