/**
 * User Authorization Helpers
 *
 * These functions provide Laravel-like authorization methods for users.
 * Use them with any user object or import them as helpers.
 *
 * @example
 * import { userCan, userCannot } from '@stacksjs/auth'
 *
 * if (await userCan(user, 'update', post)) {
 *   // User can update the post
 * }
 */
import type { Ability, AbilityArgs, AuthorizationResponse, GateUser } from './gate'
import { all, any, authorize as gateAuthorize, can, cannot, inspect } from './gate'

// The signed-in user, as `Gate` receives it.
type UserModel = GateUser

/**
 * Check if a user can perform an ability
 *
 * @example
 * if (await userCan(user, 'edit-settings')) { ... }
 * if (await userCan(user, 'update', post)) { ... }
 */
export async function userCan<A extends Ability>(user: UserModel | null, ability: A, ...args: AbilityArgs<A>): Promise<boolean> {
  return can(ability, user, ...args)
}

/**
 * Check if a user cannot perform an ability
 *
 * @example
 * if (await userCannot(user, 'delete', post)) { ... }
 */
export async function userCannot<A extends Ability>(user: UserModel | null, ability: A, ...args: AbilityArgs<A>): Promise<boolean> {
  return cannot(ability, user, ...args)
}

/**
 * Check if a user can perform any of the given abilities
 *
 * @example
 * if (await userCanAny(user, ['update', 'delete'], post)) { ... }
 */
export async function userCanAny(user: UserModel | null, abilities: readonly Ability[], ...args: unknown[]): Promise<boolean> {
  return any([...abilities], user, ...args)
}

/**
 * Check if a user can perform all of the given abilities
 *
 * @example
 * if (await userCanAll(user, ['view', 'update'], post)) { ... }
 */
export async function userCanAll(user: UserModel | null, abilities: readonly Ability[], ...args: unknown[]): Promise<boolean> {
  return all([...abilities], user, ...args)
}

/**
 * Authorize a user or throw an exception
 *
 * @example
 * await authorizeUser(user, 'update', post) // Throws if not allowed
 */
export async function authorizeUser<A extends Ability>(user: UserModel | null, ability: A, ...args: AbilityArgs<A>): Promise<AuthorizationResponse> {
  return gateAuthorize(ability, user, ...args)
}

/**
 * Get detailed authorization result
 *
 * @example
 * const result = await inspectUser(user, 'update', post)
 * if (result.denied()) {
 *   console.log(result.message)
 * }
 */
export async function inspectUser<A extends Ability>(user: UserModel | null, ability: A, ...args: AbilityArgs<A>): Promise<AuthorizationResponse> {
  return inspect(ability, user, ...args)
}

/**
 * Authorizable trait for user models
 *
 * Add authorization methods to a user object
 *
 * @example
 * const authorizedUser = withAuthorization(user)
 * if (await authorizedUser.can('update', post)) { ... }
 */
export function withAuthorization<T extends UserModel>(user: T): T & AuthorizableMethods {
  const methods: AuthorizableMethods = {
    can: <A extends Ability>(ability: A, ...args: AbilityArgs<A>) => userCan(user, ability, ...args),
    cannot: <A extends Ability>(ability: A, ...args: AbilityArgs<A>) => userCannot(user, ability, ...args),
    canAny: (abilities: readonly Ability[], ...args: unknown[]) => userCanAny(user, abilities, ...args),
    canAll: (abilities: readonly Ability[], ...args: unknown[]) => userCanAll(user, abilities, ...args),
    authorize: <A extends Ability>(ability: A, ...args: AbilityArgs<A>) => authorizeUser(user, ability, ...args),
  }
  // Cast: Object.assign cannot infer the precise intersection when T is a
  // generic with index signatures, but at runtime the merge is well-defined.
  return Object.assign(user as object, methods) as T & AuthorizableMethods
}

/**
 * Authorization methods interface
 */
export interface AuthorizableMethods {
  can<A extends Ability>(ability: A, ...args: AbilityArgs<A>): Promise<boolean>
  cannot<A extends Ability>(ability: A, ...args: AbilityArgs<A>): Promise<boolean>
  canAny(abilities: readonly Ability[], ...args: unknown[]): Promise<boolean>
  canAll(abilities: readonly Ability[], ...args: unknown[]): Promise<boolean>
  authorize<A extends Ability>(ability: A, ...args: AbilityArgs<A>): Promise<AuthorizationResponse>
}

/**
 * Type for a user with authorization methods
 */
export type AuthorizableUser<T extends UserModel> = T & AuthorizableMethods
