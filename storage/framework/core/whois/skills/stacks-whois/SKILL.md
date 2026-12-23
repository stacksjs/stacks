---
name: stacks-whois
description: Use for WHOIS domain queries, batch lookups, TLD discovery, parsing, and SOCKS proxy support.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks WHOIS

Raw TCP (port 43) domain WHOIS lookups with compound TLD server discovery, IANA fallback, template-based response parsing, batching, and a native `node:net` SOCKS4/SOCKS5 client (`@stacksjs/whois`).

## Key Paths & Exports

- Core package: `storage/framework/core/whois/src/` (`index.ts`, `types.ts`, `constants.ts`, `utils.ts`, `socks.ts`)
- Dependencies: `node:net`, `@stacksjs/logging` (`log`)
- Exports: `whois`, `lookup`, `batchWhois`, `tcpWhois`, `findWhoIsServer`, `parseIanaWhoisServer`, `getWhoIsServer`, `getTLD`, `getParameters`, `WhoIsParser`, `SocksClient`, `IANA_CHK_URL`, `PARAMETERS`, `SERVERS`, `ProxyType`, types (`WhoIsResponse`, `WhoIsOptions`, `ProxyData`, `SocksClientOptions`).

## Quick Usage

```typescript
import { batchWhois, lookup, ProxyType, whois } from '@stacksjs/whois'

const info = await lookup('example.com')
const custom = await whois('example.com', true, {
  parseData: { 'Domain Name': '', 'Registrar': '', 'Name Server': [] },
  proxy: { ip: '127.0.0.1', port: 1080, type: ProxyType.SOCKS5 },
})
const batch = await batchWhois(['a.com', 'b.co.uk'], true, 2, true)
```

## When to Read References

- Open [references/lookup-reference.md](references/lookup-reference.md) for `tcpWhois`, IANA discovery & `PARAMETERS`/`SERVERS`, `WhoIsParser` line rules and default template, all types, and `SocksClient` SOCKS4/SOCKS5 details.

## Gotchas

- `whois(domain, false)` still parses using default fields; `parse=true` enables a custom `options.parseData` template.
- `ProxyType.SOCKS4` is `0` and `ProxyType.SOCKS5` is `1` (mapped internally to versions `4` and `5`). `SocksClient.createConnection()` is callback-based, not promise-based.
- `getWhoIsServer()` returns `undefined` for unknown TLDs, whereas `findWhoIsServer()` returns `''` on failure. `getTLD()` matches longest compound TLDs (e.g. `co.uk`) first.
- `batchWhois` requires a positive integer `threads` count; keep concurrency low because WHOIS servers rate-limit aggressively.
- `WhoIsParser` stops at `"Record maintained by"` or `">>>"`. Parsed data is best-effort registry output - an empty response does **not** prove a domain is available to register.
- `shallowCopy()` in `utils.ts` is actually a recursive deep copy for objects/arrays.
