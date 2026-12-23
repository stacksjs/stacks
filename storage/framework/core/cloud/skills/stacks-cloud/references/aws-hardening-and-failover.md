# AWS Hardening, Account Setup, Origin Failover, and Shared-Box Config

Deep reference for `stacks-cloud`. Load when configuring AWS IMDSv2/bucket/RDS hardening, running `buddy cloud:harden`, setting up CloudFront origin failover, configuring Hetzner/SSH shared boxes and LAN mode, or calling `@stacksjs/cloud` / `@stacksjs/dns` helpers.

## Table of Contents

- [AWS automatic hardening and compliance defaults](#aws-automatic-hardening-and-compliance-defaults)
- [One-time AWS account hardening (`buddy cloud:harden`)](#one-time-aws-account-hardening-buddy-cloudharden)
- [CloudFront origin failover (AWS)](#cloudfront-origin-failover-aws)
- [Hetzner and SSH targets, LAN rule, and shared boxes](#hetzner-and-ssh-targets-lan-rule-and-shared-boxes)
- [Cloud and Route53 helper APIs](#cloud-and-route53-helper-apis)

## AWS automatic hardening and compliance defaults

Always enabled on AWS deploys (see `docs/compliance/infrastructure.md`; Multi-AZ RDS activates under `hipaa`):

- **IMDSv2:** every instance requires `HttpTokens: required`.
- **S3 TLS-only bucket policies:** all stack, release-staging, template, and failover buckets deny non-TLS requests (website-endpoint buckets without `dns.domain`+`ssl` excluded). Add extra grants via `storage.<name>.policy` (hand-written policies collide with deploy). Use `encryption: 'kms'` (`kmsKeyArn` optional) and `retain: true` per bucket (access-log buckets stay SSE-S3).
- **Scoped IAM roles:** serverless compute roles scope to app buckets, mail domain, and `/<slug>/<env>` parameters (widen via `permissions`). Server-mode boxes run as `<slug>-<env>-box` with `AmazonSSMManagedEC2InstanceDefaultPolicy` (never `AmazonSSMManagedInstanceCore`).
- **RDS (`infrastructure.databases`, serverless only):** master password auto-generated in Secrets Manager (declaring `password` in `config/cloud.ts` stops deploy), private subnets, security-group restricted, 7-35d backups (`backupRetentionDays`), encrypted storage (`kmsKeyId`), Multi-AZ under `hipaa`. Pass configs through `withComplianceDefaults()` from `@stacksjs/cloud`.

## One-time AWS account hardening (`buddy cloud:harden`)

Sets account-wide controls that no stack owns (`planAccountHardening` / `applyAccountHardening` from `@stacksjs/ts-cloud`):

- Raises IAM password policy (>= 14 chars, all 4 classes, last 24 refused) without weakening existing settings or adding expiry.
- Creates CloudTrail metric filter `root-account-usage`, SNS topic `account-security-alarms` (`--email`), and alarm (requires an existing multi-region CloudTrail delivering to CloudWatch Logs; exits 1 if absent).
- Supports `--dry-run`, `--yes`, `--json`, and `--env production` (loads `.env.production`). Never alters credentials or deletes resources.

## CloudFront origin failover (AWS)

Configure under `tsCloud.infrastructure` in `config/cloud.ts` (docs: `docs/guide/cloud/origin-failover.md`):

```typescript
storage: {
  public: { website: true, failover: { region: 'us-west-2', connectionAttempts: 1, connectionTimeout: 3 } },
},
cdn: {
  frontend: { origin: 'a.s3.us-east-1.amazonaws.com', failoverOrigin: 'b.s3.us-west-2.amazonaws.com' },
},
```

- Bucket `failover` requires CloudFront (`website: true`, `dns.domain`, and `ssl`). Only GET/HEAD/OPTIONS behaviors may target an origin group (write routes like `/api/*` throw at generation).
- Default failover codes: `[403, 404, 500, 502, 503, 504]` for buckets, `[500, 502, 503, 504]` for CDN. Replica buckets are managed outside the stack (`ensureFailoverReplicaBuckets`, `grantFailoverReplicaAccess`, `seedFailoverReplicas`) and outlive `buddy cloud:remove`.

## Hetzner and SSH targets, LAN rule, and shared boxes

```typescript
cloud: { provider: 'ssh' },
ssh: {
  profile: 'raspberry-pi', // or 'generic'
  hosts: [{ host: 'pi-stacks.local', user: 'pi', port: 22, privateKeyPath: '~/.ssh/id_ed25519', role: 'app' }],
  hostKey: 'pin',          // 'pin' | 'accept-new' | 'insecure'
  sudo: true,
  publicIp: 'auto',        // omit to stay LAN-only
  lan: { hostname: 'pi-stacks.local', tls: 'local-ca' },
},
```

- Env overrides: `TS_CLOUD_SSH_HOST`, `TS_CLOUD_SSH_USER`, `TS_CLOUD_SSH_PORT`, `TS_CLOUD_SSH_KEY`. Single-host only (first `role: 'app'` or unroled host).
- **LAN rule:** private/RFC1918/CGNAT/`.local` hosts skip DNS/Let's Encrypt/CDN/mail and use local CA TLS; set `ssh.publicIp` or `TS_CLOUD_SSH_PUBLISH_DNS=1` when port-forwarding 80/443.
- **Shared boxes:** set `tsCloud.cloud.attachTo = process.env.CLOUD_ATTACH_TO || undefined`. Attached projects skip box provisioning and own `/etc/rpx/sites.d/<slug>.json` wholesale (unique `project.slug`, declare every served domain).
- **State:** `storage/cloud/state/<stack>.json` stores pinned SSH host/fingerprint metadata.

## Cloud and Route53 helper APIs

- `@stacksjs/cloud`: `getSecurityGroupId`, `getJumpBoxInstanceId`, `purchaseDomain`, `hasBeenDeployed`, `isFirstDeployment`, `isFailedState`, `addJumpBox`, `deleteJumpBox`, `cloudflarePurger`, `resolveCloudflareDnsPurge`, and cleanup helpers (`deleteStacksBuckets`, `deleteStacksFunctions`, `deleteLogGroups`, `deleteParameterStore`, `deleteVpcs`, `deleteCdkRemnants`, `deleteIamUsers`, `deleteSubnets`).
- `@stacksjs/dns`: `createHostedZone`, `deleteHostedZone`, `findHostedZone`, `getNameservers`, `getHostedZoneNameservers`, `updateNameservers`, `deleteHostedZoneRecords`, `writeNameserversToConfig`.
- Server list (`cloud/servers.ts`) and CDK stack (`storage/framework/cloud/`, stack name `{slug}-cloud`, toolkit `stacks-toolkit`).
