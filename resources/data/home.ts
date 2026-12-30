/**
 * What the home page says beyond the feature list: who already runs on
 * Stacks, and the questions a first visit ends with.
 *
 * Both are here rather than typed into index.stx for the same reason the
 * features are in features.ts. The questions are rendered twice, as the
 * section a person reads and as the FAQPage block a crawler or an answer
 * engine reads, and two copies of an answer disagree by the second edit.
 * tests/unit/marketing-home.test.ts holds both to what they claim.
 */

import type { DiffLine } from './highlight'

export interface ShowcaseProduct {
  name: string
  /** What the product is, in its own words rather than ours. */
  what: string
  icon: string
  /** The live product. Every one of these has to answer. */
  url: string
  /** Shown as the link, without the scheme. */
  host: string
}

/**
 * Products in production on Stacks. Each line is the product's own
 * description of itself, checked against its site in November 2026, and the
 * list is the one the Laravel comparison and the startup use case already
 * name. Add to it only what is live and built on Stacks: this section is the
 * page's only proof that somebody ships with it.
 */
export const showcase: ShowcaseProduct[] = [
  { name: 'BugHQ', what: 'Error tracking that captures, groups, and triages production errors.', icon: 'i-hugeicons-bug-01', url: 'https://bughq.org', host: 'bughq.org' },
  { name: 'StatusHQ', what: 'Uptime, SSL, and DNS monitoring with public status pages.', icon: 'i-hugeicons-activity-01', url: 'https://statushq.org', host: 'statushq.org' },
  { name: 'AnalyticsHQ', what: 'Cookieless web analytics with real-time visitors and sources.', icon: 'i-hugeicons-analytics-01', url: 'https://analyticshq.org', host: 'analyticshq.org' },
  { name: 'LogHQ', what: 'Application logs you stream, search, and filter in a live UI.', icon: 'i-hugeicons-file-search', url: 'https://loghq.org', host: 'loghq.org' },
  { name: 'CommsHQ', what: 'Email, SMS, publishing, and automation in one workspace.', icon: 'i-hugeicons-megaphone-01', url: 'https://commshq.org', host: 'commshq.org' },
]

export interface Faq {
  question: string
  /**
   * Plain text, and complete on its own: an answer engine quotes one answer
   * without the section around it, so each one names Stacks and says the
   * thing rather than pointing at another answer.
   */
  answer: string
  /** Where the longer version lives, when the site has one. */
  link?: { label: string, url: string, native?: boolean }
}

/**
 * The objections a framework page has to meet before anyone installs
 * anything: what it is, whether it is safe to bet on, what it needs, what it
 * costs to leave parts out, and where it runs. Every claim below is one the
 * rest of the site already makes and a test or a feature page already backs.
 */
export const faqs: Faq[] = [
  {
    question: 'What is Stacks?',
    answer: 'Stacks is the all-in-one framework, built in TypeScript and running on Bun. One install gives you routing, an ORM whose migrations are generated from your models, auth, queues, mail, a CMS, commerce, AI drivers, an admin panel, tests, and deploys to servers you own. It is open source under the MIT license.',
    link: { label: 'See every feature', url: '/features' },
  },
  {
    question: 'Is Stacks ready for production?',
    answer: 'It runs in production today: BugHQ, StatusHQ, AnalyticsHQ, LogHQ, and CommsHQ are Stacks applications, and so is this site. Stacks is still before version 1.0, so an API can change between releases. buddy upgrade exists for that: it previews the changes, then moves the app to the next release without touching your uncommitted edits.',
    link: { label: 'How upgrades work', url: '/features/automated-upgrades' },
  },
  {
    question: 'What does it need to run?',
    answer: 'Stacks needs Bun, and a database: SQLite, MySQL, or Postgres. You do not install either by hand. Pantry reads the tools a project declares and installs them per project, then starts the database and migrates it, so a new machine is one command away from a running app.',
    link: { label: 'Environment setup', url: '/features/environment-setup' },
  },
  {
    question: 'Do I have to use all of it?',
    answer: 'No. Every config file is optional, and whole bundles such as commerce or the CMS install and uninstall with one command, so what you do not use is not loaded. A Stacks app can be a single API, a marketing site, or a library, and grow into the rest later.',
    link: { label: 'What people build with it', url: '/use-cases' },
  },
  {
    question: 'Where can I deploy a Stacks app?',
    answer: 'A Stacks app deploys anywhere you can reach over SSH: Hetzner, AWS, another Linux server, or a Raspberry Pi. buddy deploy builds the site, docs, blog, and API, then sets up DNS, TLS, storage, and mail from config/cloud.ts. There is no hosting platform to subscribe to, and a bad release rolls back with one command.',
    link: { label: 'Cloud deploys', url: '/features/cloud-deploys' },
  },
  {
    question: 'I know Laravel. How different is Stacks?',
    answer: 'Not very, on purpose. Models, migrations, queues, mail, events, gates, and an expressive CLI are Laravel ideas, and Stacks keeps their shape. What changes is the language: the model, the route, the view, and the API client are all TypeScript, typed against each other from the database row to the rendered page.',
    link: { label: 'Stacks vs Laravel', url: '/compare/laravel' },
  },
  {
    question: 'How does Stacks work with AI coding agents?',
    answer: 'A Stacks app checks in one AGENTS.md, and buddy setup:ai turns it into the files Claude Code, Codex, Cursor, Copilot, and Gemini each read. It also ships a skill for every subsystem, so an agent works from the real API of the framework rather than guessing one, and buddy lint, typecheck, and test gate its changes the same way they gate yours.',
    link: { label: 'Read AGENTS.md', url: 'https://github.com/stacksjs/stacks/blob/main/AGENTS.md', native: true },
  },
  {
    question: 'How does Stacks help with SOC 2, HIPAA, and GDPR compliance?',
    answer: 'Stacks does not certify your company on its own, because compliance also depends on how you operate. Instead, one profile in config/compliance.ts turns on the technical controls auditors expect, buddy compliance:check verifies app and AWS controls, buddy compliance:evidence collects auditor bundles, and /security/compliance ships policy templates, criteria mapping, risk assessment, and subprocessor tracking.',
    link: { label: 'Read compliance docs', url: '/docs/compliance/soc2', native: true },
  },
  {
    question: 'Does Stacks include a visual page builder?',
    answer: 'Yes. The Stacks Admin Panel includes a Visual Page Builder at /library/page-builder with 12 responsive section blocks, theme presets, and AI page generation. Every save writes clean, Git-owned .stx templates directly into ./resources/views and lets you embed your own ./resources/components without platform lock-in.',
    link: { label: 'Stacks vs Squarespace', url: '/compare/squarespace' },
  },
]

export interface HeroInstaller {
  id: string
  label: string
  command: string
  note: string
}

/**
 * Above-the-fold install options. Whether someone runs bunx, npx, or panx,
 * Pantry provisions Bun, SQLite, and every project tool automatically.
 */
export const heroInstallers: HeroInstaller[] = [
  {
    id: 'install-bunx',
    label: 'bunx',
    command: 'bunx @stacksjs/buddy new my-app',
    note: 'Pantry sets up SQLite and every project tool automatically.',
  },
  {
    id: 'install-npx',
    label: 'npx',
    command: 'npx @stacksjs/buddy new my-app',
    note: 'Only have Node? Pantry installs Bun, SQLite, and everything else automatically.',
  },
  {
    id: 'install-panx',
    label: 'panx',
    command: 'panx buddy new my-app',
    note: 'Uses Pantry directly to provision Bun, SQLite, and project tools.',
  },
]

export interface HeroToolEvent {
  /** Millisecond offset in the synchronized hero animation timeline. */
  delayMs: number
  kind: 'prompt' | 'tool' | 'result' | 'pass' | 'note' | 'diff'
  label?: string
  detail?: string
  diff?: DiffLine[]
}

export interface HeroStreamLine {
  delayMs: number
  kind: 'cmd' | 'ready' | 'url' | 'hmr' | 'ok' | 'dim'
  prefix?: string
  text: string
  meta?: string
}

/**
 * Synchronized hero workspace scene.
 *
 * Rendered entirely on the server into pre-highlighted HTML and animated via
 * CSS custom-property timelines (`--delay`, `--chars`), so first paint has
 * zero layout shift, reduced motion lands cleanly on the completed frame, and
 * the desktop panes and mobile Craft shell react in lockstep.
 */
export const heroScene = {
  workspace: 'storefront',
  branch: 'feat/checkout',
  tabs: [
    { icon: 'i-hugeicons-ai-brain-01', label: 'Agent', active: true },
    { icon: 'i-hugeicons-computer-terminal-01', label: 'buddy dev', active: false },
    { icon: 'i-hugeicons-rocket-01', label: 'buddy deploy', active: false },
  ],
  agentEvents: [
    {
      delayMs: 80,
      kind: 'prompt',
      text: 'Add Stripe checkout to CreateOrderAction',
    },
    {
      delayMs: 420,
      kind: 'tool',
      label: 'Read',
      detail: 'config/payment.ts',
    },
    {
      delayMs: 560,
      kind: 'result',
      detail: 'driver: \'stripe\' (webhookSecret ready)',
    },
    {
      delayMs: 760,
      kind: 'tool',
      label: 'Update',
      detail: 'app/Actions/Commerce/CreateOrderAction.ts',
    },
    {
      delayMs: 960,
      kind: 'diff',
      diff: [
        { line: 12, kind: 'ctx', code: '  async handle(request) {' },
        { line: 13, kind: 'del', code: '    return { status: \'DRAFT\' }' },
        { line: 14, kind: 'add', code: '    const charge = await paymentDriver().charge(' },
        { line: 15, kind: 'add', code: '      customer, { amount, currency: \'usd\' }, method,' },
        { line: 16, kind: 'add', code: '    )' },
        { line: 17, kind: 'add', code: '    return orders.placeOrder({' },
        { line: 18, kind: 'add', code: '      order: { status: \'PAID\', total_amount: amount },' },
        { line: 19, kind: 'add', code: '      payment: { transaction_id: charge.id, amount },' },
        { line: 20, kind: 'add', code: '    })' },
        { line: 21, kind: 'ctx', code: '  },' },
      ],
    },
    {
      delayMs: 1520,
      kind: 'tool',
      label: 'Bash',
      detail: 'buddy generate:migrations && buddy test',
    },
    {
      delayMs: 1800,
      kind: 'pass',
      detail: '14 passed (0.38s)',
    },
    {
      delayMs: 2020,
      kind: 'note',
      detail: 'Stripe driver, order action, and 14 tests pass.',
    },
    {
      delayMs: 2240,
      kind: 'prompt',
      text: 'buddy deploy',
    },
  ] as Array<{
    delayMs: number
    kind: 'prompt' | 'tool' | 'result' | 'pass' | 'note' | 'diff'
    text?: string
    label?: string
    detail?: string
    diff?: DiffLine[]
  }>,
  devPane: [
    { delayMs: 160, kind: 'cmd', prefix: '$', text: 'buddy dev' },
    { delayMs: 380, kind: 'ready', text: 'Stacks ready in 190ms' },
    { delayMs: 500, kind: 'url', prefix: 'Web', text: 'https://storefront.localhost' },
    { delayMs: 600, kind: 'url', prefix: 'API', text: '/api (typed routes)' },
    { delayMs: 700, kind: 'url', prefix: 'Admin', text: '/admin (Studio dashboard)' },
    { delayMs: 1080, kind: 'hmr', prefix: '10:38', text: '[stx] hmr CreateOrderAction.ts' },
    { delayMs: 1580, kind: 'hmr', prefix: '10:38', text: '[orm] 0004-orders-index.sql (3ms)' },
    { delayMs: 1880, kind: 'ok', prefix: '10:38', text: '[test] 14/14 green (SQLite)' },
  ] as HeroStreamLine[],
  deployPane: [
    { delayMs: 2320, kind: 'cmd', prefix: '$', text: 'buddy deploy' },
    { delayMs: 2480, kind: 'ok', text: 'Built web, api, docs (1.8s)' },
    { delayMs: 2640, kind: 'ok', text: 'Synced DNS, TLS, and mail' },
    { delayMs: 2800, kind: 'ready', text: 'Live: storefront.app (Hetzner)' },
  ] as HeroStreamLine[],
  phoneEvents: [
    { delayMs: 280, kind: 'item', label: 'Bag · 2 items', detail: 'Canvas Pack + Trail Mug ($84.00)' },
    { delayMs: 1040, kind: 'checkout', label: 'Stripe · Native Sheet', detail: 'POST /api/orders -> paymentDriver()' },
    { delayMs: 1860, kind: 'pass', label: 'Order #1042 · Paid', detail: 'Receipt stored in SQLite & synced' },
    { delayMs: 2820, kind: 'live', label: 'Same STX views', detail: 'Running natively in Craft iOS' },
  ],
}

export interface WorkflowHighlight {
  id: string
  title: string
  body: string
  command: string
  visual: 'toolchain' | 'migration' | 'deploy'
}

/** Three compact workflow stories for the Rex-inspired 3-up transfer row. */
export const workflowHighlights: WorkflowHighlight[] = [
  {
    id: 'toolchain',
    title: 'One-command toolchain.',
    body: 'Start with bunx, npx, or panx. Pantry installs Bun, SQLite, Git, and every declared tool automatically.',
    command: 'bunx @stacksjs/buddy new my-app',
    visual: 'toolchain',
  },
  {
    id: 'migrations',
    title: 'Migrations from models.',
    body: 'Edit defineModel() once. Buddy diffs your schema, writes SQL or TypeScript migrations, and updates every type.',
    command: 'buddy generate:migrations',
    visual: 'migration',
  },
  {
    id: 'servers',
    title: 'Deploy to servers you own.',
    body: 'Ship web, docs, blog, API, DNS, TLS, and mail to Hetzner, AWS, or any SSH host, with one-command rollback.',
    command: 'buddy deploy',
    visual: 'deploy',
  },
]

export interface DxPrimitiveLine {
  kind: 'cmd' | 'ok' | 'info' | 'tree' | 'dim' | 'diff-add'
  text: string
  meta?: string
}

export interface DxPrimitive {
  id: string
  title: string
  command: string
  paneTitle: string
  lines: DxPrimitiveLine[]
}

/**
 * Six interactive Buddy and Agent primitives for the Rex-style scripting
 * accordion. Radio-driven in CSS so every step switches the command and
 * right-hand live terminal with zero client JavaScript.
 */
export const dxPrimitives: DxPrimitive[] = [
  {
    id: 'dx-scaffold',
    title: 'Scaffold the app, database, and toolchain in one pass.',
    command: 'panx buddy new my-app',
    paneTitle: 'buddy new my-app',
    lines: [
      { kind: 'cmd', text: 'panx buddy new my-app' },
      { kind: 'ok', text: 'Provisioned Bun 1.4.4, SQLite 3.55, Git via Pantry' },
      { kind: 'ok', text: 'Scaffolded app/, routes/, config/, resources/' },
      { kind: 'ok', text: 'Generated APP_KEY and migrated initial schema' },
      { kind: 'info', text: 'Ready. Run `cd my-app && buddy dev`.' },
    ],
  },
  {
    id: 'dx-agents',
    title: 'Sync one checked-in AGENTS.md to every coding agent.',
    command: 'buddy setup:ai',
    paneTitle: 'buddy setup:ai',
    lines: [
      { kind: 'cmd', text: 'buddy setup:ai' },
      { kind: 'tree', text: 'AGENTS.md', meta: 'canonical source' },
      { kind: 'tree', text: 'CLAUDE.md', meta: 'linked' },
      { kind: 'tree', text: '.claude/skills/', meta: '450+ skills' },
      { kind: 'tree', text: '.cursor/rules/', meta: 'synced' },
      { kind: 'ok', text: 'Claude Code, Codex, Cursor, Copilot, and Gemini aligned.' },
    ],
  },
  {
    id: 'dx-models',
    title: 'Diff models into migrations, typed clients, and OpenAPI.',
    command: 'buddy generate:migrations && buddy generate:types',
    paneTitle: 'buddy generate',
    lines: [
      { kind: 'cmd', text: 'buddy generate:migrations && buddy generate:types' },
      { kind: 'diff-add', text: '+ database/migrations/0004-create-orders-table.sql' },
      { kind: 'diff-add', text: '+ storage/framework/types/server-auto-imports.d.ts' },
      { kind: 'ok', text: 'Model, query builder, and API routes type-checked together.' },
    ],
  },
  {
    id: 'dx-gates',
    title: 'Gate human and agent pull requests with the exact same checks.',
    command: 'buddy lint && buddy typecheck && buddy test',
    paneTitle: 'quality gates',
    lines: [
      { kind: 'cmd', text: 'buddy lint && buddy typecheck && buddy test' },
      { kind: 'ok', text: 'pickier: 0 warnings, 0 errors' },
      { kind: 'ok', text: 'typecheck: 0 errors across app and generated types' },
      { kind: 'ok', text: 'bun test: 48 pass, 0 fail (0.64s)' },
    ],
  },
  {
    id: 'dx-security',
    title: 'Scan secrets, dependencies, and compliance controls before ship.',
    command: 'buddy security:scan --fail-on high && buddy compliance:check',
    paneTitle: 'security & compliance',
    lines: [
      { kind: 'cmd', text: 'buddy security:scan --fail-on high && buddy compliance:check' },
      { kind: 'ok', text: '0 high or critical findings across code, workflows, and lockfile' },
      { kind: 'ok', text: 'SOC 2, HIPAA, and GDPR technical controls verified' },
      { kind: 'dim', text: 'Evidence bundle ready via `buddy compliance:evidence`.' },
    ],
  },
  {
    id: 'dx-deploy',
    title: 'Deploy web, docs, API, and cloud infra, with instant rollback.',
    command: 'buddy deploy',
    paneTitle: 'buddy deploy',
    lines: [
      { kind: 'cmd', text: 'buddy deploy' },
      { kind: 'ok', text: 'Built web, /docs, /blog, and /api bundles' },
      { kind: 'ok', text: 'Provisioned DNS, TLS, object storage, and transactional mail' },
      { kind: 'ok', text: 'Activated release 8f2c91a (health 200 OK)' },
      { kind: 'dim', text: 'Rollback anytime with `buddy deploy:rollback`.' },
    ],
  },
]

export interface CorePillar {
  icon: string
  title: string
  text: string
}

/** Eight concise pillars for the Rex-style 4x2 breathing-room icon grid. */
export const corePillars: CorePillar[] = [
  {
    icon: 'i-hugeicons-flash',
    title: 'Native Bun speed',
    text: 'Synchronous SQLite, MySQL, and Postgres queries with sub-second dev boot.',
  },
  {
    icon: 'i-hugeicons-source-code-square',
    title: 'Typed end to end',
    text: 'Models, routes, actions, and STX views share one compiler graph.',
  },
  {
    icon: 'i-hugeicons-layout-grid',
    title: 'Built-in admin panel',
    text: 'Data explorer, queues, logs, compliance, and a visual page builder.',
  },
  {
    icon: 'i-hugeicons-cloud',
    title: 'Zero cloud lock-in',
    text: 'Deploy to Hetzner, AWS, or any SSH server from config/cloud.ts.',
  },
  {
    icon: 'i-hugeicons-shield-01',
    title: 'First-party auth',
    text: 'Sessions, OAuth 2, passkeys, MFA, API tokens, and compliance checks.',
  },
  {
    icon: 'i-hugeicons-ai-brain-01',
    title: 'Agent-native skills',
    text: '450+ subsystem skills and one AGENTS.md synced across every coding tool.',
  },
  {
    icon: 'i-hugeicons-smart-phone-01',
    title: 'Five build targets',
    text: 'Ship the same STX UI to web, desktop, tray, iOS, and Android via Craft.',
  },
  {
    icon: 'i-hugeicons-lock-key',
    title: 'MIT open source',
    text: 'No per-seat runtime fees, no proprietary hosting wall, Git-owned code.',
  },
]

export interface AdminShowcaseHighlight {
  icon: string
  title: string
  text: string
}

/**
 * Real Stacks Admin Panel showcase using the Studio bundled theme screenshots
 * (light and dark), copied from docs/public/images/dashboard/themes/.
 */
export const adminShowcase = {
  title: 'A real Stacks Admin Panel ships in the same install.',
  subtitle: 'Every defineModel() gets list, search, create, and edit views alongside live system health, queues, slow queries, a Visual STX Page Builder, and 15 built-in themes.',
  command: 'buddy dev:admin',
  urlLabel: 'storefront.localhost/admin',
  themeNote: 'Studio theme · 15 bundled light & dark themes',
  lightImage: '/images/screenshots/admin-studio-light.webp',
  darkImage: '/images/screenshots/admin-studio-dark.webp',
  lightAlt: 'Stacks Admin Panel in the Studio light theme showing Total Users, Products, Orders, System health probes, Recent activity, and the full application sidebar',
  darkAlt: 'Stacks Admin Panel in the Studio dark theme showing Total Users, Products, Orders, System health probes, Recent activity, and the full application sidebar',
  width: 1040,
  height: 680,
  highlights: [
    {
      icon: 'i-hugeicons-database-02',
      title: 'Generated from your models',
      text: 'Add a field in defineModel() and its admin table, filters, and form update automatically.',
    },
    {
      icon: 'i-hugeicons-activity-01',
      title: 'Live ops and health probes',
      text: 'Monitor database latency, cache health, queues, slow queries, requests, and errors in one place.',
    },
    {
      icon: 'i-hugeicons-paint-board',
      title: 'Visual STX Page Builder',
      text: 'Compose sections visually at /library/page-builder and save clean, Git-owned .stx templates.',
    },
    {
      icon: 'i-hugeicons-shield-key',
      title: 'Compliance and 15 themes',
      text: 'Review SOC 2, HIPAA, and GDPR controls at /security/compliance and switch light or dark themes.',
    },
  ] as AdminShowcaseHighlight[],
}

export interface RoadmapMilestone {
  icon: string
  status: string
  title: string
  text: string
}

/**
 * Honest pre-release status and the concrete milestones separating today's
 * 0.x releases from a semver-backed 1.0, drawn from /blog/the-road-to-v1.
 */
export const roadToV1 = {
  badge: 'Pre-release · 0.x',
  title: 'Usable today. 1.0 is coming soon.',
  subtitle: 'Five live products and this site already run on Stacks. Before tagging 1.0, we are locking public APIs, finishing standalone package docs, and hardening first-run installs.',
  milestones: [
    {
      icon: 'i-hugeicons-checkmark-badge-01',
      status: 'In progress',
      title: 'Semver-locked public APIs',
      text: 'Core and standalone packages (stx, ts-css, pickier, dtsx, bunpress, ts-cloud) graduating from 0.x to 1.0.',
    },
    {
      icon: 'i-hugeicons-computer-terminal-01',
      status: 'In progress',
      title: 'First-try machine onboarding',
      text: 'One-command Pantry and Buddy setup verified on clean macOS, Linux, and GitHub Codespaces environments.',
    },
    {
      icon: 'i-hugeicons-refresh',
      status: 'Shipping now',
      title: 'Safe upgrades into 1.0',
      text: 'buddy upgrade previews every diff and moves pre-release apps forward without touching local edits.',
    },
    {
      icon: 'i-hugeicons-book-open-01',
      status: 'In progress',
      title: 'Full package docs and skills',
      text: 'Guides, API references, and 450+ first-party agent skills published alongside every subsystem.',
    },
  ] as RoadmapMilestone[],
}
