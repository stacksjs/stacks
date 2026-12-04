---
title: Compliance Profile
description: One setting that holds a Stacks app to SOC 2 or HIPAA defaults, without changing anything you configured yourself.
---
# Compliance Profile

Most of what a SOC 2 or HIPAA auditor asks about is a setting somewhere in a Stacks app: how long audit records are kept, whether sign-in needs a second factor, when an idle session ends. Each has a default that suits most apps. The compliance profile is one switch that moves those defaults to what the standard expects.

```ts
// config/compliance.ts
import type { ComplianceConfig } from '@stacksjs/types'

export default {
  profile: 'soc2', // false, 'soc2' or 'hipaa'
} satisfies ComplianceConfig
```

- `false`, the default, changes nothing.
- `'soc2'` applies the defaults a SOC 2 audit looks for.
- `'hipaa'` applies everything `'soc2'` does, plus what the HIPAA Security Rule adds. Use it for an app that stores protected health information.

## Your settings still win

A profile only fills in settings you left unset. If `config/auth.ts` or any other config file sets a value explicitly, that value is used under every profile, even when it is `false` or `0`. So you can adopt a profile and keep the exceptions your app needs.

A misspelled profile, such as `'HIPAA'` or `'soc-2'`, is an error: the type check rejects it, config validation reports it, and reading it at runtime throws. An app that asked for HIPAA never runs with no profile by accident.

## What each profile sets

| Setting | No profile | `soc2` | `hipaa` | Why |
| --- | --- | --- | --- | --- |
| Audit record retention (`logging.auditRetentionDays`) | every row kept | 366 days | 2,192 days (6 years) | SOC 2 auditors sample a year of evidence. HIPAA requires six years for security documentation (45 CFR 164.316(b)(2)). |

The audit retention is applied by a daily prune of the audit tables. See [Audit Logging](/compliance/audit-logging#retention).

More rows arrive as the rest of the compliance work lands. The [tracking issue](https://github.com/stacksjs/stacks/issues/3595) lists what is planned: required two-factor sign-in, automatic logoff, password policy, encryption at rest, database TLS and backups.

## See what is still missing

`buddy compliance:check` holds the app to its profile, or to `--profile soc2|hipaa`, and reports each control as pass, fail or a manual check, mapped to SOC 2 criteria and HIPAA sections. It exits non-zero on a gap, so a deploy can gate on it. See [Compliance Check](/guide/buddy/compliance).

## Reading a profile in your own code

Packages read these settings through `complianceDefault()` from `@stacksjs/config`, and your code can do the same:

```ts
import { complianceDefault, complianceProfile } from '@stacksjs/config'

complianceProfile() // false, 'soc2' or 'hipaa'

// Pass your app's own setting, or undefined when it has none. You get that
// setting, or the profile's value, or the fallback in the last argument.
const days = complianceDefault('auditRetentionDays', mySetting, 0)
```

The profiles and their values are exported as `COMPLIANCE_PROFILES`.

## What a profile cannot do

A profile configures software. SOC 2 and HIPAA also need things no framework can provide: written policies, security training, a risk analysis, vendor agreements (a Business Associate Agreement with AWS and every other vendor that handles PHI), access reviews and penetration tests. For access reviews, Stacks gives the reviewer the list: see [Access Reviews](/compliance/access-reviews). See [Secure Development](/compliance/secure-development) for the GitHub side.
