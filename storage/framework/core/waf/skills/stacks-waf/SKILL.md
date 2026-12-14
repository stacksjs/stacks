---
name: stacks-waf
description: In-process `zig-waf` OWASP CRS web application firewall (`@stacksjs/waf`) via `bun:ffi` for local dev and serverless request inspection, SecLang rule rendering, bypass paths, and exclusions.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, Stacks framework (`@stacksjs/waf`)
allowed-tools: Read, Glob, Grep, Edit, Write, Bash
---

# Stacks WAF

`@stacksjs/waf` runs the `zig-waf` SecLang / OWASP Core Rule Set (CRS) engine in-process via `bun:ffi` for environments not fronted by `rpx` (local development and serverless deployments). On box deployments, `rpx` runs the same engine in front of the app.

Use `stacks-security` for `config/security.ts`, headers, CSRF, rate limiting, and outbound SSRF guards.

## Exports

```ts
import {
  DEFAULT_ALLOWED_METHODS,
  escapeSecLang,
  findWafLibrary,
  libraryFileName,
  normalizeBypassPath,
  renderWafRules,
  Waf,
} from '@stacksjs/waf'
```

## Inspecting Requests

```ts
import { Waf } from '@stacksjs/waf'

const waf = new Waf({
  mode: 'detection', // 'detection' reports matches; 'blocking' enforces refusals
  library: process.env.ZIG_WAF_LIBRARY,
  rules: [
    '/etc/owasp-crs/crs-setup.conf',
    '/etc/owasp-crs/rules/REQUEST-901-INITIALIZATION.conf',
    '/etc/owasp-crs/rules/REQUEST-942-APPLICATION-ATTACK-SQLI.conf',
    '/etc/owasp-crs/rules/REQUEST-949-BLOCKING-EVALUATION.conf',
  ],
  paranoiaLevel: 1, // integer 1..4
  inboundThreshold: 5,
  outboundThreshold: 4,
  maxBodyBytes: 131_072,
  bypassPaths: ['/health', '/webhooks/stripe'],
  exclusions: [
    { ruleId: 942100, pathPattern: '^/api/search(?:/|$)' },
  ],
})

try {
  const decision = waf.inspect({
    method: 'POST',
    uri: '/api/comments',
    headers: [['content-type', 'application/json'], ['host', 'example.com']],
    body: JSON.stringify({ body: 'hello' }),
    clientAddress: '203.0.113.10',
    clientPort: 54321,
    serverAddress: '127.0.0.1',
    serverPort: 3000,
  })

  if (decision.enforced) {
    // Reject with decision.status ?? 403 and log decision.ruleId
  }
}
finally {
  waf.close()
}
```

## Gotchas

- **No bundled rule files:** `zig-waf` ships no rules of its own. `rules` must list CRS (`crs-setup.conf` then `rules/*.conf`) or custom SecLang files, or `renderWafRules()` / `new Waf()` throws immediately rather than silently passing all traffic.
- **Explicit native library path:** `findWafLibrary()` reads `options.library` then `ZIG_WAF_LIBRARY` (`libzig-waf.dylib` on macOS, `libzig-waf.so` on Linux, `zig-waf.dll` on Windows) and never searches ambient system paths.
- **Valid non-zero ports required:** `clientPort` and `serverPort` must be integers in `1..65535`; `zig-waf` rejects port `0`.
- **Bypass path safety:** `normalizeBypassPath()` canonicalizes `.`/`..` and strips queries; `'/'` is dropped with a warning because bypassing root would disable the WAF globally.
- **REST methods included by default:** `DEFAULT_ALLOWED_METHODS` allows `GET`, `HEAD`, `POST`, `OPTIONS`, `PUT`, `PATCH`, and `DELETE` (CRS's own default blocks `PUT`/`PATCH`/`DELETE`).
- **Oversized bodies:** Bodies exceeding `maxBodyBytes` (default `131_072`) return `{ matched: true, enforced: true, status: 413 }` in `blocking` mode, or truncate and invoke `onBodyTruncated` in `detection` mode.
- **Free native handles:** Always call `waf.close()` on shutdown so `zig_waf_destroy` releases compiled rule memory.
- **Related skills:** `stacks-security`, `stacks-server`, `stacks-malware`.
