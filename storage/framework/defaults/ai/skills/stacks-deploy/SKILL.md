---
name: stacks-deploy
description: Use for deploying Stacks apps - AWS, Hetzner, or SSH targets, build-to-deploy hooks, server vs serverless, previews, and rollback. Covers buddy deploy and config/cloud.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, AWS / Hetzner / any 64-bit Debian or Ubuntu host over SSH
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Deployment

The deployment workflow for Stacks applications.

## Deploy Targets

`cloud.provider` in `config/cloud.ts` decides where `buddy deploy` ships. `CLOUD_PROVIDER` in the
environment overrides it. With neither set, the provider is `aws`.

| `cloud.provider` | Target | What the deploy does |
|---|---|---|
| `'aws'` (default), `mode: 'server'` | One EC2 instance | Provisions the instance through the ts-cloud AWS driver, then deploys to it over SSM |
| `'aws'`, `mode: 'serverless'` | AWS | Generates infrastructure, creates or updates a CloudFormation stack |
| `'hetzner'` | Hetzner Cloud | Provisions the server through the Hetzner API, then deploys over SSH |
| `'ssh'` | A host you already own | Adopts and bootstraps the host over SSH, then deploys to it |
| `'fly'` | Fly.io Machines | Builds `storage/framework/Dockerfile`, pushes it to `registry.fly.io`, rolls the Machines under their leases |

Read the repo's own `config/cloud.ts` before assuming a target. This repo uses `'hetzner'`.

Server mode (the default `mode`) is one box on every provider: Hetzner, `ssh` and AWS share the box
pipeline, with a release tarball per site, systemd units, the declared `managedServices` and the
rpx gateway in front. Hetzner and `ssh` are reached over SSH; an EC2 instance is booted without a
key pair and reached over SSM, as the role `<slug>-<environment>-box` the deploy creates for it:
the agent's policy and read access to the app's own releases. Serverless AWS is a different
pipeline entirely, and the CloudFormation path refuses a server-mode config.

## Quick Deploy

```bash
buddy deploy
```

Preview the complete environment-aware plan before changing anything:

```bash
buddy deploy --plan           # the same preview as --dry-run
buddy deploy --dry-run
buddy deploy staging --dry-run
buddy deploy --dry-run --site docs
buddy deploy --dry-run --json
```

The preview uses the same environment transformation and ts-cloud site classification as a real
deploy. It names the pipeline (box or CloudFormation), lists the sites and, for a box, the managed
services it installs, then reports the ordered validation, infrastructure, build, package, release, runtime,
gateway, DNS, TLS, and optional container operations. It exits before prerequisite setup, builds,
packaging, hooks, provider calls, persistence, DNS, TLS, or service restarts. The JSON form emits
a versioned `STACKS_DEPLOY_PREVIEW_JSON=` line for API and tool consumers.

## Deployment Prerequisites

Automated production deployments on GitHub Actions and ReviewOS require a full provider
commit SHA and branch ref. Before prerequisite setup, Buddy verifies the checkout against
that SHA and accepts an unchanged origin head directly. If the head moved, Buddy fetches
the branch from `origin` (FETCH_HEAD only), completes shallow history and requires the
commit to be on it. Unavailable or still-shallow history stops deployment. Before shipping over SSH it
reads the release each site's `current` link serves and stops only when production
already runs a commit that landed after this one, so a deploy never goes backwards. A
verified commit newer than production deploys even when the head has moved on: requiring
the exact head starved production whenever pushes outpaced CI. A commit off the branch
(force-pushed away), a tag/PR ref, missing metadata, an unavailable remote or an
unreadable box stops the deployment. Ordinary manual deployments and staging deployments
keep their existing behavior; dry-run previews remain read-only.

**AWS server mode** (`provider: 'aws'`, `mode: 'server'`)

1. AWS credentials: `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, `AWS_PROFILE`, or `~/.aws/credentials`
2. Credentials that may create IAM roles and instance profiles, because the deploy creates the
   box's role. `infrastructure.compute.server.iamInstanceProfile` names a profile of your own
   instead; `docs/compliance/infrastructure.md` lists what it must allow
3. `cloud.attachTo` is not supported on AWS yet, and the mail tenant is only reconciled on a mail
   server named by `email.server.attachTo` (its script carries passwords, which SSM would keep)

**AWS serverless** (`provider: 'aws'`, `mode: 'serverless'`)

1. **AWS credentials configured**: `buddy configure:aws`
2. **APP_KEY generated**: `buddy key:generate` (must be colon-separated format)
3. **APP_URL set** in `.env`
4. **Team configured** in `config/team.ts`

**Hetzner** (`provider: 'hetzner'`)

1. `HCLOUD_TOKEN` in the environment, or `hetzner.apiToken` in `config/cloud.ts`
2. `~/.ssh/id_ed25519.pub` on the machine deploying: the driver registers it on the server

**SSH** (`provider: 'ssh'`)

1. A host in `ssh.hosts`, or `TS_CLOUD_SSH_HOST` in the environment
2. A key that reaches it, and passwordless sudo when the user is not root
3. `buddy server:doctor` clean

**Fly.io** (`provider: 'fly'`)

1. `FLY_API_TOKEN` (an org token lets the first deploy create the app)
2. Docker where the deploy runs, for the image build and push
3. `fly.*` in `config/cloud.ts`: `regions`, `count`, `vm`, `volume`, `hostnames`. Every `.env.<env>`
   value becomes a Fly secret. A deploy never destroys Machines; extras are reported.

## Preview deployments (Hetzner and `ssh`)

`buddy deploy:preview pr-123` is constrained to one self-contained server runtime with relative
SQLite/local state. Before publication scripts, host discovery, hooks, builds, state writes or the
attach deploy, a bounded preflight checks the cloud configuration and actual final merged site env.
It refuses multiple runtimes/API dependencies, managed/external databases, Redis credentials or
unsupported state adapters, external writable storage, absolute/traversing/symlinked source or
state paths, explicit shared targets, custom hooks/build/preStart commands and background workers.
Selecting `cloud.previews.site` does not bypass the topology check.

Runtime eligibility and default selection use ts-cloud's native classification: the sole
`server-app` is selected even after bucket/static sites with stale `start`/`port` fields. An explicit
`cloud.previews.site` must name that runtime; selecting bucket/static sites refuses before effects.
A `proxyTo` upstream cannot qualify through stale server fields. Native scheduler inference from
`app/Scheduler.ts`, inherited CDN policy and enabled explicit `config/email.ts` provisioning also refuse before publication.
An effective `scheduler: false` or email `server.enabled: false` remains an opt-out. Accepted
previews run with ancillary reconciliation disabled: no inferred scheduler, management dashboard,
app-wide DNS records, CDN, R2, Workers, mail tenant/health/DNS or mailbox credential persistence.
Only the preview site's ordinary gateway, address DNS and TLS publication remain enabled.

Accepted configurations use their own tenant slug (`<slug>-pr-123`) on the app's box at
`pr-123.<cloud.previews.domain | PREVIEW_DOMAIN>`; relative SQLite keeps the existing preview-scoped
persistent target. `--base staging` selects the staging box. `deploy:preview pr-123 --remove` retains
the existing exact-name services/files/DNS behavior, including removal of preview shared data.

The command requires a completely readable/decryptable `.env.preview` before cloud config
reload. Shared CLI startup can already evaluate app config; the native env reader expands ambient
variables and command substitutions. **This is not strict secret provenance:** ambient variables remain available
to config/build code, and site env overrides file values. The guard catches known dangerous final
settings; it cannot prove hardcoded adapter settings or arbitrary trusted application code safe.
An isolated config/build environment and an explicit multi-site/database/Redis/storage ownership
policy remain pending. Different passwords, env prefixes or file existence do not establish
isolation. Never use this command to preview a managed PostgreSQL web/API application yet.

New apps ship `.github/workflows/preview.yml` (same-repo PRs only; needs `DEPLOY_SSH_KEY`,
`DOTENV_PRIVATE_KEY_PREVIEW`, `vars.PREVIEW_DOMAIN`); that workflow does not bypass these limits.

## Deployment Flow

**AWS serverless**

1. **Validation**: checks APP_KEY format, AWS region, app URL, team config
2. **Build**: compiles application for production
3. **Infrastructure**: generates CloudFormation template via ts-cloud
4. **Failover replicas** (only when a bucket sets `failover`): creates each replica bucket in its
   region before the stack, since the stack cannot and its replication rule needs it
5. **Deploy**: creates or updates the CloudFormation stack
   - Capabilities: CAPABILITY_IAM, CAPABILITY_NAMED_IAM
   - OnFailure: ROLLBACK
   - Tags: Environment, Project, ManagedBy
6. **Failover access**: lets the new distribution read each replica, then copies across objects
   that predate replication

**Hetzner, SSH and AWS server mode**

1. **Validation**: same prerequisite checks, plus the ts-cloud persistent-state capability check
2. **Infrastructure**: Hetzner creates or reuses the server; AWS creates or reuses the EC2 instance;
   SSH checks and bootstraps the host
3. **Build and package**: builds each site, packages a release tarball
4. **Release**: copies over SSH, installs systemd units, restarts, preserves the prior release
5. **Gateway**: writes `/etc/rpx/sites.d/<slug>.json`
6. **DNS and TLS**: reconciles A records and issues certificates, when publishing is allowed

## The LAN rule (`provider: 'ssh'` only)

An SSH host on a private address publishes no DNS, requests no Let's Encrypt certificate, skips
the CDN and skips mail reconciliation. It prints the LAN URLs instead.

Private means RFC1918, `100.64/10` CGNAT, loopback, link-local, IPv6 unique-local or link-local,
a `.local` / `.internal` / `.lan` / `.intranet` / `.home.arpa` name, or a bare single-label
hostname. Publishing an A record for `192.168.1.42` would point every visitor's browser at
whatever occupies that address on their own network, and an ACME challenge cannot reach a host
the internet cannot route to.

To publish: give the host a routable address, forward 80 and 443 to it, declare a domain on a
site, and set `ssh.publicIp` (`'auto'` discovers it at deploy time). `TS_CLOUD_SSH_PUBLISH_DNS=1`
forces publishing on for a host behind a port forward the deploy cannot see; `0` forces it off.

## Deploy Hooks (cloud/deploy-script.ts)

```typescript
export default {
  beforeDeploy({ environment, region }) {
    // Build assets, run tests, send notifications
    console.log(`Deploying to ${environment} in ${region}`)
  },

  afterDeploy({ environment, region, outputs }) {
    // Cache warming, smoke tests, database seeding
    console.log('Public IP:', outputs.PublicIp)
    console.log('DNS:', outputs.DNS)
    console.log('Endpoint:', outputs.Endpoint)
  }
}
```

## Deployment Modes

Modes apply to the AWS target.

### Server Mode (default)
- EC2 instances with ALB
- Best for: full-stack apps, WebSocket support, persistent connections
- Config: `config/cloud.ts` → `mode: 'server'`

### Serverless Mode
- Lambda + API Gateway + CloudFront
- Best for: API-only, cost optimization, auto-scaling
- Config: `config/cloud.ts` → `mode: 'serverless'`

## First Deployment Checklist

```bash
# 1. Configure the provider
buddy configure:aws          # aws
# hetzner: set HCLOUD_TOKEN
# ssh:     buddy server:doctor, then buddy server:setup

# 2. Generate app key
buddy key:generate

# 3. Set environment variables
buddy env:set APP_URL https://myapp.com
buddy env:set APP_ENV production

# 4. Review cloud config
# Edit config/cloud.ts

# 5. Preview, then deploy
buddy deploy --dry-run
buddy deploy
```

## CLI Commands

```bash
buddy deploy [env]            # deploy; env is production | staging | development
buddy deploy --prod           # same, by flag (--staging, --dev)
buddy deploy --dry-run        # preview without changing anything
buddy deploy --site <name>    # deploy one site to the existing server
buddy deploy --domain <d>     # override the domain this deploy publishes
buddy deploy --yes            # skip confirmation (required in CI)
buddy deploy:rollback [site]  # activate a preserved release (--env, --to, --dry-run)
buddy server:doctor           # preflight an ssh host
buddy server:setup            # adopt and bootstrap an ssh host
buddy cloud --diff            # preview infrastructure changes before deploying
buddy cloud --ssh             # SSH into deployed server
buddy cloud:remove            # tear down infrastructure (alias: undeploy)
buddy cloud:cleanup           # clean retained resources
buddy cloud:targets --json    # each deployed site: host, SSH user and key, app path, env file
```

`cloud:targets` is read-only and answers "where does this app run, and how do I
get a shell in it?" from the stack's pinned state plus at most one provider
listing (`--no-remote` skips the listing). It is what a tool that opens a
session in a deployed app starts from, instead of asking for a host and a path.
It needs `@stacksjs/ts-cloud` 0.16.126 or newer and says so on an older one.

## Gotchas

- **The web firewall comes from `security.waf`.** Box deploys run zig-waf in detection mode by default; `config/security.ts` `waf` tunes it (see `stacks-security`), and `infrastructure.compute.waf` in `config/cloud.ts` overrides it field by field. `compute.waf: false` turns it off.
- The API reachability guard recognises `serve:api`, source `serve/api.js`
  entrypoints and compiled `storage/framework/runtime/production/api.js`
  bundles, including wrapper commands and custom site names. Page sites still
  need `API_URL` or `PORT_API` pointing to their API; a compiled API site does
  not need a proxy back to itself.
- Check `cloud.provider` before advising anything provider-specific. Half the AWS advice is wrong
  for a Hetzner or SSH box, and vice versa.
- `buddy deploy --prod` from a non-interactive shell refuses without `--yes`, rather than hanging
  on the confirmation prompt.
- APP_KEY must be colon-separated format (validated during deployment)
- `buddy cloud --diff` shows changes BEFORE deploying, and only for AWS
- Deploy hooks run in the deployment process on your machine, not on the target server
- On Hetzner and SSH, a project's `/etc/rpx/sites.d/<slug>.json` is replaced wholesale, so
  `project.slug` must be unique on a shared box and the config must declare every domain that
  fragment serves
- `.env.<environment>` is decrypted at deploy time and shipped as every site's `.env`. Supply the
  shared-box roster through `STACKS_CLOUD_TENANTS` or private tenant files so other tenants' keys
  are stripped. See `stacks-env` for the private-source precedence.
- Deploy-only keys are used by the deploy and never written to the server: the SSH identity
  (`DEPLOY_SSH_KEY`, `TS_CLOUD_SSH_KEY`), cloud provider tokens (`HCLOUD_TOKEN`,
  `HETZNER_API_TOKEN`, `FLY_API_TOKEN`), DNS provider keys (`PORKBUN_API_KEY`,
  `PORKBUN_SECRET_KEY`, `CLOUDFLARE_API_TOKEN`, `GODADDY_API_KEY`, `GODADDY_API_SECRET`) and
  `PANTRY_TOKEN`. Keep them encrypted in `.env.<environment>` as usual; the deploy reads them
  from there and leaves them out of every site's `.env` (and out of Fly secrets). The list is
  `DEPLOY_ONLY_ENV_KEYS` in `core/buddy/src/deploy-only-env.ts`. In the default export of
  `config/cloud.ts`, `deployOnlyEnv: { keys: [...] }` adds an app's own and `keep: [...]` ships
  a built-in one the running app does read. Three things to know: AWS credentials are not built
  in (the app sends mail and reads buckets with them), a key a site sets in its own `env` is
  shipped as written, and a site with a wildcard alias (`*.example.com`) keeps the two Porkbun
  keys because its certificate renews on the box with them. A box deployed before this keeps
  the old keys in `shared/.env` until its next deploy rewrites the file
- `buddy deploy:rollback` and `buddy deploy:preview` (deploy and `--remove`) read the same
  encrypted file the deploy does, through `loadDeploymentEnvironment` in
  `core/buddy/src/deploy-environment.ts`: `.env.<environment>` for a rollback, `.env.preview` for
  a preview. The provider credentials and `DEPLOY_SSH_KEY` in it reach ts-cloud decrypted, the
  key as a temporary identity file, so `DOTENV_PRIVATE_KEY_<ENVIRONMENT>` is the only secret the
  generated workflow's rollback step needs. The rollback has no `--env-file`; a deploy made
  with one is rolled back with its credentials exported in the shell. A key path declared in
  `config/cloud.ts` (`hetzner.sshPrivateKeyPath`, `ssh.hosts[].privateKeyPath`) still wins over
  `DEPLOY_SSH_KEY` inside ts-cloud's rollback
- A failover replica bucket (`infrastructure.storage.<name>.failover`) lives outside the stack, so
  `buddy cloud:remove` leaves it, and its data, behind on purpose
- On Hetzner and SSH, each deploy is a new release directory, and only the database and
  `storage/logs` carry over. Anything else an app writes on the box (uploads in `storage/app`,
  generated media, a file cache) is gone from the next release. Keep a directory with the
  site's `sharedPaths` in `config/cloud.ts`, or write it outside the release (`STORAGE_ROOT`, a
  remote disk). The deploy warns before upload when the local storage disk would write inside
  the release, and on the box it lists what the outgoing release wrote while it was live
  (`core/buddy/src/release-writes.ts`, stacksjs/stacks#3367)
- The framework's health route is `GET /api/health`, not `/health`; point `healthCheck` there
- For infrastructure details, see the `stacks-cloud` skill


## Evidence and infrastructure contract

`core/config/src/capabilities.ts` marks the Hetzner and adopted SSH targets
experimental: their retained SSH-target tests do not prove live rollback/provider
conformance. AWS and Fly have runtime paths outside that registry's retained
deploy matrix; do not infer either supported or unsupported from their absence.
Read the actual deploy branch, preview and provider tests before claiming parity.

`config/cloud.ts` distinguishes the named tsCloud object (provider,
infrastructure, environments, sites) from the default Stacks wrapper. Follow the
installed file's shape rather than moving tsCloud settings into an unrelated
flat object. A cloud SQS queue definition does not implement QUEUE_DRIVER=sqs
in the Stacks queue package. Previews, destructive removal, secret writes and
provider mutations need the user's existing task authorization.

## Projects with multiple runtimes

Keep an application's models, routes and cloud configuration in its own top-level
project. An attached app owns its website and API and deploys from its own repo;
the compute host must not check out or publish tenant source. Use `cloud.attachTo`
with an independent project slug.

`buddy deploy --prod --env-file .env.web` selects only the web runtime's env file
and its scoped decryption key. It never falls back to the native signing file.
Use `database.models.include` and `security.api.models` to scope hosted schema and
APIs, keeping local native models in their explicit native registry.

For an intentional hostname handoff, the old owner removes its site and runs
`buddy deploy --prod --retire-domains old.example.com`. This operator input retires
omitted names without committing tenant names to the host's config. It cannot
retire a domain the configuration still declares.

After deploying, `buddy deploy` verifies public HTTPS reachability (and purges
configured Cloudflare edge cache for proxied DNS zones) before reporting the
release healthy.

## ReviewOS application pipeline

Declare owned runner labels, scoped secret names and application argv hooks in
`config/workflows.ts` using `WorkflowConfig`. `buddy workflow:setup` generates
the normal checks and ordered deployment, and `--check` verifies committed
workflow freshness. The deployment defaults to `buddy deploy --prod --yes`.
Declare `after-deploy` to verify the actual application before native acceptance.
Production and iOS signing secrets belong to their protected environments;
check jobs receive only their declared check secrets. Do not copy per-app
provider polling scripts or bypass the acceptance graph when switching hosts.
