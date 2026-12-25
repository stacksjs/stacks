---
title: Deploy Command
description: "The buddy deploy command deploys your Stacks application to cloud infrastructure, handling all aspects of the deployment process including DNS configuration, SSL certificates, and CDN setup."
---
# Deploy Command

The `buddy deploy` command deploys your Stacks application to cloud infrastructure, handling all aspects of the deployment process including DNS configuration, SSL certificates, and CDN setup.

## Basic Usage

```bash
# Deploy application
buddy deploy

# Undeploy (remove) application
buddy undeploy
```

## Command Syntax

```bash
buddy deploy [env] [options]
```

The positional `[env]` selects the environment (`production`, `staging`, `development`). The
`--prod`, `--staging` and `--dev` flags do the same thing. With none of them, the deploy targets
production.

### Options

| Option | Description |
|--------|-------------|
| `--domain <domain>` | Override the domain this deploy publishes |
| `-p, --project [project]` | Target a specific project |
| `--prod` | Deploy to production |
| `--staging` | Deploy to staging |
| `--dev` | Deploy to development |
| `--site <name>` | Deploy only this one site to the existing server |
| `--env-file <path>` | Override the `.env.<env>` file loaded for this deploy |
| `--plan` | Show the infrastructure plan without applying changes |
| `--hold-dns` | Skip DNS and mail-record reconciliation during this deploy |
| `--retire-domains` | Clean up retired domains removed from config |
| `--docker` | Also build an OCI image with pantry and push it to the pantry registry |
| `--dry-run` | Preview the plan and exit before anything is changed |
| `--yes` | Skip confirmation prompts |
| `-J, --json` | Emit a machine-readable deployment preview |
| `--verbose` | Enable verbose output |

`--dry-run` evaluates the target environment and the cloud model, then exits before prerequisites,
builds, packaging, hooks, provider calls, persistence, DNS or TLS can change anything. Combined
with `-J` it emits a versioned `STACKS_DEPLOY_PREVIEW_JSON=` line for tools to read.
A Hetzner or public SSH deploy preview includes the configured mail tenant and its planned
mail host A, MX, and SPF, DKIM, and DMARC TXT record reconciliation when the selected
environment enables mail and DNS publishing. The mail step is omitted with `--hold-dns`.

## Deploy targets

`cloud.provider` in `config/cloud.ts` decides where `buddy deploy` ships. `CLOUD_PROVIDER` in the
environment overrides it. With neither set, the provider is `aws`.

| `cloud.provider` | Target |
|---|---|
| `'aws'` (default) | CloudFormation stack on AWS |
| `'hetzner'` | A Hetzner Cloud server, provisioned through the Hetzner API |
| `'ssh'` | A Linux host you already own, adopted and bootstrapped over SSH |

The Hetzner and `ssh` targets share one pipeline: a release tarball over SSH, systemd units per
site, and the rpx gateway in front. The AWS prerequisites below apply only to `provider: 'aws'`.

For `provider: 'ssh'`, connection details come from `ssh.hosts` in `config/cloud.ts` or from
`TS_CLOUD_SSH_HOST`, `TS_CLOUD_SSH_USER`, `TS_CLOUD_SSH_PORT` and `TS_CLOUD_SSH_KEY`. The
environment wins over the config. A host on a private address publishes no DNS and requests no
certificate; `TS_CLOUD_SSH_PUBLISH_DNS=1` forces publishing on and `0` forces it off. See
[Deploying to a Raspberry Pi](/guide/cloud/raspberry-pi).

## Deployment Process

When you run `buddy deploy`, Stacks:

1. **Validates** configuration and credentials
2. **Builds** your application for production
3. **Provisions** cloud infrastructure (if needed)
4. **Deploys** your application code
5. **Configures** DNS and SSL
6. **Sets up** CDN distribution
7. **Runs** post-deployment tasks

## Prerequisites

These apply to `provider: 'aws'`. A Hetzner deploy needs `HCLOUD_TOKEN` and a local
`~/.ssh/id_ed25519.pub` instead. An `ssh` deploy needs a reachable host and a key.

Before deploying to AWS, ensure you have:

1. **AWS Credentials** configured in `.env.production`:

```bash
AWS_ACCESS_KEY_ID=your-access-key
AWS_SECRET_ACCESS_KEY=your-secret-key
AWS_REGION=us-east-1
AWS_ACCOUNT_ID=123456789012
```

2. **Application URL** set in your environment:

```bash
APP_URL=your-domain.com
```

3. **Cloud configuration** in `config/cloud.ts`

## Examples

### Basic Deployment

```bash
buddy deploy
```

Output streams deployment progress:

```
Deploying application...

stacks-production | 0/15 | 10:30:00 | CREATE_IN_PROGRESS | AWS::CloudFormation::Stack
stacks-production | 1/15 | 10:30:05 | CREATE_COMPLETE    | AWS::S3::Bucket
...
stacks-production | 15/15 | 10:35:00 | CREATE_COMPLETE   | AWS::CloudFormation::Stack

Deployment complete!
```

### Deploy with Verbose Output

```bash
buddy deploy --verbose
```

### Deploy Specific Project

```bash
buddy deploy -p my-project
```

## Environment-Specific Deployment

Deploy to different environments:

```bash
# Deploy to staging
buddy deploy staging

# Deploy to production
buddy deploy production
```

The short names `prod`, `stage` and `dev` work too: on the command line, under `environments` in
`config/cloud.ts`, and as an env file such as `.env.stage`. When both files exist, the one spelled
like the environment is read.

- `prod` and `dev` are deployed as `production` and `development`.
- `stage` stays `stage` when that is what the config declares, and `buddy deploy staging` reaches it as
  well. Servers are named after the environment, so changing the spelling in the config later creates
  a new server.

Any other name works once `config/cloud.ts` declares it under `environments`, and reads its own
`.env.<name>`. An environment the config does not declare is refused, because it would deploy to
production's addresses.

```ts
environments: {
  production: { type: 'production' },
  qa: { type: 'staging', domainPrefix: 'qa' }, // qa.example.com
}
```

To keep visitors out of an environment, give it a password with `buddy protect <environment>`. See
[Password Protection](/security/password-protection).

## Preview deployments

`buddy deploy:preview pr-123` supports a constrained single server runtime with relative local
SQLite/state paths, on the app's Hetzner or SSH box. `--base staging` chooses the staging box.
A bounded preflight inspects the cloud configuration and final merged site environment before
publication scripts, host discovery, deploy hooks, builds, state writes or provider/SSH mutations.

It refuses multi-runtime/API dependencies, managed/external DB identities, Redis-backed state or
credentials, unsupported state adapters, external writable storage, absolute/traversing/symlinked
paths, explicit shared targets, and custom hooks/build/preStart/background-worker effects. A
`cloud.previews.site` selection cannot make a multi-runtime project safe.

Runtime eligibility and default selection use ts-cloud's native classification: the sole
`server-app` is selected even after bucket/static sites with stale `start`/`port` fields. An explicit
`cloud.previews.site` must name that runtime; selecting bucket/static sites refuses before effects.
A `proxyTo` upstream cannot qualify through stale server fields. Native scheduler inference from
`app/Scheduler.ts`, inherited CDN policy and enabled explicit `config/email.ts` provisioning also refuse before publication.
An effective `scheduler: false` or email `server.enabled: false` remains an opt-out. Accepted
previews run with ancillary reconciliation disabled: no inferred scheduler, management dashboard,
app-wide DNS records, CDN, R2, Workers, mail tenant/health/DNS or mailbox credential persistence.
Only the preview site's ordinary gateway, address DNS and TLS publication remain enabled.

The command requires `.env.preview` to be readable and decryptable before its explicit cloud
config reload. Shared CLI startup can already have evaluated app config.
The native env reader expands ambient variables and command substitutions. Ambient application
variables can still influence config/build evaluation, and site env values
still override the file. This guard does not establish strict secret provenance or prove arbitrary
trusted application code and hardcoded adapter settings safe. Isolated env evaluation and explicit
multi-site/database/Redis/storage ownership policies remain pending; a prefix or different password
is not proof of ownership. Managed PostgreSQL web/API previews remain unsupported.

Accepted previews retain their preview slug, host and relative SQLite persistent target.
`buddy deploy:preview pr-123 --remove` retains its existing exact-name teardown behavior, including
deletion of the preview's shared data. Ordinary production and staging deployments use their
existing paths and are unaffected by the preview preflight.

## What Gets Deployed

Stacks deploys a complete cloud infrastructure:

### Compute

- Lambda functions for API
- Edge functions for routing

### Storage

- S3 buckets for static assets
- DynamoDB tables (if configured)

### Networking

- VPC and subnets
- CloudFront CDN
- Route 53 DNS records

### Security

- SSL/TLS certificates (ACM)
- IAM roles and policies
- Security groups

## Environment variables on the server

Your `.env.<environment>` is decrypted at deploy time and shipped as each site's
`.env` on the server. Local files (`.env`, `.env.keys`) are never uploaded - the
server gets a generated environment file instead.

Because the whole file goes to every site, anything in it reaches every site.
That matters when several projects share one box.

### Shared boxes and tenant isolation

A box has one owner; other projects attach to it with `cloud.attachTo` and
deploy from their own repositories with their own env files. No project needs
another's values.

In practice a tenant's secrets end up in the owner's env file under a `TENANT_`
prefix - usually pasted in while debugging a deploy - and stay there. Left
alone, deploy writes those secrets into an unrelated site's `.env` on disk.

Declare the tenants attached to your box, from a place that never reaches a public repository. A
tracked `config/cloud.ts` that lists them publishes the roster of a shared server to everyone who can
read the repository, so `buddy deploy` and `buddy env:check` read it from these sources, merged:

1. `STACKS_CLOUD_TENANTS`: slugs separated by commas or spaces. This is what CI supplies from a secret.
2. `$STACKS_PRIVATE_DIR/tenants.json`, then `~/.config/stacks/tenants.json`, then the gitignored
   `storage/cloud/tenants.json`: a JSON array of slugs, or `{ "tenants": [...] }`.
3. `cloud.tenants` in config, still honoured so a private fork keeps working. A public repository
   should not declare it.

```bash
STACKS_CLOUD_TENANTS="bughq analyticshq" buddy deploy
```

A file that is missing or malformed contributes nothing, because a list that cannot be read must not
stop a deploy.

Box-specific infrastructure overrides (shared-host firewall ports, managed service keyspaces, tenant
persistent storage paths, filesystem monitors, or `cloud.attachTo`) follow the same private-source
pattern and are merged into `tsCloud` at deploy time without editing a tracked `config/cloud.ts`:

1. `STACKS_CLOUD_HOST_OVERLAY`: a JSON object supplied from a CI secret.
2. `$STACKS_PRIVATE_DIR/host-overlay.json`, `~/.config/stacks/host-overlay.json`, or the gitignored
   `storage/cloud/host-overlay.json`. Inside the overlay, `{ "env": "MY_SECRET" }` resolves from
   the deploy environment so secrets never need to be stored in plaintext JSON.

`buddy deploy` then drops any `BUGHQ_*` / `ANALYTICSHQ_*` key before shipping
and logs what it dropped, and `buddy env:check` lists them per tenant:

```bash
buddy env:check --file .env.production
```

```
⚠ Tenant isolation          21 key(s) belong to another tenant - move them to .env
⚠   analyticshq             ANALYTICSHQ_APP_KEY, ANALYTICSHQ_DB_PASSWORD, …
⚠   bughq                   BUGHQ_APP_KEY, BUGHQ_STRIPE_SECRET_KEY, …
```

Stripping them at deploy time closes the leak; deleting them from the env file
is still worth doing, since nothing in your project reads them.

Prefixes are never guessed. Without a tenant list from one of the sources above nothing is treated as
foreign - `STRIPE_`, `AWS_` and `MEILISEARCH_` look identical to a slug prefix.

## DNS Configuration

### Automatic DNS

If your domain is managed by Route 53, DNS is configured automatically.

### External DNS

For domains managed elsewhere, Stacks provides the necessary records:

```
Type: CNAME
Name: www
Value: d1234567890.cloudfront.net

Type: A (Alias)
Name: @
Value: d1234567890.cloudfront.net
```

## Post-Deployment

After successful deployment:

```bash
# Check deployment status
buddy cloud --diff

# View your application
open https://your-domain.com

# SSH into infrastructure (if jump box is added)
buddy cloud --ssh
```

## Rollback

`buddy deploy:rollback` activates a preserved release on the server. Nothing is rebuilt and
nothing is re-uploaded; the previous release directory becomes the active one again.

```bash
buddy deploy:rollback [site] [options]
```

| Option | Description |
|--------|-------------|
| `--env <environment>` | Environment to roll back (default `production`) |
| `--to <release>` | Preserved release id to activate |
| `--dry-run` | Preview the rollback without changing the active release |
| `--verbose` | Enable verbose output |

The optional `[site]` argument limits the rollback to one site. Without `--to`, the previous
preserved release is used.

```bash
# See what would happen
buddy deploy:rollback --dry-run

# Roll one site back to a named release
buddy deploy:rollback docs --to <release>
```

The command delegates to ts-cloud, which owns the preserved releases and their ids. Run it with
`--dry-run` first to see which release ids exist on the server.

Deploying the commit that is already live, for example by rerunning a finished deploy, starts a
second copy beside the running one as `<sha>-redeploy`. It replaces that copy rather than counting
as a previous release, so a rollback still goes to the last different commit, and `--to <sha>` finds
a commit under either name.

A rollback authenticates the way the deploy did: it decrypts `.env.<environment>` and hands
ts-cloud the provider credentials in it, with `DEPLOY_SSH_KEY` as a temporary identity file. In
CI that makes `DOTENV_PRIVATE_KEY_<ENVIRONMENT>` the only secret the rollback step needs.

On the AWS path there are no preserved release directories. Tear the stack down with
`buddy cloud:remove` and redeploy from the commit you want.

## Undeploy

Remove your cloud infrastructure:

```bash
buddy undeploy
# or
buddy cloud:remove
```

**Warning**: This removes all cloud resources. Data in S3 buckets may be retained.

## Troubleshooting

### AWS Credentials Error

```
Error: AWS credentials are invalid or expired
```

**Solution**:

1. Check credentials in `.env.production`
2. Verify credentials are active in AWS console
3. Ensure proper IAM permissions

### Domain Not Verified

```
Error: Domain verification pending
```

**Solution**:

1. Check email for verification link
2. Add DNS verification records if using external DNS

### Stack Already Exists

```
Error: Stack stacks-production already exists
```

**Solution**:

```bash
# Remove existing stack
buddy cloud:remove

# Wait for removal to complete
# Then redeploy
buddy deploy
```

### Deployment Timeout

```
Error: Deployment timed out
```

**Solution**:

1. Check AWS CloudFormation console for status
2. Review CloudWatch logs for errors
3. Run with `--verbose` for more details

### Missing Environment Variables

```
Error: Required environment variable not set
```

**Solution**:
Ensure all required variables are in your `.env.production`:

```bash
APP_URL=your-domain.com
APP_ENV=production
AWS_ACCESS_KEY_ID=xxx
AWS_SECRET_ACCESS_KEY=xxx
AWS_REGION=us-east-1
```

## Best Practices

### Pre-Deployment Checklist

1. Run tests: `buddy test`
2. Check types: `buddy test:types`
3. Build locally: `buddy build`
4. Review environment variables
5. Preview changes: `buddy cloud --diff`

### Staging First

Always deploy to staging before production:

```bash
# Deploy to staging
APP_ENV=staging buddy deploy

# Test staging environment
#

# Deploy to production
APP_ENV=production buddy deploy
```

### Monitor Deployments

After deployment:

1. Check CloudWatch logs
2. Monitor CloudFront metrics
3. Test critical paths

## Related Commands

- [buddy cloud](/guide/buddy/cloud) - Cloud management
- [buddy build](/guide/buddy/build) - Build for production
- [buddy domains](/guide/buddy/domains) - Domain management
