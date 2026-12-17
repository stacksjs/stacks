---
title: Security
description: What a Stacks app does to protect accounts and data, which setting changes each part, and where each part is documented.
---
# Security

A new Stacks app starts with its protections on. Passwords are stored as hashes, repeated failed sign-ins lock the address, routes generated for a model need a signed-in user, and pages send the browser security headers. This section says what each part does, which setting changes it, and where it stops.

| Topic | What Stacks does | Page |
| --- | --- | --- |
| Signing in | Hashed passwords, a lockout after repeated failures, access tokens that last an hour, passkeys and two-factor sign-in | [Authentication](/security/authentication) |
| What an account may do | Gates, policies, roles and permissions, and rows scoped to their owner on generated routes | [Authorization](/security/authorization) |
| Keeping data unreadable | The app key, encrypted env files and model attributes, TLS and the security headers | [Encryption](/security/encryption) |
| A record of changes | Audit tables kept as hash chains, with commands to verify, export and prune them | [Audit Logging](/compliance/audit-logging) |
| Getting data back | Encrypted database dumps, an offsite copy and a restore test with a dated receipt | [Backups](/compliance/backups) |
| The AWS account | Instances on IMDSv2, buckets that refuse plain HTTP, private and encrypted databases with no password in the config, roles that reach only the app's own resources, the IAM password policy and a root-user alarm | [Infrastructure](/compliance/infrastructure) |

Three more pages cover neighbouring ground:

- [Malware Scanning](/guide/malware-scanning): uploads are scanned before they are stored, and a detection goes to quarantine.
- [Personal Data and GDPR](/guide/gdpr): access and erasure requests, retention, and the processing register.
- [Secure Development](/compliance/secure-development): the CI checks a new app ships with, and the GitHub settings beside them.

## Two commands that check an app

```bash
./buddy security:scan        # the code: leaked credentials, vulnerable dependencies, dangerous calls
./buddy compliance:check     # the settings: what a SOC 2, HIPAA, or GDPR audit asks about
```

- `buddy security:scan` reads the repository: secrets in the code, dependencies with a known vulnerability, calls such as `eval`, unsafe workflow steps, and committed `.env` files or key material. It exits non-zero on a high or critical finding, and a new app's CI runs it on every push. See [Secure Development](/compliance/secure-development).
- `buddy compliance:check` reads the app's settings and reports each control as pass, fail or a check for a person. See [Compliance Check](/guide/buddy/compliance).

## Preparing for an audit

These pages say what the software does. An audit also asks which requirement each feature answers and what shows it:

- [SOC 2](/compliance/soc2), [HIPAA](/compliance/hipaa) and [GDPR](/compliance/gdpr): what each standard asks, what Stacks covers, and what stays with your organization.
- [Control Matrix](/compliance/controls): each control with its feature, its setting and its evidence.
- [Compliance Evidence](/compliance/evidence): one command that collects the files an auditor asks for.
- [Admin Panel Compliance Center](/dashboard/compliance): inspect live controls, written policy templates, framework criteria coverage, auto-detected subprocessors, dynamic risk assessment, and 1-click evidence bundles at `/security/compliance`.

## Reporting a vulnerability

To report a vulnerability in Stacks itself, follow the [security policy](https://github.com/stacksjs/stacks/security/policy) rather than opening a public issue.
