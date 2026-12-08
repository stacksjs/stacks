---
name: stacks-security-audit
description: Use for OWASP Top 10, STRIDE threat modeling, attack-surface mapping, and dependency audits with concrete exploit scenarios.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Grep Glob Bash
argument-hint: "[files, routes, or scope]"
---

# /stacks-security-audit - Security Analysis

You are performing a security analysis for a Stacks application. Be concrete - every finding must include a realistic exploit scenario. Vague warnings are worthless.

## Step 0: Run the scanner

Run `buddy security:scan --show-ignored` first (see the `stacks-security` skill). It already covers vulnerable dependencies, committed secrets, dangerous calls, risky GitHub workflows and repository hygiene, so do not repeat those by hand: verify each finding it reports (read the code, confirm it is reachable) and spend your own effort on what a pattern scan cannot see: authorization gaps, business-logic abuse, trust boundaries and data exposure. Treat every `security-ignore` reason as a claim to check.

When the scope includes settings, run `buddy compliance:check` as well (see `stacks-compliance`): it reports the app key, encrypted env files, security headers, HSTS, database TLS, the idle timeout, audit trails, backups and retention, each as pass, fail or a check for a person.

## Determine Scope

1. If the user specifies files or a feature, analyze that scope
2. Otherwise, analyze: API routes (`routes/`), auth flows (`@stacksjs/auth`), middleware, data handling, config/services.ts

## Step 1: Attack Surface Map

```
## Attack Surface

| Entry Point | Type | Auth Required? | Input Validation |
|-------------|------|----------------|------------------|
| [route/handler] | [HTTP/CLI/WebSocket] | [yes/no] | [description] |
```

For Stacks specifically, check:
- Every route the app answers, not only the files in `routes/`: the framework registers its own from `storage/framework/defaults/routes/` (auth, dashboard, payments, forms and more), and each model's `useApi` trait generates REST routes with no route file
- CLI command handlers via `buddy` (command injection via user args)
- WebSocket endpoints (`@stacksjs/realtime`)
- Config file parsing
- Dev server endpoints (`rpx`, `localtunnels` exposure)
- Dashboard routes (auth middleware applied?)
- File upload handling via `request.file()` and `UploadedFile.store()` (`stacks-storage`), and whether uploads are scanned (`stacks-malware`)

## Step 2: OWASP Top 10

Evaluate each applicable category. **Only report findings with confidence ≥ 8/10.**

For each finding:
1. **The vulnerability** - file:line reference
2. **Exploit scenario** - step-by-step
3. **Impact** - what attacker gains
4. **Confidence** - 1-10
5. **Fix** - concrete code change

```
### [OWASP Category]

🔴 **[Finding]** (Confidence: [N]/10)

**Location**: [file:line]
**Vulnerability**: [what's wrong]

**Exploit scenario**:
1. Attacker does [X]
2. System responds with [Y]
3. Attacker gains [Z]

**Impact**: [specific impact]
**Fix**: [concrete change]
```

### Stacks-Specific Security Checks

- **Auth token handling**: access tokens last 1 hour and refresh tokens 30 days, each refresh token working once (`tokenExpiry`, `refreshTokenExpiry` in `config/auth.ts`), and only SHA-256 hashes are stored. `tokenRotation` is read by nothing. Check `idleTimeout`, `sessionLifetime` and `rememberMe` (off, off and on by default; 15 minutes, 12 hours and off under a compliance profile), `defaultAbilities` (`['*']` gives a new token every ability), and the `useAuth` browser helper, which keeps tokens in `localStorage` (stacksjs/stacks#3603)
- **Webhook URLs in `config/services.ts`**: Discord, Slack, Stripe keys - are they properly secured?
- **ORM injection**: Check if user input flows unsanitized into query builder `.where()` calls
- **Middleware gaps**: Are admin routes protected by `auth` and a `role:` or `can:` check? Generated model routes need `auth` for reads and writes and scope rows to their owner unless the model says otherwise: look for `middleware: { read: [] }`, `ownership: false`, and `api.rowScoping` other than `'deny'` in `config/security.ts`
- **Rate limiting**: the framework's auth routes carry `.rateLimit()` (`storage/framework/defaults/routes/auth.ts`) and five failed sign-ins lock an address for 15 minutes. Check that `security.rateLimit.scale` is 1 outside tests, that the cache driver is Redis when more than one server runs (limits count per process otherwise), and that the app's own sensitive routes have a limit. `security.firewall` limits nothing: only the dashboard reads it
- **Encrypted attributes**: an `encrypted: true` attribute that fails to decrypt is logged and reported as an `EncryptedAttributeError`, then throws under a compliance profile and reads as `null` without one (`database.encryptedAttributes.throwOnDecryptFailure` overrides). Previous app keys are not tried (stacksjs/stacks#3614). `useSearch: true` copies the whole row except `hidden` attributes to the search engine, and `encrypted` does not keep an attribute out
- **Passkey handling**: Check `@stacksjs/auth` passkey credential storage
- **File uploads**: Check `request.file()` handling for path traversal, size limits and a scanner that fails closed (`failClosed` in `config/malware.ts`)
- **Maintenance mode bypass**: Check secret URL mechanism in Maintenance middleware

## Step 3: STRIDE Threat Model

| Threat | Question | Finding |
|--------|----------|---------|
| **Spoofing** | Can someone impersonate a user/service? | |
| **Tampering** | Can data be modified in transit/rest? | |
| **Repudiation** | Can actions happen without traces? | |
| **Information Disclosure** | Can unauthorized data be accessed? | |
| **Denial of Service** | Can the system be made unavailable? | |
| **Elevation of Privilege** | Can higher privileges be gained? | |

## Step 4: Dependency Audit

1. Read `package.json` for direct dependencies
2. Check for known vulnerabilities
3. Flag overly permissive version ranges
4. Check dependencies with filesystem/network/child_process access

## Output Format

```
# Security Analysis: [scope]

## Attack Surface
[table]

## Critical Findings (Confidence ≥ 8/10)
[findings sorted by severity]

## STRIDE Assessment
[table]

## Dependency Audit
[findings]

## Lower Confidence Observations
[< 8/10 findings]

## Summary
- Critical findings: [count]
- Risk: [LOW / MEDIUM / HIGH / CRITICAL]
```

## Rules

- **Concrete exploits only.** "Doesn't validate input" is not a finding. Show the exact exploit.
- **8/10 confidence threshold.** False positives erode trust.
- **No theoretical threats.** If the code doesn't handle XML, skip XXE.
- **Never suggest security-through-obscurity.**

## Downstream

> **Security analysis complete.** Run `/stacks-review` to verify fixes against these findings.
