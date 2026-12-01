---
name: stacks-buddy
description: Use when working with the Stacks CLI (buddy/bud/stacks) - understanding every command with its flags and options, adding custom commands, the make:* scaffolding commands, development server commands, build commands, deployment commands, email/mail commands, environment management, or domain/DNS commands. Covers @stacksjs/buddy and all CLI command files.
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

buddy dashboard [project]      # open a project's dashboard, started in the background if needed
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
that project's own `./buddy dev:dashboard`, on a port reserved for that project.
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

## Development Commands

### `buddy dev [server]` - Start development server(s)
```bash
buddy dev                    # start ALL dev servers (frontend, API, docs, dashboard) + reverse proxy
buddy dev frontend           # frontend only (positional arg)
buddy dev api                # API only
buddy dev docs               # documentation only
buddy dev dashboard          # dashboard only
buddy dev desktop            # desktop only
buddy dev system-tray        # system tray only
buddy dev -f/--frontend      # frontend only (flag)
buddy dev -a/--api           # API only
buddy dev -c/--components    # components dev server
buddy dev -d/--dashboard     # dashboard only
buddy dev -k/--desktop       # desktop only
buddy dev -o/--docs          # docs only
buddy dev -s/--system-tray   # system tray only
buddy dev -i/--interactive   # interactive server selection menu
buddy dev -l/--with-localhost # include localhost URL in output
buddy dev --browser          # open the browser app instead of a configured native window
buddy dev --site             # open the marketing site instead of the detected app entry
buddy dev --detach           # outlive the shell: nohup ./buddy dev --frontend --detach &
buddy dev -p/--project [name]
buddy dev --verbose
```

When `config/app.ts` defines `appPath` (for example, `/dashboard`), plain
`buddy dev` treats it as the primary application URL. Set `devLaunch: 'native'`
for a desktop app to open that URL in a Craft window by default. Use
`buddy dev --browser` to open the application in a browser or `buddy dev --site`
to force the marketing homepage for that session. Without `appPath`, Buddy
detects common application views and falls back to `/` for site-only projects.
Set `STACKS_DEV_NO_OPEN=1` when the browser should remain closed.

Sub-commands with aliases:
```bash
buddy dev:components         # component library dev server
buddy dev:docs               # documentation dev server
buddy dev:desktop            # desktop app dev server
buddy dev:native             # equivalent native desktop app flow
buddy dev:api                # API dev server
buddy dev:frontend           # frontend dev server (aliases: dev:pages, dev:views)
buddy dev:dashboard          # dashboard dev server (alias: dev:admin)
buddy dev:system-tray        # system tray dev server (alias: dev:tray)
```

When running `buddy dev` with no flags (all servers), it:
1. Prints Vite-style output showing all server URLs
2. Sets `STACKS_PROXY_MANAGED=1` env var
3. Starts frontend, API, docs, dashboard servers in parallel
4. If APP_URL has a custom domain, starts reverse proxy (rpx) for HTTPS with subdomains
5. Uses environment variables: `PORT` (default 3000), `PORT_API` (3008), `PORT_DOCS` (3006), `PORT_ADMIN` (3002)
6. Cleans up child processes on SIGINT/SIGTERM via `process.kill(0, 'SIGKILL')`

Reverse proxy (rpx):
- Proxies `localhost:PORT -> domain`, `localhost:PORT_API -> api.domain`, etc.
- SSL certs stored at `~/.stacks/ssl/`
- Only starts when APP_URL is set to a custom domain (not localhost)

---

## Build Commands

### `buddy build [type]` - Build for production
```bash
buddy build                  # defaults to building stacks framework
buddy build components       # positional: component library
buddy build vue              # Vue components
buddy build web-components   # web components
buddy build functions        # function library
buddy build views            # frontend views
buddy build docs             # documentation
buddy build buddy            # CLI binary
buddy build cli              # CLI binary (alias for buddy)
buddy build stacks           # framework
buddy build server           # Docker image
```

Flags:
```bash
buddy build -c/--components        # component library (Vue + Web Components)
buddy build -w/--web-components    # web component library only
buddy build -f/--functions         # function library
buddy build -p/--views/--pages     # frontend views
buddy build -d/--docs              # documentation site
buddy build -b/--buddy             # CLI binary
buddy build -s/--stacks            # framework core
buddy build --server               # Docker image
```

Sub-commands with aliases:
```bash
buddy build:components       # component libraries (alias: prod:components)
buddy build:cli              # CLI binary (alias: prod:cli)
buddy build:server           # Docker image (aliases: prod:server, build:docker)
buddy build:functions        # function library
buddy build:web-components   # web components (aliases: build:wc, prod:web-components, prod:wc)
buddy build:docs             # documentation (aliases: prod:docs, build:documentation, prod:documentation)
buddy build:core             # Stacks core packages
buddy build:desktop          # desktop application (alias: prod:desktop)
buddy build:stacks           # Stacks framework
```

---

## Database Commands

### `buddy migrate` - Run database migrations
```bash
buddy migrate                # run pending migrations (alias: db:migrate)
buddy migrate -d/--diff      # show SQL that would be run without executing
buddy migrate -a/--auth      # also migrate auth tables (oauth_clients, oauth_access_tokens, etc.)
buddy migrate --verbose

buddy migrate:fresh          # drop all tables and re-migrate (alias: db:fresh)
buddy migrate:fresh -s/--seed   # seed after fresh migration
buddy migrate:fresh -a/--auth   # include auth tables
buddy migrate:fresh -d/--diff   # show SQL without running

buddy dns:sync               # create the config/dns.ts records at the registrar
```

Both `migrate` and `migrate:fresh` validate that models exist in `app/Models` or `storage/framework/defaults/app/Models` before running.

### `buddy seed` - Seed database
```bash
buddy seed                   # seed database (alias: db:seed)
buddy seed --verbose
```

---

## Code Generation (make:*)

### `buddy make [type]` - Scaffolding commands

All make commands accept `-n/--name [name]` and `--verbose` flags.

```bash
buddy make:action [name]      # create action in app/Actions/
buddy make:certificate        # generate SSL certificate (alias: make:cert)
buddy make:command [name]     # create CLI command in app/Commands/
  --signature [sig]           # CLI command name
  --description [desc]        # command description
  --register                  # also add an entry to app/Commands.ts (optional)
buddy make:component [name]   # create STX component
buddy make:database [name]    # create database
buddy make:factory [name]     # create model factory (stub)
buddy make:function [name]    # create composable function
buddy make:job [name]         # create background job
  -q/--queue [queue]          # queue name (default: 'default')
  -c/--class                  # class-based job
  -t/--tries [n]              # retry attempts (default: 3)
  -b/--backoff [n]            # backoff delay in seconds (default: 3)
buddy make:auth               # copy the sign-in pages, components and actions into the app
  --api                       # actions only, no pages or components
  -f/--force                  # overwrite the copies the app already has
  --dry-run                   # list the files, copy nothing
buddy make:lang [name]        # create i18n language file
buddy make:migration [name]   # create database migration
buddy make:model [name]       # create data model
buddy make:notification [name]# create notification
  -e/--email                  # email notification (default: true)
  -c/--chat                   # chat notification
  -s/--sms                    # SMS notification
buddy make:policy [name]      # create authorization policy
  -m/--model [model]          # associated model
  --no-register               # skip registering in Gates.ts
buddy make:resource [name]    # create API resource
  -m/--model [model]          # associated model
  -c/--collection             # create collection resource
buddy make:queue-table        # create queue migration
buddy make:stack [name]       # create full stack
buddy make:view [name]        # create page/view (alias: make:page)
```

### Browser extensions

```bash
buddy extension:init
# Chrome + Firefox + Safari starter, including a universal Safari Xcode app

buddy extension:init --target safari --name "My Extension" \
  --bundle-id com.example.MyExtension --team-id TEAM123456 --platform all
buddy extension:build
buddy extension:safari:app --platform all --signed
```

`extension:init` defaults to all three browser targets. Generated views,
scripts, and partials follow the standard `resources/` layout. Selecting Safari
also scaffolds the macOS, iPhone, and iPad container project in the same step.

---

## Code Generation (generate)

### `buddy generate` - Generate artifacts

```bash
buddy generate                     # all artifacts (if no flags, runs invoke)
buddy generate -t/--types          # TypeScript types
buddy generate -e/--entries        # library entry points
buddy generate -w/--web-types      # web-types.json for IDEs
buddy generate -c/--custom-data    # VS Code custom data
buddy generate -i/--ide-helpers    # IDE helpers
buddy generate -c/--component-meta # component meta information
buddy generate -r/--pantry         # regenerate deps.yaml from config/deps.ts
buddy generate -o/--openapi        # OpenAPI specification
buddy generate --core-symlink      # core framework symlink

buddy generate:types               # TypeScript types (alias: types:generate)
buddy generate:entries             # library entry points
buddy generate:web-types           # web-types.json
buddy generate:vscode-custom-data  # VS Code custom data
buddy generate:ide-helpers         # IDE helpers
buddy generate:component-meta      # component meta
buddy generate:pantry-config       # regenerate deps.yaml from config/deps.ts
buddy generate:openapi-spec        # OpenAPI spec (alias: generate:openapi)
buddy generate:migrations          # migration diffs from models (stub)
buddy generate:core-symlink        # core symlink for core developers
```

---

## Environment Management

### `buddy env:*` - Manage environment variables

```bash
buddy env:get [key]              # get specific env var
  -f/--file [file]               # env file path (default: .env)
  --format [json|shell|eval]     # output format (default: json)
  -a/--all                       # get all env vars
  -p/--pretty                    # pretty print
buddy env:set [key] [value]      # set env var
  -f/--file [file]               # env file path
  -fk/--file-keys [path]         # keys file path
  --plain                        # don't encrypt the value
  --stdin                        # read exact value from piped stdin; excludes a value argument
buddy env:encrypt [key]          # encrypt env var(s)
  -f/--file [file]               # env file path
  -fk/--file-keys [path]         # keys file path
  -o/--stdout                    # output to stdout
  -ek/--exclude-key [key]        # key to exclude from encryption
buddy env:decrypt [key]          # decrypt env var(s)
  -f/--file [file]               # env file path
  -fk/--file-keys [path]         # keys file path
  -o/--stdout                    # output to stdout
buddy env:keypair [key]          # generate encryption keypair
  -f/--file [file]               # env file path
  --format [json|shell]          # output format (default: json)
buddy env:rotate [key]           # rotate encryption keys
  -f/--file [file]               # env file path
  -ek/--exclude-key [key]        # key to exclude
  -o/--stdout                    # output to stdout
buddy env:check                  # validate environment configuration
  -f/--file [file]               # env file path
```

`env:check` validates: .env file exists, variable count, APP_KEY presence, encryption keys (DOTENV_PUBLIC_KEY/DOTENV_PRIVATE_KEY), .env.keys file.

---

## Cloud & Deployment

### `buddy deploy` - Deploy to cloud
Handles full deployment workflow: prerequisites check, pantry install, env setup, APP_KEY, provider credentials, domain setup, email DNS records (DKIM, MX, SPF, DMARC), mail user creation.

```bash
buddy deploy [env]             # env is production | staging | development
  --domain <domain>            # override the domain this deploy publishes
  -p/--project [project]       # target a specific project
  --prod                       # deploy to production
  --staging                    # deploy to staging
  --dev                        # deploy to development
  --site <name>                # deploy only this one site to the existing server
  --docker                     # also build an OCI image with pantry and push it
  --dry-run                    # preview the plan, change nothing
  --yes                        # skip confirmation (required from a non-TTY)
  -J/--json                    # machine-readable deployment preview
  --verbose                    # verbose output

buddy deploy:rollback [site]   # activate a preserved release (hetzner/ssh targets)
  --env <environment>          # environment to roll back (default: production)
  --to <release>               # preserved release id to activate
  --dry-run                    # preview without changing the active release
  --verbose                    # verbose output
```

Where it deploys is `cloud.provider` in `config/cloud.ts`: `'aws'` (default, CloudFormation),
`'hetzner'` (provision a server, then deploy over SSH), or `'ssh'` (a host you already own).
`CLOUD_PROVIDER` overrides the config value.

### `buddy server:*` - An SSH deploy target
For `cloud.provider: 'ssh'`, a Linux box you already own. The `raspberry-pi` profile tunes the
bootstrap for a small single-board computer.

```bash
buddy server:flash        # write an OS image to an SD card or USB disk
  --os <name>             # raspberry-pi-os-lite (default), raspberry-pi-os, ubuntu-24.04, ubuntu-26.04
  --device <path>         # the whole disk to write to, e.g. /dev/disk4
  --list                  # list writable disks and exit
  --dry-run               # say what would happen without writing
  --yes                   # skip the confirmation
buddy server:first-boot   # write cloud-init user-data to the mounted boot partition
  --hostname <name>       # the board's hostname
  --user <name>           # the login user cloud-init creates
buddy server:doctor       # preflight over SSH: arch, OS, memory, disk, sudo, clock, HTTPS
buddy server:setup        # adopt and bootstrap the host (bun, rpx, systemd units)
buddy server:trust        # install the box's local CA here, or emit a .mobileconfig
```

Then `buddy deploy --prod` behaves exactly as it does for Hetzner. Connection details come from
`ssh.hosts` in `config/cloud.ts`, or from `TS_CLOUD_SSH_HOST`, `TS_CLOUD_SSH_USER`,
`TS_CLOUD_SSH_PORT` and `TS_CLOUD_SSH_KEY`, which win over the config. A host on a private address
publishes no DNS and requests no certificate; `TS_CLOUD_SSH_PUBLISH_DNS=1` forces publishing on
and `0` forces it off.

### `buddy cloud` - Cloud management
```bash
buddy cloud --ssh              # SSH into cloud via SSM (alias: --connect)
buddy cloud --diff             # show infrastructure changes (local vs deployed CloudFormation template)
buddy cloud --invalidate-cache # invalidate CloudFront CDN cache
  --paths [paths]              # specific paths to invalidate (default: /*)

buddy cloud:add --jump-box     # check for the jump box infrastructure.jumpBox declares (buddy deploy creates it)
buddy cloud:remove             # remove cloud infrastructure (aliases: cloud:destroy, cloud:rm, undeploy)
  --jump-box                   # check for the jump box, say how to drop it from the stack
  --force                      # force deletion
  --yes                        # skip confirmation
buddy cloud:optimize-cost      # check optional resources (jump-box) that can be dropped
buddy cloud:cleanup            # clean up retained resources after stack deletion
# Cleans: S3 buckets, Lambda functions, CloudWatch logs,
# Parameter Store, VPCs, Subnets, CDK remnants, IAM users
buddy cloud:invalidate-cache   # invalidate CloudFront cache
  --paths [paths]              # paths to invalidate
buddy cloud:diff               # show deployed vs local template diff
```

`cloud:remove` uses `undeployStack()` from `storage/framework/core/actions/src/deploy` and handles stuck stacks by creating temporary IAM roles.

---

## Domain & DNS

### `buddy domains:*` - Domain management
```bash
buddy domains:purchase <domain>     # purchase via Route 53
  --years <n>                       # registration years (default: 1)
  --privacy                         # privacy protection (default: true)
  --auto-renew                      # auto-renew (default: true)
  --first-name/--last-name/etc.     # registrant contact (reads from config.dns.contactInfo)
  --admin-*/--tech-*                # admin/tech contact overrides
  --privacy-admin/--privacy-tech/--privacy-registrant
  --contact-type <type>             # default: 'person'
buddy domains:add <domain>          # add domain you own to cloud
buddy domains:remove <domain>       # remove domain from cloud
  --yes                             # skip confirmation
```

### `buddy dns [domain]` - DNS query tool (uses @stacksjs/dnsx)
```bash
buddy dns [domain]                  # query DNS (defaults to APP_URL)
buddy dns -q/--query <query>        # host to query
buddy dns -t/--type <type>          # record type: A, MX, NS, etc. (default: A)
buddy dns -n/--nameserver <ns>      # custom nameserver
buddy dns --class <class>           # network class: IN, CH, HS
buddy dns -U/--udp                  # DNS over UDP
buddy dns -T/--tcp                  # DNS over TCP
buddy dns -S/--tls                  # DNS over TLS
buddy dns -H/--https               # DNS over HTTPS
buddy dns -1/--short                # short mode
buddy dns -J/--json                 # JSON output
```

---

## Email / Mail Commands

### `buddy email:*` - Email management (SES/S3 based)
```bash
buddy email                  # list available email commands
buddy email:verify           # check SES domain verification, show DKIM records
buddy email:test [recipient] # send test email via SES
buddy email:list             # list configured mailboxes from config/email.ts
buddy email:logs             # view CloudWatch email processing logs
  -n/--lines <count>         # number of log lines (default: 20)
buddy email:status           # show email server deployment status via CloudFormation
buddy email:inbox [mailbox]  # view inbox emails from S3 bucket
  -n/--limit <count>         # number of emails (default: 20)
  --raw <id>                 # show raw .eml content
  --bucket <name>            # S3 bucket override
buddy email:reprocess        # reprocess raw emails from S3 into mailbox structure
  --bucket <name>            # S3 bucket override
  --prefix <prefix>          # S3 prefix (default: inbox/)
  --domain <domain>          # email domain (default: stacksjs.com)
```

Email inbox reads from S3 in two strategies:
1. `mailboxes/{domain}/{user}/inbox.json` (processed inbox)
2. Falls back to raw emails in `inbox/` or `incoming/` prefixes

### `buddy mail:*` - Mail server management
```bash
buddy mail:user:add <email>       # add mail user to DynamoDB
  --password <password>           # user password (auto-generated if not provided)
buddy mail:user:list              # list all mail users from DynamoDB
buddy mail:user:delete <email>    # delete mail user
buddy mail:proxy                  # start local IMAP proxy for Mail.app
  --port <port>                   # IMAP proxy port (default: 1993)
  --api <url>                     # mail API URL (auto-detected from CloudFormation)
buddy mail:test                   # test mail API connection
buddy mail:credentials [email]    # show SMTP credentials
buddy mail:logs                   # show mail server logs from EC2 via SSM
  -n/--lines <count>              # number of lines (default: 50)
  -f/--follow                     # follow log output (poll every 5s)
  --filter <pattern>              # filter by pattern (AUTH, LOGIN, error, etc.)
buddy mail:status                 # show mail server service/ports/memory via SSM
buddy mail:port25:request         # request port 25 unblock
  --provider <aws|hetzner>        # cloud provider (default: aws)
  --instance-id <id>              # EC2 instance ID (auto-detected)
  --elastic-ip <ip>               # Elastic IP
  --rdns <hostname>               # reverse DNS hostname
  --use-case <text>               # use case description
buddy mail:port25:status          # check outbound port 25 status
  --provider <aws|hetzner>        # cloud provider (default: aws)
buddy mail:server                 # start SMTP relay server
  --port <port>                   # SMTP port (default: 587)
```

---

## Code Quality

### `buddy lint` - Lint codebase (uses pickier)
```bash
buddy lint                   # lint project (runs pickier in lint mode)
buddy lint -f/--fix          # auto-fix lint errors
buddy lint:fix               # auto-fix (standalone command)
buddy format                 # format code
  -w/--write                 # write changes (default when no flags)
  -c/--check                 # check formatting only
buddy format:check           # check formatting without changes
```

Internal implementation: runs `bunx --bun pickier run --mode lint --config ./pickier.config.ts` (with `--fix` when requested).

### `buddy test` - Run test suite
```bash
buddy test                   # run all tests
buddy test -f/--feature      # feature tests only
buddy test -u/--unit         # unit tests only
buddy test:unit              # unit tests (standalone)
buddy test:feature           # feature tests (standalone)
buddy test:ui                # tests in browser
buddy test:types             # typecheck (alias: typecheck)
```

---

## Project Management

```bash
buddy fresh                  # reinstall dependencies
buddy install                # install deps
buddy install --frozen-lockfile --ignore-scripts  # verify the locked install without lifecycle scripts
buddy clean                  # remove node_modules
buddy outdated               # check outdated deps
buddy add <stack>            # install a registered stack scaffold

buddy upgrade                # upgrade Stacks framework (alias: update)
  -V/--version <version>     # install specific version (e.g., 0.70.23)
  --canary                   # upgrade to canary build
  --stable                   # switch to stable release
  -f/--force                 # force re-download
  --dry-run                  # preview; marks any (downgrade) a real run refuses
  --allow-downgrade          # accept a release older than the app's own pins
buddy upgrade:all            # upgrade framework + dependencies + Bun + binary
buddy upgrade:dependencies   # upgrade dependencies (alias: upgrade:deps)
buddy upgrade:bun            # upgrade Bun runtime
buddy upgrade:shell          # upgrade shell integration (Oh My Zsh)
buddy upgrade:binary         # upgrade stacks binary (requires sudo)
```

---

## Maintenance Mode

```bash
buddy down                   # put app in maintenance mode
  --message [msg]            # maintenance message
  --retry [seconds]          # retry-after header value
  --secret [token]           # bypass token (access via: your-app.com/{token})
  --allow [ip...]            # allowed IP addresses
  --redirect [url]           # redirect all requests
  --status [code]            # HTTP status code (default: 503)
buddy up                     # bring app out of maintenance mode
buddy status                 # check maintenance status (alias: maintenance:status)
```

Uses `@stacksjs/server` module's `down()`, `up()`, `isDownForMaintenance()`, `maintenancePayload()` functions.

---

## Other Commands

```bash
buddy about                  # display Stacks version, Bun/Node versions, OS, environment
buddy ai:context             # compact deterministic project context for coding models
  -J/--json                  # versioned machine-readable contract
  -o/--output [path]         # write to a file instead of stdout
  --max-chars [characters]   # prompt payload character budget (default: 4000)
  --model [model]            # model family for heuristic token estimates
buddy doctor                 # health checks (Bun version, Node, package.json, .env, APP_KEY, mail DNS, forms their action's rules refuse)
buddy tinker                 # interactive REPL with Stacks preloaded
  -e/--eval [expr]           # evaluate expression and exit
  --print [expr]             # evaluate, print, and exit
  --no-banner                # skip welcome banner
  --preload [modules]        # comma-separated modules to preload
buddy key:generate           # generate and set APP_KEY
buddy commit                 # conventional commit helper (uses runCommit from @stacksjs/actions)
buddy changelog              # generate CHANGELOG.md
  -q/--quiet                 # minimal output
  -d/--dry-run               # preview without writing
buddy release                # release new version via GitHub Actions
  --dry-run                  # preview without releasing
  --bump <type>              # non-interactive bump, including build, calendar, or x.y.z
  --preid <identifier>       # prerelease channel, for example beta or rc
buddy release:ios            # iOS build: regenerate the project, commit, tag v<version>-build.<n>, push
                             # ios.testFlightDelivery 'upload': also archive, sign and upload it (no Xcode Cloud)
  --bump <type>              # build (default) | patch | minor | major | x.y.z
  --notes <text>             # What to Test instead of the generated notes (also --notes-file, RELEASE_NOTES, config/mobile.ts release.notes)
  --wait [minutes]           # wait for the build in App Store Connect, then set What to Test there too (default on for an upload)
  --keep-builds <n>          # TestFlight builds kept besides the new one
  --dry-run                  # print the tag, the notes and the GitHub release
buddy release:testflight [tag] # finish tester delivery for a tag; uploads its retained IPA first when an upload stopped short
buddy release:testers        # make ios.testFlightTesters testers of ios.testFlightGroups (--dry-run reports only)
buddy release:testers --invite <email> --first-name <n> --last-name <n>   # owner-approved team invitation, this app only
buddy release:notes [tag]    # a mobile tag's tester notes (--play: 500 chars for Google Play, --markdown, --testflight: set them in App Store Connect)
buddy release:github [tag]   # create the GitHub release for a pushed tag
buddy route                  # route management
buddy share [type]           # share local dev server via public tunnel (localtunnel)
  -p/--port <port>           # local port
  --server <url>             # tunnel server (default: api.localtunnel.dev)
  --subdomain <name>         # request specific subdomain
# Supports: frontend, api, backend, admin, dashboard, desktop, docs
# Auto-starts companion services (API, docs) for frontend shares
buddy search                 # search engine operations
buddy configure              # configure project
buddy create                 # create new project
buddy completion [shell]     # shell completion (bash/zsh/fish)
buddy ports                  # the ports this project's servers use
  -c/--check                 # which of them are free and which are in use
buddy ports:list             # same list
buddy ports:check            # which of this project's ports are free or in use
buddy setup                  # ensure project is set up correctly (alias: ensure)
  --skip-aws                 # skip AWS configuration
  --skip-keygen              # skip APP_KEY generation
buddy setup:ai [provider]    # wire up an AI coding agent (alias: ai:setup)
  provider                   # claude | codex | cursor | copilot | gemini (prompts if omitted)
  --copy                     # copy the agent files instead of symlinking them
  --force                    # overwrite generated files (never AGENTS.md)
buddy setup:ssl              # setup SSL certs + hosts file (alias: ssl:setup)
  -d/--domain [domain]       # custom domain (defaults to APP_URL)
  --skip-hosts               # skip hosts file modification
  --skip-trust               # skip certificate trust
buddy setup:oh-my-zsh        # enable Oh My Zsh integration
buddy telemetry              # telemetry management
buddy list                   # list all available commands
buddy version                # display version (flags: --version, -v)
buddy saas                   # SaaS management
buddy hq:connect [services]  # connect to HQ services, write keys to .env (--no-open, --no-verify)
buddy hq:status              # usage against each connected HQ service's allowance
buddy sms                    # SMS commands
buddy phone                  # phone commands
buddy http                   # HTTP commands
buddy auth                   # auth commands
buddy queue                  # queue management
buddy schedule               # schedule management
buddy package                # package management
buddy projects               # the Stacks projects on this machine (see "One buddy for every project")
buddy prepublish             # pre-publish checks
buddy stacks                 # Stacks framework commands (registered as 'stack' in lazy-commands)
```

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

## Gotchas
- Application commands go in `app/Commands/`, framework commands in `storage/framework/core/buddy/src/commands/`
- The `buddy` file at root is a shell script that picks a usable Bun and runs the project's CLI entry: vendored `storage/framework/core/buddy/src/cli.ts` first, then `@stacksjs/buddy` from `node_modules`, then from `pantry`. `projectCliEntry()` in `@stacksjs/path` looks in the same places in the same order, and `buddy/tests/launcher.test.ts` fails when the two disagree
- `--project` is read by the launcher, before the command runs, and only for built-in commands. An application command's own `--project` is passed through untouched. `build`, `make`, `preview`, `serve`, `serve:api` and `share` use `-p` for something else, so only the long form selects a project there
- `buddy dev:dashboard` becomes the dashboard server (the CLI process is replaced) instead of waiting beside it
- Commands are lazy-loaded with a 5-second timeout per command to prevent startup hangs
- The `list` command loads ALL commands to display them
- When no command matches, the CLI loads only `version` for minimal overhead
- APP_KEY is auto-generated if not set (except for commands in the skipAppKeyCheck list)
- `buddy dev` with custom APP_URL starts a reverse proxy (rpx) that handles SSL certificates via `~/.stacks/ssl/`
- `dev:frontend` has aliases `dev:pages` and `dev:views`
- `dev:dashboard` has alias `dev:admin`
- `dev:system-tray` has alias `dev:tray`
- `build` with no flags defaults to building the Stacks framework (`--stacks`)
- `cloud:remove` handles stuck CloudFormation stacks by creating temporary IAM roles with AdministratorAccess
- `mail:*` commands load AWS credentials from `.env.production` and `~/.aws/credentials`
- `share` uses localtunnel and auto-starts companion dev servers (API, docs) for frontend shares
- Console listeners can be registered via `app/Listeners/Console.ts`
