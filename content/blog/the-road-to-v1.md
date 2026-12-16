---
title: The Road to v1.0s
description: After five years of building in private, the work now is to ship in public - and to take every package in the Stacks catalog all the way to a stable, semver-backed 1.0. This is the living map of that climb.
date: 2026-06-12
author: The Stacks Team
authorBio: The team building Stacks, the all-in-one TypeScript framework whose only dependencies are TypeScript and Bun.
image: /images/blog/the-road-to-v1-cover.png
imageAlt: The Road to v1.0s climbing across the Stacks package catalog from 0.x to stable 1.0 releases
poster: /assets/images/marketing-park-summit.svg
featured: false
---

> **Work in progress:** This post is a living map. We're actively updating it as packages graduate to 1.0, names settle, and new pieces of the catalog come into view.

In [Introducing Stacks](/blog/introducing-stacks) we said the quiet part out loud: after five years of building, the only runtime dependencies Stacks ships are TypeScript and Bun, and almost every other piece - the linter, the formatter, the type generator, the templating engine, the CSS engine, the query builder, the deploy layer - is something we wrote and maintain ourselves. Building it was the hard part. The next part is harder in a different way: taking the whole catalog into the open, on a schedule, and all the way to a number we can stand behind. We're calling it **The Road to v1.0s** - plural, because there isn't one summit. There are more than a hundred.

## What "1.0" means to us

A version number is a promise. `0.x` says *"this works, but we reserve the right to move things."* `1.0` says *"build on this - we won't pull the floor out from under you."* For years our packages have quietly earned the second statement while still carrying the first one's number. The road to v1.0 is about closing that gap honestly.

So we wrote down what a Stacks package has to clear before it gets the number. Every `1.0` means **all** of the following:

- **A stable public API** under [semantic versioning](https://semver.org). After 1.0, breaking changes mean a major bump - never a quiet patch.
- **Real documentation** - installation, a guided start, and a full API reference - not a README stub.
- **A test suite** that runs on every commit, with the package's core paths actually covered.
- **Fast by default** - benchmarked on Bun with minimal overhead and zero bloat, so performance is a baseline rather than an afterthought.
- **End-to-end type safety** - strict TypeScript types across APIs, config, and generated outputs.
- **A published changelog**, so upgrading is a decision you make with information, not a surprise.
- **Independent usability** - it installs and works on its own, with no hidden dependency on the rest of Stacks.
- **First-party agent skills** - a `SKILL.md` shipped alongside the package so AI coding agents know the real API, idioms, and gotchas without guessing.

That independence point is the one we care about most. None of these packages are hostages to the framework.

> The goal of the road isn't a version number. It's to close the distance between *"we built it"* and *"you can depend on it."*

## Why a road, not a launch

We could have tagged a hundred `1.0`s in an afternoon and called it a launch. We didn't, because a launch is an event and trust is a habit. A package earns 1.0 by being used, documented, and held still long enough that people stop checking whether it'll move.

So instead of one big-bang release, we're doing this as a sustained public cadence - packages stepping out of the monorepo and onto the registry one at a time, each with the docs and the tests and the changelog that make the number mean something. You'll be able to watch the catalog climb. A "release" along the way is deliberately broad, because the work is:

- A package **graduating** to a stable `1.0` with its full docs and test suite.
- A meaningful **version bump** - features, fixes, performance - on something already shipping.
- A **docs site or guide** going live for a package that didn't have one.

What it is *not* is a hundred empty version bumps. The number is the forcing function, not the point.

## What's on the map

The catalog spans the whole stack - from developer tooling and UI to application primitives, domain packages, security, and cloud infrastructure - and different parts of it are at different altitudes. Here's where things stand on the climb today.

### Near the summit - stable and in daily use

These already run our own sites, apps, and tooling every day, and are closest to earning the number:

- `pickier` - our linter and formatter, replacing ESLint and Prettier with one fast tool.
- `dtsx` - the `.d.ts` generator, built for isolated declarations and speed.
- `bunpress` - the documentation engine behind our docs sites.
- `stx` - the UI and templating engine: server-rendered and reactive views with signals, directives, composables, and native targets.
- `ts-css` - our utility-first CSS engine in the Tailwind tradition (formerly `crosswind`), built to work seamlessly with `stx` and standalone projects.
- `better-dx` - our bundled developer-experience toolchain (`typescript`, `pickier`, `dtsx`, `gitlint`, `bun-git-hooks`, `bunfig`, and types) kept in lockstep.

### Climbing - application core, data, and UI

The application building blocks - battle-tested inside the framework, getting their standalone docs and final API polish before they graduate:

- `bun-router` and `@stacksjs/api` - the HTTP router, middleware, OpenAPI generation, and zero-codegen typed API client.
- `bun-query-builder`, `ts-query-builder`, and `@stacksjs/orm` - the query layer, model definitions (`defineModel()`), schema-diffed migrations, factories, seeders, and traits.
- `bun-queue`, `@stacksjs/scheduler`, and `@stacksjs/events` - jobs, batches, retries, dead-letter queues, TypeScript cron scheduling, and event listeners.
- `ts-validation`, `ts-auth`, and `ts-security` - schema validation, sessions, API tokens, passkeys/WebAuthn, OAuth social login, magic links, 2FA, gates, policies, hashing, and encryption.
- `ts-collect`, `ts-cache`, `ts-i18n`, `ts-datetime`, `ts-slug`, `ts-http`, `ts-faker`, and `mail` - Laravel-style collections, caching, localization, a Carbon-like date library, slugs, HTTP client, test data, and mail (including a self-hostable SMTP/IMAP server option).
- `@stacksjs/realtime` and `@stacksjs/search-engine` - WebSockets, channels, broadcasts, and full-text search workflows.
- `@stacksjs/storage`, `@stacksjs/image`, `@stacksjs/audio`, and `@stacksjs/video` - local and S3 storage, signed URLs, uploads, and media handling.
- `@stacksjs/testing` and `very-happy-dom` - unit, feature, HTTP, browser, and database tests with a fast DOM implementation.

### Product & domain layers - built in, not bolted on

Most frameworks stop at routing and an ORM. A big chunk of Stacks lives one layer higher, turning common product requirements into first-party packages that share the same models, config, and types:

- **AI (`@stacksjs/ai`)** - Anthropic, OpenAI, AWS Bedrock, and Ollama behind one driver, plus RAG, embeddings, speech, vision, semantic caching, and MCP server/client support.
- **CMS & publishing (`@stacksjs/cms`, `@stacksjs/newsletter`)** - posts, pages, categories, tags, comments, media, RSS feeds, sitemaps, and newsletter subscriptions.
- **Commerce & payments (`@stacksjs/commerce`, `@stacksjs/payments`)** - products, orders, customers, coupons, tax, shipping, gift cards, and payment integrations, all as typed models.
- **Admin dashboard & UI (`@stacksjs/ui`, `@stacksjs/dashboard`)** - a generated admin panel for every model alongside analytics, operations, kanban, and 375+ components.
- **Native desktop, mobile & extensions (`Craft`, `@stacksjs/desktop-build`, `@stacksjs/mobile`, `@stacksjs/browser-extension`)** - ship the same `stx` UI as a native desktop app, system-tray utility, iOS/Android app, or browser extension.
- **Communications (`@stacksjs/notifications`, `@stacksjs/sms`, `@stacksjs/push`, `@stacksjs/chat`, `@stacksjs/telephony`)** - multi-channel notifications from a single interface.
- **Observability & operations (`@stacksjs/analytics`, `@stacksjs/debugbar`, `@stacksjs/health`, `@stacksjs/feature-flags`, `@stacksjs/hq`)** - built-in pageview/event analytics, request debugbar, health checks, feature flags, and operational views.

### Security, compliance & edge protection

Production software needs more than auth checks. We're bringing the security and compliance primitives along on the same climb:

- **`zig-waf` (`@stacksjs/waf`)** - an in-process OWASP Core Rule Set web application firewall via `bun:ffi` for local dev and serverless, and fronted by `rpx` on box deploys.
- **Malware scanning (`@stacksjs/malware`)** - upload scanning and quarantine backed by `zavd` or `clamd`.
- **Compliance (`@stacksjs/compliance`)** - SOC 2 and HIPAA readiness checks, evidence bundles, and model-driven GDPR export/erasure tooling.

### Base camp - cloud, local dev, and the long tail

The deploy story, environment management, local-dev tooling, and the dozens of focused libraries most projects pull from third parties:

- `ts-cloud` - infrastructure-as-TypeScript for **AWS**, **Google Cloud**, **Hetzner**, **Fly.io**, and plain **SSH** deploys, covering server and serverless targets, DNS, TLS, and managed services.
- `pantry` - per-project environment and system dependency management (Bun, databases, mail server, and every tool a project declares).
- `rpx`, `tlsx`, `ts-dns`, and `localtunnels` - reverse proxy and pretty local domains, local TLS, declarative DNS tooling (formerly `dnsx`), and public tunnels.
- `logsmith` and `clarity` - structured logging and diagnostics.
- `buddy`, `buddy-bot`, `bumpx`, `gitlint`, and `bun-git-hooks` - the framework CLI, our Renovate/Dependabot-style automated dependency updater, safe `buddy upgrade` flows, version bumping, commit linting, and git hooks.
- `@stacksjs/skills` - first-party AI agent skills shipped inside each core package and synced via `buddy setup:ai`.
- **The long tail** - image codecs (PNG, JPEG, WebP, AVIF, GIF, BMP), charts, maps, spreadsheets, QR codes, countries, numbers, VAT, syntax highlighting, web scraping, WHOIS, calendars, and XML.

Each one is independently useful. You can take `pickier` without adopting the framework, or `dtsx` or `ts-css` on its own, or the query builder by itself. That's the whole idea of owning the stack: the pieces are coherent together, but they aren't a cage.

## How to follow the climb

We'll keep updating this post and publishing shipping notes as packages reach the summit - a running log alongside deeper "why we built this" write-ups. The first deep dives are already queued: why we wrote our own linter and formatter, what it takes to emit `.d.ts` files correctly, and how a multi-cloud deploy path collapses into a single command.

Stacks itself is not released yet. If you want to know the day it opens up, [join the launch list](#subscribe): one email on launch day, early access before the public release, and an occasional build note. Otherwise, the source is on [GitHub](https://github.com/stacksjs/stacks), and the trailhead is [Introducing Stacks](/blog/introducing-stacks).

The summit register is open. We're counting up from here.

---

- The Stacks team
