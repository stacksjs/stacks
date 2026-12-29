# Product Hunt launch kit

This document is the source of truth for the Stacks 1.0 Product Hunt launch (tracked in stacksjs/stacks#249). Publish the listing once the 1.0 release artifacts are live and every launch check below passes.

## Listing

**Name:** Stacks

**Tagline:** Full-stack TypeScript framework for web, APIs, and apps

**Website:** https://stacksjs.com

**Topics:** Developer Tools, Open Source, Web Development

**Description:**

Open-source TypeScript framework on Bun for web apps, APIs, desktop and mobile apps, and cloud deploys. Includes STX templates, ts-css, model-driven migrations, and Buddy CLI for dev, testing, builds, and production infrastructure.

## Maker comment

Hi Product Hunt,

We built Stacks because product teams still spend far too much time wiring together the same application plumbing before shipping their first feature.

Stacks brings the application, API, data, frontend, CLI, desktop, mobile, and deployment layers into one cohesive TypeScript framework on Bun. Buddy gives every project a single command surface, STX provides reactive server and browser templates styled with ts-css, and Pantry installs the exact Bun, Git, SQLite, and feature-specific tools the project declares. Local development serves friendly HTTPS URLs automatically via rpx and tlsx.

The framework is open source and designed to stay transparent. Models generate migrations, project files under `app/` cleanly override framework defaults, and optional feature stacks install through `buddy add` without hiding generated code.

Today you can use Stacks to:

- Build reactive STX web interfaces styled with ts-css, plus typed APIs and full-stack apps
- Define models, generate SQL migrations, seed data, and expose typed routes and OpenAPI specs
- Scaffold actions, jobs, middleware, mail, notifications, validators, and components
- Develop locally with friendly HTTPS URLs, live reload, and an integrated admin dashboard
- Build CLIs, native desktop and mobile apps, component libraries, docs, and production servers
- Provision and deploy infrastructure with zero-config TLS, DNS, and CDN support

We would love your feedback on onboarding, framework conventions, and the Buddy CLI workflow. Thanks for checking out Stacks.

## Gallery plan

Target asset dimensions: `1270x760` px PNG slides (16:10) plus a `240x240` px square thumbnail.

1. Product overview card using the Stacks visual identity and the line "One TypeScript toolkit from idea to production."
2. Buddy terminal walkthrough showing `panx buddy new`, `buddy doctor`, and `buddy dev` with local HTTPS URLs.
3. STX editor and browser preview showing callable signals (`state`, `derived`, `effect`) and ts-css utility styling.
4. Model-to-API flow showing a model definition, `buddy generate:migrations`, generated SQL, typed action, route, and Bun test.
5. Project-shaped stack installation showing `buddy add` and the explicit files added to the workspace.
6. Production deployment overview showing app server, API, database, DNS, TLS, and CDN reconciliation.

## Launch checks

- [ ] Stacks 1.0 packages and binaries are published and verified.
- [ ] `panx buddy new product-hunt-check` succeeds on a clean machine.
- [ ] `buddy doctor`, `buddy dev`, `buddy test`, and `buddy build` pass in the generated project.
- [ ] https://stacksjs.com, documentation, and the StackBlitz starter are healthy.
- [ ] Release notes and upgrade guide are published.
- [ ] Gallery images (`1270x760` px) and thumbnail (`240x240` px) reflect current UI and CLI output.
- [ ] Maker profiles, launch window (12:01 AM PT), and launch-day response coverage are confirmed.
- [ ] Outbound links include campaign attribution (`utm_source=producthunt`) and are verified from a signed-out browser.

## Links

- Website: https://stacksjs.com
- Documentation: https://stacksjs.com/docs
- GitHub: https://github.com/stacksjs/stacks
- StackBlitz: https://stackblitz.com/fork/github/stacksjs/stackblitz?title=Stacks%20Starter
- Whitepaper: https://whitepaper.stacksjs.com
