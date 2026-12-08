---
title: Compliance Profile
description: One setting that holds a Stacks app to SOC 2 or HIPAA defaults, without changing anything you configured yourself.
---
# Compliance Profile

Much of what a SOC 2 or HIPAA auditor asks about is a setting somewhere in a Stacks app: how long audit records are kept, whether backups are encrypted and copied offsite, whether a restore is tested. Each has a default that suits most apps. The compliance profile is one switch that moves those defaults to what the standard expects. [SOC 2](/compliance/soc2) and [HIPAA](/compliance/hipaa) say what each standard asks.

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
| Activity feed retention (`logging.activityRetentionDays`) | every row kept | 366 days | 2,192 days (6 years) | The `activities` feed records who changed what, so it is kept as long as the audit records it helps explain. |
| Request log retention (`logging.requestRetentionDays`) | every row kept | 366 days | 2,192 days (6 years) | The `requests` table is the access log an auditor samples (SOC 2 CC7.2, HIPAA 164.312(b)). |
| Encrypted backups (`database.backups.encrypt`) | off | on | on | `buddy db:backup` fails without a backup key rather than write a plaintext dump (SOC 2 CC6.1, HIPAA 164.312(a)(2)(iv)). |
| Offsite backups (`database.backups.requireDestination`) | off | on | on | A production backup fails without an offsite destination (SOC 2 A1.2, HIPAA 164.308(a)(7)(ii)(A)). |
| Daily backup (`database.backups.schedule`) | off | on | on | The scheduler runs `buddy db:backup` every day at 02:30 where the app is deployed (SOC 2 A1.2, HIPAA 164.308(a)(7)(ii)(A)). |
| Monthly restore test (`database.backups.restoreTest`) | off | on | on | The scheduler runs `buddy db:restore-test` on the first of every month at 05:00, with a dated receipt (SOC 2 A1.3, HIPAA 164.308(a)(7)(ii)(D)). |
| A value that does not decrypt fails the read (`database.encryptedAttributes.throwOnDecryptFailure`) | off: it reads as `null` | on | on | A replaced key or a changed value is an error someone sees, not data that reads as empty (SOC 2 CC6.1, HIPAA 164.312(c)(1)). The failure is reported under every profile. See [Encryption](/security/encryption#when-a-value-does-not-decrypt). |
| Idle timeout (`auth.idleTimeout`) | off | 15 minutes | 15 minutes | A session nobody has used for 15 minutes ends, and a refresh does not bring it back (SOC 2 CC6.1, HIPAA 164.312(a)(2)(iii)). 15 minutes is the inactivity limit NIST SP 800-63B-4 gives its highest assurance level. |
| Session lifetime (`auth.sessionLifetime`) | off | 12 hours | 12 hours | A session ends 12 hours after sign-in, however often it is refreshed, which is NIST's overall limit for the same level. |
| Remember-me cookies (`auth.rememberMe`) | on | off | off | A remember-me cookie signs a person back in without a password, which would undo the two limits above. See [Authentication](/security/authentication#automatic-logoff). |

The audit retention is applied by a daily prune of the audit tables, and the activity and request retention by the daily retention run. See [Audit Logging](/compliance/audit-logging#retention). The backup settings need a backup key and a destination from you, and `buddy deploy` refuses a release that lacks them. See [Backups](/compliance/backups).

More rows arrive as the rest of the compliance work lands. The [tracking issue](https://github.com/stacksjs/stacks/issues/3595) lists what is planned: required two-factor sign-in, password policy, encryption at rest and database TLS.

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

A profile configures software, and only the settings in the table above. It does not require a second factor or switch on TLS to the database: [`buddy compliance:check`](/guide/buddy/compliance) says which of those are still open.

SOC 2 and HIPAA also need things no framework can provide: written policies, security training, a risk analysis, vendor agreements (a Business Associate Agreement with AWS and every other vendor that handles PHI), access reviews and penetration tests. [SOC 2](/compliance/soc2#what-stays-with-your-organization) and [HIPAA](/compliance/hipaa#what-stays-with-your-organization) list them. For access reviews, Stacks gives the reviewer the list: see [Access Reviews](/compliance/access-reviews). See [Secure Development](/compliance/secure-development) for the GitHub side.
