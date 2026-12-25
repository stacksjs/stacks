# Deploy Flows, Previews, Env Filtering, and Multi-Runtime Pipelines

Deep reference for `stacks-deploy`. Load when configuring provider prerequisites, Hetzner/SSH preview deployments (`buddy deploy:preview`), the SSH LAN rule, `deployOnlyEnv` filtering, multi-runtime `--env-file`/`--retire-domains`, or ReviewOS CI deploy pipelines.

## Table of Contents

- [Provider prerequisites and CI commit verification](#provider-prerequisites-and-ci-commit-verification)
- [Environments and passwords](#environments-and-passwords)
- [Preview deployments (`buddy deploy:preview`)](#preview-deployments-buddy-deploypreview)
- [The LAN rule (`provider: 'ssh'`)](#the-lan-rule-provider-ssh)
- [Deploy-only env keys, rollbacks, and persistent `sharedPaths`](#deploy-only-env-keys-rollbacks-and-persistent-sharedpaths)
- [Multi-runtime apps and ReviewOS workflows](#multi-runtime-apps-and-reviewos-workflows)

## Provider prerequisites and CI commit verification

Automated production deploys on GitHub Actions and ReviewOS verify the full commit SHA and branch ref against `origin`, fetch full history if shallow, and check each box site's `current` release link so deploys never go backwards (a newer verified commit ships even if later pushes moved the branch head). Deploying the commit that is already live unpacks it beside the running copy as `releases/<sha>-redeploy`; that name counts as the same commit.

- **AWS server mode (`provider: 'aws'`, `mode: 'server'`):** AWS credentials with IAM role/instance-profile permission (or set `infrastructure.compute.server.iamInstanceProfile`). Reached over SSM as `<slug>-<env>-box`. `cloud.attachTo` is not yet supported on AWS.
- **AWS serverless (`mode: 'serverless'`):** `buddy configure:aws`, colon-separated `APP_KEY` (`buddy key:generate`), `APP_URL`, `config/team.ts`. Creates failover replica buckets before the CloudFormation stack when `failover` is set, then grants access and seeds objects after.
- **Hetzner (`provider: 'hetzner'`):** `HCLOUD_TOKEN` (or `hetzner.apiToken`) + `~/.ssh/id_ed25519.pub`.
- **SSH (`provider: 'ssh'`):** `ssh.hosts` (or `TS_CLOUD_SSH_HOST`), SSH key, passwordless sudo (if non-root), `buddy server:doctor` clean.
- **Fly.io (`provider: 'fly'`):** `FLY_API_TOKEN`, local Docker, `fly.*` (`regions`, `count`, `vm`, `volume`, `hostnames`) in `config/cloud.ts`. Every `.env.<env>` value becomes a Fly secret; deploys never destroy extra Machines.

## Environments and passwords

- `stage`, `dev` and `prod` work in commands, as `environments` keys and as `.env.<short>`. `dev` and
  `prod` deploy under their long names; a declared `stage` stays `stage`, because servers are named after
  the environment. Never respell a deployed one. Any other name reads its own `.env.<name>`.
- Resolve a name with `deployedEnvironmentName()` and its file with `environmentFileName()`, never by hand.
- A site that declares `APP_ENV: 'production'` runs as the environment it is deployed to.
- `buddy protect <environment>` adds a password. Stacks servers ask for it themselves; static, PHP and
  proxied sites get it as gateway `auth`. A bucket site or a serverless AWS deploy is refused, since
  neither can ask. `auth: { enabled: false }` leaves one site public.
- `src/deploy-protection.ts` in buddy decides all of this, and probes each protected address after the release.

## Preview deployments (`buddy deploy:preview`)

`buddy deploy:preview pr-123` (and `--remove`) targets one self-contained server runtime with relative SQLite/local state on Hetzner or SSH (`--base staging` selects staging):

- Preflight refuses multiple runtimes/API deps, managed/external DBs, Redis credentials, external writable storage, custom hooks/build/preStart commands, workers, inferred schedulers, or enabled `config/email.ts` provisioning (unless opted out with `scheduler: false` / `email.server.enabled: false`). Never use `deploy:preview` for managed PostgreSQL web/API apps yet.
- Accepted previews get tenant slug `<slug>-pr-123` at `pr-123.<cloud.previews.domain | PREVIEW_DOMAIN>` with ancillary services (dashboard, CDN, mail, app-wide DNS) disabled.
- Requires a decryptable `.env.preview` before reload.

## The LAN rule (`provider: 'ssh'`)

An SSH host on a private address (RFC1918, `100.64/10` CGNAT, loopback, link-local, `.local`/`.internal`/`.lan`/`.home.arpa`, or bare single-label host) publishes no public DNS, skips Let's Encrypt/CDN/mail reconciliation, and prints LAN URLs instead. To publish publicly behind a port forward (80/443), set `ssh.publicIp` (`'auto'` discovers it) or `TS_CLOUD_SSH_PUBLISH_DNS=1` (`0` forces off).

## Deploy-only env keys, rollbacks, and persistent `sharedPaths`

- **Deploy-only keys (`DEPLOY_ONLY_ENV_KEYS` in `core/buddy/src/deploy-only-env.ts`):** `DEPLOY_SSH_KEY`, `TS_CLOUD_SSH_KEY`, `HCLOUD_TOKEN`, `HETZNER_API_TOKEN`, `FLY_API_TOKEN`, `PORKBUN_API_KEY`, `PORKBUN_SECRET_KEY`, `CLOUDFLARE_API_TOKEN`, `GODADDY_API_KEY`, `GODADDY_API_SECRET`, and `PANTRY_TOKEN` are read during deploy and stripped from every site's `.env` and Fly secrets (AWS credentials are NOT stripped; wildcard `*.example.com` sites keep Porkbun keys for on-box renewal). Customize via `deployOnlyEnv: { keys, keep }` on the default export of `config/cloud.ts`.
- **Shared-box tenant stripping:** supply the tenant roster via `STACKS_CLOUD_TENANTS` or private tenant files (`stacks-env`) so sibling tenants' keys are stripped from shipped `.env` files.
- **Rollbacks (`buddy deploy:rollback`):** reads `.env.<environment>` via `loadDeploymentEnvironment` (`DOTENV_PRIVATE_KEY_<ENVIRONMENT>` is the only CI secret needed; explicit `privateKeyPath` in `config/cloud.ts` wins over `DEPLOY_SSH_KEY`). Note: older `@stacksjs/ts-cloud` < 0.16.33 executed real rollbacks even with `--dry-run`.
- **Persistent files across releases:** on Hetzner/SSH each deploy creates a fresh release directory and preserves ONLY the database and `storage/logs`. Anything written inside the release (uploads in `storage/app`, generated media) vanishes on the next deploy unless declared in `sharedPaths` in `config/cloud.ts` or stored on `STORAGE_ROOT` / remote disk.

## Multi-runtime apps and ReviewOS workflows

- Keep each attached app in its own repo using `cloud.attachTo` and a unique `project.slug`.
- `buddy deploy --prod --env-file .env.web` isolates web runtime secrets from native signing env files. Scope hosted models/APIs with `database.models.include` and `security.api.models`.
- Retire old hostnames cleanly on handoff with `buddy deploy --prod --retire-domains old.example.com`.
- After deploying, `buddy deploy` checks public HTTPS reachability and purges proxied Cloudflare edge cache before reporting healthy.
- **ReviewOS (`config/workflows.ts`):** declare `WorkflowConfig`, generate/verify with `buddy workflow:setup [--check]`, keep production/iOS signing secrets in protected environments, and declare `after-deploy` before native acceptance.
