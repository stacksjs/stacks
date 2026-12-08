---
title: Infrastructure
description: What a compliance platform tests in the AWS account an app runs in, and what a Stacks deploy sets there without being asked - IMDSv2 on every instance, buckets that refuse plain HTTP, and roles that reach only the app's own resources.
---
# Infrastructure

A compliance platform reads the live AWS account through a read-only role and tests what it finds there. The usual yardstick is the CIS AWS Foundations benchmark, which AWS Security Hub tests as well. Some of those tests are decided by the resources a deploy creates, not by anything in the app. `buddy deploy` on AWS creates them the way the benchmark asks:

- every instance answers the metadata service to IMDSv2 only,
- every bucket refuses a request made without TLS,
- the roles an app's servers and containers run as reach the app's own buckets, mail domain and parameters, not the whole account.

None of it is behind the [compliance profile](/compliance/profile). An app without a profile gets the same account.

This page is about AWS. A server on Hetzner, or a host reached over SSH, has no instance role and no bucket policy to set.

## What the standards ask

| Requirement | SOC 2 | HIPAA | CIS AWS Foundations | What does it in Stacks |
| --- | --- | --- | --- | --- |
| An instance's credentials cannot be read with a forged request | CC6.1, CC6.6 | 164.312(a)(1) | 5.6 in v3.0.0, 5.7 in v5.0.0 | `HttpTokens: required` on every instance |
| Data is encrypted on its way to storage | CC6.7 | 164.312(e)(1), 164.312(e)(2)(ii) | 2.1.1 in v3.0.0 and v5.0.0 | a deny on requests without TLS in every bucket's policy |
| A role reaches only what it needs | CC6.1, CC6.3 | 164.308(a)(4), 164.312(a)(1) | | roles that name the app's own buckets, mail domain and parameters |
| Data is encrypted at rest | CC6.1 | 164.312(a)(2)(iv) | | every bucket is encrypted, under a key of yours with `encryption: 'kms'` |
| Logs outlive the stack that wrote them | CC7.2 | 164.312(b) | | `retain: true` on a bucket |

The benchmark's own test for roles looks for a policy that allows every action on every resource. A role that names its actions and allows them on `*`, which is what a server's role used to be, passes it. Least privilege is what an auditor asks about, and it decides how far a break-in reaches.

## Instance metadata

An instance's role credentials are served by the instance metadata service. Version 1 answers any request that reaches it, which is how a request-forgery bug in an app turns into the instance's role. Every instance a deploy launches sets `HttpTokens: required`, so only IMDSv2, which needs a session token first, is answered: the box of a server-mode app, the servers and the jump box of a stack, worker groups and job machines.

The AWS SDKs and the AWS CLI use IMDSv2 already. Code on a server that still asks the metadata service without a token stops getting an answer.

An instance in a serverless stack is changed by the next deploy, without interrupting it. A server-mode box keeps the setting it was launched with until it is replaced. To change one in place:

```bash
aws ec2 modify-instance-metadata-options --instance-id i-0123456789abcdef0 --http-tokens required --http-endpoint enabled
```

## Buckets refuse plain HTTP

S3 answers `http://` as readily as `https://` unless the bucket's policy says otherwise. Every bucket in a serverless stack, which is where the buckets under `infrastructure.storage` are created, carries this statement in its policy:

```json
{
  "Sid": "DenyInsecureTransport",
  "Effect": "Deny",
  "Principal": "*",
  "Action": "s3:*",
  "Resource": ["arn:aws:s3:::my-app-production-private", "arn:aws:s3:::my-app-production-private/*"],
  "Condition": { "Bool": { "aws:SecureTransport": "false" } }
}
```

So do the buckets a deploy creates for itself: the release staging bucket of a server-mode app, the bucket a CloudFormation template is uploaded to when it is too large to send inline, and [failover replicas](/guide/cloud/origin-failover). So does a bucket `ensureBucket()` from `@stacksjs/storage` creates on AWS.

One kind of bucket cannot carry it. The S3 website endpoint speaks HTTP only, so a `website` bucket that the public reads directly is left out, and a TLS test will flag it. Give the app a domain and a certificate (`infrastructure.dns.domain` and `infrastructure.ssl`): website buckets are then served through CloudFront over HTTPS, they are private, and they get the deny like any other.

### Adding a statement of your own

The stack owns the policy of each bucket it creates. S3 keeps one policy per bucket, and CloudFormation will not create a policy for a bucket that already has one, so a grant you would otherwise add in the console goes in `config/cloud.ts`:

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  infrastructure: {
    storage: {
      exports: {
        policy: [{
          Sid: 'VendorRead',
          Effect: 'Allow',
          Principal: { AWS: 'arn:aws:iam::111122223333:root' },
          Action: 's3:GetObject',
          Resource: 'arn:aws:s3:::my-app-production-exports/*',
        }],
      },
    },
  },
}
```

If a bucket of a stack that is already deployed has a policy somebody wrote by hand, the first deploy after the upgrade stops with CloudFormation's `The bucket policy already exists on bucket ...`. Move its statements into `policy`, delete the hand-written policy, and deploy again.

## Encryption at rest, and buckets that are kept

A bucket under `infrastructure.storage` is encrypted with SSE-S3, under keys S3 owns, unless it says otherwise. Two more settings matter to an audit:

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  infrastructure: {
    storage: {
      records: {
        encryption: 'kms',
        kmsKeyArn: 'arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab',
        versioning: true,
        retain: true,
      },
    },
  },
}
```

- **`encryption: 'kms'`** encrypts under a KMS key, so every read is also a KMS call that CloudTrail records and the key's policy can refuse. With `kmsKeyArn` it is a key you manage, and the app's roles are granted that key through S3 only. Without it, it is the account's AWS managed key `aws/s3`.
- **`retain: true`** keeps the bucket, what it holds and its policy when the stack is deleted, or when an update would replace the bucket. Set it on a bucket that holds logs or records an audit will ask for.

`'kms'` is not for every bucket:

- A public bucket cannot use it, since requests for KMS-encrypted objects have to be signed. The deploy stops and says so.
- A bucket served through CloudFront cannot use the AWS managed key, whose policy cannot be changed to admit CloudFront. The deploy stops and says so. Name a customer managed key whose policy lets `cloudfront.amazonaws.com` decrypt.
- A bucket that receives S3 server access logs or load balancer access logs has to stay on SSE-S3, because AWS delivers those logs to SSE-S3 buckets only. No deploy stops for this one: the logs just never arrive.

## What the roles may reach

Which role an app runs as depends on [how it is deployed](/guide/cloud/deployment).

### Server mode

A server-mode app on AWS is one EC2 box. Unless you name an instance profile, the deploy creates the role `<slug>-<environment>-box` for it and removes it with the box. That role is there for the deploy, not for the app. It carries:

- the Systems Manager agent's policy, `AmazonSSMManagedEC2InstanceDefaultPolicy`, which is how a deploy reaches the box with no SSH port open,
- read access to the app's own release staging prefixes,
- list, read, write and delete on the backup prefix, when `infrastructure.compute.backups` writes to S3 with the box's own credentials.

It reaches no other bucket, no parameter and no mail identity. An app on a box that calls AWS uses the keys in its environment, or an instance profile you name:

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  infrastructure: {
    compute: {
      server: { iamInstanceProfile: 'my-app-production' },
    },
  },
}
```

A profile you name replaces that role, so it has to allow the same, or deploys and backups stop working:

- the managed policy `AmazonSSMManagedEC2InstanceDefaultPolicy`,
- `s3:GetObject` on `arn:aws:s3:::<slug>-<environment>-deploy/releases/*` and `arn:aws:s3:::<slug>-<environment>-deploy/bootstrap/*`,
- for backups written with the box's credentials, `s3:ListBucket` on the backup bucket, and `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `<bucket>/<prefix>/*`.

The policy AWS documents for an instance profile, `AmazonSSMManagedInstanceCore`, is the same agent policy with a read of every Parameter Store parameter in the account added. A role made by an earlier version carries it. It is moved when a box is next launched under the role, a first box or a replacement, and a deploy to a box that is already running does not touch its role. To move it without replacing the box:

```bash
aws iam attach-role-policy --role-name my-app-production-box --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedEC2InstanceDefaultPolicy
```

```bash
aws iam detach-role-policy --role-name my-app-production-box --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
```

### Serverless mode

A serverless app is a CloudFormation stack. The role its containers run as, and the role of any server in the stack, name the app's own resources:

| The role may | On | By default |
| --- | --- | --- |
| list, read and write objects | the buckets under `infrastructure.storage` | every one |
| use a KMS key, through S3 only | the `kmsKeyArn` of those buckets | each one named |
| send mail | the mail domain, any address at it, and the stack's configuration set | the domain under `infrastructure.email` |
| read parameters | a Parameter Store path and everything under it | `/<slug>/<environment>` |

Without `infrastructure.email`, the role cannot send mail at all. A container's role also writes to its own log group, and to no other. A server's role also keeps its backups, in the prefix of `infrastructure.compute.backups` and nowhere else. The jump box's role carries the agent's policy, and an NFS client's permissions on a file system it mounts.

Two grants still name every resource. The role ECS itself uses to start a container pulls images and ships logs on `*`, because `ecr:GetAuthorizationToken` takes no resource. The realtime server describes ElastiCache clusters on `*` to find Redis, which reads descriptions and no data.

`permissions` widens or narrows a role. It sits on an entry of `infrastructure.containers`, on `infrastructure.compute` and on an entry of `infrastructure.servers`:

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  infrastructure: {
    containers: {
      api: {
        permissions: {
          storage: ['private', 'backups'],
          buckets: ['shared-reports'],
          emailIdentities: ['example.com', 'billing@other.example'],
          parameterPaths: ['/my-app/production', '/shared'],
          statements: [{
            Sid: 'DeleteUploads',
            Effect: 'Allow',
            Action: 's3:DeleteObject',
            Resource: 'arn:aws:s3:::my-app-production-private/*',
          }],
        },
      },
    },
  },
}
```

| Key | Meaning |
| --- | --- |
| `storage` | The `infrastructure.storage` entries the role reaches, in place of all of them. `[]` grants none. A name that is not under `infrastructure.storage` stops the deploy. |
| `buckets` | Buckets the stack does not create, by bucket name. Added. |
| `bucketKeyArns` | The customer managed keys of those other buckets. Added. |
| `emailIdentities` | Domains or addresses it sends from, in place of the default. |
| `emailConfigurationSets` | Configuration sets it may send with, in place of the stack's own. |
| `parameterPaths` | Parameter Store paths it reads, in place of the default. |
| `statements` | IAM statements added as written, for anything the lists do not cover. |

Outside a server's backup prefix, the roles do not delete objects. An app that deletes what it stores adds `s3:DeleteObject` through `statements`, as above.

### After an upgrade

The next deploy of a stack built by an earlier version narrows its roles. A server's role used to allow S3, SES, Route 53 and Parameter Store actions on every resource in the account, and a container's role S3 reads and writes on every bucket. Check for an app that depended on one of these, and add it to `permissions`:

- a bucket the stack does not create,
- mail sent from an identity other than the stack's mail domain, bulk sending, or the SES verification calls,
- a parameter outside `/<slug>/<environment>`,
- Route 53 record changes made from a server.

AWS notes that the restrictions of the SES sandbox keep some IAM policies for SES from working. If mail is refused with an authorization error in an account that is still in the sandbox, look there before concluding the grant is wrong.

## What stays your job

- **The rest of the account.** A deploy hardens what it creates. IAM users, access keys, the root account and resources made in the console are yours. [Access Reviews](/compliance/access-reviews) covers the app's own accounts.
- **What is not covered yet.** CloudTrail with the benchmark's alarms, GuardDuty and AWS Config, VPC flow logs, and a web application firewall on the load balancer are separate pieces of work. Until they land, turn them on in the account yourself: a compliance platform tests for each.
- **Other roles in a stack.** A function's role, and the serverless realtime handler's, are as they were.
- **A box that is already running.** Its metadata setting and its role's agent policy change when it is replaced, or with the commands above.
