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
| `ANALYTICSHQ_READ_KEY` | Read key for dashboard metrics and usage | Server-only secret |
| `ANALYTICSHQ_APP_SECRET` | Optional secret when app-mode native/server collection is enabled | Server secret |

## Native & Server Event Tracking (App Mode)

AnalyticsHQ supports mobile/desktop Craft apps and server-side conversion tracking (such as checkout completed, search performed, order rated) when `appMode: true` is enabled on the site (`PATCH /api/sites/{siteId}` with `{"appMode": true}`).

## Service Endpoints (`analyticshq.org`)

- `POST /api/cli/connect` and `GET /api/cli/connect/{code}`: CLI approval handshake returning `project.id` (`ANALYTICSHQ_SITE_ID`) and `readKey`.
- `GET /api/v1/usage`: Monthly event allowance (`Authorization: Bearer <ANALYTICSHQ_READ_KEY>`).
- `POST /collect` / `/api/collect`: Privacy-first page views, custom events, and conversions.
- `GET /api/sites/{siteId}/*`: Site overview, pages, referrers, geo, and conversion reports.

## Gotchas

- `ANALYTICSHQ_READ_KEY` and `ANALYTICSHQ_APP_SECRET` are server-only secrets; only `ANALYTICSHQ_SITE_ID` and `ANALYTICSHQ_URL` are safe for browser embeds.
- Mobile/desktop Craft apps and server-side conversion tracking require `appMode: true` on the site before collection requests are accepted.
- Read `stacks-hq` for the shared CLI connect handshake and usage-quota headers.
