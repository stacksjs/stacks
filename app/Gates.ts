import type { GateUser } from '@stacksjs/auth'
import { defineGates } from '@stacksjs/auth'
import { hasAnyRole } from '@stacksjs/auth/rbac'

/**
 * The roles the dashboard treats as an administrator's. `buddy seed:admins`
 * gives the addresses listed under `admins` in config/auth.ts the `admin` role.
 */
const ADMIN_ROLES = ['admin', 'superadmin', 'super-admin', 'owner']

/**
 * Whether `user` holds any of `roles`.
 *
 * Decide by role, not by email address: anyone can register an address at
 * any domain, and an address is not verified unless the app asks for that
 * (stacksjs/stacks#3607).
 */
async function holdsRole(user: GateUser | null, roles: string[]): Promise<boolean> {
  const id = Number(user?.id)
  if (!Number.isInteger(id) || id <= 0)
    return false

  return await hasAnyRole({ id }, roles)
}

/**
 * Authorization Gates Configuration
 *
 * Define your application's authorization gates and policy mappings here.
 * Gates provide a simple way to authorize actions, while policies
 * organize authorization logic around particular models.
 *
 * Registered at boot by `initializeAuthorization()`, which every entry point
 * comes through - HTTP, `buddy seed`, a scheduled job, a console command.
 *
 * @see https://stacksjs.com/docs/security/authorization
 */
export default defineGates({
  /**
   * Gate definitions
   *
   * Simple ability checks that don't require a model. The names below are what
   * `Gate.allows('...')` offers as completions.
   *
   * @example
   * import { Gate } from '@stacksjs/auth'
   *
   * if (await Gate.allows('edit-settings', user)) {
   *   // User can edit settings
   * }
   */
  gates: {
    /** Check if user can access admin area */
    'access-admin': async (user: GateUser | null) => {
      return await holdsRole(user, ADMIN_ROLES)
    },

    /** Check if user can edit application settings */
    'edit-settings': async (user: GateUser | null) => {
      return await holdsRole(user, ADMIN_ROLES)
    },

    /** Check if user can view dashboard */
    'view-dashboard': (user: GateUser | null) => {
      return user !== null
    },

    /**
     * Whether a user may run a configured operation on a configured host
     * (stacksjs/stacks#960).
     *
     * Receives the host key and the command key, so scope by either or both.
     * Declaring a host in `config/remote.ts` does NOT grant anyone access to
     * it - without this gate defined, every run is refused, which is the
     * correct default for a surface that runs commands on a server.
     *
     * @example Only the on-call team, and only on the app box
     * 'run-remote-command': async (user, hostKey) =>
     *   hostKey === 'app' && await holdsRole(user, ['on-call']),
     */
    // 'run-remote-command': (user: GateUser | null, hostKey: string, commandKey: string) => false,

    /**
     * Whether a user may open an interactive terminal on a configured host
     * (stacksjs/stacks#960).
     *
     * A terminal is every command at once, so this is its own ability, and
     * the host must also allow it with `terminal: true` in `config/remote.ts`.
     * Without this gate defined, every session is refused.
     *
     * @example Only admins, and only on the app box
     * 'open-remote-terminal': async (user, hostKey) =>
     *   hostKey === 'app' && await holdsRole(user, ADMIN_ROLES),
     */
    // 'open-remote-terminal': (user: GateUser | null, hostKey: string) => false,

    // Add more gates here...
    // 'ability-name': (user, ...args) => boolean,
  },

  /**
   * Policy mappings
   *
   * Map model names to their policy classes. Policy files live in
   * `app/Policies/`, or in the framework defaults behind it. Both halves are
   * checked: the key names a model that exists, the value a policy that does.
   *
   * A policy whose file is named `<Model>Policy.ts` is picked up by convention
   * and does not need an entry here. An entry WINS over the convention, which
   * is the point of writing one.
   *
   * @example
   * // Simple mapping (uses PostPolicy for the Post model)
   * Post: 'PostPolicy',
   *
   * // Or with config:
   * Post: {
   *   policy: 'PostPolicy',
   *   model: 'Post',
   * },
   */
  policies: {
    // Post: 'PostPolicy',
    // User: 'UserPolicy',
    // Comment: 'CommentPolicy',
  },

  /**
   * Before callbacks
   *
   * Run before any gate/policy check. Return true to allow,
   * false to deny, or null to continue to the actual check.
   */
  before: [
    // Example: Super admin bypass
    // async (user) => {
    //   if (await holdsRole(user, ['super-admin']))
    //     return true // Allow everything for super admins
    //   return null // Continue to normal checks
    // },
  ],

  /**
   * After callbacks
   *
   * Run after gate/policy checks. Returning a boolean overrides the result;
   * returning nothing keeps it.
   */
  after: [
    // Example: Log all authorization checks
    // (user, ability, result) => {
    //   console.log(`User ${user?.id} ${result ? 'allowed' : 'denied'} for ${ability}`)
    // },
  ],
})
