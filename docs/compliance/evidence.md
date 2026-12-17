---
title: Compliance Evidence
description: Collect the evidence a SOC 2, HIPAA or GDPR audit asks for and no cloud API can show. buddy compliance:evidence writes a dated bundle, one file per control, each naming the criteria it supports.
---
# Compliance Evidence

An auditor, or a compliance platform working for one, can read many controls from your cloud account and GitHub. Some cannot be read there, because no API shows them: the session timeout, encryption in transit, how long logs are kept, the access review, the last backup restore, the Article 30 processing register. Each of those is asked for as a file, and asked for again every few months.

`buddy compliance:evidence` collects all of them in one run. It writes a dated folder with one file per control, and each file names the SOC 2 criteria, HIPAA sections and GDPR articles it supports.

```bash
./buddy compliance:evidence                                     # into storage/compliance/evidence/<time>
./buddy compliance:evidence --url https://app.example.com       # probe this address instead of APP_URL
./buddy compliance:evidence --out evidence-2026-q4              # into a new or empty folder you name
./buddy compliance:evidence --profile hipaa                     # against HIPAA instead of config/compliance.ts
./buddy compliance:evidence --profile gdpr                      # against GDPR instead of config/compliance.ts
./buddy compliance:evidence --json                              # where it went and what each file holds
```

```text
Evidence for SOC 2 written to storage/compliance/evidence/2026-12-07T12-54-33Z

  OK       compliance-check.json
  OK       authentication.json
  OK       transport.json
  OK       access-review.json
  OK       backups.json
  OK       audit-log.json
  OK       retention.json
  OK       processing-register.json

All 8 files collected. The README lists what each one supports. The bundle names every account's email address, so keep it out of git.
```

## What is in the bundle

| File | What it shows | SOC 2 | HIPAA | GDPR |
| --- | --- | --- | --- | --- |
| `compliance-check.json` | The full [`buddy compliance:check`](/guide/buddy/compliance) report: every check, what it found, and the fix for each gap. | Every check's criteria | Every check's sections | Every check's articles |
| `authentication.json` | The idle timeout and session lifetime, whether remember-me cookies work, the browser session and token lifetimes, the session cookie's flags, the sign-in methods and who must have a second factor, the password reset link's lifetime, the password policy and what its breach check sends, each identity model's password length rule and how passwords are hashed, and the longest an API key may live with the keys in use. | CC6.1, CC6.2 | 164.312(a)(2)(iii), 164.312(d), 164.308(a)(5)(ii)(D), 164.312(a)(1) | Art. 32(1)(b), Art. 25(2) |
| `transport.json` | What the live URL answers: its TLS version, cipher and certificate, the security headers it sends, and whether plain HTTP redirects to HTTPS. | CC6.6, CC6.7 | 164.312(c)(1), 164.312(e)(1), 164.312(e)(2)(ii) | Art. 25(1), Art. 32(1)(b), Art. 32(1)(a) |
| `access-review.json` | Every account that has not been deleted, with its roles, direct permissions, second factors, last sign-in and whether it is disabled, and the accounts to look at first. The same list as [`buddy access:review`](/compliance/access-reviews). | CC6.1, CC6.2, CC6.3 | 164.308(a)(4)(ii)(C), 164.312(d) | Art. 25(2), Art. 32(4), Art. 32(1)(b) |
| `backups.json` | Where backups are copied, the id of the key that encrypts them, the newest dump's manifest and the newest restore-test receipt. See [Backups](/compliance/backups). | A1.2, A1.3, CC6.1, CC6.7 | 164.308(a)(7)(ii)(A), 164.308(a)(7)(ii)(D), 164.312(a)(2)(iv), 164.312(e)(2)(ii) | Art. 32(1)(c), Art. 32(1)(a), Art. 32(1)(d) |
| `audit-log.json` | What `buddy audit-log:verify` reports: each audit table's hash chain, how many rows it checked, and whether any was changed or removed. See [Audit Logging](/compliance/audit-logging). | CC6.2, CC7.2 | 164.312(b) | Art. 5(2), Art. 32(1)(b) |
| `retention.json` | How many days log files, audit rows, the activity feed and the request log are kept, and where each number comes from: an env variable, `config/logging.ts`, the compliance profile or the default. | CC7.2 | 164.312(b), 164.316(b)(2)(i) | Art. 5(1)(e), Art. 5(2) |
| `processing-register.json` | Every model that holds personal data, its lawful basis, purpose, erasure rule, retention window and personal fields. The same record as [`buddy gdpr:register`](/guide/gdpr#the-processing-register). | P1.1, P4.2, P5.1 | | Art. 5(1)(e), Art. 6(1), Art. 15, Art. 17, Art. 20, Art. 30 |
| `README.md` | The same table for this bundle, with anything that could not be collected and why. | | | |

A file supports the criteria of the checks it is evidence for, so a file and the check that reports on the same setting always name the same criteria.

Every value comes from the code that acts on it, not a second reading of config:

- The session lifetimes are the ones sign-in uses, and the cookie flags are those of the cookie it sets.
- The idle timeout, the session lifetime and the remember-me setting are the ones sign-in and refresh enforce, so a compliance profile's values are recorded when `config/auth.ts` sets none.
- The password policy is what `passwordPolicy()` returns, the function registration, a reset and a change ask, so it is what a new password is held to.
- The API key maximum is what `apiKeyMaxLifetimeMs()` returns, which making, changing and rotating a key ask. The keys in use are counted in the database the app is using: how many are neither revoked nor expired, how many of those never expire, and the longest any of the rest lives.
- The password hash settings come from running the user model's own `set.password` hook on a throwaway value, so they show what a real password gets. A model without that hook says so instead.
- The headers and certificate are what the URL actually sends, over a connection verified the way any client verifies it. A certificate that does not validate, such as an expired or self-signed one, is recorded with `authorized: false` and the reason (`CERT_HAS_EXPIRED`, `DEPTH_ZERO_SELF_SIGNED_CERT`, ...) rather than stopping the run, and the headers are then left out: behind an unverified certificate, anyone in between could have answered. To probe a server whose certificate comes from a private CA, trust that CA with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`.
- The access review and audit chains are read from the database the app is using.
- The retention numbers are the ones the daily prunes use.

## Each file

Every file starts with an `evidence` block, so a file still says what it is after it has been uploaded on its own. Here `data` is shortened:

```json
{
  "evidence": {
    "id": "transport",
    "title": "TLS and security headers on the live URL",
    "supports": {
      "soc2": ["CC6.6", "CC6.7"],
      "hipaa": ["164.312(c)(1)", "164.312(e)(1)", "164.312(e)(2)(ii)"],
      "gdpr": ["Art. 25(1)", "Art. 32(1)(b)", "Art. 32(1)(a)"]
    },
    "collectedAt": "2026-12-07T12:54:33.032Z",
    "collectedBy": "buddy compliance:evidence",
    "app": { "name": "Acme", "url": "https://app.example.com", "env": "production" }
  },
  "status": "collected",
  "data": { "url": "https://app.example.com/", "encrypted": true, "tls": { "protocol": "TLSv1.3", "authorized": true, "certificate": { "daysLeft": 61 } } }
}
```

- `status` is `collected`, or `unavailable` with a `reason` and `data: null`.
- No secret is ever written. The backup key appears as its id, the app key not at all, and the session cookie without its value.

## Collect it where production runs

The command reads the settings, database and files of the machine it runs on. For evidence an auditor accepts, run it with the production env on the server that keeps the backups:

```bash
NODE_ENV=production ./buddy compliance:evidence
```

- `NODE_ENV` picks the env file, as for `buddy compliance:check`.
- `backups.json` lists the newest dump and restore test in the backups folder of that machine. Elsewhere both are `null`.
- `transport.json` probes `APP_URL`, or `--url`. A bare host such as `app.example.com` is probed over HTTPS. Whether plain HTTP redirects is asked only when the URL uses the default port, since on another port there is no plain-HTTP version to ask.

## When a file cannot be collected

The bundle is still written, with the file marked `unavailable` and the reason in it and in the README:

```text
  OK       compliance-check.json
  MISSING  transport.json         Could not reach https://app.example.com/: The operation timed out.
  ...

1 of 7 files could not be collected; each says why. The README lists what each one supports.
```

| Exit code | Meaning |
| --- | --- |
| `0` | Every file was collected. |
| `1` | At least one file could not be collected. The rest of the bundle is written. |
| `9` | A `--profile` other than `soc2`, `hipaa` or `gdpr`, a misspelled profile in `config/compliance.ts`, or an `--out` folder that already holds files. |

So a scheduled job can fail loudly when, for example, the audit tables are missing (`Run buddy migrate`) or the URL does not answer.

## Where the bundle goes

- By default, a new folder under `storage/compliance/evidence/` named after the time it was collected, in UTC. The repository's `.gitignore` already ignores `storage/compliance/`.
- `--out` writes to a folder you name instead. It must be new or empty: a folder that already holds files is refused, so two bundles are never mixed.
- The folder is readable by its owner only (`0700`), and so is each file (`0600`), because `access-review.json` lists every account's email address. Keep the bundle where you keep other personal data.

## Which standard

`--profile` works as for `buddy compliance:check`: the flag, then the profile in `config/compliance.ts`, then SOC 2 as the baseline. It decides the standard `compliance-check.json` is run against and the one the README names.

`retention.json` always reports what the app does, which is its own profile's retention. A `--profile hipaa` run of an app on the `soc2` profile reports audit rows kept 366 days, the soc2 value, and `compliance-check.json` flags that as short of HIPAA's six years.

## Handing it over

Give the folder to your auditor: its README says what each file supports. With a compliance platform, upload each file to the test or control whose criteria match the file's `supports` list. Collect a new bundle each time fresh evidence is asked for.

The [Control Matrix](/compliance/controls) names the file that shows each control.

## What it does not cover

- It collects what the app can show. Your cloud account, GitHub organization, written policies, training, vendor agreements and risk analysis need their own evidence. See [SOC 2](/compliance/soc2#what-stays-with-your-organization), [HIPAA](/compliance/hipaa#what-stays-with-your-organization), [GDPR](/compliance/gdpr#what-stays-with-your-organization) and [Secure Development](/compliance/secure-development).
- `access-review.json` is the list for a review, not the review. A person still checks every account and keeps the sign-off. See [Access Reviews](/compliance/access-reviews).
