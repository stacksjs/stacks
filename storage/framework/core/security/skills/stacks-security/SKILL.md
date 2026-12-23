---
name: stacks-security
description: Use for password hashing, app keys, AES/sealed secrets, firewall/IP rules, WAF, GDPR. Covers @stacksjs/security.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Security

`@stacksjs/security` provides password hashing, AES-256-GCM encryption, app key generation, proxy-safe origin/IP checks, SSRF-safe outbound fetch, signed webhooks, and `buddy security:scan`.

## Disclosed References

Load only when your task touches that area:

- [Encryption, Webhooks, SSRF-Safe Fetch, WAF, Headers, and Shadowed Defaults](references/encryption-ssrf-and-waf.md) - AES-256-GCM key rotation (`key:rotate`/`key:reencrypt`), `seal`/`openSealed`, `signWebhook`/`verifySignedWebhook`, `generateApiKey`, `fetchPublicUrl`, `matchBoundedRegex`, `config.server.security` CSP/HSTS, `security.waf` / `@stacksjs/waf`, and shadowed security default warnings.
- [Password Protected Environments](references/password-protection.md) - `buddy protect`, `APP_ACCESS_PASSWORD`, `security.passwordProtection`, and what a new server entrypoint must call so it is covered.

## Key Paths

- Core source: `storage/framework/core/security/src/` (`key.ts`, `crypt.ts`, `hash.ts`, `outbound.ts`, `request.ts`, `sealed.ts`, `webhook.ts`)
- Configs: `config/security.ts`, `config/hashing.ts`
- Compliance mapping: `docs/compliance/controls.md` (see `stacks-compliance`)

## Security Scanning (`buddy security:scan`)

Runs 5 checks (`dependencies`, `secrets`, `code`, `workflows`, `hygiene`) and exits non-zero at or above `--fail-on` (default `high`; distinct from `buddy audit` which runs lockfile OSV audit):

```bash
buddy security:scan                                     # fail on high+
buddy security:scan --only dependencies,secrets --fail-on medium
buddy security:scan --json                              # machine-readable report
buddy security:scan --show-ignored                      # list exceptions
```

Suppress vetted false positives with a reason: inline `// security-ignore: code/inner-html <reason>` or `.security-ignore.json` (`{ "ignore": [{ "rule", "path", "reason", "expires" }] }`). Programmatic: `runSecurityScan` from `@stacksjs/security/scan`.

## Request Origin, Client IP, Keys, and Hashing

```typescript
import { check, clientIp, decrypt, encrypt, generateAppKey, make, makeSync, needsRehash, sameOrigin } from '@stacksjs/security'

if (!sameOrigin(request)) return Response.json({ error: 'forbidden' }, { status: 403 })
const ip = clientIp(request) // right-counted X-Forwarded-For honoring TRUSTED_PROXY_HOPS

const key = generateAppKey()                      // base64:<32 random bytes> (CLI: buddy key:generate)
const ciphertext = await encrypt('secret')        // AES-256-GCM via APP_KEY
const plaintext = await decrypt(ciphertext)

const hash = await make('password123')            // bcrypt 12 rounds default (or { algorithm: 'argon2' })
const syncHash = makeSync('password123')          // sync hash for model `set:` hooks
const ok = await check('password123', hash)
const stale = needsRehash(hash, { rounds: 14 })
```

Aliases: `makeHash` = `hashMake` = `make`, `makeHashSync` = `makeSync`, `verifyHash` = `hashCheck` = `check`. Config lives in `config/hashing.ts` (`driver`, `rehashOnLogin: true`, `bcrypt.rounds`, `argon2.memory/time`).

## Personal Data and GDPR

Driven by `personal: true` attributes and `traits.gdpr` on models (see `stacks-models`):

```bash
buddy gdpr:export <id|email> --out file.json   # Art. 15/20 export (self-service: GET /me/data-export)
buddy gdpr:erase <id|email> --dry-run          # transactional anonymize/erase + revoke tokens/sessions
buddy gdpr:prune --dry-run                     # retention cleanup (daily scheduler)
buddy gdpr:register --check                    # verify all user-linked models are classified
```

Programmatic: `exportSubjectData`, `eraseSubject`, `pruneRetainedData` from `@stacksjs/orm`. Never log export payloads.

## Gotchas

- **`config/security.ts` `firewall` is display-only and enforced by nothing:** do not promise it blocks IPs/countries. Use `.rateLimit()` / `throttle` for rate limiting (`config.security.rateLimit.scale` multiplies limits in tests) and `security.waf` / `@stacksjs/waf` for WAF rules.
- **Never check-then-`fetch` user-supplied URLs:** always use `fetchPublicUrl()` (pins resolved IP and re-validates every redirect hop against SSRF).
- **`APP_KEY` must be `base64:` + 32 random bytes:** missing/short keys fail `buddy deploy` and `buddy compliance:check`.
- **Base64 is encoding, not hashing:** never use `base64Encode()` for passwords or tokens (MD5/base64 verification is intentionally omitted).
- **Keep `app/` free of shadowed default auth/security files:** copying files in `SECURITY_DEFAULT_FILES` blocks framework security patches; hook via events or custom actions instead.
- **Use `makeSync()` inside model `set:` hooks** so model writes stay synchronous.
