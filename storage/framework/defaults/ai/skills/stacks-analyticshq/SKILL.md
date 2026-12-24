---
name: stacks-analyticshq
description: Use for AnalyticsHQ setup, buddy hq:connect analyticshq, cookieless web tracking, mobile/server ingest, and usage APIs. Covers config/services.ts and config/analytics.ts.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# AnalyticsHQ Integration in Stacks

AnalyticsHQ (`https://analyticshq.org`) is Stacks' privacy-first, cookieless web and application analytics service. It supports both lightweight browser page-view/event tracking and authenticated server/native app-mode event collection.

## Quick Setup

1. Ensure `config/services.ts` defines `analyticshq`:

```ts
analyticshq: {
  url: env.ANALYTICSHQ_URL || 'https://analyticshq.org',
  readKey: env.ANALYTICSHQ_READ_KEY || undefined,
  project: env.ANALYTICSHQ_SITE_ID || undefined,
},
```

2. Configure `config/analytics.ts` to use the native `analyticshq` driver:

```ts
import type { AnalyticsConfig } from '@stacksjs/types'
import services from './services'

export default {
  driver: 'analyticshq',
  environments: ['production', 'staging'],
  injectHead: true,

  drivers: {
    analyticshq: {
      siteId: services.analyticshq.project || '',
      ...(services.analyticshq.url !== 'https://analyticshq.org'
        ? { scriptUrl: `${services.analyticshq.url.replace(/\/+$/, '')}/script.js` }
        : {}),
    },
  },
} satisfies AnalyticsConfig
```

3. Connect the app:

```bash
./buddy hq:connect analyticshq
./buddy hq:status
```

`buddy hq:connect analyticshq` creates or reuses the AnalyticsHQ site for your app and writes `ANALYTICSHQ_SITE_ID` and `ANALYTICSHQ_READ_KEY` to `.env`.

A deploy reads `.env.production`, never `.env`. Connect with `--env production` so the site ID and read key are written there too (encrypted when that file encrypts its values):

```bash
./buddy hq:connect analyticshq --env production
```

## Environment Variables

| Variable | Purpose | Scope |
| --- | --- | --- |
| `ANALYTICSHQ_URL` | Service origin (defaults to `https://analyticshq.org`) | Server + browser |
| `ANALYTICSHQ_SITE_ID` | Public site identifier for collection and queries | Public / server |
| `ANALYTICSHQ_READ_KEY` | Read key for dashboard metrics and usage, and for signing server events | Server-only secret |
| `ANALYTICSHQ_APP_SECRET` | Optional secret when app-mode native/server collection is enabled | Server secret |

## Server Events

Report what happens on the server (a checkout completed, a key first used) with `trackAnalyticsHqEvent` from `@stacksjs/analytics`:

```ts
import { trackAnalyticsHqEvent } from '@stacksjs/analytics'

const result = await trackAnalyticsHqEvent({ event: 'Checkout completed', properties: { plan: 'pro' } })
if (!result.sent)
  log.warn(`[analytics] not sent: ${result.reason}`)
```

It sends the site's `ANALYTICSHQ_READ_KEY` as a bearer token. AnalyticsHQ drops what an HTTP client sends without one, because it cannot tell a server from a script, so a missing key answers `{ sent: false, reason: 'missing_read_key' }`. A server event is a count: it reaches the event report and goals, and has no visitor or session, so it cannot be a funnel step.

## Native Event Tracking (App Mode)

A mobile or desktop Craft app passes `app: { installId, version, platform }`, where `installId` is a UUID the app made and kept. The site's owner has to turn app mode on first (`PATCH /api/sites/{siteId}` with `{"appMode": true}`). Never ship the read key in an app.

## Service Endpoints (`analyticshq.org`)

- `POST /api/cli/connect` and `GET /api/cli/connect/{code}`: CLI approval handshake returning `project.id` (`ANALYTICSHQ_SITE_ID`) and `readKey`.
- `GET /api/v1/usage`: Monthly event allowance (`Authorization: Bearer <ANALYTICSHQ_READ_KEY>`).
- `POST /collect` / `/api/collect`: Privacy-first page views, custom events, and conversions.
- `GET /api/sites/{siteId}/*`: Site overview, pages, referrers, geo, and conversion reports.

## Gotchas

- `ANALYTICSHQ_READ_KEY` and `ANALYTICSHQ_APP_SECRET` are server-only secrets; only `ANALYTICSHQ_SITE_ID` and `ANALYTICSHQ_URL` are safe for browser embeds.
- Mobile and desktop Craft apps require `appMode: true` on the site before their events are accepted. Server events do not: they need the read key.
- Read `stacks-hq` for the shared CLI connect handshake and usage-quota headers.
