/**
 * **Dashboard Options**
 *
 * Controls which sections render in the `buddy dev --dashboard` sidebar.
 * Every section defaults to enabled — set a flag to `false` in
 * `config/dashboard.ts` to hide it (for example, projects that don't
 * use commerce features set `commerce.enabled: false`).
 *
 * The `data` section is always visible (it's where every project's
 * userland models live). It exposes per-row toggles for the basic
 * built-in rows so a project can drop, say, the newsletter Subscribers
 * row when there's no newsletter without losing the model viewer.
 */
/**
 * The framework's own dashboard route groups, by the prefix each one registers.
 *
 * Mirrors `DASHBOARD_ROUTE_GROUPS` in `@stacksjs/router`, which is the runtime
 * source of truth; `core/router/tests/dashboard-access.test.ts` pins this
 * union, that list and the prefixes `defaults/routes/dashboard.ts` actually
 * registers against each other, because three copies of one list is a mirror
 * and mirrors drift.
 */
export type DashboardRouteGroup =
  | '/ai'
  | '/api/analytics'
  | '/api/commerce'
  | '/api/data'
  | '/api/marketing'
  | '/api/monitoring'
  | '/api/notifications'
  | '/api/queries'
  | '/api/settings'
  | '/cms'
  | '/dashboard'
  | '/dashboard/cms'
  | '/dashboard/commerce'
  | '/deployments'
  | '/infrastructure'
  | '/jobs'
  | '/library'
  | '/models'
  | '/payments'
  | '/queue'
  | '/queues'
  | '/realtime'
  | '/releases'
  | '/voide'

export interface DashboardNavItemOption {
  label: string
  /** Translation key for the row label. The literal label is the fallback. */
  labelKey?: string
  href?: string
  icon?: string
  /** Role gate, matching the per-model `dashboard.roles` metadata. */
  roles?: readonly string[]
  /** Optional nested dropdown items shown beneath this row. */
  children?: DashboardNavItemOption[]
  /** Whether a dropdown group starts expanded. Defaults to false. */
  expanded?: boolean
}

/** One page of a panel made of listed pages (`dashboard.pages`). */
export interface DashboardPageOption {
  /** The page's path: `/models/inquiry`, `/content/blog`. */
  href: string
  /** What the sidebar and the home page call it. Defaults to the model's or the built-in row's name. */
  label?: string
  /** Translation key for the label. The literal label is the fallback. */
  labelKey?: string
  /** A full iconify class (`i-hugeicons-mail-01`) or a short sidebar icon name. */
  icon?: string
  /** Who sees the row, matching the per-model `dashboard.roles` metadata. */
  roles?: string[]
}

/** The colors of one appearance of a panel theme: six-digit hex, every one required. */
export type DashboardThemePalette = Record<
  'window' | 'canvas' | 'surface' | 'surfaceMuted' | 'text' | 'muted' | 'border'
  | 'accent' | 'accentFill' | 'accentText' | 'heroStart' | 'heroEnd' | 'heroText',
  string
>

/** A panel theme, in the shape Settings exports one (docs/dashboard/themes.md). */
export interface DashboardThemeOptions {
  version: 1
  /** Lowercase words joined by hyphens: `acme`. */
  id: string
  name: string
  description?: string
  layout: 'flush' | 'inset'
  navigation: 'plain' | 'tiles' | 'badges' | 'sections'
  overview?: 'panel' | 'immersive'
  /** Corner radius in pixels, 0 to 24. */
  radius: number
  light: DashboardThemePalette
  dark: DashboardThemePalette
}

/** The app's own look on its admin panel (`dashboard.brand`). */
export interface DashboardBrandOptions {
  /** Used in page titles and wherever there is no logo. Defaults to the app's name. */
  name?: string
  /** An image in `public/`, for light surfaces: `/images/logo.svg`. */
  logo?: string
  /** The same for dark surfaces. Defaults to `logo`. */
  logoDark?: string
  /**
   * The panel's colors until a person picks others in Settings. Design one
   * there, export it, and paste the JSON here.
   */
  theme?: DashboardThemeOptions
}

/** Where `buddy deploy` publishes the admin panel (`dashboard.deploy`). */
export interface DashboardDeployOptions {
  /** The panel's own hostname: `admin.example.com`. */
  domain: string
  /** The port the panel listens on. Must be free on the server. */
  port: number
  /** The port of the API process that serves the panel, on loopback only. */
  apiPort: number
  /** Memory limits of the panel's process. Default `384M` and `640M`. */
  memoryHigh?: string
  memoryMax?: string
  /** Memory limits of its API process. Default `192M` and `384M`. */
  api?: { memoryHigh?: string, memoryMax?: string }
  /** Extra environment for both processes. */
  env?: Record<string, string>
}

export interface DashboardOptions {
  /**
   * Top-level feature gate. When `false` or missing, the entire admin SPA +
   * dashboard routes stay un-registered at boot.
   */
  enabled?: boolean
  /** Make the deployed dashboard’s sign-up page public. Off by default. */
  selfRegistration?: boolean
  /** Optional deploy-target gate, e.g. `['production']`. */
  env?: string[]
  /** Enable request-local translations while keeping dashboard paths unchanged. */
  i18n?: {
    /** Languages with translation files in the application's locales directory. */
    locales: string[]
    /** Language used without a matching preference. Defaults to the app locale or the first listed language. */
    defaultLocale?: string
  }
  /**
   * Which roles may reach each of the framework's own dashboard route groups.
   *
   * ```ts
   * access: {
   *   '/api/commerce': ['admin', 'superadmin'],
   *   '/cms': ['admin', 'editor'],
   * }
   * ```
   *
   * The 24 groups in `defaults/routes/dashboard.ts` ship `middleware: 'auth'`
   * and nothing more, so every signed-in user could reach `/api/commerce`,
   * `/cms` and the rest whatever the sidebar showed them - and an app had no
   * way to tighten that, because the routes file is framework-owned, there is
   * no global middleware stack, and nothing attached middleware to a path.
   * This is that way (stacksjs/stacks#2883).
   *
   * Each entry appends `role:<the list>` after the group's `auth`, so any one
   * of the named roles admits. Omitting a group leaves it exactly as it was.
   *
   * Keyed by prefix rather than by section because a section has no one path:
   * the sidebar's commerce section points at `/commerce/*` pages while its API
   * lives at `/api/commerce/*` and `/dashboard/commerce/*`. Gating the API does
   * not gate the page routes; name both prefixes when you mean both.
   */
  access?: Partial<Record<DashboardRouteGroup, string[]>>
  /**
   * Sections this application adds to the sidebar, above the framework's own.
   *
   * A project that adds dashboard pages under `resources/views/dashboard/`
   * gets working pages the sidebar cannot reach - they resolve only if you
   * type the URL. Declaring them here keeps navigation in the project's own
   * config rather than in the framework registry, which an app cannot edit
   * without vendoring it.
   *
   * `icon` takes a full iconify class (`i-hugeicons-calendar-03`), passed
   * through as written, or one of the framework's short sidebar icon names.
   */
  nav?: Array<{
    title: string
    /** Translation key for the section title. The literal title is the fallback. */
    titleKey?: string
    items: DashboardNavItemOption[]
  }>
  /**
   * The pages this panel is made of, in sidebar order.
   *
   * ```ts
   * pages: ['/models/inquiry', '/content/blog', { href: '/data/subscribers', label: 'Mailing list' }]
   * ```
   *
   * With a list, the panel is those pages, a home page about them and the
   * viewer's own account. No other built-in page is shown or served, and the
   * model API answers for the listed models only. `sections` is not read: a
   * listed page is wanted whatever its section says. Without a list, the panel
   * is every built-in page its features and `sections` allow.
   */
  pages?: Array<string | DashboardPageOption>
  /** The app's name and logo on the panel. The framework's own look when unset. */
  brand?: DashboardBrandOptions
  /**
   * Publish the panel with the app. `buddy deploy` then runs it and its API
   * beside the public site, on the site's database and environment, at an
   * address of its own. Nothing about it goes in `config/cloud.ts`.
   */
  deploy?: DashboardDeployOptions
  /**
   * Built-in dashboard sections and their pages. Set `enabled: false` to hide
   * the section and stop serving its bundled views. Content, Commerce, and
   * Marketing also require their corresponding installed features.
   *
   * App-owned dashboard views and the dashboard's Settings remain available.
   */
  sections?: {
    library?: { enabled?: boolean }
    content?: { enabled?: boolean }
    commerce?: { enabled?: boolean }
    marketing?: { enabled?: boolean }
    analytics?: { enabled?: boolean }
    management?: { enabled?: boolean }
    utilities?: { enabled?: boolean }
    /**
     * Toggle individual built-in data pages. The All Models flag controls the
     * index. Model lists and record pages remain reachable from model rows.
     */
    data?: {
      dashboard?: { enabled?: boolean }
      activity?: { enabled?: boolean }
      users?: { enabled?: boolean }
      teams?: { enabled?: boolean }
      subscribers?: { enabled?: boolean }
      allModels?: { enabled?: boolean }
    }
  }
  /**
   * CI tracking surface — GitHub Actions health across the configured orgs.
   * Ports the standalone `repo-dashboard` app into the dashboard
   * (stacksjs/stacks#1844). Defaults to off because most projects don't
   * own multiple GitHub orgs; opt in by listing orgs and surfacing a
   * `GITHUB_TOKEN` in the environment.
   */
  ci?: {
    enabled?: boolean
    /** Orgs whose repos appear as per-tab CI cards. */
    orgs?: string[]
    /** Self-hosted runner caps per org. Defaults to {@link runnerCapDefault}. */
    runnerCaps?: Record<string, number>
    /** Fallback cap for orgs missing from `runnerCaps`. Defaults to 20. */
    runnerCapDefault?: number
    /** Repo names to exclude from the CI feed. */
    ignoreRepos?: string[]
    /**
     * Failing-CI notification fan-out (stacksjs/stacks#1849).
     *
     * When enabled, the dashboard fires a notification through the
     * configured channels every time a repo's CI transitions from
     * success → failure (or first-time-seen → failure). Sticky-red
     * repos don't keep firing; same-run-id polls don't re-fire; a
     * 5-minute cooldown silences flap-storms.
     */
    notifications?: {
      enabled?: boolean
      /**
       * Channels to fan out through. Maps to the same values
       * `notify()` from @stacksjs/notifications accepts. Defaults to
       * `['chat']` — Slack via webhook — because that channel
       * doesn't need a recipient list (it's already scoped to a
       * Slack channel via env).
       */
      channels?: Array<'email' | 'sms' | 'chat' | 'database'>
      /**
       * Per-channel recipients for the channels that need one
       * (email/sms/database). Skipped for `chat`. Each entry must
       * carry the field the named channel requires (`email`,
       * `phone`, `userId`).
       */
      recipients?: Array<{ email?: string, phone?: string, userId?: number }>
      /**
       * Minimum delay (minutes) between consecutive notifications for
       * the same repo. Defaults to 5. Set to 0 to disable.
       */
      cooldownMinutes?: number
    }
    /**
     * Runner-pressure alerts (stacksjs/stacks#1850).
     *
     * When an org's queued-job count stays at or above
     * `queuedThreshold` for `windowMinutes`, the dashboard fires a
     * notification through the configured channels. Hysteresis: an
     * already-alerting org doesn't re-fire until the queue drops
     * below threshold for a full window first.
     */
    alerts?: {
      enabled?: boolean
      /** Queue depth at or above counts as pressure. Defaults to 8. */
      queuedThreshold?: number
      /** Duration the threshold must hold in either direction before
       *  the alert fires / clears. Defaults to 10 minutes. */
      windowMinutes?: number
      /** Same channel options as {@link notifications.channels}. */
      channels?: Array<'email' | 'sms' | 'chat' | 'database'>
      /** Same recipient shape as {@link notifications.recipients}. */
      recipients?: Array<{ email?: string, phone?: string, userId?: number }>
      /**
       * How long the runner-sample time-series is kept on disk.
       * Older samples are pruned during each refresh to bound
       * storage. Defaults to 24h.
       */
      retentionHours?: number
    }
  }

  /**
   * Feedback filed through a revocable link, by somebody with no account
   * (stacksjs/stacks#2872). `buddy feedback:invite` mints the links and
   * `buddy feedback:tokens` lists them; this is only about being told when
   * one is used.
   */
  feedback?: {
    /**
     * Where a submitted screenshot is written.
     *
     * Defaults to `local`, which is PRIVATE storage under `storage/app`. The
     * upload is unauthenticated, so a `public` disk would put a stranger's
     * file in a world-readable directory at a path the dashboard also prints.
     * Point this at an S3 disk on a host whose local disk does not persist.
     */
    attachments?: {
      disk?: string
    }

    /**
     * Tell somebody when a card arrives.
     *
     * Off by default, like every other notification surface here. A card
     * lands on a board nobody is necessarily looking at, so without this the
     * feedback is found by accident.
     *
     * No cooldown, deliberately: {@link ci.notifications} needs one because a
     * flapping repo re-reports the same fact, while every feedback card is a
     * different person saying a different thing. The route's rate limit is
     * what bounds the volume.
     */
    notifications?: {
      enabled?: boolean
      /**
       * Channels to fan out through, as `notify()` accepts them. Defaults to
       * `['chat']`, which needs no recipient list because it is already
       * scoped to one Slack channel by env.
       */
      channels?: Array<'email' | 'sms' | 'chat' | 'database'>
      /**
       * Recipients for the channels that need one (email/sms/database).
       * Skipped for `chat`. A recipient is offered only the channels whose
       * contact field it carries, so a phone-only entry listed under `email`
       * is left out rather than failing the send.
       */
      recipients?: Array<{ email?: string, phone?: string, userId?: number }>
    }
  }

  /**
   * **Dashboard Data Providers**
   *
   * Where each dashboard section reads its data from. The dashboard's Logs,
   * Errors and Analytics sections each resolve one provider, so a project can
   * point Logs at a hosted product while Analytics stays local. Every domain
   * defaults to `'local'`, which is the framework's own behaviour: the `logs`
   * table, the error store, and the recorded `Request` rows in this app's
   * database.
   *
   * Selection is per domain on purpose. There is no global switch, because
   * these are four independent products and an application usually adopts them
   * one at a time.
   *
   * A provider only ever reads. Nothing in this section writes to a remote
   * product, and the section's own write paths (resolving or ignoring an
   * error, for instance) always stay local.
   *
   * @example
   * providers: {
   *   logs: { driver: 'hq' }, // reads LogHQ with the keys `buddy hq:connect` wrote
   *   errors: { driver: 'local' },
   * },
   *
   * @default all domains 'local'
   */
  providers?: DashboardProviderOptions
}

/**
 * The backends a dashboard section can read from.
 *
 * `local` reads this application's own database and is the default.
 * `hq` reads the matching hosted product (loghq, bughq, analyticshq).
 */
export type DashboardProviderName = 'local' | 'hq'

/**
 * Per-section overrides for a hosted HQ product.
 *
 * All optional. A section set to `hq` reads with the URL, read key and
 * project in `config/services.ts`, which `buddy hq:connect` fills in. Set a field
 * here only to point one section somewhere else.
 *
 * `token` must be a READ key. A product's ingest key (the value an app uses to
 * SEND logs) grants no read access at all, so pasting one here produces an
 * empty section rather than data.
 */
export interface DashboardHqDriverOptions {
  /** Product API origin, e.g. `https://loghq.org`. */
  baseUrl?: string
  /** Read key. Not an ingest key. See the note on this interface. */
  token?: string
  /** Project identifier within the product. */
  project?: string
  /** Request timeout in milliseconds. Defaults to 5000. */
  timeoutMs?: number
}

/** One domain's provider choice, plus per-driver settings. */
export interface DashboardProviderSelection {
  /** Which backend this domain reads from. Defaults to `'local'`. */
  driver?: DashboardProviderName
  /** Settings for the non-local drivers. Ignored while `driver` is `'local'`. */
  drivers?: {
    hq?: DashboardHqDriverOptions
  }
}

/** Per-domain provider selection. Omit a domain to leave it local. */
export interface DashboardProviderOptions {
  /** The Logs section. Local reads the `logs` table. */
  logs?: DashboardProviderSelection
  /** The Errors section. Local reads this application's error store. */
  errors?: DashboardProviderSelection
  /** The web Analytics section. Local aggregates recorded `Request` rows. */
  analytics?: DashboardProviderSelection
}

export type DashboardConfig = Partial<DashboardOptions>

/**
 * Per-model dashboard configuration (stacksjs/stacks#1843).
 *
 * Attach to a model definition to influence how the model surfaces in the
 * dashboard sidebar without touching the framework's dashboard internals:
 *
 * ```ts
 * defineModel({
 *   name: 'AuditLog',
 *   table: 'audit_logs',
 *   dashboard: {
 *     section: 'management',
 *     icon: 'shield',
 *     roles: ['admin'],
 *     description: 'Append-only audit trail (admin-only)',
 *   },
 *   attributes: { … },
 * })
 * ```
 *
 * Resolution chain (most specific → fallback):
 *
 *   1. `dashboard.enabled === false` → model is hidden from the sidebar
 *      entirely. The dynamic ORM viewer (`/models/<id>`) still works for
 *      direct navigation, but the row is suppressed.
 *   2. `dashboard.section` → pins the model to that section, overriding
 *      the path-based auto-categorisation (commerce/, Content/, etc.).
 *   3. `dashboard.label` / `dashboard.icon` → display overrides; fall back
 *      to the model name and `iconMap` lookup.
 *   4. `dashboard.roles` → role-gates the sidebar row AND the API the
 *      `useApi` trait generates. The sidebar builder emits the row with role
 *      metadata and the client filters it out for users who lack a matching
 *      role, permissively by default (unauthenticated viewers see everything -
 *      see `useRole.ts`); the route generator appends `role:<the list>` to the
 *      resolved middleware, which `dashboard.enforce: false` opts out of
 *      (stacksjs/stacks#2883).
 */
/** A write the dashboard can make to a model's rows, in the `useApi` route vocabulary. */
export type DashboardModelWrite = 'store' | 'update' | 'destroy'

/**
 * How one field is shown and asked for in the dashboard, where the model's
 * definition cannot say: that a number is money, that a field is called
 * "Joined". Everything left out stays derived from the attribute.
 */
export interface DashboardModelField {
  /**
   * What the field is called, on every page that names it: the list's
   * heading, the record's label, the form's input and its messages. Left
   * out, the name in words ("Email Verified" for `emailVerifiedAt`).
   */
  label?: string

  /** A sentence under the field's input in the create and edit forms. */
  help?: string

  /**
   * How the stored value reads in a list, on the record's page and in a
   * panel:
   *
   * - `money`: an amount in minor units (cents), in `currency` or in the
   *   row's own `currencyField`: 1200 is "$12.00"
   * - `number`: with separators: 12500 is "12,500"
   * - `percent`: the number as stored, followed by %: 42.5 is "42.5%"
   * - `bytes`: a size: 1536 is "1.5 KB"
   * - `duration`: a length of time, stored in `unit`: 83000 is "1 min 23 s"
   * - `date`, `datetime`: a day, or a moment in the viewer's time zone
   * - `badge`: a status-like word, drawn as a pill
   * - `link`: a web address, opened in a new tab
   * - `image`: a web address or path, drawn as a thumbnail
   * - `code`: an identifier or token, in a code font
   * - `text`: as stored, for a field the dashboard would otherwise dress up
   *
   * Left out, the dashboard decides from the column: a `*_at` is a moment,
   * `status` is a badge.
   */
  format?: 'badge' | 'bytes' | 'code' | 'date' | 'datetime' | 'duration' | 'image' | 'link' | 'money' | 'number' | 'percent' | 'text'

  /**
   * What each stored value is called where it is shown, for a field that
   * holds one of a few: `{ 'estate-planning': 'Estate planning' }`. In a
   * list, on the record's page, in a panel and in the list's filters. A value
   * not named here reads as it would have. Drawn as a badge, or in plain words
   * with `format: 'text'`.
   */
  values?: Record<string, string>

  /** For `money`: the ISO code every amount is in (`'EUR'`). USD when neither this nor `currencyField` is given. */
  currency?: string

  /** For `money`: the field holding each row's own ISO code. Wins over `currency` for a row that has one. */
  currencyField?: string

  /** For `duration`: what the stored number counts, milliseconds (`'ms'`, the default) or seconds (`'s'`). */
  unit?: 'ms' | 's'

  /**
   * Which input a field of text gets, in place of the one derived for it:
   *
   * - `text`: one line
   * - `longtext`: a tall box
   * - `email`, `url`: an address
   * - `markdown`: an editor for Markdown, with a toolbar for the common
   *   marks and a preview. The stored value is the Markdown itself.
   * - `upload`: a file chooser. The chosen file is stored on the public
   *   disk under `uploads/<table>/<column>/` with a generated name, and its
   *   address becomes the field's value when the form is saved. `accept`
   *   limits what may be chosen.
   *
   * Only for fields that are text: what a value is stays the validation
   * rule's to say, so a number cannot be asked for as prose.
   */
  input?: 'email' | 'longtext' | 'markdown' | 'text' | 'upload' | 'url'

  /**
   * For `upload`: the kinds of file that may be chosen, as a file input's
   * `accept` spells them: a type (`image/png`), a family (`image/*`), an
   * extension (`.pdf`), or several separated by commas.
   *
   * The file chooser offers these, and the server holds to them by what the
   * file's bytes say it is, not what it was sent as. A field that only takes
   * images is shown as a picture without `format` being set; any other
   * upload is shown as a link.
   */
  accept?: string
}

/**
 * Where on a model's pages an app component can be placed
 * (`dashboard.regions`):
 *
 * - `listTop`: on the model's list, under its title and above its search.
 * - `listBottom`: on the model's list, under its table.
 * - `recordTop`: on a record's page, under its title and above its fields.
 * - `recordBottom`: on a record's page, under everything else.
 */
export type DashboardModelRegionName = 'listTop' | 'listBottom' | 'recordTop' | 'recordBottom'

/** The component drawn at each place, by its name: `OrderTimeline`. */
export type DashboardModelRegions = Partial<Record<DashboardModelRegionName, string>>

/** What a `when` compares a field to: a value, or any of a list of them. `null` is "nothing stored". */
export type DashboardModelActionMatch = string | number | boolean | null | ReadonlyArray<string | number | boolean | null>

/**
 * Something an operator can do to one record beyond creating, editing and
 * deleting it, as a button the dashboard draws: "Mark as shipped".
 *
 * The model names it; an action under `app/Actions` does it.
 */
export interface DashboardModelAction {
  /**
   * What the action is called in the URL that runs it, unique within the
   * model: `ship`, `markShipped`, `send-password-reset`.
   */
  name: string

  /**
   * The action to run, by its path under `app/`, as a route names one:
   * `'Actions/Orders/ShipOrderAction'`.
   *
   * It runs as its own route would. The record's id arrives as the `id`
   * route parameter (`request.getParam('id')`), so an action already served
   * at `/orders/{id}/ship` needs nothing changed, and its `validations`,
   * `authorize` and `before` all apply.
   *
   * What it takes, it is asked for: an action with `validations` gets a form
   * with a field for each, and the answers arrive as the request body, as
   * they would on its own route (see `fields`).
   *
   * What it answers with is what the operator is told. A refusal (any status
   * from 400 up, returned or thrown) is shown with its `message`. A success
   * may carry a `message`, shown as the confirmation, and a `redirect`, a
   * dashboard path to open afterwards (`/models/order/31`).
   */
  action: string

  /** What the button says. Left out, the name in words: `markShipped` is "Mark shipped". */
  label?: string

  /** An iconify class for the button, such as `i-hugeicons-truck-delivery`. */
  icon?: string

  /**
   * Ask before running, with this sentence: say what will happen. Left out,
   * the action runs when the button is pressed.
   */
  confirm?: string

  /** Draw the button in red: the action removes or revokes something. */
  destructive?: boolean

  /**
   * Where the action is offered: on the record's own page (`record`), in its
   * row of a list (`row`), and for the rows selected in a list (`bulk`).
   * `record` and `row` when left out.
   *
   * `bulk` runs the action once for each selected record it applies to,
   * each exactly as a single press would, after asking. It is not all or
   * nothing: the operator is told how many were done and, for the rest,
   * which and why.
   */
  on?: ReadonlyArray<'record' | 'row' | 'bulk'>

  /**
   * How the action's input is asked for, by the input's name.
   *
   * An action that takes input says so in its own `validations`, and the
   * dashboard asks for each in a form before running it: one input per rule,
   * in the control the rule calls for, required where the rule is. Nothing
   * is declared here for that. This only refines how a field is asked:
   *
   * ```ts
   * fields: { reason: { label: 'Reason for the refund', input: 'longtext', help: 'Shown to the customer.' } }
   * ```
   *
   * The same `label`, `help` and `input` a model's own `dashboard.fields`
   * takes, but for `upload`: a file is stored against a model's field, and
   * an action's input is not one. A name the action does not validate is
   * ignored and logged.
   */
  fields?: Readonly<Record<string, Pick<DashboardModelField, 'label' | 'help'> & { input?: Exclude<DashboardModelField['input'], 'upload'> }>>

  /**
   * The records the action is for: each field with the value, or list of
   * values, a record must hold, or `{ not: ... }` with the ones it must not.
   * `null` means nothing is stored.
   *
   * ```ts
   * when: { status: ['paid', 'packed'], shippedAt: null }
   * when: { disabledAt: { not: null } }
   * ```
   *
   * A record that does not match has no button, and the action is refused
   * for it if asked anyway. A field is an attribute or its column, and may
   * be one the dashboard keeps hidden.
   */
  when?: Readonly<Record<string, DashboardModelActionMatch | { readonly not: DashboardModelActionMatch }>>
}

export interface DashboardModelOptions {
  /**
   * Expose this model through generic dashboard catalogs, counts, global
   * search and model-browser reads/writes. Defaults to `true`.
   *
   * `false` excludes the model server-side before row queries. It does not
   * disable the ORM, named domain Actions, or the separate `useApi` routes,
   * and it does not add row ownership or authorization to exposed models.
   * Unlike `enabled`, this is a data exposure boundary, not a sidebar toggle.
   */
  access?: boolean

  /**
   * Hide this model from the dashboard sidebar entirely. Direct
   * navigation to `/models/<id>` still works — this only suppresses the
   * sidebar row.
   *
   * Defaults to `true` (model is shown).
   */
  enabled?: boolean

  /**
   * Override the display name in the sidebar. Defaults to the model name.
   */
  label?: string
  /**
   * What one record is called, where the class name is not what its readers
   * say: `label: 'Inquiries', singular: 'Inquiry'` on a `Lead`. Buttons,
   * headings and confirmations use it.
   */
  singular?: string

  /**
   * The column this model's list opens on, highest first, such as
   * `received_at` for records another service made. The panel's home page
   * dates each record by it too. Defaults to the primary key.
   */
  sortBy?: string

  /**
   * Pin this model in Data above the collapsed More models group. A number orders the highlighted set;
   * `true` highlights without taking a position.
   */
  highlight?: boolean | number

  /**
   * Override the icon. Defaults to the auto-derived one in `iconMap`.
   * The string is whatever the active sidebar icon set expects
   * (e.g., SF Symbol name for the native sidebar; Lucide-style name for
   * the web sidebar).
   */
  icon?: string

  /**
   * Pin this model to a specific sidebar section instead of the
   * auto-derived category. Useful when a "logs" model lives under
   * `app/Models/` (userland) but should appear under Management rather
   * than Data.
   */
  section?:
    | 'home'
    | 'library'
    | 'content'
    | 'commerce'
    | 'marketing'
    | 'analytics'
    | 'management'
    | 'utilities'
    | 'data'
    | 'app'

  /**
   * The columns this model's list shows in the dashboard, in this order.
   *
   * Left out, the list shows every column the table has, which for a model
   * with twenty of them is a table that scrolls sideways past the three that
   * matter. Name those:
   *
   * ```ts
   * dashboard: { columns: ['name', 'email', 'team', 'createdAt'] }
   * ```
   *
   * A name is an attribute (`createdAt`), its column (`created_at`), or a
   * `belongsTo` (`team` for `team_id`), which is shown as that record's name.
   * The same choice shapes the model's panel on another record's page. The
   * record's own page still shows every field: the list is for telling
   * records apart, the page is the record.
   *
   * It narrows what is drawn, not what is reachable: a `hidden` attribute
   * stays hidden if it is named here, and every column can still be sorted
   * and filtered on. A name the table does not have is ignored and logged.
   */
  columns?: readonly string[]

  /**
   * The fields this model's list can be narrowed by, in order.
   *
   * Left out, the list derives them: a field with a few allowed values, a
   * yes-or-no, a `belongsTo` and a date are each a filter, and so is anything
   * `useSearch.filterable` names. Name them here to choose and order them
   * instead, as `columns` names columns: an attribute (`createdAt`), a column
   * (`created_at`), or a `belongsTo` (`team` for `team_id`). An empty list
   * means the list has no filters.
   *
   * How each is asked for follows what the field is and is not said here. A
   * name that is not a field, or is prose or a structure, is left out and
   * logged.
   */
  filters?: readonly string[]

  /**
   * Components of the app's own to draw on this model's pages, by where.
   *
   * ```ts
   * regions: { recordTop: 'OrderTimeline', listBottom: 'OrderTotals' }
   * ```
   *
   * Each names a component under the app's `resources/components/Dashboard/`
   * (`OrderTimeline.stx`), which is placed on the framework's page without
   * the app copying the page. See {@link DashboardModelRegions} for the
   * places, and `useModelRecord()` / `useModelList()` for what the component
   * can read. It is mounted only on this model's pages. A name that is not a
   * component's is left out and logged.
   */
  regions?: DashboardModelRegions

  /**
   * What an operator may do to this model's rows from the dashboard: create
   * them (`store`), edit them (`update`), delete them (`destroy`).
   *
   * Left out, the dashboard offers the writes the model's `useApi` routes
   * declare, which is right for most models: what a client may do through the
   * API, an operator may do from the dashboard.
   *
   * Name the list when the two differ. `User` is the case that exists: an
   * operator edits and removes accounts, while a generated `PATCH /users/{id}`
   * would let every signed-in caller change their own email without
   * verifying it and their own password without knowing the current one.
   * `update` and `destroy` give the dashboard its pencil and trash and leave
   * the API as it was. `writes: []` makes a model read-only in the dashboard
   * whatever its API allows.
   *
   * `store` on `User` is an invitation, not a form: the account is created
   * and its holder is mailed a link to choose their password, because no
   * form can supply one.
   *
   * It widens nothing outside the dashboard: these writes go through the
   * dashboard's own guarded endpoints, never through the `useApi` routes.
   */
  writes?: readonly DashboardModelWrite[]

  /**
   * How individual fields are shown and asked for, by field name, where the
   * definition cannot say:
   *
   * ```ts
   * fields: {
   *   createdAt: { label: 'Joined' },
   *   amount: { format: 'money', currencyField: 'currency' },
   *   sizeBytes: { label: 'Size', format: 'bytes' },
   *   notes: { input: 'longtext', help: 'Shown to the customer on their receipt.' },
   * }
   * ```
   *
   * A name is an attribute (`createdAt`), its column (`created_at`), or a
   * `belongsTo` (`team` for `team_id`). See {@link DashboardModelField}.
   * It changes how a field reads, never what may be read or written: a
   * `hidden` attribute stays hidden and a field that is not `fillable` stays
   * out of the forms. A setting that cannot be read is ignored and logged.
   */
  fields?: Readonly<Record<string, DashboardModelField>>

  /**
   * What an operator can do to one record beyond creating, editing and
   * deleting it. Each entry is a button on the record's page and in its row
   * that runs an action of the app's:
   *
   * ```ts
   * actions: [
   *   {
   *     name: 'ship',
   *     label: 'Mark as shipped',
   *     action: 'Actions/Orders/ShipOrderAction',
   *     confirm: 'The customer is emailed a tracking link.',
   *     when: { status: 'paid' },
   *   },
   * ]
   * ```
   *
   * A model describes data and this is behaviour, so the model only names
   * it; see {@link DashboardModelAction}. An entry that cannot be read, or
   * whose action cannot be loaded, is left out and logged by name.
   *
   * Like `writes`, it widens nothing outside the dashboard: the buttons go
   * through the dashboard's own guarded endpoint.
   */
  actions?: readonly DashboardModelAction[]

  /**
   * Which roles this model is for.
   *
   * Gates the sidebar row, the generic hosted dashboard model surfaces,
   * and the API the `useApi` trait generates.
   *
   * The row is emitted with role metadata and filtered client-side for viewers
   * holding none of the listed roles; unauthenticated viewers see every row,
   * which is what keeps the local dev dashboard usable (see
   * `composables/useRole.ts` for that chain).
   *
   * The generated routes get `role:<the list>` appended to their resolved
   * middleware. That half arrived later, in stacksjs/stacks#2883: from #1843
   * until then this field hid the row and left the endpoints behind it open to
   * any authenticated caller, so a model declaring `roles: ['admin']` served
   * every row of itself - and accepted a DELETE - for anyone signed in. A
   * hidden row is presentation; the field is called `roles`, and an app that
   * writes one is declaring who may reach the model, not who may see a link to
   * it.
   *
   * Set {@link DashboardModelOptions.enforce} to `false` for a row that is
   * genuinely only cosmetic.
   */
  roles?: readonly string[]

  /**
   * Whether {@link DashboardModelOptions.roles} gates the generated API and
   * the generic hosted dashboard surfaces as well as the sidebar row.
   * Defaults to `true`, and means nothing without `roles`.
   *
   * `false` is the escape hatch for a row hidden purely to reduce clutter,
   * where the endpoints behind it are meant to stay reachable by anyone the
   * `useApi` middleware already admits. It is an explicit opt-out because the
   * silent version of it was the bug: this defaulting to "sidebar only" is what
   * let a model look restricted and serve itself to everyone
   * (stacksjs/stacks#2883).
   *
   * An explicit `useApi.middleware` role entry wins over the derived one, and
   * an explicitly empty middleware list stays empty - a deliberate public
   * surface is not quietly closed, it is warned about at boot.
   */
  enforce?: boolean

  /**
   * Short tooltip / hover description for the sidebar row. Optional —
   * sidebars that don't support tooltips ignore it.
   */
  description?: string
}
