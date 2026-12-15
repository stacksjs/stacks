---
title: Infrastructure
description: What a compliance platform tests in the AWS account an app runs in, and what Stacks sets there - IMDSv2 on every instance, buckets that refuse plain HTTP, private and encrypted databases, roles that reach only the app's own resources, CloudTrail to CloudWatch Logs with the 14 CIS alarms, GuardDuty and AWS Config, VPC flow logs, private subnets and closed SSH, ALB WAFv2, access logs and deletion protection, and the account's password policy and root-user alarm.
---
# Infrastructure

A compliance platform reads the live AWS account through a read-only role and tests what it finds there. The usual yardstick is the CIS AWS Foundations benchmark, which AWS Security Hub tests as well. Some of those tests are decided by the resources a deploy creates, not by anything in the app. `buddy deploy` on AWS creates them the way the benchmark asks:

- every instance answers the metadata service to IMDSv2 only,
- every bucket refuses a request made without TLS,
- every database is private, encrypted and backed up, and its password is generated in AWS Secrets Manager rather than written into the config,
- the roles an app's servers and containers run as reach the app's own buckets, mail domain and parameters, not the whole account.

None of it is behind the [compliance profile](/compliance/profile), and an app without a profile gets the same account. The profile adds five things: under `soc2` and `hipaa`, the stack includes a [CloudTrail trail to CloudWatch Logs with all 14 CIS alarms](#cloudtrail-and-the-cis-alarms), [GuardDuty and AWS Config](#guardduty-and-aws-config) with findings routed to alerts, [VPC flow logs, private app subnets and closed SSH](#vpc-flow-logs-private-subnets-and-ssh), and [a WAFv2 web ACL, access logs and deletion protection on the load balancer](#load-balancer-waf-access-logs-and-deletion-protection), and under `hipaa`, each database keeps a standby in a second availability zone.

Two more tests are about the account, not about anything a deploy creates: the IAM password policy, and an alarm that tells someone when the root user is used. [`buddy cloud:harden`](#the-account-itself) sets those, once for each account.

This page is about AWS. A server on Hetzner, or a host reached over SSH, has no instance role and no bucket policy to set.

## What the standards ask

| Requirement | SOC 2 | HIPAA | CIS AWS Foundations | What does it in Stacks |
| --- | --- | --- | --- | --- |
| An instance's credentials cannot be read with a forged request | CC6.1, CC6.6 | 164.312(a)(1) | 5.6 in v3.0.0, 5.7 in v5.0.0 | `HttpTokens: required` on every instance |
| Data is encrypted on its way to storage | CC6.7 | 164.312(e)(1), 164.312(e)(2)(ii) | 2.1.1 in v3.0.0 and v5.0.0 | a deny on requests without TLS in every bucket's policy |
| A role reaches only what it needs | CC6.1, CC6.3 | 164.308(a)(4), 164.312(a)(1) | | roles that name the app's own buckets, mail domain and parameters |
| Data is encrypted at rest | CC6.1 | 164.312(a)(2)(iv) | | every bucket is encrypted, under a key of yours with `encryption: 'kms'` |
| A database's storage is encrypted | CC6.1 | 164.312(a)(2)(iv) | 2.3.1 in v3.0.0, 2.2.1 in v5.0.0 | every database is encrypted, under a key of yours with `kmsKeyId` |
| A database cannot be reached from the internet | CC6.1, CC6.6 | 164.312(a)(1) | 2.3.3 in v3.0.0, 2.2.3 in v5.0.0 | private subnets, no public address, and only the stack's own containers, servers and functions admitted |
| A database takes minor version upgrades | CC7.1 | 164.308(a)(1)(ii)(B) | 2.3.2 in v3.0.0, 2.2.2 in v5.0.0 | automatic minor version upgrades on every database |
| A database's backups are kept at least a week | A1.2 | 164.308(a)(7)(ii)(A) | | 7 days of automated backups, up to 35 with `backupRetentionDays` |
| A database keeps running when its zone fails | A1.2 | 164.308(a)(7)(ii)(C) | 2.2.4 in v5.0.0 | `multiAZ: true`, the default under `hipaa` |
| No database password is written down | CC6.1 | 164.312(a)(1) | | a master password generated in AWS Secrets Manager |
| Logs outlive the stack that wrote them | CC7.2 | 164.312(b) | | `retain: true` on a bucket |
| AWS API activity is recorded in every Region | CC7.2 | 164.312(b), 164.316(b)(2)(i) | 3.1, 3.2, 3.4, 3.6, 3.7 in v3.0.0 | `infrastructure.security.cloudtrail`, on by default under `soc2` and `hipaa` |
| Suspicious AWS account changes raise alarms | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) | 4.1 to 4.14 in v3.0.0 (Security Hub CloudWatch.1 to CloudWatch.14) | 14 metric filters and alarms generated with `infrastructure.security.cloudtrail` |
| Threat detection monitors the AWS account | CC7.2, CC7.3 | 164.308(a)(1)(ii)(D), 164.312(b) | Security Hub GuardDuty.1 | `infrastructure.security.guardDuty`, on by default under `soc2` and `hipaa` |
| AWS resource configurations are recorded continuously | CC7.1, CC7.2 | 164.308(a)(1)(ii)(D), 164.312(b) | 3.5 in v3.0.0 (Security Hub Config.1) | `infrastructure.security.awsConfig`, on by default under `soc2` and `hipaa` |
| VPC network traffic is logged | CC6.6, CC7.2 | 164.312(b), 164.316(b)(2)(i) | 3.9 in v3.0.0 (Security Hub EC2.6) | `infrastructure.network.flowLogs`, on by default under `soc2` and `hipaa` |
| App workloads and databases run in private subnets | CC6.6 | 164.312(a)(1), 164.312(e)(1) | Security Hub ECS.2, EC2.19 | `infrastructure.network.privateSubnets`, on by default under `soc2` and `hipaa` |
| SSH port 22 is closed to the public internet | CC6.1, CC6.6 | 164.312(a)(1) | 5.2 in v3.0.0 (Security Hub EC2.13) | Closed by default on AWS (SSM for access); restrict to `infrastructure.compute.sshCidrs` on AWS and Hetzner |
| A web application firewall sits on the load balancer | CC6.6 | 164.312(a)(1), 164.312(e)(1) | Security Hub WAF.10, ELB.16 | `infrastructure.loadBalancer.waf` (regional WAFv2 with `AWSManagedRulesCommonRuleSet`), on by default under `soc2` and `hipaa` |
| Load balancer requests are logged | CC7.2 | 164.312(b), 164.316(b)(2)(i) | Security Hub ELB.5 | `infrastructure.loadBalancer.accessLogs` to a retained SSE-S3 bucket, on by default under `soc2` and `hipaa` |
| The load balancer cannot be deleted by accident | A1.2, CC6.1 | 164.308(a)(7)(ii)(C) | Security Hub ELB.6 | `infrastructure.loadBalancer.deletionProtection`, on by default under `soc2` and `hipaa` |
| IAM passwords are long, mixed and not reused | CC6.1 | 164.308(a)(5)(ii)(D), 164.312(d) | 1.8 and 1.9 in v3.0.0, 1.7 and 1.8 in v5.0.0 | `buddy cloud:harden` |
| Someone is told when the root user is used | CC7.2 | 164.308(a)(1)(ii)(D), 164.312(b) | 3.3 in v1.2.0, 4.3 in v1.4.0 | `buddy cloud:harden` |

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
- A bucket that receives S3 server access logs or load balancer access logs has to stay on SSE-S3, because AWS delivers those logs to SSE-S3 buckets only. For ALB access logs (`infrastructure.loadBalancer.accessLogs`), synthesis stops with an error if the target logs bucket sets `encryption: 'kms'`. For S3 server access logs configured outside the stack, no deploy stops: the logs just never arrive.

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

## Databases

A Postgres or MySQL entry under `infrastructure.databases` is an RDS instance in a [serverless](/guide/cloud/deployment) app's stack. A server-mode deploy creates no RDS instance: its database runs on the box, or wherever `DB_HOST` points.

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  infrastructure: {
    databases: {
      main: {
        engine: 'postgres',
        instanceClass: 'db.t3.medium',
        backupRetentionDays: 14,
      },
    },
  },
}
```

Every one is set up the way the benchmark asks, and the way AWS Security Hub's RDS.2, RDS.3, RDS.8, RDS.11 and RDS.13 test:

- **No password in the config.** AWS Secrets Manager generates the master password, 32 letters and digits, and the instance reads it from there. It is never written into `config/cloud.ts`, the template or the stack's outputs, and a `password` setting stops the deploy. The master user is `postgres` on Postgres and `admin` on MySQL, unless `username` names another.
- **Private.** The instance sits in two private subnets with no route to the internet, and has no public address. Its security group admits the stack's own containers, servers and functions on the database's port, and nothing else.
- **Backed up.** RDS keeps 7 days of automated backups, and `backupRetentionDays` keeps up to 35. A value outside 7 to 35 stops the deploy.
- **Encrypted.** Storage is encrypted under the account's AWS managed key `aws/rds`, or under a key of yours when `kmsKeyId` gives its ARN. Choose before the first deploy: a changed key makes CloudFormation replace the instance with a new, empty one.
- **Hard to lose.** Deletion protection is on unless `deletionProtection: false`. When CloudFormation deletes or replaces the instance it takes a final snapshot first, and the secret is kept, since a snapshot restores with the password it was taken under.
- **Patched and logged.** Minor engine versions are applied in the maintenance window. Postgres sends its log, and MySQL its error, general and slow query logs, to CloudWatch Logs.

### A standby in a second zone

`multiAZ: true` keeps a standby copy of the instance in a second availability zone. RDS writes to both, and fails over to the standby when the instance or its zone fails. HIPAA asks for a plan that keeps protected health information available in an emergency (164.308(a)(7)(ii)(C)), so the `hipaa` profile turns it on for every database that leaves `multiAZ` unset. A database that sets `multiAZ: false` keeps its answer.

A standby about doubles what the instance costs, so it is off without the profile and under `soc2`. A single-zone database fails the benchmark's 2.2.4 in v5.0.0 and Security Hub's RDS.5.

An environment can answer for itself. Its entry under `environments.<name>.infrastructure.databases` replaces the shared entry of the same name, so a staging database that need not fail over restates its entry:

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  environments: {
    staging: {
      type: 'staging',
      infrastructure: {
        databases: { main: { engine: 'postgres', multiAZ: false } },
      },
    },
  },
}
```

### How the app connects

A serverless app with one Postgres or MySQL database is connected to it by the deploy. Each container in the stack is given:

| Variable | Value |
| --- | --- |
| `DB_CONNECTION` | `postgres` or `mysql` |
| `DB_HOST`, `DB_PORT` | the instance's endpoint |
| `DB_DATABASE` | `databaseName`, or the entry's name |
| `DB_SSL` | `true` |
| `DB_USERNAME`, `DB_PASSWORD` | read from the secret when the container starts |

A variable the container already sets is left as it is. The secret is read by the role ECS starts the container with, and the role the app runs as is not given it. Functions are not given these variables.

With more than one Postgres or MySQL database, nothing is added, since the deploy cannot tell which one the app means. The stack's outputs name each database's endpoint, port and secret, such as `mainDatabaseEndpoint`, `mainDatabasePort` and `mainDatabaseSecretArn` for `main`.

## CloudTrail and the CIS alarms

Without a [compliance profile](/compliance/profile), the generated AWS stack creates no CloudTrail resources (so a personal or staging stack does not pay for CloudWatch Logs ingestion or KMS keys it did not ask for). Under `soc2` or `hipaa`, `withComplianceDefaults()` turns `infrastructure.security.cloudtrail` on automatically before the template is generated.

You can also turn it on explicitly without a profile, tune its options, or opt out of it under a profile in `config/cloud.ts`:

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  infrastructure: {
    security: {
      cloudtrail: {
        enabled: true,
        // CloudWatch Logs retention: 365 days under soc2, 2192 days (6 years) under hipaa
        logRetentionDays: 365,
        // Subscribed to the generated KMS-encrypted SNS alert topic
        alarmEmails: ['security@example.com'],
        // Optional: reuse an existing KMS key or SNS alert topic instead of creating new ones
        // kmsKeyArn: 'arn:aws:kms:us-east-1:111122223333:key/...',
        // alarmTopicArn: 'arn:aws:sns:us-east-1:111122223333:existing-alerts',
      },
    },
  },
}
```

Set `cloudtrail: false` (or `{ enabled: false }`) to opt out under a profile, or set it under `environments.staging.infrastructure.security` to keep CloudTrail on in production only.

### What the stack creates

| Resource | Configuration | Why |
| --- | --- | --- |
| KMS key and alias | `EnableKeyRotation: true`, retained on stack delete, policy scoped to CloudTrail, CloudWatch Logs and SNS in the account | Encrypts the trail's S3 files, the CloudWatch log group, and the SNS alert topic. Skipped when `kmsKeyArn` is given. |
| CloudTrail trail | Multi-region, global service events included, log file validation enabled, KMS-encrypted, delivering to CloudWatch Logs via a least-privilege IAM role | Meets CIS AWS Foundations 3.1, 3.2, 3.4, 3.7 and delivers events in real time so metric filters can fire. |
| CloudWatch Logs group | KMS-encrypted, retained on stack delete, `RetentionInDays` set to `365` (`soc2`) or `2192` (`hipaa`) | Keeps audit events searchable for the standard's retention period (AWS rejects `366`; `2192` is 6 years). |
| Trail S3 bucket | KMS-encrypted (`aws:kms` with bucket keys), versioned, all public access blocked, TLS-only policy, retained on stack delete and replace, server access logging enabled | Protects archived trail logs against tampering, deletion and plain-HTTP reads. |
| Access-logs S3 bucket | SSE-S3 (`AES256`), versioned, all public access blocked, TLS-only policy, retained on stack delete and replace, policy scoped to `logging.s3.amazonaws.com` | Receives server access logs from the trail bucket. Stays on SSE-S3 because AWS S3 cannot deliver server access logs to KMS-encrypted destination buckets. |
| SNS alert topic | KMS-encrypted, with optional email subscriptions from `alarmEmails` | Carries notifications for every CIS alarm. Skipped when `alarmTopicArn` is given. |
| 14 CIS metric filters and alarms | Security Hub `CloudWatch.1` through `CloudWatch.14` (unauthorized API calls, console sign-in without MFA, root account usage, IAM policy changes, CloudTrail changes, console auth failures, CMK disable/delete, S3 bucket policy changes, AWS Config changes, security group, NACL, network gateway, route table and VPC changes) | Watches the trail's CloudWatch log group and notifies the alert topic on any match within 5 minutes (`TreatMissingData: notBreaching`). |

Run `buddy compliance:check --cloud` to synthesize the CloudFormation template locally and verify the trail, encryption, retention, bucket policies and all 14 CIS alarms before deploying.

## GuardDuty and AWS Config

Without a [compliance profile](/compliance/profile), the generated AWS stack creates neither GuardDuty nor AWS Config resources (so a personal or staging stack does not pay for threat detection or configuration recording it did not ask for). Under `soc2` or `hipaa`, `withComplianceDefaults()` turns both `infrastructure.security.guardDuty` and `infrastructure.security.awsConfig` on automatically before the template is generated.

You can also enable either explicitly without a profile, tune their options, or opt out under a profile in `config/cloud.ts`:

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  infrastructure: {
    security: {
      guardDuty: {
        enabled: true,
        // FIFTEEN_MINUTES (default), ONE_HOUR, or SIX_HOURS
        findingPublishingFrequency: 'FIFTEEN_MINUTES',
        // Route Medium (4.0) and above to alerts by default; set 0 for all findings
        minSeverity: 4,
        alarmEmails: ['security@example.com'],
      },
      awsConfig: {
        enabled: true,
        // CONTINUOUS (default) or DAILY
        recordingFrequency: 'CONTINUOUS',
        // TwentyFour_Hours (default), Twelve_Hours, Six_Hours, Three_Hours, or One_Hour
        deliveryFrequency: 'TwentyFour_Hours',
        alarmEmails: ['security@example.com'],
      },
    },
  },
}
```

Set `guardDuty: false` or `awsConfig: false` (or `{ enabled: false }`) to opt out under a profile, or set them under `environments.staging.infrastructure.security` to keep them on in production only.

### What the stack creates

When CloudTrail, GuardDuty and AWS Config run together in one stack, they share a single rotating KMS key and a single KMS-encrypted SNS alert topic (`<slug>-<environment>-security-alarms`), with email subscriptions deduplicated across all three. Any of the three also works standalone, creating its own rotating KMS key and alert topic unless `kmsKeyArn` or `alarmTopicArn` names an existing one.

| Resource | Configuration | Why |
| --- | --- | --- |
| GuardDuty detector | `Enable: true`, `FIFTEEN_MINUTES` publishing cadence, with `S3_DATA_EVENTS`, `EBS_MALWARE_PROTECTION`, `RDS_LOGIN_EVENTS` and `LAMBDA_NETWORK_LOGS` enabled | Meets AWS Security Hub `GuardDuty.1` and monitors S3, EC2/EBS, RDS and Lambda activity. |
| GuardDuty EventBridge rule | Enabled rule matching `aws.guardduty` / `GuardDuty Finding` at `severity >= minSeverity` (default `4`), targeting the security alert SNS topic | Delivers Medium, High and Critical threat findings to alerts without manual polling. |
| AWS Config recorder | `AllSupported: true`, `IncludeGlobalResourceTypes: true`, `RecordingFrequency: CONTINUOUS`, with an IAM role using `AWS_ConfigRole` plus least-privilege bucket and KMS permissions | Meets CIS AWS Foundations 3.5 and Security Hub `Config.1` by recording every supported resource and global IAM changes continuously. |
| AWS Config delivery channel and buckets | `S3KmsKeyArn` set, delivering to a retained, versioned, KMS-encrypted, public-access-blocked, TLS-only S3 bucket with server access logging to a retained SSE-S3 (`AES256`) access-logs bucket | Protects configuration history and snapshots against tampering, deletion and plain-HTTP access while keeping server access logging working on SSE-S3. |
| AWS Config EventBridge rule | Enabled rule matching `aws.config` / `Config Rules Compliance Change` where `newEvaluationResult.complianceType` is `NON_COMPLIANT`, targeting the security alert SNS topic | Routes non-compliant resource evaluations to alerts without flooding subscribers with raw configuration stream updates. |
| SNS topic policy and KMS grants | `AWS::SNS::TopicPolicy` allowing `events.amazonaws.com` (`sns:Publish`) scoped to rules in the same account and Region, plus KMS key grants for `events.amazonaws.com` and `config.amazonaws.com` | Allows EventBridge to publish encrypted alerts and AWS Config to write KMS-encrypted snapshots. |

A CloudFormation stack creates GuardDuty and AWS Config in its own AWS Region. If your account runs resources in additional Regions, enable GuardDuty and AWS Config in every Region in scope (or via AWS Organizations delegated administration). Run `buddy compliance:check --cloud` to verify `cloud-guardduty` and `cloud-aws-config` against the synthesized template before deploying.

## VPC flow logs, private subnets and SSH

Without a [compliance profile](/compliance/profile), the generated AWS VPC creates public subnets only and emits no flow logs or NAT Gateways (so a personal or staging stack avoids NAT Gateway hourly charges and CloudWatch Logs ingestion it did not ask for). Under `soc2` or `hipaa`, `withComplianceDefaults()` turns both `infrastructure.network.flowLogs` and `infrastructure.network.privateSubnets` on automatically before the template is generated.

You can also configure these directly in `config/cloud.ts`:

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  infrastructure: {
    network: {
      flowLogs: {
        enabled: true,
        // ALL (default), ACCEPT, or REJECT
        trafficType: 'ALL',
        // 365 days under soc2, 2192 days (6 years) under hipaa
        logRetentionDays: 365,
      },
      // Places ECS Fargate services (AssignPublicIp: DISABLED), realtime,
      // ElastiCache, EFS mount targets and RDS databases in PrivateSubnet1/2
      privateSubnets: true,
      // 'single' (default when privateSubnets is true), 'perAz', or false
      natGateway: 'single',
    },
    compute: {
      // On AWS, SSH is closed by default (use SSM Session Manager).
      // Provide explicit CIDRs on AWS or Hetzner whenever SSH is needed:
      sshCidrs: ['198.51.100.7/32'],
    },
  },
}
```

### What the stack creates (AWS)

| Resource | Configuration | Why |
| --- | --- | --- |
| VPC Flow Log and log group | `AWS::EC2::FlowLog` (`TrafficType: ALL`) delivering to a KMS-encrypted, retained CloudWatch Logs group (`/aws/vpc/flow-logs/<slug>-<environment>`) via a least-privilege IAM role; shares the stack's rotating KMS key when CloudTrail is enabled | Meets CIS AWS Foundations 3.9 and Security Hub `EC2.6`, retaining flow logs for `365` days (`soc2`) or `2192` days (`hipaa`). |
| Private subnets and NAT Gateway | `PrivateSubnet1` (`10.0.10.0/24`) and `PrivateSubnet2` (`10.0.11.0/24`) with `MapPublicIpOnLaunch: false`, routed through a single NAT Gateway (`natGateway: 'single'`), per-AZ NAT Gateways (`'perAz'`), or isolated (`false`) | Keeps RDS databases, ECS Fargate tasks (`AssignPublicIp: DISABLED`), realtime services, ElastiCache and EFS off public IP addresses while the load balancer stays in the public subnets. |
| Security groups (SSH) | Port 22 is closed by default on both `infrastructure.compute` and `infrastructure.servers` (SSM Session Manager handles access). When `sshCidrs` is set, port 22 opens strictly to those IPv4 or IPv6 CIDRs | Meets CIS AWS Foundations 5.2 and Security Hub `EC2.13` (no `0.0.0.0/0` or `::/0` ingress on port 22). |

### Hetzner firewalls

On Hetzner, deploys run over SSH, so without a profile and without `sshCidrs` the provider firewall opens port 22. Set `infrastructure.compute.sshCidrs` to your operator or CI IP ranges so every Hetzner firewall (single box, load balancer, fleet app servers and dedicated services boxes) restricts port 22 strictly to those CIDRs instead of `0.0.0.0/0` and `::/0`. Under a compliance profile (`soc2` or `hipaa`), `withComplianceDefaults()` closes Hetzner SSH (`allowSsh: false`) until `sshCidrs` (or an explicit `allowSsh`) is set.

Run `buddy compliance:check --cloud` to verify `cloud-vpc-flow-logs`, `cloud-private-subnets` and `cloud-ssh-restricted` against the synthesized template before deploying.

## Load balancer WAF, access logs and deletion protection

Compliance platforms check the Application Load Balancer itself: a WAFv2 web ACL attached directly to the ALB (a CDN firewall in front does not satisfy the check), access logs delivered to S3, and deletion protection. Under `soc2` and `hipaa`, `withComplianceDefaults()` turns all three on for any ALB the stack creates (leaving stacks with no ALB untouched, with no orphaned resources):

```ts
// config/cloud.ts
export const tsCloud: TsCloudConfig = {
  infrastructure: {
    storage: {
      // Stays on SSE-S3: ELB delivers access logs to SSE-S3 buckets only.
      logs: { encryption: true, versioning: false, retain: true },
    },
    loadBalancer: {
      enabled: true,
      // Regional AWS WAFv2 Web ACL with AWSManagedRulesCommonRuleSet
      waf: {
        enabled: true,
        // 'block' (default, OverrideAction: None) or 'count'
        mode: 'block',
        // Optional extras: 'knownBadInputs', 'sqlInjection', 'ipReputation', 'anonymousIp'
        rules: ['knownBadInputs', 'sqlInjection'],
      },
      // Reuses infrastructure.storage.logs when declared, else creates a retained SSE-S3 alb-logs bucket
      accessLogs: { enabled: true, prefix: 'alb' },
      deletionProtection: true,
    },
  },
}
```

### What the stack creates (AWS)

| Resource | Configuration | Why |
| --- | --- | --- |
| Regional WAFv2 Web ACL and association | `AWS::WAFv2::WebACL` (`Scope: REGIONAL`, `DefaultAction: Allow`, CloudWatch metrics and sampled requests enabled) with `AWSManagedRulesCommonRuleSet` (`OverrideAction: None` by default, or `Count` with `mode: 'count'`), bound to the ALB via `AWS::WAFv2::WebACLAssociation` | Meets Security Hub `WAF.10` and `ELB.16` by attaching AWS WAFv2 directly to the ALB. Set `loadBalancer.waf: false` (or `security.waf: { enabled: false }`) to opt out. |
| ALB access logs and logs bucket policy | `access_logs.s3.enabled = true`, `access_logs.s3.bucket`, and `access_logs.s3.prefix` on `LoadBalancerAttributes`; grants `s3:PutObject` to the Region's ELB service account (pre-August-2022 Regions) or `logdelivery.elasticloadbalancing.amazonaws.com` (newer Regions) on the same retained, TLS-only bucket policy, with `DependsOn` so the policy exists before ALB creation | Meets Security Hub `ELB.5`. Reuses `infrastructure.storage.logs` when present (and refuses `encryption: 'kms'` on it, since ELB writes to SSE-S3 only), or creates a dedicated retained SSE-S3 `<slug>-<env>-alb-logs` bucket when none is declared. |
| ALB deletion protection | `deletion_protection.enabled = true` on `LoadBalancerAttributes` | Meets Security Hub `ELB.6`, preventing accidental load balancer deletion. |

Run `buddy compliance:check --cloud` to verify `cloud-alb-waf`, `cloud-alb-access-logs` and `cloud-alb-deletion-protection` against the synthesized template before deploying.

## The account itself

Two of the benchmark's tests are about the AWS account and nothing a deploy creates, so no deploy can pass them: the IAM password policy, and an alarm that tells someone when the root user is used. `buddy cloud:harden` sets both. A person runs it once for each account, and again whenever they want to check.

```bash
buddy cloud:harden --env production --email security@example.com
```

It reads the account, prints what is there and what it would change, and asks before it changes anything:

```text
AWS account 123456789012

Already in place
  - The trail management-events records every Region and delivers to the log group aws-cloudtrail-logs (us-east-1).

Changes
  1. Give the account an IAM password policy. It has none, so AWS's default applies.
     - minimum length 14 characters (AWS's default is 8)
     - require an uppercase letter, a lowercase letter, a number and a symbol (AWS's default asks for three of the four)
     - refuse the last 24 passwords (none are remembered now)
  2. Create the metric filter root-account-usage on the log group aws-cloudtrail-logs (us-east-1), counting use of the root user as LogMetrics/RootAccountUsage.
  3. Create the SNS topic account-security-alarms (us-east-1).
  4. Subscribe security@example.com to the topic account-security-alarms.
  5. Create the alarm root-account-usage: any use of the root user within five minutes notifies the topic account-security-alarms.

None of these creates, changes or deletes a password, an access key or an MFA device.

Left for you
  - AWS sends security@example.com a message from AWS Notifications. The alarm reaches that address once the link in it is opened.
```

| Flag | What it does |
| --- | --- |
| `--dry-run` | Prints the plan and changes nothing. Exits 0 whatever it finds. |
| `--email <address>` | Subscribes the address to the alarm's topic. Needed only while the alarm reaches nobody. |
| `--env <environment>` | Uses the AWS credentials and the Region a deploy to that environment uses. See [Which account](#which-account). |
| `--yes` | Makes the changes without asking. A shell that cannot answer a question, such as CI, is refused without it. |
| `--region <region>` | Where to look for the account's trail from. Defaults to `project.region` in `config/cloud.ts`, then `AWS_REGION`, `AWS_DEFAULT_REGION` and `us-east-1`. |
| `-J`, `--json` | Prints one JSON document: the plan, and with `--yes` what applying it did. Needs `--dry-run` or `--yes`. |

Running it again is safe. It reads the account first and changes only what is missing, so a finished account gets `Nothing to change.`

It exits 0 when the account has both, including when the only thing left is a confirmation link nobody has opened yet. It exits 1 when AWS refuses a change, or when something is left that only a person can do. `Left for you` says what. A dry run exits 0 whatever it finds, and so does answering no to the question: nothing was asked of the account.

It creates, changes and deletes no credential: no password, access key or MFA device, the root user's included. It deletes nothing at all, and making the plan only reads.

### Which account

The command acts on the account its AWS credentials belong to, and names that account before it asks.

`--env` picks the account a deploy to that environment uses. The environment's env file, `.env.production` for production, is loaded and decrypted the way `buddy deploy` loads it, over whatever the shell had:

```bash
buddy cloud:harden --env production --email security@example.com
```

Without `--env` the command uses the credentials already in the environment it runs in: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` from the shell, and otherwise a profile in `~/.aws/credentials`. That is how to run it as an administrator when the credentials a deploy uses may not change the account's settings.

### The password policy

| Setting | Value | CIS AWS Foundations |
| --- | --- | --- |
| Minimum length | 14 characters | 1.8 in v3.0.0, 1.7 in v5.0.0 |
| Passwords remembered | 24 | 1.9 in v3.0.0, 1.8 in v5.0.0 |
| Uppercase letter, lowercase letter, number, symbol | all four required | 1.5 to 1.8 in v1.2.0 |

AWS replaces the whole policy on every write, and a setting left out goes back to its default. So the command reads the policy the account has and writes it back with these settings raised. Nothing gets weaker: a longer minimum stays, and so do an expiry period and whether users may change their own password.

It adds no expiry. Only v1.2.0 of the benchmark asks for one, and AWS enforces a new expiry period at once, on every password already older than it.

The policy covers the passwords of IAM users. It does not apply to the root user's password or to access keys, and no existing password changes: the new rules apply the next time one is set.

### The alarm on use of the root user

The benchmark's test (3.3 in v1.2.0, 4.3 in v1.4.0, and CloudWatch.1 in AWS Security Hub) wants a chain of four things. The command creates whichever are missing:

| Piece | What is created | Why it is that way |
| --- | --- | --- |
| Metric filter | `root-account-usage` on the trail's log group, publishing `LogMetrics/RootAccountUsage` | The benchmark's filter pattern, written exactly. Security Hub fails a filter that adds a term to it. |
| Topic | the SNS topic `account-security-alarms` | It carries the alarm's notification and nothing else. |
| Subscription | the address given with `--email` | AWS mails it a confirmation link. Until someone opens it, the alarm reaches nobody. |
| Alarm | `root-account-usage`: any use of the root user within five minutes | No events at all is not root use, so missing data is not a breach. |

A filter, an alarm or a topic that already does the job is used under its own name, and nothing is created beside it. An account set up by hand, or by another tool, is finished and not duplicated. One thing is replaced, and the plan says so: an alarm named `root-account-usage` that watches this metric and notifies nobody.

All four are created in the Region of the trail's log group, whichever Region the command started from. A metric filter lives on its log group, and the alarm and its topic go beside it.

#### It needs a trail

The alarm is raised from CloudTrail's record of the account. That takes a trail that applies to all Regions, is logging, records read and write management events, and delivers to a CloudWatch Logs log group in the same account. The command does not create one. Without one it still sets the password policy, says there is nothing to raise the alarm from, and exits 1.

A trail created in the CloudTrail console applies to all Regions. While creating it, choose **Enabled** under **CloudWatch Logs**, and both **Read** and **Write** for the API activity of management events. Then run `buddy cloud:harden` again. AWS charges for delivering a trail to CloudWatch Logs, both for the delivery and for the logs taken in.

#### What it leaves to you

| It says | What to do |
| --- | --- |
| The alarm reaches nobody | Run it again with `--email <address>`. |
| An address has not confirmed its subscription | Open the link in the message from AWS Notifications. |
| No trail can carry the alarm | Create a trail as above, or change the one it names, and run it again. |
| CloudTrail reports an error delivering to CloudWatch Logs | Fix what the error names. The alarm is set up all the same, and cannot fire until events arrive. |
| A filter or alarm named `root-account-usage` does something else | Rename or delete it, and run it again. The command leaves it as it is. |

Two things a scan may still report afterwards:

- Security Hub's SNS.1 flags a topic that is not encrypted with a KMS key. Encrypting this one takes a customer managed key whose policy lets CloudWatch use it.
- A trail that belongs to another account, such as an organization's, delivers to a log group in that account. Its alarm belongs there, and the command says so.

### The permissions it needs

To look: `iam:GetAccountPasswordPolicy`, `cloudtrail:DescribeTrails`, `cloudtrail:GetTrailStatus`, `cloudtrail:GetEventSelectors`, `logs:DescribeMetricFilters`, `cloudwatch:DescribeAlarms`, `cloudwatch:DescribeAlarmsForMetric` and `sns:ListSubscriptionsByTopic`. It also asks which account the credentials belong to (`sts:GetCallerIdentity`), which AWS allows every identity.

To change: `iam:UpdateAccountPasswordPolicy`, `logs:PutMetricFilter`, `sns:CreateTopic`, `sns:Subscribe` and `cloudwatch:PutMetricAlarm`.

A read that AWS refuses stops the command before it changes anything, and the message names the call. A policy it could not read is never taken for one that is not there.

## What stays your job

- **The rest of the account.** A deploy hardens what it creates, and `buddy cloud:harden` sets the password policy and the root-user alarm. IAM users, access keys, MFA on the root user and resources made in the console are yours. [Access Reviews](/compliance/access-reviews) covers the app's own accounts.
- **Multi-Region coverage.** GuardDuty and AWS Config are generated in the stack's own Region; enable them in any other Regions your account uses.
- **Other roles in a stack.** A function's role, and the serverless realtime handler's, are as they were.
- **A database's password after it is made.** Secrets Manager generates it once and nothing rotates it, so a check that wants secrets rotated reports the database's secret. Postgres 15 and later on RDS refuse a connection without TLS by default. MySQL accepts one unless its parameter group sets `require_secure_transport`, and the stack does not set parameters yet. A container the deploy connects uses TLS either way, through `DB_SSL`.
- **A box that is already running.** Its metadata setting and its role's agent policy change when it is replaced, or with the commands above.
