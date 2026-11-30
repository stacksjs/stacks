---
title: Project Roadmap
description: "Current v1.0 beta scope, supported vs. experimental subsystems, and planned direction for Stacks."
---
# Roadmap

This document tracks what is in scope for the **Stacks v1.0 Public Beta**, what stays explicitly marked experimental until GA or post-1.0, and where the framework is headed next. Every driver support claim is backed by CI evidence in [Driver Capabilities](/features/capabilities).

## v1.0 Beta Scope (Supported Core)

The v1.0 beta focuses on a fast, secure, batteries-included full-stack TypeScript web and API platform on Bun:

- **ORM & Migrations** - `defineModel()` with automatic SQLite, PostgreSQL 17, and MySQL 26 schema diffing, relationships, factories, and multi-dialect migration corpora
- **Router & Actions** - Native Bun HTTP router, typed Actions, OpenAPI generation, default-on CSRF protection (including behind TLS-terminating gateways), rate limiting, and middleware
- **Authentication & Security** - Bearer tokens, cookie/session auth, passkeys, 2FA/TOTP, RBAC roles/permissions/gates, `./buddy security:scan`, and malware upload scanning (`@stacksjs/malware`)
- **Frontend (`stx` + `ts-css`)** - Server-first `.stx` views, components, signals, and layouts with zero Vite/Webpack boilerplate
- **Queues, Cache & Realtime** - `sync`/`database`/`redis` queues, `memory`/`sqlite`/`redis` caches, native Bun WebSockets, and SQLite/PostgreSQL durable replay
- **Storage & Email** - `local`/`memory` disks plus S3-compatible and Azure adapters; `log`/`capture`/`smtp`/`ses`/`sendgrid`/`mailgun`/`mailtrap` mailers with DKIM and inbound parsing
- **Domain Modules** - Built-in CMS, E-commerce & Payments, Admin Dashboard, Debugbar, Analytics, Full-text Search, and AI/MCP drivers
- **CLI & Tooling** - `buddy` CLI, Pickier linting/formatting, Pantry toolchain pinning, and `@buddysh/buddy` automated dependency updates & transitive security auditing (`buddy audit`)

## Experimental / Preview During 1.0 Beta

These subsystems work today and carry unit/contract tests, but stay explicitly labelled **experimental** or **partial** during beta until external qualification completes:

- **Environment Encryption v2** (`#2058`, `#2061`) - Implemented and tested; pending independent third-party cryptographic review
- **Desktop & Mobile Store Delivery** (`#2059`, `#2062`, `#2199`, `#2961`, `#2962`) - Craft desktop/mobile packaging and signing automation pending live store signing identities
- **Alternative SQL Engines** - `vitess`, `turso` (libSQL), and `singlestore` drivers pending live CI cluster matrices
- **Cloud Deploy Drivers** - `ts-cloud-hetzner` and `ts-cloud-ssh` pending retained live-hardware rollback conformance in CI

## Path to v1.0 GA

- **Protocol 1.0 Conformance** (`#2050`, `#2060`) - Complete automated requirement verification across all published core packages
- **Live Cloud Provider Proof** - Promote `s3` storage, `smtp`/`ses` mail, and a primary `ts-cloud` deploy target from wire/partial evidence to live-provider CI evidence
- **Zero-Friction Upgrades** - Harden `buddy upgrade` and `buddy upgrade:bun` across all beta-to-GA transitions
- **Documentation & Migration Guides** - Expand recipes, interactive playgrounds, and the [Coming from Laravel](/guide/coming-from-laravel) transition guide

## Post-1.0

- **Multi-Framework Adapters** - First-class optional adapters for external UI ecosystems
- **Plugin Marketplace** - Community stack registry (`buddy add <stack>`)
- **Multi-Region & Edge Deployments** - Automated multi-region cloud topologies and managed database proxies

## Completed Milestones

- [x] Full-stack Bun runtime, `stx` templating engine, and `ts-css` utility styling
- [x] Pickier linting and formatting toolchain (`./buddy lint`, `./buddy format`)
- [x] `defineModel()` ORM with multi-dialect migration generation (SQLite, PostgreSQL, MySQL)
- [x] Default-on CSRF, RBAC, passkeys, TOTP/2FA, and `./buddy security:scan`
- [x] Built-in Admin Dashboard, Debugbar, CMS, E-commerce, Search, Queues, Realtime, and AI/MCP
- [x] Evidence-backed [Driver Capabilities](/features/capabilities) matrix enforced in CI
- [x] Native `@buddysh/buddy` dependency updates and transitive lockfile security auditing

## Versioning & Release Channels

Stacks follows [Semantic Versioning](https://semver.org/):

- **Prereleases** (`1.0.0-beta.x`, `1.0.0-rc.x`) - Published to matching npm dist-tags (`@beta`, `@rc`), never overwriting `@latest`
- **Patch releases** (`1.0.x`) - Backwards-compatible bug and security fixes
- **Minor releases** (`1.x.0`) - Backwards-compatible features
- **Major releases** (`2.0.0`) - Breaking changes with documented upgrade guides

## How to Contribute

1. **Bug Reports & Feature Requests** - Open an issue on [GitHub](https://github.com/stacksjs/stacks/issues)
2. **Pull Requests** - See the [Contribution Guide](/contribution-guide)
3. **Security Issues** - Report privately per [SECURITY.md](https://github.com/stacksjs/stacks/blob/main/.github/SECURITY.md)
