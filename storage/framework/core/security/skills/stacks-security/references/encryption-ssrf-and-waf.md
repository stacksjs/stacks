# Encryption, Webhooks, SSRF-Safe Fetch, WAF, Headers, and Shadowed Defaults

Deep reference for `stacks-security`. Load when implementing key rotation/re-encryption, sealed columns, signed webhooks, SSRF-safe outbound requests (`fetchPublicUrl`), bounded untrusted regexes, page CSP/HSTS headers, zig-waf config, or auditing shadowed security defaults.

## Table of Contents

- [AES-256-GCM encryption, key rotation, and sealed columns](#aes-256-gcm-encryption-key-rotation-and-sealed-columns)
- [Signed webhooks and API keys](#signed-webhooks-and-api-keys)
- [SSRF-safe outbound requests and bounded regexes](#ssrf-safe-outbound-requests-and-bounded-regexes)
- [Page security headers and CSP (`config.server.security`)](#page-security-headers-and-csp-configserversecurity)
- [WAF (`security.waf` and `@stacksjs/waf`)](#waf-securitywaf-and-stacksjswaf)
- [Shadowed security defaults and credential hardening](#shadowed-security-defaults-and-credential-hardening)

## AES-256-GCM encryption, key rotation, and sealed columns

- `encrypt()` / `decrypt()` (`core/security/src/crypt.ts`) use versioned AES-256-GCM (16-byte salt, 12-byte IV): HKDF-SHA-256 (`v2`) for `base64:` 32-byte keys, PBKDF2-SHA-256 (`v1`) for passphrases.
- `decrypt()` tries `APP_KEY`, then `APP_PREVIOUS_KEYS` (comma-separated), then `config.app.previousKeys`. `needsReencryption(val)` identifies values using an older key/version.
- CLI: `buddy key:rotate` atomically updates the env file; `buddy key:reencrypt` rewrites encrypted ORM attributes, sealed TOTP secrets, and outgoing webhook secrets.
- **Sealed columns (`core/security/src/sealed.ts`):** for columns migrating from plaintext to encrypted, `seal(plaintext)` returns `sealed:v1:<ciphertext>`, `isSealed(v)` distinguishes sealed vs legacy plaintext, and `openSealed(stored)` decrypts sealed values (throwing on failure, never returning empty) while passing unprefixed plaintext through.

## Signed webhooks and API keys

- **Outgoing webhooks (`core/security/src/webhook.ts`):** `generateWebhookSecret()` mints `whsec_*` (store encrypted). `signWebhook(secret | secrets[], body, { timestamp? })` returns `t=<unix>,v1=<hex>` (one `v1` per secret during rotation).
- **Incoming verification:** `verifySignedWebhook` / `verifyWebhook('signed', ...)` (symmetric timestamp tolerance). Never compare signatures with raw `===`.
- **Integration API keys:** `generateApiKey('myapp_live_')` returns `{ key, hash, hint }` - show `key` once, store `hash` (`hashApiKey`), display `hint`.

## SSRF-safe outbound requests and bounded regexes

- **Always use `await fetchPublicUrl(url, init?, opts?)` for user-supplied URLs** (webhooks, URL imports): enforces HTTPS, no URL credentials, public resolved IPs (blocks loopback, RFC1918, CGNAT, link-local metadata, IPv4-mapped/NAT64/6to4), **re-checks every redirect hop**, pins the socket to the verified IP (preserving `Host`/SNI), strips `Authorization`/`Cookie` on origin change, and caps body/duration (throws `OutboundUrlError`).
- **Checking is not fetching:** validating with `assertPublicOutboundUrl()` and then calling plain `fetch()` re-introduces DNS rebinding and unchecked 302 redirects to `169.254.169.254`. Use `outboundUrlProblem(url)` only for save-time form validation, and `outboundHostProblem(host)` / `assertPublicOutboundHost(host)` for non-HTTP probes (TCP/TLS/ICMP).
- **Untrusted regexes:** `matchBoundedRegex(source, input, { flags?, timeoutMs = 25 })` executes in an isolated Bun subprocess with OS `SIGKILL` deadline (1-1000ms; throws `RegexTimeoutError` or `SyntaxError`; caps source 8Ki, input 64Ki, stateless, no captures). Use ordinary `RegExp` for trusted app constants.

## Page security headers and CSP (`config.server.security`)

The views server stamps `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options: SAMEORIGIN` (skipped on `embeddable` paths), `Cross-Origin-Opener-Policy: same-origin-allow-popups`, `Permissions-Policy` (disabling `browsing-topics`, `usb`, `serial`, `hid`, `bluetooth`, `midi`), and `HSTS` on real HTTPS `APP_URL` hosts (never localhost/`*.test`).

- **Page CSP:** opt-in `csp: 'report-only'` (default under compliance profiles) or `csp: true` (per-request `<script>` nonces, `object-src 'none'`; merges `csp.directives`; `analytics.injectHead` origins auto-allowed via `allowCspSources`). Inline `on*=` attributes are blocked when enforced.
- Under compliance profiles, JSON API responses carry `default-src 'none'; frame-ancestors 'none'` (`jsonResponseCsp()`), and `STACKS_SECURITY_HEADERS_DISABLE=true` is ignored in production.

## WAF (`security.waf` and `@stacksjs/waf`)

- Box deploys (Hetzner/SSH) configure zig-waf from `config/security.ts` `waf` (`mode: 'off' | 'detection' | 'blocking'`, default `'detection'`, `paranoiaLevel`, `maxBodyBytes`, `bypassPaths`, `exclusions`, `forward` for Guardian). Never switch to `'blocking'` before auditing detection logs. Not applied on AWS deploys.
- In-process WAF: attach `.middleware('waf')` (`@stacksjs/waf` via `bun:ffi`); requires `rules` (OWASP CRS files) and `library` (`ZIG_WAF_LIBRARY`). Fails closed (503) in blocking mode if startup fails; see `stacks-waf`.

## Shadowed security defaults and credential hardening

- Copying any file in `SECURITY_DEFAULT_FILES` (auth/CSRF/CORS/throttle/RBAC middleware and login/reset/OAuth/passkey actions) into `app/` freezes it and blocks framework security fixes. Boot and `buddy doctor` warn on shadowed files: delete `identical` copies, or diff `modified` copies and annotate `// stacks-reviewed-default: <fingerprint>`. Programmatic check: `findShadowedSecurityDefaults(appDir, defaultsDir)`.
- OAuth state is single-use and browser-bound (`issueOAuthFlow` / `consumeOAuthFlow`); callbacks use one-use `createSessionHandoff` codes (never tokens in URLs).
- Credential changes and offboarding call `revokeAccountCredentials()` atomically; SMS STOP is never bypassed by `ignorePreferences` (only explicit `ignoreOptOut` for legally required notices).
