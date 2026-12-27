---
name: stacks-analytics
description: Use for web/product analytics - Fathom, Plausible, GA, self-hosted tracking scripts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Analytics

Analytics drivers: AnalyticsHQ, Fathom, Plausible, Google Analytics and self-hosted.

## Key Paths
- Core package: `storage/framework/core/analytics/src/`
- Drivers: `storage/framework/core/analytics/src/drivers/`
- Registry (dispatch on the configured driver): `storage/framework/core/analytics/src/registry.ts`
- Configuration: `config/analytics.ts`

## Driver registry

Read `config/analytics.ts` and render the driver it names. This is the entry
point; reach for an individual driver only when you need one specific script
regardless of config.

```typescript
import { generateAnalyticsScript, getAnalyticsHead } from '@stacksjs/analytics'
import { analytics } from '@stacksjs/config'

// HTML you can drop into a layout <head>
const script = generateAnalyticsScript(analytics)

// Or the [tag, attributes] pairs a docs `head` array takes
const head = getAnalyticsHead(analytics)
```

The registry is loud on purpose. A `driver` value with no implementation throws,
and so does a selected third-party driver missing its config (the message names
the exact key to set). An app with no `driver` defaults to AnalyticsHQ. It emits
nothing until `drivers.analyticshq.siteId` is set.

By default nothing injects the script - a framework that silently posted
pageviews to a third party would be the wrong default. Render it yourself in the
layout that should carry it, or opt in with `injectHead: true` in
`config/analytics.ts`: `buddy dev` and `buddy serve` then put the tag before
`</head>` on every full HTML page. `enabled` and `environments` still apply,
paths in `injectHeadExcept` (default `['/dashboard/**']`) get none, and a page
that already loads the script keeps its one tag and logs a warning.

With a page Content-Security-Policy on (`server.security.csp`), the injected tag
passes it without any `directives` of your own: on the paths that get the tag,
the servers add the script's origin to `script-src` (an inline tag, as Google
Analytics' bootstrap and the self-hosted tracker are, by its `'sha256-...'`
hash) and the origin the tracker reports to to `connect-src`.
`analyticsCspSources(config)` returns that list. It is sources, not a nonce, so
the page stays cacheable. Two cases are still yours: a tag you render in a
layout with `injectHead` off (list its origins in `csp.directives`), and a
`script-src` that uses `'strict-dynamic'`, where browsers ignore origins (turn
on `csp.stampHtmlNonces`, which nonces the injected tag with the rest). A
directive you set to `'none'` stays `'none'`, and boot logs what it blocks.

## Drivers

### Fathom
Hosted tracker script. Requires a Fathom account; compliance depends on the complete application and provider setup.
`scriptUrl` points the tag at your own origin so a content blocker does not drop it.

```typescript
import { generateFathomScript } from '@stacksjs/analytics'

generateFathomScript({
  siteId: 'ABCDEFGH',
  honorDnt: true,      // -> data-honor-dnt="true"
  spa: true,           // -> data-spa="auto"
  scriptUrl: undefined, // defaults to Fathom's CDN
})
```

### Plausible
Cookie-free, hosted or self-hosted. `hashMode` and `trackLocalhost` pick the
script variant (`script.hash.js`, `script.local.js`); `scriptUrl` overrides the
computed URL entirely, which is how you point at a self-hosted install.

```typescript
import { generatePlausibleScript } from '@stacksjs/analytics'

generatePlausibleScript({ domain: 'example.com', hashMode: true })
```

### Google Analytics
GA4 via gtag.js. Emits the loader plus the inline `js` / `config` bootstrap;
`debug: true` sets `debug_mode` so the property shows up in DebugView.

```typescript
import { generateGoogleAnalyticsScript } from '@stacksjs/analytics'

generateGoogleAnalyticsScript({ trackingId: 'G-XXXXXXXXXX', debug: false })
```

### Self-Hosted
A small first-party tracker that POSTs to your own endpoint.

```typescript
import { generateSelfHostedScript, getSelfHostedAnalyticsHead } from '@stacksjs/analytics'

const script = generateSelfHostedScript({
  siteId: 'ABCDEF',
  apiEndpoint: 'https://analytics.myapp.com/api/event',
  honorDnt: true,                // respect Do Not Track
  trackHashChanges: false,       // track hash URL changes
  trackOutboundLinks: true       // track external link clicks
})

const headConfig = getSelfHostedAnalyticsHead({
  siteId: 'ABCDEF',
  apiEndpoint: 'https://analytics.myapp.com/api/event'
})
```

## Driver config interfaces

```typescript
interface FathomConfig {
  siteId: string                  // Fathom site ID
  scriptUrl?: string              // serve the script first-party
  honorDnt?: boolean              // respect Do Not Track
  spa?: boolean                   // re-record pageviews on client routing
}

interface PlausibleConfig {
  domain: string                  // the site's domain
  scriptUrl?: string              // self-hosted Plausible or a proxy
  trackLocalhost?: boolean        // keep localhost pageviews
  hashMode?: boolean              // count hash routes
}

interface GoogleAnalyticsConfig {
  trackingId: string              // GA4 measurement ID
  debug?: boolean                 // debug_mode -> DebugView
}

interface AnalyticsHqConfig {
  siteId: string                  // the data-site id AnalyticsHQ minted
  scriptUrl?: string              // self-hosted instance or verified custom domain
  respectDnt?: boolean            // false counts DNT/GPC visitors (skipped by default)
  vitals?: boolean                // false stops Core Web Vitals beacons
}

interface SelfHostedConfig {
  siteId: string                  // unique site identifier
  apiEndpoint: string             // analytics API URL
  honorDnt?: boolean              // respect Do Not Track header
  trackHashChanges?: boolean      // track SPA hash navigation
  trackOutboundLinks?: boolean    // track clicks to external sites
}
```

## config/analytics.ts

```typescript
{
  driver: 'analyticshq',         // 'analyticshq' | 'fathom' | 'plausible' | 'google-analytics' | 'self-hosted'
  drivers: {
    analyticshq: { siteId: '' }, // empty means no tracking tags
    googleAnalytics: { trackingId: '' },
    fathom: { siteId: '' },
    plausible: { domain: '' },
    selfHosted: { siteId: '', apiEndpoint: '' },
  }
}
```

## First-party pageview capture

Separate from the drivers, and no script at all: `capturePageviews: true` has the
stx servers record page GETs into `analytics_events`, which is what feeds the
native `/analytics/pages`, `/referrers` and `/devices` dashboards.

The scheduler sums each UTC day up in `analytics_daily_rollups`. Rows are kept
forever unless `retentionDays` is set, which deletes older ones daily.

## Dashboard Integration

Analytics dashboard at `/dashboard/analytics` displays:
- Page views and visitor counts
- Traffic sources
- Popular pages
- Engagement metrics

## Gotchas
- Selecting a driver does not inject anything - call `generateAnalyticsScript()` in your layout, or set `injectHead: true`
- A misconfigured third-party driver throws rather than emitting nothing; the message names the config key
- AnalyticsHQ is the first-party default and emits nothing until its site id is set
- `honorDnt: true` respects browser Do Not Track settings
- Attribute values are escaped, and inline script values are JS-escaped, to prevent XSS
- Fathom is a paid service - self-hosted is free but requires infrastructure
- `trackOutboundLinks` adds click handlers to external `<a>` tags
- `capturePageviews` is server-side and independent of `driver`
- AnalyticsHQ custom events need no script: `data-analyticshq-event="Ticket click"` on any element, with other `data-analyticshq-*` attributes as properties


## Environment and capture boundaries

enabled:false returns no tags. When environments is explicitly supplied,
getAnalyticsHead runs the shared integration gate and forwards the resolved label
to AnalyticsHQ. If environments is absent, the current registry preserves its
older ungated behavior; the shipped config explicitly lists production/staging.
Do not assume every caller gets that allowlist when constructing config itself.

First-party capturePageviews is separate from script injection and the remote
driver gate. recordPageview(req) writes qualifying GET page requests to
analytics_events; isPageviewRequest filters assets/API/internal paths and obvious
bots/monitors. The site's host is the first `X-Forwarded-Host` hop, else the
URL's host, and a referrer from that host is stored as null: behind rpx the URL
carries the upstream address, so comparing against it recorded every internal
click as a referral from the site itself. classifyAgent/referrerHost are coarse
helpers, not unique visitor identification. Capture failures are swallowed so a statistic cannot break a
page. Apply the table/model migration before relying on the dashboard data.

Source: `storage/framework/core/analytics/src/registry.ts`, capture.ts and
drivers/. Tests: environment-gate.test.ts, capture.test.ts and drivers.test.ts.
A configured script does not certify analytics consent/privacy compliance or
prove a provider received an event. Read stacks-env for the shared gate.
