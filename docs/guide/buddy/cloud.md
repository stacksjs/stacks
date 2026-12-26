---
title: Cloud Command
description: "The buddy cloud command provides tools for interacting with and managing your Stacks cloud infrastructure on AWS."
---
# Cloud Command

The `buddy cloud` command provides tools for interacting with and managing your Stacks cloud infrastructure on AWS.

## Basic Usage

```bash
# Show cloud options
buddy cloud

# SSH into cloud infrastructure
buddy cloud --ssh

# View infrastructure diff
buddy cloud --diff
```

## Command Syntax

```bash
buddy cloud [options]
buddy cloud:add [options]
buddy cloud:remove [options]
buddy cloud:cleanup [options]
buddy cloud:optimize-cost [options]
buddy cloud:invalidate-cache [options]
buddy cloud:diff [options]
buddy cloud:harden [options]
```

## Available Commands

### Cloud SSH

Connect to your cloud infrastructure via SSH:

```bash
buddy cloud --ssh
# or
buddy cloud --connect
```

This uses AWS Systems Manager Session Manager to connect to your jump box, the instance the deployed stack reports as its `JumpBoxInstanceId` output. It needs the [AWS CLI's Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html).

### Cloud Diff

Preview infrastructure changes before deploying:

```bash
buddy cloud --diff
# or
buddy cloud:diff
```

### Invalidate CDN Cache

Invalidate CloudFront cache:

```bash
buddy cloud --invalidate-cache
buddy cloud:invalidate-cache
buddy cloud:invalidate-cache --paths "/*"
```

## Cloud Add Commands

### Add Jump Box

The jump box (bastion host) is part of your stack. Declare it in the `tsCloud` export of `config/cloud.ts` and deploy:

```ts
infrastructure: {
  jumpBox: true,
  // or: jumpBox: { size: 'micro', allowedCidrs: ['203.0.113.0/24'], databaseTools: true, mountEfs: true },
},
```

```bash
buddy deploy
```

CloudFormation creates the instance in the stack's VPC, with its security group and an SSM role. `buddy cloud:add --jump-box` reports whether the deployed stack has one, and what to change when it does not. It does not create instances outside the stack.

## Cloud Remove Commands

### Remove Infrastructure

Remove all cloud infrastructure:

```bash
buddy cloud:remove
# or
buddy cloud:rm
buddy undeploy
```

`buddy cloud:destroy <server>` is a different command: it deletes one server and leaves the rest.

### Remove Jump Box

Remove `infrastructure.jumpBox` from `config/cloud.ts` (or set `enabled: false`) and run `buddy deploy`. CloudFormation deletes the instance, its security group and its role. `buddy cloud:remove --jump-box` reports whether the stack still has one.

### Skip Confirmation

Skip confirmation prompts:

```bash
buddy cloud:remove --yes
```

## Cloud Cleanup

Clean up retained resources after infrastructure removal:

```bash
buddy cloud:cleanup
# or
buddy cloud:clean-up
```

This removes:

- S3 buckets
- Lambda functions
- Log groups
- Parameter store entries
- VPCs and subnets
- CDK remnants
- IAM users

## Cost Optimization

Remove non-essential resources to reduce costs:

```bash
buddy cloud:optimize-cost
```

By default, this checks for a jump box, the one optional resource that can be declared again later, and says how to drop it from the stack.

## Account Hardening

Set what belongs to the AWS account and to no stack: the IAM password policy, and an alarm that tells someone when the root user is used.

```bash
# Show what would change, and change nothing
buddy cloud:harden --env production --dry-run

# Show the changes, ask, then make them
buddy cloud:harden --env production --email security@example.com
```

The command reads the account, lists what is already in place, what it would change and what only a person can do, and asks before it changes anything. Running it again is safe: it changes only what is missing.

- **The password policy** gets a minimum length of 14 characters, all four character types and a memory of the last 24 passwords. Settings the account already has stay, and nothing gets weaker.
- **The alarm** is a metric filter on the log group of the account's CloudTrail trail, an SNS topic, a subscription for the address given with `--email`, and a CloudWatch alarm. The command does not create a trail: without one it sets the password policy, says so, and exits 1.
- **Credentials** are never touched. No password, access key or MFA device is created, changed or deleted, the root user's included.

It acts on the account its AWS credentials belong to and names that account before it asks. `--env production` uses the credentials a deploy to production uses, read from `.env.production`. Without `--env` it uses the ones already in the shell, or a profile in `~/.aws/credentials`.

It exits 0 when the account has both settings, 1 when AWS refuses a change or something is left that only a person can do, and 9 for flags that cannot run as given.

See [Infrastructure](/compliance/infrastructure#the-account-itself) for each setting, the benchmark tests they answer and the permissions the command needs.

## Options Reference

### Common Options

| Option | Description |
|--------|-------------|
| `-p, --project [project]` | Target a specific project |
| `--verbose` | Enable verbose output |

### Cloud Command Options

| Option | Description |
|--------|-------------|
| `--ssh` | SSH into the cloud |
| `--connect` | Alias for --ssh |
| `--invalidate-cache` | Invalidate CloudFront cache |
| `--paths [paths]` | Paths to invalidate |
| `--diff` | Show infrastructure diff |

### Cloud Remove Options

| Option | Description |
|--------|-------------|
| `--jump-box` | Check for the jump box and say how to remove it |
| `--force` | Force deletion of stuck stacks |
| `--yes` | Skip confirmation prompts |

### Cloud Harden Options

| Option | Description |
|--------|-------------|
| `--dry-run` | Show what would change and change nothing |
| `--email <address>` | Address to tell when the root user is used |
| `--env <environment>` | Use the AWS credentials and Region a deploy to this environment uses |
| `--region <region>` | Region to look for the account's CloudTrail trail from (default: the project's) |
| `--yes` | Make the displayed changes without prompting. Needed in a shell that cannot answer a question |
| `-J, --json` | Print the plan, and the outcome of applying it, as JSON. Needs `--dry-run` or `--yes` |

## Examples

### SSH into Cloud

```bash
buddy cloud --ssh
```

Once connected, you can:

- Debug application issues
- Check logs
- Run database commands
- Test network connectivity

### Preview Infrastructure Changes

```bash
buddy cloud:diff
```

Review changes before deploying to avoid surprises.

### Complete Infrastructure Removal

```bash
# Remove infrastructure
buddy cloud:remove

# If any resources remain, clean them up
buddy cloud:cleanup
```

### Add Jump Box for Debugging

```bash
# Set infrastructure.jumpBox: true in config/cloud.ts, then
buddy deploy

# SSH into it
buddy cloud --ssh

# When done, remove infrastructure.jumpBox and deploy again (to save costs)
buddy deploy
```

### Invalidate Specific Paths

```bash
buddy cloud:invalidate-cache --paths "/api/*,/static/*"
```

## AWS Configuration

### Environment Variables

Set these in your `.env.production` file:

```bash
AWS_ACCESS_KEY_ID=your-access-key
AWS_SECRET_ACCESS_KEY=your-secret-key
AWS_REGION=us-east-1
AWS_ACCOUNT_ID=123456789012
```

### AWS Credentials File

Alternatively, configure `~/.aws/credentials`:

```ini
[stacks]
aws_access_key_id = your-access-key
aws_secret_access_key = your-secret-key

[default]
aws_access_key_id = your-access-key
aws_secret_access_key = your-secret-key
```

## Troubleshooting

### SSH Connection Failed

```bash
# Ensure SSM agent is running
# Check AWS credentials
buddy cloud --ssh --verbose
```

### Stack Stuck in DELETE_FAILED

CloudFormation could not delete one of the resources. The stack's events name it:

```bash
buddy cloud:remove --verbose
```

Remove what blocks it, such as the objects in a bucket, and run `buddy cloud:remove` again. Then clean up what the stack leaves behind:

```bash
buddy cloud:cleanup
```

### Access Denied Errors

1. Check AWS credentials are valid
2. Verify IAM permissions include necessary actions
3. Check if MFA is required

```bash
# View detailed error
buddy cloud:remove --verbose
```

### Resources Not Fully Removed

Some resources are retained by design (like S3 buckets with data). Use cleanup:

```bash
buddy cloud:cleanup
```

### Credentials Expired

```bash
# Check credential validity
aws sts get-caller-identity

# Refresh credentials if needed
```

## Best Practices

### Cost Management

```bash
# Check for a jump box you no longer need (removing it is a config change and a deploy)
buddy cloud:remove --jump-box

# Or use cost optimization
buddy cloud:optimize-cost
```

### Before Major Changes

```bash
# Always preview changes
buddy cloud:diff

# Then deploy
buddy deploy
```

### Complete Teardown

```bash
# Step 1: Remove infrastructure
buddy cloud:remove --yes

# Step 2: Clean up remaining resources
buddy cloud:cleanup
```

## Related Commands

- [buddy deploy](/guide/buddy/deploy) - Deploy to cloud
- [buddy domains](/guide/buddy/domains) - Manage domains
- [buddy dns](/guide/buddy/dns) - DNS management
