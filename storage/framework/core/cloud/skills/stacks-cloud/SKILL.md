---
name: stacks-cloud
description: Use for cloud infra - AWS (EC2/Lambda/CDK/Route53/S3/SES), Hetzner, SSH/rpx/systemd. Covers @stacksjs/cloud.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, AWS / Hetzner / any 64-bit Debian or Ubuntu host over SSH
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Cloud Infrastructure

Cloud provisioning and infrastructure management across AWS, Hetzner, SSH hosts, and Fly.io via `@stacksjs/ts-cloud`. Pair with `stacks-deploy` for the deploy workflow.

## Disclosed References

Load only when your task touches that area:

- [AWS Hardening, Account Setup, Origin Failover, and Shared-Box Config](references/aws-hardening-and-failover.md) - automatic AWS IMDSv2/S3/RDS hardening, `buddy cloud:harden`, CloudFront origin failover, Hetzner/SSH LAN & `attachTo` shared-box rules, and `@stacksjs/cloud` + `@stacksjs/dns` helper functions.

## Key Paths

- Cloud package & deploy actions: `storage/framework/core/cloud/src/`, `storage/framework/core/deploy/`
- App cloud config & hooks: `config/cloud.ts`, `cloud/{serverless,servers,deploy-script}.ts`
- Driver state & CDK app: `storage/cloud/` (gitignored), `storage/framework/cloud/`

## Targets and `config/cloud.ts`

`cloud.provider` (overridden by `CLOUD_PROVIDER`, default `'aws'`) selects the provider:

- **`'aws'` (`mode: 'server'` default):** single EC2 box over SSM (tarball, systemd, `managedServices`, rpx gateway; no CloudFormation stack, no ALB, `infrastructure.storage` not used).
- **`'aws'` (`mode: 'serverless'`):** CloudFormation stack (Lambda, API Gateway, CloudFront, S3, SQS, optional DynamoDB/RDS).
- **`'hetzner'`:** Hetzner Cloud server + firewall + SSH box pipeline.
- **`'ssh'`:** adopted host (`buddy server:doctor` / `buddy server:setup`) + SSH box pipeline.

```ts
import type { CloudConfig } from '@stacksjs/types'
import type { CloudConfig as TsCloudConfig } from '@stacksjs/ts-cloud'

export const tsCloud: TsCloudConfig = {
  project: { name: 'my-app', slug: 'my-app', region: 'us-east-1' },
  cloud: { provider: 'hetzner' },
  mode: 'server',
}

const config: CloudConfig = {}
export default config
```

Extend the named `tsCloud` object for provider/sites/infrastructure settings; the default export holds surrounding Stacks cloud settings (such as tenant isolation and `deployOnlyEnv`).

## CLI Commands

```bash
buddy deploy                              # deploy application
buddy deploy:rollback [site]              # activate preserved release (Hetzner/SSH)
buddy server:doctor / buddy server:setup  # preflight / bootstrap SSH host
buddy cloud --diff / --ssh / --invalidate-cache
buddy cloud:add --jump-box                # inspect jump box (declare infrastructure.jumpBox + buddy deploy)
buddy cloud:harden --env production --dry-run   # preview AWS account password policy + root-use alarm
buddy cloud:remove --force / cloud:cleanup / cloud:optimize-cost
buddy domains:purchase|add|remove <domain>
```

## Gotchas

- **Read `config/cloud.ts` first:** AWS CloudFormation/CDK commands (`buddy cloud --diff`) do not apply to Hetzner or SSH boxes.
- **AWS `mode: 'server'` has no CloudFormation stack:** only `mode: 'serverless'` creates stacks, RDS instances, and `infrastructure.storage` buckets.
- **Provisioned infra does not wire app drivers:** defining an SQS queue in `config/cloud.ts` does not implement `QUEUE_DRIVER=sqs` in `@stacksjs/queue` (check `core/config/src/capabilities.ts`).
- **Missing SSH key paths fail up front** (`ssh.hosts[].privateKeyPath`). On Raspberry Pi hosts, NTP clock skew in the first minute after boot can fail apt/ACME.
- **Jump boxes are stack resources:** declare `infrastructure.jumpBox` and run `buddy deploy` (found via `JumpBoxInstanceId`).
- **Cloudflare edge purge:** proxied zones purge on deploy via `cloudflarePurger` / `resolveCloudflareDnsPurge`.
- **Environment mapping:** `local` maps to `development`; default AWS region is `us-east-1`; `APP_KEY` must be colon-separated (`base64:...`).
