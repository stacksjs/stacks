import { execFileSync } from 'node:child_process'
import process from 'node:process'

/**
 * macOS Keychain secret storage helper for Stacks native desktop applications.
 *
 * Uses `/usr/bin/security` with `execFileSync` (argv array, never a shell) so
 * account passwords, OAuth refresh tokens, and API keys stay out of plaintext
 * JSON files. On non-macOS platforms, callers receive `null` / `false` so they
 * can gracefully fall back to `@stacksjs/security` sealed storage.
 */

export interface KeychainTarget {
  service: string
  account: string
}

export function isKeychainAvailable(): boolean {
  return process.platform === 'darwin'
}

function validateTarget(target: KeychainTarget): { service: string, account: string } {
  const service = String(target.service || '').trim()
  const account = String(target.account || '').trim()
  if (!service || !account)
    throw new Error('Keychain operations require non-empty service and account names.')
  if (/[\0\r\n]/.test(service) || /[\0\r\n]/.test(account))
    throw new Error('Keychain service and account names must not contain control characters.')

  return { service, account }
}

export function saveKeychainSecret(target: KeychainTarget, secret: string): boolean {
  if (!isKeychainAvailable())
    return false

  const { service, account } = validateTarget(target)

  try {
    // `-U` updates an existing entry atomically instead of failing with errSecDuplicateItem.
    execFileSync('/usr/bin/security', [
      'add-generic-password',
      '-U',
      '-s',
      service,
      '-a',
      account,
      '-w',
      secret,
    ], { stdio: 'ignore' })
    return true
  }
  catch {
    return false
  }
}

export function getKeychainSecret(target: KeychainTarget): string | null {
  if (!isKeychainAvailable())
    return null

  const { service, account } = validateTarget(target)

  try {
    const out = execFileSync('/usr/bin/security', [
      'find-generic-password',
      '-s',
      service,
      '-a',
      account,
      '-w',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return out.replace(/\r?\n$/, '')
  }
  catch {
    return null
  }
}

export function deleteKeychainSecret(target: KeychainTarget): boolean {
  if (!isKeychainAvailable())
    return false

  const { service, account } = validateTarget(target)

  try {
    execFileSync('/usr/bin/security', [
      'delete-generic-password',
      '-s',
      service,
      '-a',
      account,
    ], { stdio: 'ignore' })
    return true
  }
  catch {
    return false
  }
}
