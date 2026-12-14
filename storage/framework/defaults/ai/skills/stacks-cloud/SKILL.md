---
name: stacks-cloud
description: Use for cloud infra - AWS (EC2/Lambda/CloudFormation/Route53/S3/SES/IAM), Hetzner, SSH/rpx/systemd targets. Covers @stacksjs/cloud and cloud/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, AWS / Hetzner / any 64-bit Debian or Ubuntu host over SSH
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Cloud & Deployment

Cloud infrastructure for Stacks, across provider-specific deploy targets, all driven through
`@stacksjs/ts-cloud`.

## Targets

`cloud.provider` in `config/cloud.ts` decides which one runs. `CLOUD_PROVIDER` in the environment
overrides it. With neither set, the provider is `aws`.

| `cloud.provider` | Infrastructure | Pipeline |
|---|---|---|
| `'aws'` (default) | Server mode (the default): one EC2 instance. `mode: 'serverless'`: a CloudFormation stack | Server: the tarball pipeline, over SSM. Serverless: template generated and applied |
| `'hetzner'` | One Hetzner Cloud server, firewall, SSH key, managed services | Tarball over SSH, systemd units, rpx gateway |
| `'ssh'` | A host you already own; nothing is provisioned | Same tarball pipeline, after an in-place bootstrap |

Read `config/cloud.ts` before advising anything provider-specific. This repo uses `'hetzner'`.
Most of this page is the AWS target; the Hetzner and SSH sections are marked as such.

## Key Paths
- Cloud package: `storage/framework/core/cloud/src/`
- Deploy package: `storage/framework/core/deploy/`
- CDK stacks: `storage/framework/cloud/` (deploy.ts, cdk.json, package.json)
- Cloud config: `cloud/` (serverless.ts, servers.ts, deploy-script.ts)
- Cloud driver state: `storage/cloud/` (ts-cloud's `stateDir`, set in `config/cloud.ts`)
- Configuration: `config/cloud.ts`

## Deployment Modes (AWS)

### Server Mode (EC2)

The default. One box, as on Hetzner, with no CloudFormation stack and no load balancer
(stacksjs/stacks#3579):

- One EC2 instance, provisioned through the ts-cloud AWS driver (`infrastructure.compute`)
- A release tarball per site, systemd units, the declared `managedServices`, the rpx gateway in front
- Reached over SSM, not SSH, as the role the deploy creates for the box
- `infrastructure.storage` is not read here: only a serverless stack creates those buckets

### Serverless Mode (Lambda)
- Lambda functions for API
- API Gateway (REST/WebSocket)
- CloudFront CDN for static assets
- S3 buckets (frontend, docs, logs, assets)
- SQS queues for background jobs
- DynamoDB (optional)
- RDS Postgres or MySQL from `infrastructure.databases` (optional; server mode creates none)

## Deployment Flow (AWS)

```bash
buddy deploy                    # deploy to cloud
```

1. Validates APP_KEY format (colon-separated)
2. Checks AWS region and credentials
3. Validates app URL, name, team configuration
4. Creates `InfrastructureGenerator` from cloud config
5. Generates CloudFormation template
6. Creates or updates stack with:
   - Capabilities: `CAPABILITY_IAM`, `CAPABILITY_NAMED_IAM`
   - Tags: Environment, Project, ManagedBy
   - OnFailure: ROLLBACK

Steps 4 to 6 are `mode: 'serverless'`. A server-mode deploy provisions the instance through the
driver and ships the release to it instead, and the CloudFormation path refuses a server-mode
config (`cloudFormationDeployProblem` in `core/actions/src/deploy/mode.ts`).

## What a deploy hardens (AWS)

Always on, with no switch and no compliance profile needed (stacksjs/stacks#3624), except a
database's Multi-AZ standby, which `hipaa` turns on. The reference is
`docs/compliance/infrastructure.md`.

- Every instance sets `HttpTokens: required`, so the metadata service answers IMDSv2 only.
- Every bucket's policy denies requests made without TLS: a serverless stack's buckets, the
  release staging bucket, the CloudFormation template bucket and failover replicas. A `website`
  bucket read from the S3 website endpoint (no `dns.domain` and `ssl`) cannot carry it.
- The stack owns each bucket's policy, so an extra grant goes in `storage.<name>.policy`. A
  policy written by hand on a stack's bucket stops the deploy with `The bucket policy already
  exists on bucket ...`.
- `storage.<name>.encryption: 'kms'` (with `kmsKeyArn` for a key of your own) and `retain: true`
  are set per bucket. A bucket that receives access logs has to stay on SSE-S3.
- In a serverless stack, the roles of servers and containers name the app's own buckets, its
  mail domain and the parameters under `/<slug>/<environment>`. `permissions` widens one
  (`storage`, `buckets`, `bucketKeyArns`, `emailIdentities`, `emailConfigurationSets`,
  `parameterPaths`, `statements`), on `infrastructure.compute`, a `servers` entry or a
  `containers` entry.
- A server-mode box runs as `<slug>-<environment>-box`, which the deploy creates: the agent
  policy `AmazonSSMManagedEC2InstanceDefaultPolicy` and read access to its own release prefixes.
  `permissions` does not apply to it. Do not suggest `AmazonSSMManagedInstanceCore`, which also
  reads every parameter in the account.
- An RDS database (stacksjs/stacks#3623) gets a master password generated in Secrets Manager
  and read through a dynamic reference: never write one into `config/cloud.ts`, where
  `password` stops the deploy. It sits in private subnets, admits only the stack's compute
  security groups, keeps 7 to 35 days of backups (`backupRetentionDays`), encrypts storage
  (`kmsKeyId` for a key ARN of yours, set before the first deploy), and runs Multi-AZ under the
  `hipaa` profile unless `multiAZ` says otherwise. Every place that builds an
  `InfrastructureGenerator` passes the config through `withComplianceDefaults()` from
  `@stacksjs/cloud`, and a test in `core/cloud/tests/compliance.test.ts` holds them to it.
  With one Postgres or MySQL database, containers get `DB_*` env and the secret.

## What the account needs once (AWS)

Two settings belong to the AWS account and to no stack, so no deploy sets them
(stacksjs/stacks#3625). `buddy cloud:harden` does, once for each account. The reference is the
"The account itself" section of `docs/compliance/infrastructure.md`.

- The IAM password policy: at least 14 characters, all four character types, the last 24
  passwords refused. AWS replaces the whole policy on a write, so the command writes back what the
  account has with these raised. Nothing gets weaker and no expiry is added.
- An alarm on use of the root user: the metric filter `root-account-usage` (publishing
  `LogMetrics/RootAccountUsage`) on the log group of the account's CloudTrail trail, the SNS topic
  `account-security-alarms`, a subscription for `--email`, and the alarm `root-account-usage`. A
  filter, alarm or topic that already does the job is used under its own name.
- It needs a trail that applies to all Regions, is logging, records read and write management
  events and delivers to a CloudWatch Logs log group in the same account. It does not create one:
  without one it sets the password policy, says so and exits 1.
- It shows every change and asks first. `--dry-run` changes nothing, `--yes` skips the question
  (a shell that cannot answer is refused without it), `--json` prints one document.
- It acts on the account its AWS credentials belong to and names it before asking. `--env
  production` loads `.env.production` over the process as a deploy does (`loadDeploymentEnvironment`),
  so it is the account production deploys to. Without `--env` it uses what the shell already has,
  or a profile in `~/.aws/credentials`.
- It never creates, changes or deletes a credential (password, access key, MFA device), and
  deletes nothing.

The work is `planAccountHardening` and `applyAccountHardening` from `@stacksjs/ts-cloud`; the
command is `core/buddy/src/commands/cloud-harden.ts`. Tests pass a fake `AccountHardeningApi`
(`core/buddy/tests/fixtures/cloud-harden-account.ts`), so none reaches AWS.

## CloudFront origin failover (AWS)

Off unless configured. Two shapes, both under `tsCloud.infrastructure` in `config/cloud.ts`, both
generated by ts-cloud into a CloudFront origin group (primary + secondary, failover status codes):

```typescript
storage: {
  public: {
    website: true,
    // Replica of this bucket in another region, replicated with S3 replication.
    failover: { region: 'us-west-2', connectionAttempts: 1, connectionTimeout: 3 },
  },
},
cdn: {
  // A standalone distribution: any second origin, string or { domain, originPath, connection* }.
  frontend: { origin: 'a.s3.us-east-1.amazonaws.com', failoverOrigin: 'b.s3.us-west-2.amazonaws.com' },
},
```

- Bucket `failover` needs CloudFront in front of the bucket: a website bucket, `dns.domain`, and SSL
  (`ssl.certificateArn`, or `ssl.enabled` + `dns.hostedZoneId`). Without them generation throws.
- Default codes: bucket failover `[403, 404, 500, 502, 503, 504]` (OAC answers a missing object
  with 403); `cdn` failover `[500, 502, 503, 504]`. CloudFront accepts 400, 403, 404, 416, 429,
  500, 502, 503, 504 and nothing else.
- Only GET/HEAD/OPTIONS behaviors may target the group. Compute routes (`/api/*`, which accept
  writes) stay on their own origin; a group behind a write-capable behavior throws at generation.
- `connectionAttempts` (1-3) / `connectionTimeout` (1-10 s) on the primary decide how fast an
  unreachable primary fails over. CloudFront's default is 3 x 10 s.
- The replica is created by the deploy, not the stack (a stack only makes buckets in its own
  region). Template metadata `TsCloud::StorageFailover` lists replicas; the deploy runs
  `ensureFailoverReplicaBuckets` before the stack, `grantFailoverReplicaAccess` and
  `seedFailoverReplicas` after (all from `@stacksjs/ts-cloud`).
- Docs: `docs/guide/cloud/origin-failover.md`.

## Hetzner and SSH targets

Both deploy the same way once a host exists: build each site, package a release tarball, copy it
over SSH, install and restart systemd units, preserve the prior release, and write this project's
rpx gateway fragment.

```typescript
// config/cloud.ts
cloud: { provider: 'hetzner' },        // HCLOUD_TOKEN or hetzner.apiToken
```

```typescript
cloud: { provider: 'ssh' },
ssh: {
  profile: 'raspberry-pi',             // or 'generic'
  hosts: [{ host: 'pi-stacks.local', user: 'pi', port: 22, privateKeyPath: '~/.ssh/id_ed25519', role: 'app' }],
  hostKey: 'pin',                      // 'pin' | 'accept-new' | 'insecure'
  sudo: true,
  publicIp: 'auto',                    // omit to stay LAN-only
  lan: { hostname: 'pi-stacks.local', tls: 'local-ca' },
},
```

Env beats config for the SSH target: `TS_CLOUD_SSH_HOST`, `TS_CLOUD_SSH_USER`,
`TS_CLOUD_SSH_PORT`, `TS_CLOUD_SSH_KEY`. The first host with no `role`, or `role: 'app'`, is the
one deployed to. Multi-host fleets are not supported.

**The LAN rule.** An SSH host on a private address publishes no DNS, requests no Let's Encrypt
certificate, skips the CDN and skips mail reconciliation, and prints the LAN URLs instead. Private
means RFC1918, `100.64/10` CGNAT, loopback, link-local, IPv6 unique-local or link-local, a
`.local` / `.internal` / `.lan` / `.intranet` / `.home.arpa` name, or a bare single-label
hostname. LAN HTTPS comes from a certificate authority on the box itself (rpx `localCa`), not from
Let's Encrypt. To publish: routable address, ports 80 and 443 forwarded, a site with a domain, and
`ssh.publicIp` set. `TS_CLOUD_SSH_PUBLISH_DNS=1` forces publishing on, `0` forces it off.

**Shared boxes.** Set `tsCloud.cloud.attachTo` to
`process.env.CLOUD_ATTACH_TO || undefined` in the named `tsCloud` export and
supply the owner's slug through the protected deploy environment. An attached project skips
provisioning and deploys only its own sites. Each project owns `/etc/rpx/sites.d/<slug>.json` and
replaces it wholesale, so `project.slug` must be unique on the box, and the config must declare
every domain that fragment currently serves or the deploy stops.

**State.** `storage/cloud/state/<stack>.json` records the host, SSH user and port, key path, host
key fingerprint, LAN address, profile and staging path. `buddy cloud` builds an `ssh` project's
fleet from the config plus those pins, since there is no provider API to enumerate; status reads
`unknown` because nothing polls the host. `buddy server:doctor` is what asks.

## Cloud Helper Functions

```typescript
import { getSecurityGroupId, purchaseDomain, hasBeenDeployed, isFirstDeployment, isFailedState } from '@stacksjs/cloud'

// Domain management
await purchaseDomain('example.com', { years: 1, privacy: true, autoRenew: true })

// Infrastructure queries
const sgId = await getSecurityGroupId('my-sg')
const jumpBoxId = await getJumpBoxInstanceId() // the deployed stack's JumpBoxInstanceId output
const deployed = await hasBeenDeployed()
const firstDeploy = await isFirstDeployment()
const failed = await isFailedState()

// The jump box is declared by infrastructure.jumpBox and created by `buddy deploy`;
// these report the stack's state and what to change, never create or terminate.
await addJumpBox()
await deleteJumpBox()

// Cleanup
await deleteStacksBuckets()
await deleteStacksFunctions()
await deleteLogGroups()
await deleteParameterStore()
await deleteVpcs()
await deleteCdkRemnants()
await deleteIamUsers()
await deleteSubnets()
```

## DNS Functions (AWS Route53)

```typescript
import { createHostedZone, deleteHostedZone, findHostedZone, getNameservers, updateNameservers } from '@stacksjs/dns'

const zone = await createHostedZone('example.com')
const zoneId = await findHostedZone('example.com')
const ns = await getNameservers('example.com')
const hostedNs = await getHostedZoneNameservers('example.com')
await updateNameservers(hostedNs, 'example.com')
await deleteHostedZoneRecords('example.com')
await writeNameserversToConfig(nameservers)
```

## Server Configuration (cloud/servers.ts)

```typescript
export default [
  {
    name: 'app-server-1',
    domain: 'stacksjs.com',
    region: 'us-east-1',
    type: 'app',              // 'app' | 'web' | 'cache' | 'worker' | 'search'
    instance: 't3.micro',
    disk: 20,                  // GB
    os: 'ubuntu-20-lts-x86_64',
    bun: '1.3.0', // use the project's required/installed release
    database: { type: 'sqlite', name: 'stacks' }
  },
  // ... more servers
]
```

## Deploy Hooks (cloud/deploy-script.ts)

```typescript
export default {
  beforeDeploy({ environment, region }) {
    // Pre-deployment: build assets, validate, notify
  },
  afterDeploy({ environment, region, outputs }) {
    // Post-deployment: cache warming, smoke tests, database seeding
    console.log('Public IP:', outputs.PublicIp)
    console.log('DNS:', outputs.DNS)
  }
}
```

## CLI Commands

```bash
buddy deploy                          # deploy application
buddy deploy:rollback [site]           # activate a preserved release (hetzner/ssh)
buddy server:doctor                   # preflight an ssh host
buddy server:setup                    # adopt and bootstrap an ssh host
buddy cloud --diff                    # show infrastructure changes (aws)
buddy cloud --ssh                     # SSH into cloud
buddy cloud --invalidate-cache        # invalidate CDN
buddy cloud:add --jump-box            # check for the jump box (declare infrastructure.jumpBox + buddy deploy)
buddy cloud:remove --force            # destroy cloud resources
buddy cloud:cleanup                   # clean retained resources
buddy cloud:optimize-cost             # remove optional resources
buddy cloud:harden --env production --dry-run  # what it would set in the AWS account (password policy, root-use alarm)
buddy cloud:harden --env production --email <address>  # show those changes, ask, then make them
buddy domains:purchase <domain>       # purchase domain via Route53
buddy domains:add <domain>            # add existing domain
buddy domains:remove <domain>         # remove domain
```

## config/cloud.ts

~~~ts
import type { CloudConfig } from '@stacksjs/types'
import type { CloudConfig as TsCloudConfig } from '@stacksjs/ts-cloud'

export const tsCloud: TsCloudConfig = {
  project: { name: 'my-app', slug: 'my-app', region: 'us-east-1' },
  cloud: { provider: 'hetzner' },
  mode: 'server',
}

const config: CloudConfig = {}
export default config
~~~

Keep the tenant roster in `STACKS_CLOUD_TENANTS` or the private sources described
in `stacks-env`. A declared `tenants` array remains available for private forks.

Extend the named tsCloud object using its typed sites, environments and
infrastructure options. The default Stacks wrapper holds surrounding settings
such as tenant isolation. Provider configuration does not belong at an invented
flat provider property. Preserve each site's gateway domains/path declarations
when changing shared-box config.

## Infrastructure Stack (storage/framework/cloud/)

- `deploy.ts`: Main deployment script (CDK app entry)
- `cdk.json`: CDK configuration with 54 AWS context settings
- `package.json`: Cloud package dependencies

Stack naming: `{slugified-app-name}-cloud`

## Gotchas
- Check `cloud.provider` first. AWS advice is wrong for a Hetzner or SSH box, and vice versa
- On Hetzner and SSH there is no CloudFormation, no CDK, no stack, and `buddy cloud --diff` has
  nothing to diff
- An SSH host is adopted, never created. `buddy server:doctor` checks it and `buddy server:setup`
  bootstraps it before the first deploy
- A key named in `ssh.hosts[].privateKeyPath` that is not on disk is caught up front now; it used
  to surface much later as a bare `Permission denied (publickey)`
- A Raspberry Pi has no real-time clock, so apt and ACME can both fail in the first minute after
  boot until NTP corrects it
- AWS credentials MUST be configured (`buddy configure:aws` or env vars)
- Default region is `us-east-1` (from AWS_DEFAULT_REGION env)
- APP_KEY must be colon-separated format (validated during deployment)
- Server mode on AWS is one EC2 instance on the box pipeline, with no stack and no load balancer.
  Only `mode: 'serverless'` builds a CloudFormation stack
- Origin failover only retries GET, HEAD and OPTIONS on a cache miss; it does not protect writes,
  and the failover replica outlives `buddy cloud:remove`
- Jump boxes are optional, used for SSH access to private instances. They are stack resources:
  `infrastructure.jumpBox` in config/cloud.ts plus `buddy deploy`, found by the stack's
  `JumpBoxInstanceId` output. The stack is `stacksCloudName()` (`<project.name>-cloud`) in
  `stacksCloudRegion()` (AWS_REGION, else the configured region)
- `cloud:remove` with `--force` skips confirmation and is destructive
- CDK toolkit stack is named `stacks-toolkit`
- Environment mapping: `local` → `development`, others preserved
- Deploy hooks run before/after deployment for custom logic
- Proxied Cloudflare DNS zones can purge edge cache on deploy and via CLI (`cloudflarePurger` / `resolveCloudflareDnsPurge` in `@stacksjs/cloud`); purge diagnostics explain *why* a configured CDN cannot be purged rather than claiming no CDN is configured
- The cloud package has its own `package.json` with framework dependencies


## Configuration and provider evidence

The named `tsCloud` export in `config/cloud.ts` owns the provider and
infrastructure options; the default export is Stacks' surrounding cloud config.
The short infrastructure examples above show concepts, not a substitute for the
installed TsCloudConfig type. Refer to that file and the provider's implementation
before copying a server definition, mode or storage schema.

Fly.io is another native deploy branch (Docker registry image and leased Machines),
documented in `stacks-deploy`. The capability matrix at
`core/config/src/capabilities.ts` only retains experimental Hetzner/SSH
deploy contracts. Provider availability is separate from live conformance and
rollback evidence; no registry entry should be invented to make the table look
complete. Serverless resources, realtime topology and application queue drivers
each have their own runtime contract. Provisioned infrastructure does not
automatically wire the corresponding application adapter.
