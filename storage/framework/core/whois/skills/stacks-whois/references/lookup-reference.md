# WHOIS Lookup, Parser, Server Discovery, and SOCKS Client Reference

## Contents
- [Lookup functions (`whois`, `lookup`, `batchWhois`, `tcpWhois`)](#lookup-functions-whois-lookup-batchwhois-tcpwhois)
- [Server discovery and constants](#server-discovery-and-constants)
- [`WhoIsParser` and custom templates](#whoisparser-and-custom-templates)
- [Types and `ProxyType`](#types-and-proxytype)
- [Native `SocksClient` (SOCKS4/SOCKS4a/SOCKS5)](#native-socksclient-socks4socks4asocks5)

## Lookup functions (`whois`, `lookup`, `batchWhois`, `tcpWhois`)

```typescript
import { batchWhois, lookup, ProxyType, tcpWhois, whois } from '@stacksjs/whois'

// Primary lookup: parse=false still parses with the default template; parse=true uses options.parseData
const res = await whois('example.com', false, options)
const parsed = await lookup('example.com', options) // shortcut for whois(domain, true, options)

// Batch lookups (parallel=false sequential; parallel=true runs Promise.all batches of `threads`)
const results = await batchWhois(['a.com', 'b.org'], true, 3, true, options)

// Raw TCP query on port 43 (or via SOCKS proxy); sends "<queryOptions> <domain>\r\n"
const raw = await tcpWhois('example.de', '-T dn,ace', 'whois.denic.de', 43, 'utf-8', null)
```

Flow of `whois()`: determine TLD (`options.tld` or `getTLD`) -> resolve server (`SERVERS` map via `getWhoIsServer()`, else IANA via `findWhoIsServer()`) -> query params (`getParameters()`) -> `tcpWhois()` -> `WhoIsParser.parseData()` -> `{ _raw, parsedData }`.

## Server discovery and constants

- `getTLD(domain)`: checks longest compound suffix first against `SERVERS` (e.g. `co.uk` before `uk`), falling back to last label.
- `getWhoIsServer(tld)`: local `SERVERS` lookup (`'com'` -> `'whois.verisign-grs.com'`; returns `undefined` if unknown).
- `findWhoIsServer(tld)`: fetches `IANA_CHK_URL` (`https://www.iana.org/whois?q=`) and extracts via `parseIanaWhoisServer(body)` (returns `''` on failure).
- `getParameters(server)`: looks up `PARAMETERS` (`'whois.denic.de': '-T dn,ace'`, `'whois.nic.fr': '-V Md5.2'`).
- `shallowCopy<T>(obj)` (`utils.ts`): recursively clones objects/arrays so `parseData` templates are never mutated.

## `WhoIsParser` and custom templates

`WhoIsParser.parseData(rawData, outputData | null)`:
- Default template when `outputData` is `null`: `{ 'Domain Name': '', 'Creation Date': '', 'Updated Date': '', 'Registry Expiry Date': '', 'Domain Status': [], 'Registrar': '' }`.
- Reads line by line: text before first `:` is the key; everything after `:` is preserved verbatim (keeps timestamps and URLs intact); empty value after `:` consumes next non-empty line; array fields (`[]`) collect all occurrences; stops at `"Record maintained by"` or `">>>"`.

```typescript
const result = await whois('example.com', true, {
  parseData: { 'Domain Name': '', 'Domain Status': [], 'Registrar': '', 'Name Server': [] },
})
```

## Types and `ProxyType`

```typescript
enum ProxyType { SOCKS4 = 0, SOCKS5 = 1 }

interface ProxyData {
  ip: string
  port: number
  username?: string | null
  password?: string | null
  type: ProxyType
}

interface WhoIsOptions {
  tld?: string | null
  encoding?: string | null     // default: 'utf-8'
  proxy?: ProxyData | null
  server?: string | null
  serverPort?: number | null   // default: 43
  parseData?: object | null
}

interface WhoIsResponse {
  _raw: string
  parsedData: any | null
}
```

## Native `SocksClient` (SOCKS4/SOCKS4a/SOCKS5)

Callback-style TCP proxy client built on `node:net` (replaces the `socks` npm package):
```typescript
SocksClient.createConnection(
  {
    proxy: { host: '127.0.0.1', port: 1080, type: 5, userId?: '...', password?: '...' },
    command: 'connect' | 'bind' | 'associate',
    destination: { host: 'whois.verisign-grs.com', port: 43 },
  },
  (err, info) => { /* info: { socket, remoteHost?, remotePort? } */ },
)
```
- **SOCKS4 / SOCKS4a:** domain resolution via `0.0.0.1` IP marker; `0x5A` (90) success byte.
- **SOCKS5:** greeting -> optional auth (`0x00` none, `0x02` user/pass) -> connect with IPv4 (`0x01`), domain (`0x03`), or IPv6 (`0x04`) address types and descriptive status error messages.

Evidence tests: `core/whois/tests/{fetch,servers,socks,whois}.test.ts`.
