---
title: Cloud Deployment
description: Stacks provides first-class cloud deployment support with automated infrastructure provisioning. Deploy your applications to AWS with a single command.
---
# Cloud

Stacks provides first-class cloud deployment support with automated infrastructure provisioning. Deploy your applications to AWS with a single command.

## Deploy targets

`cloud.provider` in `config/cloud.ts` decides where `buddy deploy` ships. This page covers the AWS
target, which is the default.

| `cloud.provider` | Target | Guide |
|---|---|---|
| `'aws'` (default) | CloudFormation stack on AWS | This page |
| `'hetzner'` | A Hetzner Cloud server | [Deploy](/guide/cloud/deployment) |
| `'ssh'` | A Linux host you already own | [Raspberry Pi](/guide/cloud/raspberry-pi) |

## Overview

Stacks Cloud offers:

- **One-command deployment** - Deploy with `buddy deploy`
- **Automated infrastructure** - AWS resources provisioned automatically
- **Zero-downtime updates** - Rolling deployments with health checks
- **Automatic scaling** - Scale based on demand
- **Built-in CDN** - CloudFront for static assets
- **SSL/TLS** - Automatic certificate management

## Quick Start

### Prerequisites

1. AWS account with appropriate permissions
2. AWS CLI configured (`aws configure`)
3. Stacks project initialized

### First Deployment

```bash
# Deploy to production (the first run provisions the cloud resources)
buddy deploy
```

## Cloud Configuration

```typescript
// config/cloud.ts
import { defineCloud } from '@stacksjs/config'

export default defineCloud({
  provider: 'aws',

  region: process.env.AWS_REGION || 'us-east-1',

  domain: 'myapp.com',

  compute: {
    type: 'serverless', // 'serverless' | 'container' | 'vm'
    memory: 1024, // MB for Lambda
    timeout: 30, // seconds
  },

  database: {
    type: 'aurora-serverless',
    minCapacity: 0.5,
    maxCapacity: 4,
    autoPause: true,
    pauseAfter: 300, // 5 minutes
  },

  storage: {
    bucket: 'myapp-storage',
    cdn: true,
  },

  cache: {
    type: 'elasticache',
    nodeType: 'cache.t3.micro',
  },

  cdn: {
    enabled: true,
    priceClass: 'PriceClass_100',
    customDomain: true,
  },
})
```

## Deployment Environments

### Development

```bash
# Deploy to development
buddy deploy --env=development
```

### Staging

```bash
# Deploy to staging
buddy deploy --env=staging
```

### Production

```bash
# Deploy to production
buddy deploy --env=production

# Or simply
buddy deploy
```

## Infrastructure Components

### Compute Options

#### Serverless (Lambda)

Best for: Variable workloads, cost optimization

```typescript
compute: {
  type: 'serverless',
  memory: 1024,
  timeout: 30,
  provisioned: 5, // Optional: provisioned concurrency
}
```

#### Containers (ECS/Fargate)

Best for: Consistent workloads, long-running processes

```typescript
compute: {
  type: 'container',
  cpu: 256,
  memory: 512,
  desiredCount: 2,
  minCount: 1,
  maxCount: 10,
}
```

#### Virtual Machines (EC2)

Best for: Maximum control, specific requirements

```typescript
compute: {
  type: 'vm',
  instanceType: 't3.small',
  minInstances: 2,
  maxInstances: 10,
}
```

### Database Options

#### Aurora Serverless

```typescript
database: {
  type: 'aurora-serverless',
  engine: 'mysql', // or 'postgres'
  minCapacity: 0.5,
  maxCapacity: 8,
  autoPause: true,
}
```

#### RDS

```typescript
database: {
  type: 'rds',
  engine: 'mysql',
  instanceClass: 'db.t3.small',
  multiAZ: true,
  storage: 100, // GB
}
```

#### DynamoDB

```typescript
database: {
  type: 'dynamodb',
  billingMode: 'PAY_PER_REQUEST',
}
```

### Cache Options

#### ElastiCache (Redis)

```typescript
cache: {
  type: 'elasticache',
  engine: 'redis',
  nodeType: 'cache.t3.micro',
  numNodes: 1,
}
```

#### DynamoDB Accelerator (DAX)

```typescript
cache: {
  type: 'dax',
  nodeType: 'dax.t3.small',
}
```

### Storage

```typescript
storage: {
  bucket: 'myapp-storage',
  versioning: true,
  encryption: true,
  cdn: true,
  cors: [
    {
      allowedOrigins: ['https://myapp.com'],
      allowedMethods: ['GET', 'PUT'],
    },
  ],
}
```

### Persistent compute storage

The Hetzner compute owner can declare block volumes and deployment placement in
`config/cloud.ts`. Attached projects inherit the host policy when they deploy.
Existing volumes are adopted by exact name and are never reformatted or shrunk.

```typescript
compute: {
  size: 'xlarge', // CX53
  resize: { whenUnavailable: 'keep-current', upgradeDisk: true },
  volumes: {
    deployments: {
      size: 250,
      mountPath: '/var/lib/deployments',
      deleteProtection: true,
    },
  },
  deploymentStorage: {
    volume: 'deployments',
    migrateExisting: true,
    includeBackups: true,
  },
  monitoring: {
    filesystems: ['/', { path: '/var/lib/deployments', requiredMount: true }],
  },
}
```

Preview with `buddy cloud:apply --dry-run`; apply with
`buddy cloud:apply --yes`. The ts-cloud CLI exposes the same operation as
`cloud apply`. An unavailable server type remains pending while storage is
applied. A server resize requires a restart; volume placement copies online,
verifies under deployment locks, and keeps running processes on their current
release. Shared databases stay at their existing paths.

Mounts persist by filesystem UUID. Bind mounts preserve `/var/www` release and
backup paths, and systemd dependencies prevent applications from starting on
unmounted storage. Every minute, the storage check verifies volume identity and
deployment mounts; the metrics collector reports each configured filesystem.
Inactive root copies are reclaimed hourly, preserving active and current code.
The dashboard exposes filesystem usage and mount health. Declare additional
writer locks in `deploymentStorage.locks` and systemd consumers in
`deploymentStorage.dependentUnits`; the owner configuration keeps these
host-specific integrations alongside the volume declaration.

Keep webhook secrets on the host with a typed reference:

```typescript
notifications: {
  discord: {
    webhookUrl: { envFile: '/etc/myapp/notifications.env', variable: 'DISCORD_WEBHOOK_URL' },
  },
}
```

The notifier reads assignments as data and retries failed deliveries through
monitoring's persisted state. Storage policy lives at
`/etc/ts-cloud/compute-storage.json`; reports and migration health comparisons
live under `/var/lib/ts-cloud`. The runtime is TypeScript executed by Bun.

### CDN (CloudFront)

```typescript
cdn: {
  enabled: true,
  priceClass: 'PriceClass_100', // US, Canada, Europe
  customDomain: true,
  certificate: 'auto', // Automatic ACM certificate
  compression: true,
  http2: true,
}
```

## Domain & SSL

### Custom Domain

```typescript
domain: {
  name: 'myapp.com',
  hostedZone: 'myapp.com',
  certificate: 'auto',
  subdomains: {
    api: 'api.myapp.com',
    cdn: 'cdn.myapp.com',
  },
}
```

### Automatic SSL

Stacks automatically provisions and renews SSL certificates via AWS Certificate Manager.

## Environment Variables

Buddy does not ship cloud environment commands yet. Manage your app's environment
variables locally (or via your platform's secret store), then redeploy:

```bash
# Set a variable in your .env
buddy env:set APP_KEY secret123

# Read a variable back
buddy env:get APP_KEY
```

## Scaling

### Auto Scaling

```typescript
scaling: {
  enabled: true,
  minInstances: 2,
  maxInstances: 20,
  targetCPU: 70, // Scale when CPU > 70%
  targetMemory: 80,
  scaleInCooldown: 300,
  scaleOutCooldown: 60,
}
```

### Manual Scaling

Manual scaling from the CLI is not implemented yet; scaling is configured through `config/cloud.ts` as shown above.

## Monitoring

### CloudWatch Integration

```typescript
monitoring: {
  enabled: true,
  metrics: ['cpu', 'memory', 'requests', 'errors'],
  alarms: {
    errorRate: {
      threshold: 5,
      period: 60,
      notification: 'alerts@myapp.com',
    },
    latency: {
      threshold: 1000, // ms
      period: 60,
      notification: 'alerts@myapp.com',
    },
  },
}
```

### Logs

A `buddy cloud:logs` command is not implemented yet; view logs in CloudWatch or via your server's journal (e.g. `journalctl -u <service>` on the deploy target).

## Deployments

### Zero-Downtime Deployment

```bash
# Default deployment (zero-downtime)
buddy deploy

# Skip the confirmation prompt (e.g. in CI)
buddy deploy --yes
```

### Rollback

Each deploy keeps the releases before it on the server. Switch back to one:

```bash
# Show what would change, without changing it
buddy deploy:rollback --dry-run

# Back to the release before the live one, on the only site, or on a named one
buddy deploy:rollback
buddy deploy:rollback app

# A particular release, another environment, or every site at once
buddy deploy:rollback app --to <release>
buddy deploy:rollback app --env staging
buddy deploy:rollback --all
```

A rollback changes which release serves traffic. It does not undo database migrations.

### Deployment History

```bash
# Inspect servers, sites & deploys in the local cloud cockpit
buddy cloud:dashboard
```

## CI/CD Integration

### GitHub Actions

```yaml
# .github/workflows/deploy.yml
name: Deploy

on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:

      - uses: actions/checkout@v4

      - name: Setup Bun

        uses: oven-sh/setup-bun@v1

      - name: Install dependencies

        run: bun install

      - name: Run tests

        run: bun test

      - name: Deploy

        run: bun run deploy
        env:
          AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
```

## Cost Optimization

### Serverless

- Use Aurora Serverless with auto-pause
- Configure appropriate Lambda memory
- Use CloudFront caching effectively

### Containers

- Use Spot instances for non-critical workloads
- Right-size your containers
- Implement efficient auto-scaling

### General

```bash
# Remove cost-heavy resources that can be re-applied later
buddy cloud:optimize-cost
```

## Security

### IAM Roles

Stacks creates least-privilege IAM roles automatically.

### VPC Configuration

```typescript
vpc: {
  enabled: true,
  cidr: '10.0.0.0/16',
  privateSubnets: 2,
  publicSubnets: 2,
  natGateway: true,
}
```

### WAF (Web Application Firewall)

```typescript
waf: {
  enabled: true,
  rules: ['AWSManagedRulesCommonRuleSet', 'AWSManagedRulesKnownBadInputsRuleSet'],
  rateLimit: 1000, // requests per 5 minutes
}
```

## Commands Reference

```bash
# Deploy application
buddy deploy

# Show the diff of the current, undeployed cloud changes
buddy cloud:diff

# Check for a jump box (declared by infrastructure.jumpBox, created by buddy deploy)
buddy cloud:add --jump-box

# Inspect servers, sites & deploys in the local cloud cockpit
buddy cloud:dashboard

# Invalidate the CloudFront cache
buddy cloud:invalidate-cache

# Remove cost-heavy resources that can be re-applied later
buddy cloud:optimize-cost

# Destroy infrastructure (alias: buddy undeploy)
buddy cloud:remove
```

## Best Practices

1. **Start small** - Begin with serverless, scale as needed
2. **Use staging** - Test deployments in staging first
3. **Monitor costs** - Review billing regularly
4. **Enable alerts** - Set up CloudWatch alarms
5. **Secure secrets** - Use environment variables for sensitive data

## Related

- [Deploy](/guide/cloud/deployment) - the three deploy targets and the release flow
- [Raspberry Pi](/guide/cloud/raspberry-pi) - deploying to a host you already own, over SSH
- [Configuration](/guide/config) - Application configuration
- [CI/CD](/guide/ci) - Continuous integration setup
- [Testing](/guide/testing) - Test before deploying
