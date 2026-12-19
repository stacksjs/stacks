/**
 * Which files and tables belong to which optional feature.
 *
 * Two very different callers need this and neither should own it. The CLI
 * installs and uninstalls a feature, so it needs the file manifest. The
 * migration runner hides the migrations of a disabled feature before a run,
 * so it needs the table manifest - and it was reaching into `@stacksjs/buddy`
 * through a best-effort dynamic import to get it, which made the database
 * package depend on the CLI and put both inside the framework's dependency
 * cycle.
 *
 * Nothing here reads config or touches a database. It is the manifest and
 * three lookups over it.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { frameworkPath, projectPath } from '@stacksjs/path'
import { CMS_PREFIXABLE_TABLES, CMS_SUBSYSTEMS, FEATURE_NAMES, type CmsSubsystem, type FeatureName } from './names'

// Re-exported, so the package's surface is unchanged. They live in their own
// import-free module because `@stacksjs/config` needs only the names and is
// imported far too early to pay for this file's `node:fs` and path graph.
export { CMS_PREFIXABLE_TABLES, CMS_SUBSYSTEMS, FEATURE_NAMES } from './names'
export type { CmsSubsystem, CmsTableName, FeatureName } from './names'

/**
 * Per-feature stamped file/directory manifest. Paths are relative to the
 * project root and mirror the layout that `./buddy new` lays down. Entries
 * ending in `/` are directory trees (recursive remove on uninstall); bare
 * paths are single files.
 *
 * A feature must also claim the shared files its own actions IMPORT.
 * `app/Actions/Dashboard/dashboard-response.ts` is the case that bit: five
 * features publish a subdirectory of `app/Actions/Dashboard/`, and the actions
 * in each import `../dashboard-response`. Without it, `<feature>:install`
 * copied 22 actions whose very first import did not resolve.
 *
 * Manifests intentionally overlap where features share scaffolding —
 * `dashboard` claims the umbrella `app/Actions/Dashboard/` even though
 * `app/Actions/Dashboard/Content/` is also claimed by `cms`. Both the
 * uninstall delete and the doctor orphan check are idempotent
 * (already-gone paths are skipped silently), so the overlap is safe.
 *
 * Adding a new file to one of these directories does **not** require a
 * manifest update — directory entries are recursive. Only add an entry
 * when a feature introduces a new top-level path the framework didn't
 * already claim.
 */
export const FEATURE_FILES: Record<FeatureName, readonly string[]> = {
  forms: [
    'app/Models/Forms/',
  ],
  cms: [
    'app/Actions/Cms/',
    'app/Actions/Dashboard/Content/',
    'app/Actions/Dashboard/dashboard-response.ts',
    'app/Models/Content/',
    'app/Models/Tag.ts',
    'app/Models/Comment.ts',
    'resources/views/dashboard/content/',
  ],
  commerce: [
    'app/Actions/Commerce/',
    'app/Actions/Dashboard/Commerce/',
    'app/Actions/Dashboard/dashboard-response.ts',
    'app/Models/commerce/',
    'app/Models/PaymentMethod.ts',
    'app/Models/PaymentProduct.ts',
    'app/Models/PaymentTransaction.ts',
    // Not Subscriber or SubscriberEmail, nor Subscription: see the tables below.
    'resources/components/Dashboard/Commerce/',
    'resources/emails/order-confirmation.stx',
    'resources/views/dashboard/commerce/',
  ],
  dashboard: [
    'app/Actions/Dashboard/',
    'app/Models/Board.ts',
    'app/Models/BoardColumn.ts',
    'app/Models/Card.ts',
    'app/Models/CardAttachment.ts',
    'app/Models/CardComment.ts',
    'app/Models/FeedbackToken.ts',
    'app/Models/Label.ts',
    'app/Models/Log.ts',
    'app/Models/Request.ts',
    'resources/components/Dashboard/',
    'resources/views/dashboard/',
    'routes/dashboard.ts',
    'routes/dashboard-api.ts',
  ],
  marketing: [
    'app/Actions/Dashboard/Marketing/',
    'app/Actions/Dashboard/dashboard-response.ts',
    'app/Models/Campaign.ts',
    'app/Models/CampaignSend.ts',
    'app/Models/CampaignVariant.ts',
    // Not EmailList or EmailListSubscriber: see the tables below.
    'app/Models/MailPreference.ts',
    'app/Models/SocialPost.ts',
    'resources/components/Marketing/',
    'resources/views/dashboard/marketing/',
  ],
  monitoring: [
    'app/Actions/Monitoring/',
    'app/Actions/TestErrorAction.ts',
    'app/Models/Error.ts',
    'functions/monitoring/',
    'resources/views/dashboard/monitoring/',
    'resources/views/dashboard/errors/',
  ],
  realtime: [
    'app/Actions/Realtime/',
    'app/Actions/Dashboard/Realtime/',
    'app/Actions/Dashboard/dashboard-response.ts',
    'app/Models/realtime/',
    'app/Broadcasts/',
    'functions/realtime/',
    'resources/views/dashboard/realtime/',
  ],
  queue: [
    'app/Actions/Queue/',
    'app/Actions/Dashboard/Jobs/',
    'app/Actions/Dashboard/dashboard-response.ts',
    'app/Jobs/',
    'app/Models/Job.ts',
    'app/Models/FailedJob.ts',
    'app/Models/QueueWorker.ts',
    'functions/jobs.ts',
    'resources/views/dashboard/queue/',
    'resources/views/dashboard/jobs/',
  ],
}

/**
 * Per-feature database table ownership (stacksjs/stacks#1854).
 *
 * Stacks generates SQL migrations from model files, so each feature's
 * tables map 1:1 with the models in its `FEATURE_FILES.app/Models/...`
 * entries. Listed here explicitly rather than derived at runtime so
 * additions are visible in a single grep-able place and the migration
 * gate doesn't depend on filesystem scanning at boot.
 *
 * The migration runner consults this when `config.<feature>.enabled =
 * false`: matching `*-create-<table>-table.sql` (and `*-alter-<table>-*.sql`)
 * files get hidden for the duration of the run, so a project that
 * never installed CMS doesn't materialize `posts`, `pages`,
 * `comments`, etc. on `./buddy migrate`.
 *
 * Tables on this list are scoped to a single feature. Tables shared
 * across features (none today, but `categories` could end up here)
 * should stay out of the manifest until that's resolved — the runner
 * defaults to "run unless owned by a disabled feature".
 */
export const FEATURE_TABLES: Record<FeatureName, readonly string[]> = {
  forms: ['forms', 'form_fields', 'form_submissions'],
  // The polymorphic pivots belong here too: they carry foreign keys to
  // `posts`/`tags`/`categories`, so leaving them unclaimed means they run
  // against a database where the tables they point at were gated out.
  cms: [
    'posts', 'pages', 'comments', 'tags', 'authors',
    'taggable_models', 'commentables',
    // Real-pages additions: revisions snapshot pages, redirects + menus key
    // to sites/pages, so they gate out together with the rest of the CMS.
    'page_revisions', 'redirects', 'menus', 'menu_items',
    // `categories` moved to commerce, which is where its model lives, and
    // `categorizable_models` left the manifest entirely - see both notes there.
  ],
  commerce: [
    // `categories` is declared by exactly one model, `app/Models/commerce/
    // Category.ts`, which commerce installs - so commerce is what owns it. It
    // was claimed by cms, and with cms disabled and commerce enabled the gate
    // hid the table out from under a model it had just copied in.
    //
    // The CMS does not need it. Its categories are a different table,
    // `categorizables`, which is what `@stacksjs/cms` inserts into and selects
    // from and what `categorizable_models.category_id` points at; that table is
    // unclaimed and always migrates. `Post` does declare a `belongsToMany`
    // naming the `Category` model, which resolves to this table - but that
    // relation already reads a different id space than the CMS module writes,
    // which is stacksjs/stacks#2584 rather than a gating question.
    //
    // The pivot `categorizable_models` stays out of the manifest per the rule
    // above: it is shared, it carries no foreign keys, `@stacksjs/database`
    // creates it at runtime anyway, and an unused empty pivot is harmless where
    // a missing one is not.
    'categories',
    'products', 'product_variants', 'product_units', 'manufacturers',
    'orders', 'order_items', 'order_idempotency', 'carts', 'cart_items',
    'payments', 'payment_methods', 'payment_products', 'payment_transactions',
    // Not `subscribers` or `subscriber_emails`. They are newsletter
    // subscribers, not commerce: nothing in commerce uses them, while the
    // newsletter signup, marketing's campaign sends and list memberships, and
    // the dashboard do, and the ORM loads `Subscriber` with the account models
    // every app gets. Gated here, they disappeared with commerce off - the
    // default - and marketing's migrations died on the missing parent on
    // PostgreSQL and MySQL (stacksjs/stacks#2995). They run ungated now.
    //
    // Not `subscriptions` either. It is SaaS billing, not commerce: plans in
    // config/saas.ts, checkout, the billing portal and `entitlements()` read
    // and write it in any app that bills, commerce or not. Gated here, every
    // app with commerce off (the default) answered its first entitlement check
    // with 'no such table: subscriptions'.
    //
    // Nor `payment_webhook_events`, for the same reason: it is where every
    // verified Stripe delivery is remembered, so a retried
    // `customer.subscription.updated` or `invoice.payment_failed` is applied
    // once. Gated here, an app that sells plans with commerce off deduplicated
    // webhooks only in memory, and a restart or a second process applied a
    // retry again.
    'customers',
    'gift_cards', 'coupons', 'transactions', 'reviews',
    // Automatic and code discounts, and post-purchase offers with their
    // responses (which key to `post_purchase_offers` and `orders`).
    'discounts', 'post_purchase_offers', 'post_purchase_offer_responses',
    // `delivery_stops` keys to `delivery_routes` and `courier_pings` to
    // `couriers`, so both have to be hidden alongside them. Unclaimed, their
    // migrations ran with commerce disabled — the default — against a database
    // where those parents were deliberately left out, and the run died on the
    // foreign key.
    'couriers', 'courier_pings', 'delivery_routes', 'delivery_stops', 'digital_deliveries',
    'shipping_methods', 'shipping_rates', 'shipping_zones',
    // `license_activations` and `license_seats` key to `license_keys`, so the
    // three gate together.
    'license_keys', 'license_activations', 'license_seats', 'loyalty_points', 'loyalty_rewards',
    'print_devices', 'receipts', 'tax_rates',
    'waitlist_products', 'waitlist_restaurants',
    // Benefit auctions. `bids` and `pledges` key to `auctions`, so all four
    // gate together or a disabled bundle's migrations run against missing
    // parents.
    'auctions', 'auction_items', 'bids', 'pledges',
  ],
  dashboard: [
    // Kanban
    'boards', 'board_columns', 'cards', 'card_labels', 'card_assignees',
    'card_comments', 'labels',
    // Screenshots on a feedback card. Keys to `cards`, so it gates with the
    // board it hangs off for the same reason `feedback_tokens` does.
    'card_attachments',
    // Revocable feedback links. Each keys to `boards`, so it gates with the
    // board it names, or a disabled dashboard migrates it against no parent.
    'feedback_tokens',
    // CI tracking surface
    'ci_run_states', 'ci_runner_samples', 'ci_runner_alert_states',
    // Dashboard observability tables
    'requests', 'logs',
  ],
  // Two of these reference `subscribers`, which is ungated so they always
  // have it (stacksjs/stacks#2995).
  //
  // `email_lists` and `email_list_subscribers` are ungated too. The public
  // signup (`POST /api/email/subscribe`, SubscriberEmailAction) ships in every
  // app and puts each address on a list, so an app with marketing off still
  // needs both. Gated here, `./buddy migrate` left them out and the signup was
  // withheld for want of its tables, in exactly the apps that only wanted a
  // waitlist.
  marketing: [
    'campaigns', 'campaign_sends',
    'social_posts', 'mail_preferences',
    // `campaign_variants` carries a foreign key to `campaigns`. Unclaimed, its
    // migration ran with marketing disabled against a database where the parent
    // had just been gated out - the third time this exact shape has bitten, after
    // the commerce delivery and auction tables above.
    'campaign_variants',
  ],
  monitoring: ['errors'],
  realtime: ['websockets'],
  queue: [
    'queue_workers', 'jobs', 'failed_jobs',
    'job_batches', 'dead_letter_jobs', 'job_quarantine', 'queue_circuit_state', 'job_idempotency',
  ],
}

function migrationBasename(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

/**
 * Parse a migration filename like `0000000045-create-posts-table.sql` or
 * `0000000085-alter-posts-author_id.sql` to extract the table name it
 * acts on. Returns `null` for filenames that don't match the
 * recognised `create-<table>-table` / `alter-<table>-` shapes — those
 * pass through the gate unchanged.
 *
 * Index migrations (`create-<table>_<col>_unique-index-in-<table>.sql`)
 * use the trailing `-in-<table>.sql` segment as the source of truth
 * since the leading segment includes the index name. The other
 * forms read the table from the segment immediately after the verb.
 */
export function migrationTable(filename: string): string | null {
  const name = migrationBasename(filename)
  const inMatch = name.match(/[-_]index-in-([a-z0-9_]+)\.sql$/i)
  if (inMatch) return inMatch[1]?.toLowerCase() ?? null
  const createMatch = name.match(/-create-([a-z0-9_]+)-table\.sql$/i)
  if (createMatch) return createMatch[1]?.toLowerCase() ?? null
  const alignMatch = name.match(/-align-([a-z0-9_]+)-table\.sql$/i)
  if (alignMatch) return alignMatch[1]?.toLowerCase() ?? null
  const alterMatch = name.match(/-alter-([a-z0-9_]+)-.+\.sql$/i)
  if (alterMatch) return alterMatch[1]?.toLowerCase() ?? null
  const backfillMatch = name.match(/-backfill-([a-z0-9_]+)-.+\.sql$/i)
  if (backfillMatch) return backfillMatch[1]?.toLowerCase() ?? null
  // `<ts>-rebuild-<table>.sql` is what the generator names a SQLite table
  // rebuild. Unnamed here, it fell through to the SQL-body inference, which is
  // the weaker of the two answers.
  const rebuildMatch = name.match(/-rebuild-([a-z0-9_]+)\.sql$/i)
  if (rebuildMatch) return rebuildMatch[1]?.toLowerCase() ?? null
  return null
}

/**
 * Multi-table migrations whose filename names a feature rather than a single
 * table, when every table they create or index belongs to that one feature.
 */
const MULTI_TABLE_FEATURE_MIGRATIONS: ReadonlyArray<[RegExp, FeatureName]> = [
  [/-create-queue-support-tables\.sql$/i, 'queue'],
]

const TABLE_TO_FEATURE = new Map<string, FeatureName>(
  FEATURE_NAMES.flatMap(feature => FEATURE_TABLES[feature].map(table => [table, feature] as const)),
)

// A comment acts as whitespace. Consume quoted values in the same pass so
// SQL examples or comment markers inside them never change ownership.
const SQL_NON_CODE = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g

/**
 * Every DDL/DML target table named by `sql`, with comments and `_qb_tmp_`
 * rebuild prefixes stripped.
 *
 * A name may carry a schema qualifier. `main.` and `public.` are local.
 * `temp.` names connection-local scaffolding, never a table of the schema: a
 * SQLite rebuild ends with a foreign-key guard written as
 * `INSERT INTO temp."_qb_tmp_<table>_guard"`. Read without the qualifier, that
 * statement named a table called `temp`, which no feature owns, so a rebuild
 * of a disabled feature's table counted as touching core and ran against a
 * table that was never created.
 */
export function migrationSqlTables(sql: string): string[] {
  const stripped = sql.replace(SQL_NON_CODE, ' ')
  const tables = new Set<string>()
  // ON UPDATE (foreign keys) and DO UPDATE (upsert) are clauses on the
  // previous target, not separate writes to a table named CASCADE or SET.
  const pattern = /\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE(?:\s+IF\s+EXISTS)?|(?<!\b(?:ON|DO)\s+)UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM|(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+["`\w]+\s+ON|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+(?:["`]?(\w+)["`]?\s*\.\s*)?["`]?([a-zA-Z0-9_]+)["`]?/gi
  for (const match of stripped.matchAll(pattern)) {
    const schema = match[1]?.toLowerCase()
    if (schema === 'temp') continue
    const raw = match[2]!.toLowerCase()
    if (schema && schema !== 'main' && schema !== 'public') {
      tables.add(`${schema}.${raw}`)
      continue
    }
    if (raw === 'sqlite_sequence' || raw === 'add') continue
    tables.add(raw.replace(/^_qb_tmp_/, ''))
  }
  return [...tables]
}

/**
 * Infer a single owning feature from a migration's SQL body when the filename
 * alone is generic (such as `*-auto-misc.sql` or `*-add-trait-model-owner-ids.sql`).
 *
 * Strips comments and `_qb_tmp_` SQLite rebuild prefixes, then inspects every
 * DDL/DML target table. Returns a feature ONLY when at least one table is
 * touched and every touched table belongs to that exact same feature; any
 * core table or multi-feature mix returns `null` so shared files stay ungated.
 */
export function migrationFeatureFromSql(sql: string): FeatureName | null {
  const stripped = sql.replace(SQL_NON_CODE, ' ')
  // A custom migration with a non-standard filename that directly creates a
  // real table (not a `_qb_tmp_*` SQLite rebuild table or `temp.` table) is
  // app-owned, so it must stay ungated even if a disabled feature uses that
  // table name (#3679).
  for (const match of stripped.matchAll(/CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:["`]?(temp|main|public)["`]?\s*\.\s*)?["`]?([a-zA-Z0-9_]+)["`]?/gi)) {
    if (match[1]?.toLowerCase() === 'temp') continue
    if (!match[2]!.toLowerCase().startsWith('_qb_tmp_'))
      return null
  }
  const tables = migrationSqlTables(sql)
  if (tables.length === 0) return null

  let owner: FeatureName | null = null
  for (const table of tables) {
    const feature = TABLE_TO_FEATURE.get(table)
    if (!feature) return null
    if (owner !== null && owner !== feature) return null
    owner = feature
  }
  return owner
}

/**
 * Returns the feature that owns the given migration filename (and optional SQL
 * body for generic filenames like `*-auto-misc.sql`), or `null` if the
 * migration isn't claimed by a single feature (in which case it always runs).
 */
export function migrationFeature(filename: string, sql?: string): FeatureName | null {
  for (const [pattern, feature] of MULTI_TABLE_FEATURE_MIGRATIONS) {
    if (pattern.test(filename)) return feature
  }
  const table = migrationTable(filename)
  if (table) {
    const owner = TABLE_TO_FEATURE.get(table.toLowerCase())
    if (owner) return owner
  }
  if (sql !== undefined)
    return migrationFeatureFromSql(sql)
  return null
}

/** Whether a project file is still the unmodified copy of its template. */
function isPublishedTemplate(file: string, template: string): boolean {
  if (!existsSync(template)) return false
  try {
    return readFileSync(file).equals(readFileSync(template))
  }
  catch {
    return false
  }
}

/** Application model files, excluding byte-identical optional feature scaffolding. */
export function appModelFiles(root: string = projectPath(), templateRoot: string = frameworkPath('defaults')): string[] {
  const modelsDir = join(root, 'app/Models')
  if (!existsSync(modelsDir)) return []
  const featureModelPaths = FEATURE_NAMES.flatMap(feature => FEATURE_FILES[feature])
    .filter(path => path.startsWith('app/Models/'))
  const files: string[] = []
  const collect = (directory: string, relative: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || /^index\.[cm]?[jt]s$/.test(entry.name)) continue
      const file = join(directory, entry.name)
      const rel = `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        collect(file, rel)
        continue
      }
      if (!entry.isFile() || /\.d\.[cm]?ts$/.test(entry.name) || !/\.[cm]?[jt]s$/.test(entry.name)) continue
      const scaffold = featureModelPaths.some(path => path.endsWith('/') ? rel.startsWith(path) : rel === path)
      if (scaffold && isPublishedTemplate(file, join(templateRoot, rel))) continue
      files.push(file)
    }
  }
  collect(modelsDir, 'app/Models')
  return files.sort()
}

/** Static declaration lookup. Migrations load the exported definitions instead. */
export function appModelClaimsTable(table: string, root: string = projectPath(), templateRoot: string = frameworkPath('defaults')): boolean {
  if (!table) return false
  // Read property tokens without evaluating app code. Quoted examples and
  // comments can contain entire declarations, so consume each as one token.
  const token = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|\S/g
  return appModelFiles(root, templateRoot).some((file) => {
    let previous = ''
    let key = ''
    for (const [part] of readFileSync(file, 'utf8').matchAll(token)) {
      if (part.startsWith('//') || part.startsWith('/*')) continue
      if (previous === ':' && (key === 'table' || key === '"table"' || key === "'table'")) {
        if (/^['"`]/.test(part) && part.slice(1, -1) === table && !(part.startsWith('`') && part.includes('${')))
          return true
      }
      key = previous
      previous = part
    }
    return false
  })
}

/**
 * CMS tables owned by each optional CMS subsystem (stacksjs/stacks#3710).
 *
 * `authors` is referenced by both `pages`/`page_revisions` and `posts`, so it
 * stays active whenever either `pages` or `posts` is enabled and is only gated
 * out when both are disabled.
 */
export const CMS_SUBSYSTEM_TABLES: Record<CmsSubsystem, readonly string[]> = {
  pages: ['pages', 'page_revisions', 'redirects', 'menus', 'menu_items'],
  posts: ['posts', 'post_revisions'],
  taxonomy: ['tags'],
  comments: ['comments', 'commentables'],
  feeds: [],
}

/** Framework CMS models grouped by subsystem (`Author` follows `pages || posts`). */
export const CMS_SUBSYSTEM_MODELS: Record<CmsSubsystem, readonly string[]> = {
  pages: ['Page', 'PageRevision', 'Redirect', 'Menu', 'MenuItem'],
  posts: ['Post'],
  taxonomy: ['Tag', 'Categorizable'],
  comments: ['Comment'],
  feeds: [],
}

/**
 * Active CMS tables for a subsystem map.
 *
 * - `authors` stays active whenever `pages || posts` is enabled because
 *   `pages.author_id` and `page_revisions.author_id` reference `authors(id)`.
 * - `taggable_models` requires both `taxonomy && posts` because its migration
 *   declares foreign keys to both `tags(id)` and `posts(id)`.
 */
export function cmsTablesForSubsystems(enabled: Readonly<Record<CmsSubsystem, boolean>>): string[] {
  const tables = new Set<string>()
  for (const subsystem of CMS_SUBSYSTEMS) {
    if (!enabled[subsystem])
      continue
    for (const table of CMS_SUBSYSTEM_TABLES[subsystem])
      tables.add(table)
  }
  if (enabled.pages || enabled.posts)
    tables.add('authors')
  if (enabled.taxonomy && enabled.posts)
    tables.add('taggable_models')
  return [...tables]
}

/** CMS tables disabled by a subsystem map (complement of {@link cmsTablesForSubsystems} over `FEATURE_TABLES.cms`). */
export function cmsDisabledTables(enabled: Readonly<Record<CmsSubsystem, boolean>>): string[] {
  const active = new Set(cmsTablesForSubsystems(enabled))
  return [...new Set([...FEATURE_TABLES.cms, 'post_revisions'])].filter(table => !active.has(table))
}

/** Whether a framework CMS model should load for the given subsystem map. */
export function cmsModelAllowed(modelName: string, enabled: Readonly<Record<CmsSubsystem, boolean>>): boolean {
  if (modelName === 'Author')
    return Boolean(enabled.pages || enabled.posts)
  for (const subsystem of CMS_SUBSYSTEMS) {
    if (CMS_SUBSYSTEM_MODELS[subsystem].includes(modelName))
      return Boolean(enabled[subsystem])
  }
  return true
}

const VALID_TABLE_PREFIX = /^(?:[a-z][a-z0-9_]*)?$/i

/** Validate a CMS `tablePrefix` (empty string or SQL identifier prefix like `cms_`). */
export function normalizeCmsTablePrefix(prefix: unknown): string {
  if (prefix === undefined || prefix === null || prefix === '')
    return ''
  if (typeof prefix !== 'string')
    throw new TypeError(`[cms] config.cms.tablePrefix must be a string, received ${typeof prefix}.`)
  const trimmed = prefix.trim()
  if (!VALID_TABLE_PREFIX.test(trimmed))
    throw new RangeError(`[cms] Invalid config.cms.tablePrefix "${prefix}". Use ASCII letters, digits, and underscores starting with a letter (for example "cms_").`)
  return trimmed
}

const CMS_PREFIXABLE_SET = new Set<string>(CMS_PREFIXABLE_TABLES)

/**
 * Rewrite a CMS migration filename and SQL body to target prefixed CMS tables
 * (e.g. `cms_posts`, `cms_pages`) and prefixed schema-global index names while
 * leaving core tables (`sites`, `users`), columns, comments, and string
 * literals intact (stacksjs/stacks#3710).
 */
export function rewriteCmsMigrationForPrefix(
  filename: string,
  sql: string,
  prefix: string,
): { filename: string, sql: string } {
  const normalized = normalizeCmsTablePrefix(prefix)
  if (!normalized)
    return { filename, sql }

  const prefixedTable = (name: string): string => {
    const lower = name.toLowerCase()
    return CMS_PREFIXABLE_SET.has(lower) ? `${normalized}${lower}` : name
  }

  let nextFilename = migrationBasename(filename)
  const directory = filename.slice(0, filename.length - nextFilename.length)
  nextFilename = nextFilename.replace(
    /(-(?:create|align)-)([a-z0-9_]+)(-table\.sql)$/i,
    (_m, head: string, tbl: string, tail: string) => `${head}${prefixedTable(tbl)}${tail}`,
  )
  nextFilename = nextFilename.replace(
    /(-(?:alter|backfill)-)([a-z0-9_]+)(-.+\.sql)$/i,
    (_m, head: string, tbl: string, tail: string) => `${head}${prefixedTable(tbl)}${tail}`,
  )
  nextFilename = nextFilename.replace(
    /(-rebuild-)([a-z0-9_]+)(\.sql)$/i,
    (_m, head: string, tbl: string, tail: string) => `${head}${prefixedTable(tbl)}${tail}`,
  )
  // The trailing table determines ownership. An underscore in the table
  // name is indistinguishable from a column separator in the index name.
  nextFilename = nextFilename.replace(
    /(?:(-create-)([a-z0-9_]+))?([-_]index-in-)([a-z0-9_]+)(\.sql)$/i,
    (_m, head: string, index: string, marker: string, table: string, tail: string) => {
      const target = prefixedTable(table)
      const prefixIndex = target !== table && index?.toLowerCase().startsWith(`${table.toLowerCase()}_`)
      const leading = index ? `${head}${prefixIndex ? normalized : ''}${index}` : ''
      return `${leading}${marker}${target}${tail}`
    },
  )

  const rewriteCodeSegment = (segment: string): string => {
    let out = segment
    // Prefix schema-global index names in CREATE [UNIQUE] INDEX statements.
    out = out.replace(
      /\b(CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+)(["`]?)([a-zA-Z_][a-zA-Z0-9_]*)\2(\s+ON\s+)/gi,
      (_m, lead: string, quote: string, idx: string, onKw: string) => {
        const nextIdx = idx.toLowerCase().startsWith(normalized.toLowerCase()) ? idx : `${normalized}${idx}`
        return `${lead}${quote}${nextIdx}${quote}${onKw}`
      },
    )
    // Prefix CMS table names (and `_qb_tmp_<table>` SQLite rebuild names) in SQL clauses.
    out = out.replace(
      /\b(CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE(?:\s+IF\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|REFERENCES|RENAME\s+TO|FROM|JOIN|UPDATE(?:\s+OR\s+\w+)?|(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO|DELETE\s+FROM|ON)(\s+(?:["`]?(?:main|public)["`]?\s*\.\s*)?)(["`]?)((?:_qb_tmp_)?)([a-zA-Z_][a-zA-Z0-9_]*)\3(?=\s|\(|;|$|,)/gi,
      (_m, kw: string, mid: string, quote: string, tmp: string, tbl: string) => {
        const lower = tbl.toLowerCase()
        if (!CMS_PREFIXABLE_SET.has(lower))
          return `${kw}${mid}${quote}${tmp}${tbl}${quote}`
        return `${kw}${mid}${quote}${tmp}${normalized}${lower}${quote}`
      },
    )
    return out
  }

  // Split SQL into comments / single-quoted literals (kept verbatim) vs SQL code.
  let result = ''
  let lastIndex = 0
  for (const match of sql.matchAll(SQL_NON_CODE)) {
    const start = match.index ?? 0
    if (start > lastIndex)
      result += rewriteCodeSegment(sql.slice(lastIndex, start))
    result += match[0]
    lastIndex = start + match[0].length
  }
  if (lastIndex < sql.length)
    result += rewriteCodeSegment(sql.slice(lastIndex))

  return { filename: directory + nextFilename, sql: result }
}
