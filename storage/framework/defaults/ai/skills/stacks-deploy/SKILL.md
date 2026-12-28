---
name: stacks-deploy
description: Use for deploying Stacks apps - AWS, Hetzner, SSH, deploy hooks, previews, rollback. Covers buddy deploy, config/cloud.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, AWS / Hetzner / any 64-bit Debian or Ubuntu host over SSH
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Deployment

Deployment workflow for Stacks applications driven by `config/cloud.ts` (`tsCloud` export) and `@stacksjs/ts-cloud`. Pair with `stacks-cloud` for infrastructure details.

## Disclosed References

Load only when your task touches that area:

- [Deploy Flows, Previews, Env Filtering, and Multi-Runtime Pipelines](references/previews-and-targets.md) - provider prerequisites & CI SHA checks, `buddy deploy:preview` constraints, SSH LAN rule, `DEPLOY_ONLY_ENV_KEYS`, `sharedPaths` persistence, rollback secrets, `--env-file`/`--retire-domains`, and ReviewOS workflows.

## Deploy Targets

`cloud.provider` in `config/cloud.ts` (overridden by `CLOUD_PROVIDER`, default `'aws'`) selects the target:

| `cloud.provider` | Target | Pipeline |
|---|---|---|
| `'aws'`, `mode: 'server'` (default) | Single EC2 instance | Box pipeline over SSM (tarball, systemd, `managedServices`, rpx gateway) |
| `'aws'`, `mode: 'serverless'` | AWS CloudFormation | Lambda/API Gateway/CloudFront/S3 stack |
| `'hetzner'` | Hetzner Cloud | Provision via API, then box pipeline over SSH |
| `'ssh'` | Owned Debian/Ubuntu host | Adopt/bootstrap (`buddy server:setup`), then box pipeline over SSH |
| `'fly'` | Fly.io Machines | Build `storage/framework/Dockerfile`, push to `registry.fly.io`, roll Machines |

Always read the repo's `config/cloud.ts` before giving provider-specific advice (this repo uses `'hetzner'`).

## CLI Commands

```bash
buddy deploy [env]              # deploy (production | staging | development)
buddy deploy --prod --yes       # non-interactive prod deploy (required in CI)
buddy deploy --dry-run [--json] # read-only full plan (alias: --plan)
buddy deploy --site <name>      # deploy one site to existing server
buddy deploy --domain <d>       # override published domain
buddy deploy:preview <slug>     # self-contained preview (Hetzner/SSH; --remove to delete)
buddy deploy:rollback [site]    # activate preserved release (--env, --to, --dry-run)
buddy server:doctor             # preflight an ssh host
buddy server:setup              # adopt and bootstrap an ssh host
buddy cloud --diff              # preview AWS CloudFormation changes
buddy cloud --ssh               # SSH into deployed server
buddy cloud:targets --json      # read-only inventory: host, SSH user/key, app path, env file
buddy cloud:remove              # tear down infrastructure (alias: undeploy)
```

## Deploy Hooks (`cloud/deploy-script.ts`)

Hooks run locally inside the deploy process (not on the target server):

```typescript
export default {
  beforeDeploy({ environment, region }) { /* tests, prebuild */ },
  afterDeploy({ environment, region, outputs }) { /* cache warm, smoke checks */ },
}
```

## Gotchas

- **Declare an environment before deploying it:** one missing from `environments` in `config/cloud.ts` is refused, since it would take production's hostnames. See [environments and passwords](references/previews-and-targets.md#environments-and-passwords) for `buddy protect` too.
- **Check `cloud.provider` first:** AWS advice is wrong on Hetzner/SSH boxes, and `buddy cloud --diff` only applies to AWS serverless.
- **Non-interactive `--prod` requires `--yes`:** without `--yes`, `buddy deploy --prod` refuses rather than hanging on confirmation.
- **Persistent uploads on Hetzner/SSH:** only the database and `storage/logs` survive across release directories. Add persistent dirs (such as `storage/app`) to `sharedPaths` in `config/cloud.ts` or write to `STORAGE_ROOT`/S3.
- **Unique `project.slug` and full domain list on shared boxes:** `/etc/rpx/sites.d/<slug>.json` is replaced wholesale on deploy; never collide slugs or bind the same port as a sibling tenant.
- **A box deploy may add a scheduler process:** it starts one when `app/Scheduler.ts` schedules something, a job directly in `app/Jobs/` has a `rate`, scheduled backups are on, or a feature with default jobs is in use (commerce, CMS, analytics, outbox relay). `scheduler: false` on a site in `config/cloud.ts` refuses it. See `stacks-scheduler`.
- **Health endpoint is `GET /api/health`**, not `/health`; point `healthCheck` there.
- **WAF on box deploys:** zig-waf runs in `detection` mode by default from `config/security.ts` `waf` (overridden by `infrastructure.compute.waf`; `waf: false` disables).
- **`config/cloud.ts` has two exports:** named `tsCloud` (`TsCloudConfig`: provider, infrastructure, environments, sites) and default Stacks wrapper (`deployOnlyEnv`, tenant settings). Never invent flat top-level provider fields.
- **`APP_KEY` must be colon-separated (`base64:...`)** and failover replica buckets intentionally outlive `buddy cloud:remove`.
- **Hetzner and adopted SSH targets are marked experimental** in `core/config/src/capabilities.ts`; verify live provider/rollback behavior before assuming parity.
