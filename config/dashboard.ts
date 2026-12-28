import type { DashboardConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'
import services from './services'

/**
 * **Dashboard Configuration**
 *
 * Choose which bundled sections and pages Buddy serves. Set a section to
 * `{ enabled: false }` to omit it. Content, Commerce, and Marketing also
 * follow their feature flags. App-owned dashboard views keep precedence.
 *
 * Common cases:
 *
 *   • A non-commerce app removes the Commerce section (and its categorized
 *     model rows) by setting `commerce.enabled: false`.
 *
 *   • A project with no newsletter hides the built-in Subscribers row in
 *     the Data section by setting `data.subscribers.enabled: false`. The
 *     Data section itself stays — that's where every userland model under
 *     `app/Models/` is auto-listed, and you always want to see those.
 *
 *   • An admin panel for a client lists the few pages they need in `pages`,
 *     with their name, logo and colors in `brand` and its own address in
 *     `deploy`. See docs/dashboard/client-panel.md.
 */
export default {
  enabled: true,

  // Allow visitors to sign up through the deployed dashboard. Staff roles are
  // still required to reach its protected pages. App-site registration is separate.
  selfRegistration: false,

  /**
   * Which roles may reach each of the framework's own dashboard route groups
   * (stacksjs/stacks#2883).
   *
   * Every group ships `auth` and nothing more, so any signed-in user can reach
   * `/api/commerce`, `/cms` or `/models` whatever the sidebar shows them.
   * Naming a group here appends `role:<the list>` after its `auth`, and any one
   * of the listed roles admits. Omitted groups are unchanged.
   *
   * Keyed by the group's prefix, so gating the API does not gate the pages:
   * name both when you mean both. The prefixes are a typed union, so a typo is
   * a compile error rather than a gate that silently is not there.
   *
   *   access: {
   *     '/api/commerce': ['admin', 'superadmin'],
   *     '/dashboard/commerce': ['admin', 'superadmin'],
   *     '/cms': ['admin', 'editor'],
   *   },
   *
   * A model's own generated API is gated on the model instead, with
   * `dashboard: { roles: [...] }` or `useApi.middleware`.
   */

  sections: {
    library: { enabled: true },
    // content, commerce and marketing are deliberately absent: each follows
    // its own feature, so a section is only in the sidebar when the pages
    // under it can actually load. Set one here to override that either way.
    analytics: { enabled: true },
    management: { enabled: true },
    utilities: { enabled: true },
    data: {
      // Basic built-in rows. Disable any you don't need; your userland
      // models in `app/Models/` always appear regardless of these flags.
      dashboard: { enabled: true },
      activity: { enabled: true },
      users: { enabled: true },
      teams: { enabled: true },
      subscribers: { enabled: true },
      allModels: { enabled: true },
    },
  },

  /**
   * Where each dashboard section reads its data from.
   *
   * `local` is this application's own database, and it is the default for
   * every domain. Set `logs`, `errors`, or `analytics` to `hq` to read from
   * LogHQ, BugHQ, or AnalyticsHQ. `./buddy hq:connect` fills in the read key
   * and project or site in config/services.ts.
   *
   * Health is deliberately absent. That section reports the process serving
   * the request, and the same probe backs the framework's own liveness route,
   * so it stays local by construction.
   */
  providers: {
    logs: { driver: env.APP_ENV === 'production' && services.loghq.readKey ? 'hq' : 'local' },
    errors: { driver: env.APP_ENV === 'production' && services.bughq.readKey ? 'hq' : 'local' },
    analytics: { driver: env.APP_ENV === 'production' && services.analyticshq.readKey && services.analyticshq.project ? 'hq' : 'local' },
  },

  // CI tracking — ports the standalone repo-dashboard into the dashboard
  // (stacksjs/stacks#1844). Off by default; opt in by listing orgs and
  // setting GITHUB_TOKEN in .env.
  ci: {
    enabled: false,
    orgs: [],
    runnerCapDefault: 20,
    // Failing-CI notifications (stacksjs/stacks#1849). Off by default;
    // turn on to get pinged every time main goes red. Defaults to the
    // `chat` channel (Slack via webhook) so projects that have no
    // explicit recipient list still get notifications out of the box.
    notifications: {
      enabled: false,
      channels: ['chat'],
      cooldownMinutes: 5,
    },
    // Runner-pressure alerts (stacksjs/stacks#1850). Fires when an
    // org's queue depth stays at or above `queuedThreshold` for a
    // full `windowMinutes` of dashboard refreshes. Hysteresis means a
    // sustained-pressure alert clears only after queue drops below
    // threshold for another full window before re-firing.
    alerts: {
      enabled: false,
      queuedThreshold: 8,
      windowMinutes: 10,
      channels: ['chat'],
      retentionHours: 24,
    },
  },

  // Feedback filed through a revocable link, by a reviewer with no account
  // (stacksjs/stacks#2872). Mint the links with `buddy feedback:invite`.
  // Notifications are off by default; turn them on so a card is not found by
  // accident. `chat` needs no recipients (Slack via webhook); email, sms and
  // database each need a recipient carrying their own contact field.
  feedback: {
    // A screenshot goes to private storage: the upload authenticates nobody,
    // so a `public` disk would leave a stranger's file world-readable.
    attachments: {
      disk: 'local',
    },
    notifications: {
      enabled: false,
      channels: ['chat'],
    },
  },
} satisfies DashboardConfig
