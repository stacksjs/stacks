---
title: "Domain packages skills"
description: "Commerce, payments, CMS, dashboard and i18n."
---
# Domain packages

Commerce, payments, CMS, dashboard and i18n.

Whole product surfaces the framework ships ready to use, each with its own
models, actions, routes and dashboard views.

17 skills.

| Skill | What it is for |
|---|---|
| [CMS](/skills/domain/cms) | The content layer: posts, authors, pages, categories, tags and comments, plus the RSS and sitemap generation that hangs off them. |
| [Commerce](/skills/domain/commerce) | The e-commerce layer: thirty-seven sub-modules and more than twenty models covering products, orders, customers, coupons, payments, shipping, tax, gift cards, waitlists, devices, receipts and marketplace features. |
| [Dashboard](/skills/domain/dashboard) | The admin dashboard: pages, model management views, analytics widgets, commerce and content surfaces, deployment and queue monitoring, and the 250+ built-in components behind them. |
| [i18n](/skills/domain/i18n) | Translations, locale management, pluralization and date, number and currency formatting, plus how translation files are loaded. |
| [Payments](/skills/domain/payments) | Stripe, in depth: charges, subscriptions, checkout sessions, customers, payment methods, invoices, coupons, promo codes, products, prices and webhooks, behind the `Payment` facade. |
| [Forms](/skills/domain/forms) | building persisted form definitions, conditional fields, uploads, payments, submissions, or CSV exports.. |
| [Sites](/skills/domain/sites) | resolving multi-site tenants by host, provisioning sites, scoping queries, or authorizing site-owned content.. |
| [HQ](/skills/domain/hq) | metering usage against a plan allowance, answering the X-HQ-Usage header, mounting an HQ service's connect and usage endpoints, or reading an HQ service from an app. |
| [Maps](/skills/domain/maps) | geocoding an address, address typeahead, reverse geocoding, verifying a delivery address, or choosing a geocoding provider. |
| [AnalyticsHQ](/skills/domain/analyticshq) | configuring, connecting, or tracking privacy-first web and app-mode product analytics with AnalyticsHQ. |
| [BugHQ](/skills/domain/bughq) | configuring, connecting, or querying BugHQ error monitoring, issue triage, and production telemetry. |
| [CommsHQ](/skills/domain/commshq) | configuring, connecting, or sending transactional and audience emails through CommsHQ or the self-hosted Stacks Mail Server. |
| [LogHQ](/skills/domain/loghq) | configuring, connecting, or querying LogHQ structured log aggregation and dashboard log views. |
| [StatusHQ](/skills/domain/statushq) | configuring, connecting, or syncing StatusHQ uptime monitoring, route health checks, and cron heartbeats. |
| [Licensing](/skills/domain/licensing) | selling software licenses: issuing a key from a payment webhook, device activations, team seats, refund revocation, the signed offline token, and the desktop license client. |
| [Support](/skills/domain/support) | connecting an application to HQ.support, issuing customer sessions, creating support conversations, forwarding customer events, or controlling its stx messenger. |
| [Support Elements](/skills/domain/support-elements) | Framework-independent HQ.support custom elements (`@stacksjs/support-elements`), hosted Shadow DOM controller, and locale/RTL helpers. |

Every page here describes one `SKILL.md` under
[`storage/framework/defaults/ai/skills`](https://github.com/stacksjs/stacks/tree/main/storage/framework/defaults/ai/skills).
See [Using skills](/skills/using) to wire them into your agent.
