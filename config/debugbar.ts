import type { DebugbarConfig } from '@stacksjs/types'
import { defineDebugbar } from '@stacksjs/config'

/**
 * **Debugbar**
 *
 * The request inspector drawn at the foot of each page in development:
 * queries, timeline, logs, exceptions, events, cache, mail, jobs, and a
 * "Sign in as" tab.
 *
 * It is on when the app environment is `local` or `development` and
 * `APP_DEBUG` is not false. Nothing here can turn it on in production.
 */
export default defineDebugbar({
  // enabled: true,

  // Answer clients that are not on this machine, for a phone on the same
  // network. Everything the bar shows is then readable from that network.
  allowRemote: false,

  storage: {
    maxRequests: 200,
  },

  // Paths that are never collected. A trailing `*` matches a prefix.
  except: [],

  queries: {
    slowThresholdMs: 100,
    nPlusOneThreshold: 5,
    backtrace: true,
  },

  shortcut: 'alt+shift+d',

  signInAs: {
    enabled: true,

    // Who the "Sign in as" tab offers. Defaults to the first 25 users.
    // users: async () => (await User.where('is_demo', true).get()).map(user => ({
    //   id: user.id,
    //   name: user.name,
    //   email: user.email,
    //   badge: user.role,
    // })),

    // A localStorage key your client reads its bearer token from, if it has one.
    // tokenStorageKey: 'auth-token',
  },
}) satisfies DebugbarConfig
