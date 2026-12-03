import { decrypt, encrypt } from './crypt'

/**
 * Values encrypted at rest with the app key, and marked as such.
 *
 * A column that held plaintext cannot be encrypted in one step on a live
 * system: rows written before the change are still plaintext until something
 * rewrites them. The marker lets one column hold both while that happens, so a
 * reader decrypts what is sealed and passes through what is not, and a
 * migration can find the rows that are left (stacksjs/stacks#3598).
 */
export const SEALED_PREFIX = 'sealed:v1:'

/** Whether a stored value was written by {@link seal}. */
export function isSealed(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(SEALED_PREFIX)
}

/** Encrypt `plaintext` with the app key (or `key`) and mark it. Throws when there is no key. */
export async function seal(plaintext: string, key?: string): Promise<string> {
  return SEALED_PREFIX + await encrypt(plaintext, key)
}

/**
 * The plaintext behind a stored value. A sealed value is decrypted, and one
 * that does not decrypt (a wrong or missing key, a damaged value) throws
 * rather than reading as empty. A value without the marker was stored before
 * sealing and comes back as it is.
 */
export async function openSealed(stored: string, key?: string): Promise<string> {
  return isSealed(stored) ? await decrypt(stored.slice(SEALED_PREFIX.length), key) : stored
}
