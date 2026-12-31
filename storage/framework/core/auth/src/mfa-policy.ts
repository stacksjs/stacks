/**
 * Who must have a second factor (stacksjs/stacks#3601), read from config
 * alone. `./mfa` holds what a request does with the answer and reads the
 * database; this module is the part `buddy compliance:check` needs, so it
 * imports nothing but config, as `./session-policy` does.
 */
import { complianceDefault, config } from '@stacksjs/config'

/** Who must have a second factor: everyone, nobody, or the holders of these roles. */
export type MfaRequirement = boolean | { roles: string[] }

/**
 * Who must have a second factor: `auth.mfa.required` when the app set it,
 * otherwise the compliance profile's answer, and nobody without a profile.
 *
 * Anything but a boolean or `{ roles: string[] }` throws. A misspelt
 * requirement must never quietly require nothing.
 */
export function mfaRequirement(): MfaRequirement {
  const explicit = (config.auth as { mfa?: { required?: unknown } } | undefined)?.mfa?.required
  if (explicit === undefined || explicit === null)
    return complianceDefault('mfaRequired', undefined, false)
  if (typeof explicit === 'boolean')
    return explicit

  const roles = typeof explicit === 'object' ? (explicit as { roles?: unknown }).roles : undefined
  if (!Array.isArray(roles) || !roles.every(role => typeof role === 'string') || Object.keys(explicit as object).some(key => key !== 'roles'))
    throw new Error(`[auth] auth.mfa.required must be true, false or { roles: ['...'] }, got ${JSON.stringify(explicit)}.`)

  return { roles: [...roles] }
}
