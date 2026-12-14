---
name: stacks-security
description: Use for password hashing, app keys, AES/sealed secrets, firewall/IP/rate rules, WAF, and GDPR requests. Covers @stacksjs/security and config/security.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Security

## Key Paths
- Core package: `storage/framework/core/security/src/`
- Security config: `config/security.ts`
- Hashing config: `config/hashing.ts`
- Operator docs: `docs/security.md` and `docs/security/` (authentication, authorization, encryption). What each control answers in a SOC 2 or HIPAA audit is in `docs/compliance/controls.md`; see `stacks-compliance`.

## Source Files
```
security/src/
├── index.ts    # all exports
├── key.ts      # generateAppKey()
├── crypt.ts    # encrypt/decrypt (AES via APP_KEY)
├── hash.ts     # password hashing (bcrypt/argon2)
├── outbound.ts # SSRF-safe outbound URL validation
└── request.ts  # sameOrigin() CSRF guard and proxy-safe clientIp()
```

## Scanning a project: `buddy security:scan`

`buddy security:scan` checks a project for security problems and exits non-zero on findings at or above `--fail-on` (default `high`), so it drops into CI. `buddy audit` is a different command, `security:audit`: an OSV advisory audit of the lockfile's dependencies through Buddy Bot. Five checks, each runnable alone with `--only` or left out with `--skip`:

| Check | Finds |
|---|---|
| `dependencies` | Known vulnerabilities in the lockfile (`bun audit`; needs the network, skipped with `--offline`) |
| `secrets` | Committed credentials: private keys, AWS/Stripe/GitHub/Anthropic/OpenAI/Slack/Google/Twilio/SendGrid/npm tokens, database URLs with passwords, `secret = "high-entropy value"` |
| `code` | `eval` / `new Function`, shell commands built from strings, SQL built with interpolation, disabled TLS verification, `alg: none`, `innerHTML`, `Math.random()` for tokens, MD5/SHA-1, CORS `*` with credentials |
| `workflows` | GitHub Actions that paste untrusted text into `run:`, check out a pull request under `pull_request_target`, echo secrets, or follow a branch |
| `hygiene` | Committed `.env` files with readable secrets (encrypted values are fine), key files, a `.gitignore` without `.env`, no lockfile |

```bash
buddy security:scan                          # everything, fail on high or worse
buddy security:scan --only dependencies,secrets --fail-on medium
buddy security:scan --json                   # the report, for tooling
buddy security:scan --show-ignored           # what exceptions set aside
```

A finding that is fine is set aside with a reason, never silently:

- On the line (or the line above): `// security-ignore: code/inner-html the HTML is sanitized by sanitize()`
- In `.security-ignore.json`: `{ "ignore": [{ "rule": "code/sql-interpolation", "path": "database/seed.ts", "reason": "ids from rows it just selected", "expires": "2027-06-30" }] }`. `rule` takes `code/*`; `path` is a file or a directory ending in `/`; for an advisory use `"reference": "GHSA-…"` or the package name. An entry without a reason, or past its `expires`, is reported and no longer applies.

A check that cannot run (offline, no `bun.lock`) is listed under "not checked", never reported as clean. Programmatic use: `import { runSecurityScan } from '@stacksjs/security/scan'`.

## Request Origin & Client IP (`@stacksjs/security`)

Use the built-in request helpers rather than writing app-local `app/Support/origin.ts` or `app/Support/client-ip.ts` shims:

```typescript
import { clientIp, sameOrigin } from '@stacksjs/security'

// Proxy-safe CSRF Origin check: compares Origin against APP_URL / APP_DOMAIN
// (plus www. apex sibling), never trusting reverse-proxy Host headers.
if (!sameOrigin(request))
  return Response.json({ error: 'forbidden' }, { status: 403 })

// Right-counted X-Forwarded-For IP resolution (honors TRUSTED_PROXY_HOPS,
// default 1) so clients cannot spoof their IP by prepending XFF entries.
const ip = clientIp(request)
```

## App Key Generation

```typescript
import { generateAppKey } from '@stacksjs/security'

const key = generateAppKey()  // base64: followed by 32 random bytes encoded as base64
// Run via CLI: buddy key:generate
```

## Encryption / Decryption

```typescript
import { encrypt, decrypt } from '@stacksjs/security'

const encrypted = await encrypt('sensitive data')           // uses APP_KEY
const encrypted = await encrypt('data', 'custom-passphrase')
const decrypted = await decrypt(encrypted)
const decrypted = await decrypt(encrypted, 'custom-passphrase')
```

## Password Hashing

```typescript
import { make, makeSync, check, needsRehash, info, detectAlgorithm } from '@stacksjs/security'

// Hash a password
const hash = await make('password123')                          // bcrypt (default)
const hash = await make('password123', { algorithm: 'argon2' }) // argon2id
const hash = await make('password123', { rounds: 14 })          // bcrypt rounds

// The same hash, answered in place. For a model `set:` hook, so the write it
// belongs to stays in place. It holds the thread for the length of the hash
// (about a quarter of a second for bcrypt at 12 rounds).
const hashedNow = makeSync('password123')

// Verify
const valid = await check('password123', hash)  // true/false

// Check if rehash needed (e.g., after changing rounds)
const needs = needsRehash(hash, { rounds: 14 })

// Inspect hash
const hashInfo = info(hash)         // { algorithm, options }; an argon2 hash reports its time cost as options.rounds
const algo = detectAlgorithm(hash)  // 'bcrypt' | 'argon2id' | 'argon2i' | 'argon2d' | 'unknown'
```

### Aliases
- `hashMake` = `make`
- `hashCheck` = `check`
- `hashNeedsRehash` = `needsRehash`
- `hashInfo` = `info`
- `makeHash` = `make`
- `hashMakeSync` = `makeHashSync` = `makeSync`
- `verifyHash` = `check`

### Algorithm-Specific Functions
```typescript
bcryptEncode(value, rounds?)     // bcrypt hash
argon2Encode(value, options?)    // argon2 hash
check(value, hash)               // verifies supported bcrypt/argon2 hashes
base64Encode(value)               // base64
```

## HashMakeOptions
```typescript
interface HashMakeOptions {
  algorithm?: 'bcrypt' | 'argon2' | 'argon2id' | 'argon2i' | 'argon2d' // 'argon2' means argon2id
  rounds?: number      // bcrypt (default: 12)
  memory?: number      // argon2, in KiB (default: 65536)
  time?: number        // argon2 (default: 2)
}
```

## config/hashing.ts
```typescript
{
  driver: 'bcrypt',     // or 'argon2' | 'argon2id' | 'argon2i' | 'argon2d'
  rehashOnLogin: true,  // a correct sign-in re-hashes a password stored under other settings
  bcrypt: { rounds: 12 },
  argon2: { memory: 65536, time: 2 }
}
```

Registration and the built-in `User` model's `set.password` hook hash with
bcrypt whatever the driver; a password change and a reset use the configured
driver, and `rehashOnLogin` moves the rest at the next sign-in.

## config/security.ts
```typescript
{
  // Application rate limits and the login lockout are multiplied by this.
  // Keep 1 in production; tests raise it (or STACKS_RATE_LIMIT_SCALE).
  rateLimit: { scale: 1 },
  // Proxies whose forwarding headers name the client (clientAddress()).
  // Unset = loopback/private/link-local; [] = trust none.
  trustedProxies: ['10.0.0.0/8'],
  // Displayed by the dashboard and enforced by nothing: see Gotchas.
  firewall: {
    enabled: true,
    countryCodes: ['RU', 'IR'],
    ipAddresses: [],                 // string[]
    rateLimitPerMinute: 100,         // the framework default is 1000
    useIpReputationLists: true,
    useKnownBadInputsRuleSet: true,
    queryString: [],
    httpHeaders: []
  }
}
```

## Page security headers (`config.server.security`)

The views server stamps `X-Content-Type-Options`, `Referrer-Policy` and
`X-Frame-Options: SAMEORIGIN` (not on `embeddable` paths) on every page, plus:

- `Strict-Transport-Security: max-age=31536000; includeSubDomains` when `APP_URL`
  is https on a real host. Never for localhost, `*.localhost`, `*.test` or a
  loopback IP. `hsts: false` turns it off; a string replaces the value.
- `Cross-Origin-Opener-Policy: same-origin-allow-popups`, which keeps OAuth and
  payment popups working (`crossOriginOpenerPolicy`).
- `Permissions-Policy` turning off `browsing-topics`, `usb`, `serial`, `hid`,
  `bluetooth` and `midi`, the features no stx composable uses. `permissionsPolicy`
  merges features over that; `false` drops the header.
- An opt-in page CSP (`csp: 'report-only'` to observe, then `csp: true`): a
  fresh nonce on every `<script>`, `script-src 'self' 'nonce-...'`, inline
  styles allowed, `object-src 'none'`. `csp.directives` merge over the defaults;
  `false` drops one. Inline `on*=` attributes are blocked when enforced, so
  start report-only. A compliance profile sends it report-only while `csp` is
  unset; `csp: false` sends none. The analytics tag `analytics.injectHead` adds
  is allowed without configuration: its script origin (or inline hash) joins
  `script-src` and its report origin joins `connect-src`, on the paths that get
  the tag (`allowCspSources` in `@stacksjs/server`).

A header the response already carries always wins, and
`STACKS_SECURITY_HEADERS_DISABLE=true` turns the set off behind a proxy that
adds its own, except under a compliance profile where the app is deployed:
`securityHeadersDisabled()` from `@stacksjs/config/compliance` ignores it there,
and the server logs one warning. The API's `STACKS_CSP` never reaches a page.
Under a profile, JSON responses carry `default-src 'none'; frame-ancestors
'none'` unless `STACKS_CSP` or `STACKS_CSP_REPORT_ONLY` sets a policy
(`jsonResponseCsp()` in `core/router/src/security-headers.ts`). Source:
`core/server/src/security-headers.ts`.

## Personal data and GDPR

Data-subject requests are driven by model declarations, not by code you write per
request: `personal: true` on an attribute and `traits.gdpr` on the model (see
`stacks-models`, "Personal data (GDPR)", and `docs/guide/gdpr.md`).

```bash
buddy gdpr:export <id|email> --out file.json   # access (Art. 15/20)
buddy gdpr:erase <id|email> --dry-run          # then without --dry-run, or --yes
buddy gdpr:prune --dry-run                     # retention; the scheduler runs gdpr/prune daily
buddy gdpr:register && buddy gdpr:register --check
```

```typescript
import { eraseSubject, exportSubjectData, pruneRetainedData } from '@stacksjs/orm'
```

- `GET /me/data-export` (auth bundle, `auth` middleware, 3/hour) is the
  self-service export; the subject is always the caller.
- Erasure runs in one transaction with its `gdpr_requests` audit row, writes only
  rows it matched to the subject, then revokes tokens and destroys sessions.
- Erasure of the `User` row anonymizes rather than deletes: orders, payments and
  memberships still point at it. Consent and suppression records are kept by
  declaration, since honouring an opt-out needs the address.
- The audit ledger stores counts, never values. Do not log export payloads with
  `log`, which writes to disk in production.

## Gotchas
- Default hashing is bcrypt with 12 rounds - sufficient for most applications
- `needsRehash()` compares current hash options against provided options - useful after config changes
- APP_KEY is used for `encrypt()`/`decrypt()` - generate via `buddy key:generate`
- APP_KEY is `base64:` followed by 32 random bytes, as `buddy key:generate` writes it. `buddy deploy` refuses an environment whose env file has no APP_KEY, and `buddy compliance:check` fails `app-key` on a missing, placeholder or short key.
- Argon2 requires more memory/time but is more resistant to GPU attacks
- Base64 is encoding, not hashing. Never use `base64Encode()` for credentials.
- MD5 and base64 password verification are intentionally absent from the main security API.
- `security.firewall` is enforced by nothing. No deploy turns it into WAF rules and no middleware reads it: only the dashboard's permissions and settings pages display it. Do not tell a user it blocks a country or an address, or limits requests. What does limit requests is `.rateLimit()` on a route, a `throttle:<name>` limiter and the login lockout (`stacks-router`, `stacks-auth`); the web application firewall is `security.waf`, next.
- `security.waf` configures the zig-waf web application firewall on box deploys (Hetzner, `ssh`):
  `mode` (`off` | `detection` | `blocking`, default `detection`), `paranoiaLevel`, thresholds,
  `maxBodyBytes`, `bypassPaths`, reviewed `exclusions` (`{ ruleId, pathPattern?, reason }`) and
  `forward` (Guardian ingest URL and per-host token, usually from `GUARDIAN_INGEST_URL` /
  `GUARDIAN_INGEST_TOKEN`). It becomes ts-cloud's `infrastructure.compute.waf`; an explicit
  `compute.waf` in `config/cloud.ts` still wins field by field and the deploy warns about it.
  Nothing ever switches to `blocking` by itself: read the detection log first. An AWS deploy applies
  none of `security.waf`: it warns about the zig-waf-only options and deploys as before (a firewall
  on the load balancer is stacksjs/stacks#3622).
- An app not behind rpx (`buddy dev`, serverless, a host of your own) can run the same engine in
  process: add the `waf` middleware to a route or group (`.middleware('waf')`). It is
  `@stacksjs/waf`, zig-waf's C ABI through `bun:ffi`, and reads the same `security.waf` plus two
  settings of its own: `rules`, the SecLang files to load in order (usually an OWASP CRS checkout:
  `crs-setup.conf` then `rules/*.conf`; zig-waf ships none, so it refuses to start without them),
  and `library`, the path to zig-waf's shared library (or `ZIG_WAF_LIBRARY`; it is in `lib/` of a
  zig-waf release or `zig-out/lib/` after `zig build`). Detection mode logs a match and lets the
  request through; blocking refuses it with the rule's status. `dataDir` (default: the last rule
  file's directory, a CRS checkout's `rules/`) is where `.data` files resolve, and `allowedMethods`
  defaults to CRS's GET HEAD POST OPTIONS plus PUT, PATCH and DELETE, which CRS alone would refuse.
  `maxHeaderCount`, `maxHeaderBytes`, and `maxRequestTargetBytes` set the in-process engine's
  request limits. `refusal(info, request)` can return a custom response with the supplied status.
  Its reasons are `rule` (with a rule ID when available), `body_too_large`, and `unavailable`.
  Buddy reports these in-process settings when deploying to a proxy that cannot use them.
  At most `maxBodyBytes` of a body is read; blocking refuses a larger one with 413. In blocking mode a WAF that cannot
  start answers 503 instead of letting everything through; in detection mode it logs and passes. A
  request built in-process has no socket and is not inspected. With zig-utils/zig-waf#84 a two-rule set
  costs about 15 us per request and full CRS about 10 ms for a GET, most of it zig-waf recompiling
  operators per request (zig-utils/zig-waf#83). A form post costs more, mostly zig-regex backtracking
  over the body (zig-utils/zig-regex#53); see `core/waf/README.md`.
- Application rate limits (`.rateLimit()`, `rateLimit()`, the login lockout) share the Redis cache when it is configured and count per process otherwise; see `stacks-router`


## Encryption and webhook contracts

New `encrypt()` ciphertext uses the versioned AES-256-GCM envelope in
`core/security/src/crypt.ts`, with a 16-byte salt and a 12-byte IV for each
value. A generated key (`base64:` followed by at least 32 bytes, which is what
`buddy key:generate` writes) derives the message key with HKDF-SHA-256
(version 2, info `stacks:encrypt:v2`). An APP_KEY that is a passphrase keeps
PBKDF2-SHA-256 at 600,000 iterations (version 1). `decrypt()` retains legacy
formats for upgrades, and after the current key it tries each previous one:
`APP_PREVIOUS_KEYS` (comma-separated), then `config.app.previousKeys`
(`getPreviousAppKeys()`). `needsReencryption(value)` says which values to
encrypt again under the current key. Encrypted ORM attributes also try the
previous keys. `buddy key:rotate` atomically updates the env file, and
`buddy key:reencrypt` rewrites declared encrypted attributes, sealed TOTP
secrets, and outgoing webhook secrets. It reports values it could not rewrite.
Encryption/hashing/encoding are distinct APIs; use the exported
webhook helpers from `core/security/src/webhook.ts` for signed callback
validation rather than inventing a string comparison. To SEND signed webhooks,
`signWebhook(secret | secrets[], body, { timestamp? })` returns the
`t=<unix>,v1=<hex>` header (HMAC-SHA256 of `${t}.${body}`, one `v1` per secret
while rotating) and `verifySignedWebhook` / `verifyWebhook('signed', ...)` is
the receiver's check (tolerance applies both ways). `generateWebhookSecret()`
mints a `whsec_` secret; store it encrypted, since signing needs the plaintext.

For a secret stored in a column that may still hold plaintext from before it
was encrypted, use the sealed helpers in `core/security/src/sealed.ts`:
`seal(plaintext)` returns `sealed:v1:` + `encrypt()` ciphertext, `isSealed(value)`
tells the two apart, and `openSealed(stored)` decrypts a sealed value and passes
an unprefixed one through, so a migration can seal old rows while they keep
working. A sealed value that does not decrypt throws rather than reading as
empty. Two-factor secrets use this (stacksjs/stacks#3598).

Outbound requests to a URL a user typed (webhook endpoints, import-from-URL)
go through `await fetchPublicUrl(url, init?, opts?)`, which makes the request
rather than blessing it: https only, no credentials, every resolved address
public (`isPrivateAddress` covers loopback, RFC 1918, CGNAT, link-local
metadata, IPv4-mapped/NAT64/6to4 forms), **every redirect hop re-checked by
the same rules**, the connection pinned to an address that was checked (name
kept in `Host` and TLS SNI), `Authorization`/`Cookie` dropped across an
origin change, and the body and duration capped. It throws `OutboundUrlError`
with a `reason`.

`outboundUrlProblem(url, opts)` is the cheap check for when the URL is saved,
and `assertPublicOutboundUrl(url, opts)` the check alone. For non-HTTP outbound
probes (TCP, TLS, ICMP ping, port checks), use `outboundHostProblem(host, opts)`
and `assertPublicOutboundHost(host, opts)`: they reject empty or flag-injected
(`-foo`) hosts, private literals, local suffixes, and names resolving to any
private/reserved IP, returning `{ host, addresses }`.
**Checking is not fetching.** A caller that validates and then calls `fetch` has given the
guarantee back: `fetch` defaults to `redirect: 'follow'`, so a validated host
answering `302 Location: http://169.254.169.254/...` is followed unchecked,
and `fetch` resolves the name a second time, so the address that was approved
is not the address connected to (stacksjs/stacks#2909). Use `fetchPublicUrl`
unless you know you want only the check.
API keys handed to integrations: `generateApiKey('myapp_live_')` returns
`{ key, hash, hint }`; show `key` once, store `hash` (`hashApiKey`), list `hint`.

Configured or user-supplied regex patterns: `matchBoundedRegex(source, input, options)`
accepts optional `flags` and `timeoutMs`, and returns `{ value, index }` for the first complete
match, or `null`. Every call runs in an isolated Bun process with an OS-enforced
deadline and `SIGKILL`, including process startup (25ms by default, integer
1-1000ms). It requires `bun` on PATH. Timeouts throw `RegexTimeoutError`;
invalid patterns throw `SyntaxError`. Do not treat either as a clean security
scan. Source is capped at 8Ki UTF-16 code units, input at 64Ki, and flags at 8.
The helper does not inherit app preloads, environment variables or .env files.
It matches statelessly and does not return captures. Use ordinary RegExp for
trusted application constants to avoid process startup for normal matching.
Timing a synchronous match afterward or vetting one sample input cannot bound
an untrusted expression on its next input.

Generated model API exposure and ownership live under `config/security.ts`
api settings. Read `stacks-models`/`stacks-router` before opening generated
endpoints; a cloud WAF setting does not implement model row authorization.
Capability/config validation and credential recovery have separate tests and
failure contracts; propagate their real errors rather than interpreting an
awaited call as proof that a security state transition persisted.

## Shadowed security defaults

`app/` wins resolution over `storage/framework/defaults/app/`, so an app copy of
a security default freezes that code: framework security fixes to it never run.
The API server (`buddy dev` and `serve`) warns once at boot, and `buddy doctor`
reports a "Security overrides" warning, for every file in
`SECURITY_DEFAULT_FILES` (`@stacksjs/server`) that the app shadows. That list
covers the Auth, Guest, Csrf, Cors, Throttle, Honeypot, Signed, Abilities, Can,
Permission, Role and EnsureEmailIsVerified middleware; the sign-in, session,
token, OAuth, passkey, magic-link, social and session-handoff actions with their
helpers; and the password-reset actions.

- `identical`: a byte-for-byte copy. Delete it, since it does nothing except
  block fixes.
- `modified`: diff it against the current default and port any fixes. Once
  reviewed, add `// stacks-reviewed-default: <fingerprint>` (the warning prints
  the value). The fingerprint is a hash of the default, so the warning comes
  back when the framework changes that default.

Set `STACKS_SHADOWED_DEFAULTS_WARN=false` to silence it. To check
programmatically, call `findShadowedSecurityDefaults(appDir, defaultsDir)`,
which returns `{ path, kind, appFile, defaultFile, fingerprint }[]`. Keep app
hooks in events or app-owned actions rather than copying these files.

## Credential and sign-in hardening

- Social sign-in state is single use, browser bound and stored as a digest
  (`issueOAuthFlow` / `consumeOAuthFlow`, `stacks-socials`); the callback hands
  over a one-use code, never tokens in a URL (`createSessionHandoff`,
  `stacks-auth`).
- Any change to how an account proves who it is runs
  `revokeAccountCredentials()` (`stacks-auth`): stamp, then revoke challenges,
  magic links, OAuth grants, tokens and sessions in one transaction.
  `disableUser()` runs it too, and revokes the account's API keys, for
  offboarding: a disabled account is refused on every sign-in path.
- SMS STOP is never bypassed by `ignorePreferences`; only an explicit
  `ignoreOptOut` for legally required messages (`stacks-notifications`).
- For the in-process `zig-waf` OWASP CRS engine, SecLang rule rendering, bypass
  paths, and exclusions, see `stacks-waf` (`@stacksjs/waf`).
