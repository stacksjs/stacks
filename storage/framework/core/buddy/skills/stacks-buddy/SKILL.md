---
name: stacks-buddy
description: Use for buddy/bud/stacks CLI - commands, flags, make:* scaffolding, dev/build/deploy/env/mail.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Buddy CLI

The complete CLI runtime for the Stacks framework, lazy-loaded for fast cold starts. `docs/guide/buddy/commands.md` lists every command and is generated from the runtime registry, so it is the count as well as the reference.

## Key Paths
- Core package: `storage/framework/core/buddy/src/`
- CLI entry point: `storage/framework/core/buddy/src/cli.ts`
- Commands directory: `storage/framework/core/buddy/src/commands/`
- Lazy command registry: `storage/framework/core/buddy/src/lazy-commands.ts`
- Launcher (which project, whose CLI): `storage/framework/core/buddy/src/launcher.ts`
- Machine project list and service records: `storage/framework/core/path/src/projects.ts`
- Background daemon: `storage/framework/core/actions/src/daemon/`
- Config system: `storage/framework/core/buddy/src/config.ts`
- Shell entry: `buddy` (shell script at project root that invokes `bun run ./storage/framework/core/buddy/src/cli.ts`)
- Application commands: `app/Commands/` (auto-discovered; no registration step)
- Optional registry: `app/Commands.ts`
- Make templates: `storage/framework/defaults/`

## CLI Aliases
`./buddy`, `bud`, and `stacks` invoke the Stacks CLI. The `stx` binary belongs
to the STX template engine; use it for template and native screen compilation.

## One buddy for every project

Buddy is installed once (`bun add -g @stacksjs/buddy`) and serves every Stacks
project on the machine. Each invocation first settles two things in
`launcher.ts`, before any command module loads:

1. **Which project.** `--project <name|path>` when given (`-p` too, on the
   built-in commands that declare it as the project), otherwise the nearest
   ancestor of the working directory that `isProjectRoot` accepts. So
   `buddy migrate` works from `app/Models`, and `buddy migrate --project shop`
   (or `buddy --project shop migrate`) works from anywhere. A name that
   matches no project, or more than one, is refused rather than guessed. The
   selector is consumed there: the command starts in the root and never sees
   it.
2. **Whose code runs it.** A project that has its own `buddy` installed gets
   the command handed to it (the process is replaced, not wrapped), so it runs
   on the framework version that project pins. A project with nothing
   installed can run `buddy install` or `buddy support:install --sdk-only`.
   The SDK-only command uses the invoking Buddy and can select a published SDK
   before the app has a Buddy of its own. Full Support connection uses the
   app's installed Buddy. In a project with `pantry.lock`, Buddy uses Pantry
   to install the SDK and refresh the dependency locks.

The process that does the work always starts in the project root, because Bun
reads `bunfig.toml` and its preloads from the directory it starts in. The
published executable starts Bun with `--config=/dev/null --no-install`
(`src/runtime-flags.ts`), so the visiting process never runs the project's
preloads; when it is the project's own CLI it restarts under the project's
config.

Machine-level commands are never handed to a project and run from any
directory: `new`, `create`, `projects`, `projects:*`, `cd`, `daemon`,
`daemon:*`, `dashboard`, `tray`.

```bash
buddy projects                 # the projects on this machine, most recently used first
  -q/--quiet                   # paths only, one per line
  --json                       # the list as JSON
buddy projects:add [path]      # add a project (the current one by default)
buddy projects:remove <name>   # take one off the list (alias: projects:forget)
buddy projects:scan [dir]      # find projects on disk and add them
buddy projects:prune           # drop listed projects whose directory is gone
buddy cd <name>                # print a project's path (--eval for a shell function)

buddy admin [project]          # open a project's admin panel, started in the background if needed (alias: buddy dashboard)
  --no-open                    # print the address without opening a browser
  --stop                       # stop that project's background dashboard
buddy tray                     # native macOS menu-bar app (requires Craft)

buddy daemon                   # is buddy running in the background, and what is it running
buddy daemon:start             # start it to watch opted-in projects
buddy daemon:stop              # stop generation and its dashboards
buddy daemon:restart
buddy daemon:logs              # --lines <count>
```

A project joins the list (`~/.stacks/projects/<id>.json`, one file each) the
first time buddy runs inside it (`noteProjectUsed`), unless it is a git
worktree or under the temp directory (`isTransientCheckout`); `projects:add`
and `registerProject` list anything. `listProjects()` leaves out entries whose
directory is missing (`{ includeMissing: true }` for all). Read the list with `listProjects()` and
`findProject()` from `@stacksjs/path`; do not walk the filesystem for
projects. `findStacksProjects()` in `@stacksjs/utils` is the disk scan behind
`projects:scan` and nothing else should need it.

The daemon (`core/actions/src/daemon/`) starts a project's dashboard through
that project's own `./buddy dev:admin`, on a port reserved for that project.
It also watches registered projects with `generation.enabled: true` in
`config/buddy.json`, debounces native source events, and starts one project-local
`generate:project` worker at a time for barrels, migrations, and declarations.
The policy supports individual `imports`, `migrations`, and `types` switches
and `generation.autoCommit` defaults to false. The daemon loads no project
code and exits when it has no dashboards or active generation watches. Reach it through
`openProjectDashboard()` / `daemonStatus()` in `@stacksjs/actions/daemon/client`,
which start it when it is not running.

Set `generation.commitApproval: true` to require explicit approval and receive a
macOS notification when generated files are ready. `buddy generate:review`
shows the proposed diff and asks before making a local commit. This setting
takes precedence over `generation.autoCommit`.
`buddy daemon:status` lists pending reviews even when a desktop alert is
missed. Approval-enabled generation protects local edits to its artifacts
and retains successful outputs when another generator fails.

`buddy tray` uses a Craft popover and an stx view for machine-wide generation
status, project dashboards, and pending reviews. The tray connects to the
existing daemon and opens the project’s `generate:review` in Terminal. It
uses a private loopback server and quitting it leaves the daemon running.
The Overview pane samples CPU and memory while visible. The Pantry pane
uses `ts-pantry/desktop` for installed inventory and package jobs, and
`ts-pantry/catalog` for local catalog search. Pair with the user’s existing
Pantry Desktop service and keep the connection credential in Keychain.

## Architecture

### Lazy Loading System
Commands are lazy-loaded for performance. The `lazy-commands.ts` file maps command names to their file paths and export names. When a command is invoked, only that command's module is loaded.

```typescript
// lazy-commands.ts registry structure
const commandRegistry: Record<string, CommandLoader> = {
  'about': { path: './commands/about.ts', exportName: 'about' },
  'build': { path: './commands/build.ts', exportName: 'build' },
  // ... 40+ more entries
}
```

Key functions:
- `loadCommand(name, buddy)` - Load a single command lazily
- `loadCommands(names, buddy)` - Load multiple commands with 5-second timeout per command
- `loadCommandGroup(groupName, buddy)` - Load related commands ('development', 'database', 'scaffolding', 'deployment', 'info')
- `loadAllCommands(buddy)` - Load all commands (for interactive mode or `list` command)
- `getCommandsToLoad(args)` - Determine which commands to load based on CLI arguments
- `getCommandNames()` - Get all command names without loading them (for autocomplete)

Command groups defined in lazy-commands.ts:
- `minimal`: version, help
- `development`: dev, build, test, lint
- `database`: migrate, seed, fresh
- `scaffolding`: make, generate
- `deployment`: deploy, release, cloud
- `info`: about, doctor, list

### Startup Flow (cli.ts)
1. Parse args to determine requested command
2. Skip expensive setup for minimal commands (--version, --help, help, version)
3. For full commands: load setup + key commands, check APP_KEY, load lazy commands, load user commands from `app/Commands/`
4. For no arguments with interactive TTY: show interactive menu with select prompt
5. Parse and execute

### Commands that skip APP_KEY check
`build`, `lint`, `lint:fix`, `test`, `test:types`, `test:unit`, `test:feature`, `typecheck`, `types:fix`, `types:generate`, `clean`, `fresh`, `about`, `doctor`, `setup`, `setup:ai`, `setup:ssl`, `setup:oh-my-zsh`, `deploy`

### buddy.config.ts Support
Optional config file at project root. Validated with `validateConfig()`. Supports:
```typescript
interface BuddyConfig {
  theme?: 'default' | 'dracula' | 'nord' | 'solarized' | 'monokai'
  emoji?: boolean
  commands?: Array<(cli: CLI) => void>
  defaultFlags?: { verbose?: boolean, quiet?: boolean, debug?: boolean }
  aliases?: Record<string, string>  // e.g. { 'r': 'release' }
  plugins?: Array<BuddyPlugin | string>
}
```

Config files searched in order: `buddy.config.ts`, `buddy.config.js`, `.buddy.config.ts`, `.buddy.config.js`

### Plugin System
Plugins can register commands, add hooks (beforeCommand/afterCommand):
```typescript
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

## Interactive Mode
When buddy is invoked with no arguments on an interactive TTY, it shows a select menu:
- Start development server
- Build for production
- Run tests
- List all commands
- Run health checks
- Show system information
- Show help
- Exit

---

## Adding Custom Commands

### Method 1: Drop a file in `app/Commands/` (preferred)

Every `.ts` file there is a command - no registration, no generated file.
Nested directories work too (`app/Commands/Archive/Run.ts`).

```typescript
// app/Commands/Inspire.ts
import { defineCommand } from '@stacksjs/cli'

// Declarative: `options` is inferred from the flags declared above it.
export default defineCommand({
  name: 'inspire',
  description: 'Display inspirational quote',
  aliases: ['insp'],
  options: {
    '--two, -t': { description: 'Show two quotes', default: false },
  },
  handle(options) {
    console.log(randomQuote())
    if (options.two)
      console.log(randomQuote())
  },
})
```

```typescript
// Imperative, for a file that registers several commands or uses cli.on()
import { defineCommand } from '@stacksjs/cli'

export default defineCommand((buddy) => {
  buddy.command('inspire', 'Display inspirational quote').action(() => {})
  buddy.command('inspire:two', 'Two quotes').action(() => {})
})
```

A command file can also configure itself with named exports:

```typescript
export const aliases = ['emails', 'mail'] // extra aliases
export const enabled = false              // keep the file, hide the command
```

### Method 2: `app/Commands.ts` (optional overlay)

Only worth keeping to control listing order, or to alias/disable a command
without editing its file. Files it does not mention still load.

```typescript
// app/Commands.ts
import { defineCommands } from '@stacksjs/cli'

export default defineCommands({
  'inspire': 'Inspire',                                                    // maps to app/Commands/Inspire.ts
  'deploy-hooks': { file: 'DeployHooks', enabled: true, aliases: ['dh'] }, // with options
  'disabled-cmd': { file: 'Disabled', enabled: false },                    // disabled command
})
```

### Method 3: buddy.config.ts
```typescript
// buddy.config.ts
export default {
  commands: [
    (cli) => {
      cli.command('custom', 'My custom command').action(() => console.log('Hello'))
    },
  ],
  aliases: {
    'r': 'release',
    'dep': 'deploy',
  },
}
```

---

## Project Health & Hygiene (`buddy doctor`)

`./buddy doctor` audits both runtime readiness (Bun, SQLite, `APP_KEY`, database/cache/queue/mail probes, migration ledger, free dev ports, framework default parity) and static project hygiene:

- **Route hygiene**: flags multi-line inline route handlers in `routes/*.ts`, dead commented-only scaffold files (such as unused `routes/users.ts`), unthrottled public auth/password POST routes, and relative `../storage/framework/defaults` imports in `routes/*.ts` or `app/Routes.ts`.
- **Test setup**: warns when `tests/setup.ts` calls legacy `setupTestEnvironment()` instead of `await bootTestEnvironment()`.
- **Dependency hygiene**: warns on `devDependencies` overlapping with `better-dx`, Bun `catalog:` protocol entries, missing `linker = "hoisted"` in `bunfig.toml`, or scaffold placeholder metadata in `package.json`.
- **Native shims**: warns when `app/Support/` or `resources/data/` carries local shims (`authCookie.ts`, `signup-guard.ts`, `health.ts`, `connect-return.ts`) that duplicate `@stacksjs/auth/cookie`, `@stacksjs/forms/spam`, `route.health()`, or `@stacksjs/hq/connect-return`.
- **Auto-imports parity**: verifies every `@stacksjs/defaults/*` export in `storage/framework/auto-imports/*.ts` exists in the installed `@stacksjs/defaults` package so stale barrels after upgrades are caught immediately.

---

## Disclosed References

Load these reference files only when the task touches their scope:

- [Buddy CLI Command Catalog](references/command-catalog.md) - Detailed flags and options for dev, build, DB, make:*, generate, env, cloud, DNS, mail, lint, maintenance, and other commands (Development Commands, Build Commands, Database Commands, Code Generation (make:*), Code Generation (generate), Environment Management, Cloud & Deployment, Domain & DNS, Email / Mail Commands, Code Quality, Project Management, Maintenance Mode, Other Commands).

## Gotchas
- Application commands go in `app/Commands/`, framework commands in `storage/framework/core/buddy/src/commands/`
- The `buddy` file at root is a shell script that picks a usable Bun and runs the project's CLI entry: vendored `storage/framework/core/buddy/src/cli.ts` first, then `@stacksjs/buddy` from `node_modules`, then from `pantry`. `projectCliEntry()` in `@stacksjs/path` looks in the same places in the same order, and `buddy/tests/launcher.test.ts` fails when the two disagree
- `--project` is read by the launcher, before the command runs, and only for built-in commands. An application command's own `--project` is passed through untouched. `build`, `make`, `preview`, `serve`, `serve:api` and `share` use `-p` for something else, so only the long form selects a project there
- `buddy dev:admin` (alias: `dev:dashboard`) becomes the admin panel server (the CLI process is replaced) instead of waiting beside it
- Commands are lazy-loaded with a 5-second timeout per command to prevent startup hangs
- The `list` command loads ALL commands to display them
- When no command matches, the CLI loads only `version` for minimal overhead
- APP_KEY is auto-generated if not set (except for commands in the skipAppKeyCheck list)
- `buddy dev` with custom APP_URL starts a reverse proxy (rpx) that handles SSL certificates via `~/.stacks/ssl/`
- `dev:frontend` has aliases `dev:pages` and `dev:views`
- `dev:admin` has alias `dev:dashboard`
- `dev:system-tray` has alias `dev:tray`
- `build` with no flags defaults to building the Stacks framework (`--stacks`)
- `cloud:remove` handles stuck CloudFormation stacks by creating temporary IAM roles with AdministratorAccess
- `mail:*` commands load AWS credentials from `.env.production` and `~/.aws/credentials`
- `share` uses localtunnel and auto-starts companion dev servers (API, docs) for frontend shares
- `buddy config:publish [name]` publishes app-safe copies of defaults-only config files into `config/` (fresh `--minimal` apps omit optional configs until published or installed)
- `buddy route:list` prints every mounted route, one per line when piped. Narrow it with `--path auth`, `--method POST` or `--name`. `buddy list -f queue` does the same for commands.
- Application commands in `app/Commands/` automatically boot the application before executing; `buddy route:list` and `buddy schedule:list` reflect the live booted app
- Console listeners can be registered via `app/Listeners/Console.ts`
