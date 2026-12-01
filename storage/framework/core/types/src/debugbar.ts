/** A user the debugbar's "Sign in as" tab offers. */
export interface DebugbarUser {
  id: number | string
  name: string
  email?: string
  /** A short label drawn beside the name: a role, a plan, a team. */
  badge?: string
  /** One line about who this is, for a seeded account whose name says little. */
  description?: string
}

/** The sections a request record is made of. Each can be switched off. */
export type DebugbarCollectorName
  = | 'request'
    | 'route'
    | 'timeline'
    | 'queries'
    | 'models'
    | 'views'
    | 'messages'
    | 'logs'
    | 'exceptions'
    | 'events'
    | 'cache'
    | 'mail'
    | 'jobs'
    | 'auth'
    | 'environment'

export interface DebugbarQueriesConfig {
  /** A statement at or above this many milliseconds is marked slow. Default 100. */
  slowThresholdMs?: number
  /** A statement shape repeated at least this many times is flagged as a possible N+1. Default 5. */
  nPlusOneThreshold?: number
  /** Record the application file and line that ran each statement. Default true. */
  backtrace?: boolean
  /** Statements kept per request; the rest are counted and dropped. Default 500. */
  maxQueries?: number
}

export interface DebugbarSignInAsConfig {
  /** Offer the "Sign in as" tab. Default true wherever the debugbar itself is on. */
  enabled?: boolean
  /**
   * The users to offer. Defaults to the first 25 rows of the `users` table.
   * Only a user this returns can be signed in as.
   */
  users?: () => DebugbarUser[] | Promise<DebugbarUser[]>
  /**
   * A `localStorage` key the bar writes the issued token to before it reloads
   * the page, for an app whose client keeps its bearer token there. Unset, the
   * bar relies on the auth cookie alone.
   */
  tokenStorageKey?: string
}

/**
 * Configuration for `@stacksjs/debugbar`.
 *
 * Nothing here can turn the debugbar on in production: when the app
 * environment is `production` the package registers nothing, whatever this
 * says.
 */
export interface DebugbarConfig {
  /**
   * Unset, the debugbar is on when the app environment is `local` or
   * `development` and `APP_DEBUG` is not false. `true` turns it on in any
   * other non-production environment; `false` turns it off everywhere.
   */
  enabled?: boolean

  /**
   * Answer requests from a client that is not on this machine. Off by default:
   * the bar, its records and "Sign in as" are for loopback clients only.
   */
  allowRemote?: boolean

  storage?: {
    /** Where request records are written. Default `storage/framework/debugbar`. */
    path?: string
    /** Records kept before the oldest are pruned. Default 200. */
    maxRequests?: number
  }

  /** Request paths that are never collected. A trailing `*` matches a prefix. */
  except?: string[]

  /** Switch a built-in collector off by name. */
  collectors?: Partial<Record<DebugbarCollectorName, boolean>>

  queries?: DebugbarQueriesConfig

  /** Keys that toggle the panel, such as `alt+shift+d`. `false` for no shortcut. */
  shortcut?: string | false

  signInAs?: DebugbarSignInAsConfig
}
