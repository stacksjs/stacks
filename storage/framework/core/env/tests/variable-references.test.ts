/**
 * stacksjs/stacks#3726 — Encrypting a `.env` value that refers to another
 * variable stopped expanding it on load because `parse()` intentionally refuses
 * to expand `${...}` inside decrypted secrets.
 *
 * Pure `${VAR}` references (and variable-only nested defaults/alternates such
 * as `${A:-${B}}`) hold no secret of their own, so `encryptEnv()`, `setEnv()`,
 * and `rotateKeypair()` leave them unencrypted for `parse()` to expand against
 * the decrypted values of the referenced variables. Mixed values that combine
 * literal text with `${...}` are still encrypted to protect any embedded
 * credentials, and surface a notice naming the affected key(s) only.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encryptEnv, getEnv, rotateKeypair, setEnv } from '../src/cli'
import { encryptValue, generateKeypair } from '../src/crypto'
import { parse } from '../src/parser'
import { plaintextSecrets } from '../src/plaintext'

const directories: string[] = []

function makeProject(fileName: string, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-env-var-refs-'))
  directories.push(dir)
  writeFileSync(join(dir, fileName), body, { mode: 0o600 })
  return dir
}

afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { force: true, recursive: true })
})

describe('variable references during env encryption (#3726)', () => {
  it('keeps scaffolded pure variable references unencrypted so parse() and getEnv() still expand them', () => {
    const dir = makeProject('.env', [
      'APP_NAME="MapsHQ"',
      'APP_ENV=local',
      'APP_URL=http://localhost:3000',
      'MAIL_FROM_NAME="${APP_NAME}"',
      'FRONTEND_APP_ENV="${APP_ENV}"',
      'FRONTEND_APP_URL="${APP_URL}"',
      'MAIL_PASSWORD="super-secret-password"',
      '',
    ].join('\n'))

    const encrypted = encryptEnv({ file: '.env', cwd: dir })
    expect(encrypted.success).toBe(true)
    expect(encrypted.notice).toBeUndefined()

    const raw = readFileSync(join(dir, '.env'), 'utf8')
    expect(raw).not.toContain('MapsHQ')
    expect(raw).not.toContain('super-secret-password')
    expect(raw).toContain('APP_NAME="encrypted:')
    expect(raw).toContain('MAIL_PASSWORD="encrypted:')
    expect(raw).toContain('MAIL_FROM_NAME="${APP_NAME}"')
    expect(raw).toContain('FRONTEND_APP_ENV="${APP_ENV}"')
    expect(raw).toContain('FRONTEND_APP_URL="${APP_URL}"')

    // Decrypted values feed expansion of the unencrypted references.
    expect(getEnv('APP_NAME', { file: '.env', cwd: dir }).output).toBe('MapsHQ')
    expect(getEnv('MAIL_FROM_NAME', { file: '.env', cwd: dir }).output).toBe('MapsHQ')
    expect(getEnv('FRONTEND_APP_ENV', { file: '.env', cwd: dir }).output).toBe('local')
    expect(getEnv('FRONTEND_APP_URL', { file: '.env', cwd: dir }).output).toBe('http://localhost:3000')

    // Strict plaintext scanning still passes with zero findings.
    const rawAssignments = parse(raw, { processEnv: {} }).parsed
    expect(plaintextSecrets(rawAssignments, { strict: true })).toEqual([])

    // Repeated encryption is idempotent.
    expect(encryptEnv({ file: '.env', cwd: dir }).success).toBe(true)
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(raw)
  })

  it('handles unquoted, inline-commented, and nested variable-only references', () => {
    const dir = makeProject('.env', [
      'APP_NAME="MapsHQ"',
      'CUSTOM_NAME=""',
      'UNQUOTED=${APP_NAME}',
      'COMMENTED="${APP_NAME}" # sender label',
      'NESTED_DEFAULT="${CUSTOM_NAME:-${APP_NAME}}"',
      'NESTED_ALT="${APP_NAME:+${APP_NAME}}"',
      '',
    ].join('\n'))

    const encrypted = encryptEnv({ file: '.env', cwd: dir })
    expect(encrypted.success).toBe(true)
    expect(encrypted.notice).toBeUndefined()

    const raw = readFileSync(join(dir, '.env'), 'utf8')
    expect(raw).toContain('UNQUOTED="${APP_NAME}"')
    expect(raw).toContain('COMMENTED="${APP_NAME}"')
    expect(raw).toContain('NESTED_DEFAULT="${CUSTOM_NAME:-${APP_NAME}}"')
    expect(raw).toContain('NESTED_ALT="${APP_NAME:+${APP_NAME}}"')

    expect(getEnv('UNQUOTED', { file: '.env', cwd: dir }).output).toBe('MapsHQ')
    expect(getEnv('COMMENTED', { file: '.env', cwd: dir }).output).toBe('MapsHQ')
    expect(getEnv('NESTED_DEFAULT', { file: '.env', cwd: dir }).output).toBe('MapsHQ')
    expect(getEnv('NESTED_ALT', { file: '.env', cwd: dir }).output).toBe('MapsHQ')

    const rawAssignments = parse(raw, { processEnv: {} }).parsed
    expect(plaintextSecrets(rawAssignments, { strict: true })).toEqual([])
  })

  it('still encrypts single-quoted and escaped-dollar literals and decrypts them literally', () => {
    const dir = makeProject('.env', [
      'APP_NAME="MapsHQ"',
      'SINGLE_LITERAL=\'${APP_NAME}\'',
      'ESCAPED_LITERAL="\\${APP_NAME}"',
      '',
    ].join('\n'))

    const encrypted = encryptEnv({ file: '.env', cwd: dir })
    expect(encrypted.success).toBe(true)
    expect(encrypted.notice).toBeUndefined()

    const raw = readFileSync(join(dir, '.env'), 'utf8')
    expect(raw).toContain('SINGLE_LITERAL="encrypted:')
    expect(raw).toContain('ESCAPED_LITERAL="encrypted:')

    expect(getEnv('SINGLE_LITERAL', { file: '.env', cwd: dir }).output).toBe('${APP_NAME}')
    expect(getEnv('ESCAPED_LITERAL', { file: '.env', cwd: dir }).output).toBe('${APP_NAME}')
  })

  it('encrypts mixed interpolations and literal-fallback expressions and warns with key names only', () => {
    const dir = makeProject('.env', [
      'APP_NAME="MapsHQ"',
      'DB_USER="admin"',
      'DB_PASSWORD="super-secret-password"',
      'DB_HOST="db.internal"',
      'API_SECRET="${PRIMARY_SECRET:-sk_live_never_leak_me}"',
      'MAIL_FROM_NAME="${APP_NAME} Support"',
      'DATABASE_URL="postgresql://${DB_USER}:${DB_PASSWORD}@${DB_HOST}/app"',
      '',
    ].join('\n'))

    const encrypted = encryptEnv({ file: '.env', cwd: dir })
    expect(encrypted.success).toBe(true)
    expect(encrypted.notice).toBeDefined()
    expect(encrypted.notice).toContain('API_SECRET')
    expect(encrypted.notice).toContain('MAIL_FROM_NAME')
    expect(encrypted.notice).toContain('DATABASE_URL')
    expect(encrypted.notice).not.toContain('sk_live_never_leak_me')
    expect(encrypted.notice).not.toContain('super-secret-password')

    const raw = readFileSync(join(dir, '.env'), 'utf8')
    expect(raw).not.toContain('sk_live_never_leak_me')
    expect(raw).toContain('API_SECRET="encrypted:')
    expect(raw).toContain('MAIL_FROM_NAME="encrypted:')
    expect(raw).toContain('DATABASE_URL="encrypted:')

    // Literal-fallback expressions holding a secret are not exempted by plaintextSecrets either.
    expect(plaintextSecrets({ API_SECRET: '${PRIMARY_SECRET:-sk_live_never_leak_me}' }))
      .toEqual([{ key: 'API_SECRET', reason: 'plaintext-secret' }])
  })

  it('keeps --stdout output clean while returning the warning in notice', () => {
    const dir = makeProject('.env', [
      'APP_NAME="MapsHQ"',
      'MAIL_FROM_NAME="${APP_NAME} Support"',
      '',
    ].join('\n'))

    const encrypted = encryptEnv({ file: '.env', cwd: dir, stdout: true })
    expect(encrypted.success).toBe(true)
    expect(encrypted.output).toContain('MAIL_FROM_NAME="encrypted:')
    expect(encrypted.output).not.toContain('not expanded')
    expect(encrypted.notice).toContain('MAIL_FROM_NAME')
  })

  it('keeps pure references unencrypted in setEnv() and warns on mixed references', () => {
    const dir = makeProject('.env.production', '')

    expect(setEnv('APP_NAME', 'MapsHQ', { file: '.env.production', cwd: dir }).success).toBe(true)

    const refResult = setEnv('MAIL_FROM_NAME', '${APP_NAME}', { file: '.env.production', cwd: dir })
    expect(refResult.success).toBe(true)
    expect(refResult.notice).toBeUndefined()

    const mixedResult = setEnv('WEBHOOK_URL', 'https://token_secret@${APP_HOST}/hook', { file: '.env.production', cwd: dir })
    expect(mixedResult.success).toBe(true)
    expect(mixedResult.notice).toContain('WEBHOOK_URL')
    expect(mixedResult.notice).not.toContain('token_secret')

    const raw = readFileSync(join(dir, '.env.production'), 'utf8')
    expect(raw).toContain('MAIL_FROM_NAME="${APP_NAME}"')
    expect(raw).toContain('WEBHOOK_URL="encrypted:')
    expect(raw).not.toContain('token_secret')

    expect(getEnv('MAIL_FROM_NAME', { file: '.env.production', cwd: dir }).output).toBe('MapsHQ')
  })

  it('heals previously encrypted pure references during rotateKeypair() and keeps --dry-run counts accurate', () => {
    const dir = makeProject('.env.production', '')
    const kp = generateKeypair()
    writeFileSync(join(dir, '.env.keys'), [
      `DOTENV_PUBLIC_KEY_PRODUCTION="${kp.publicKey}"`,
      `DOTENV_PRIVATE_KEY_PRODUCTION="${kp.privateKey}"`,
      '',
    ].join('\n'), { mode: 0o600 })
    writeFileSync(join(dir, '.env.production'), [
      `DOTENV_PUBLIC_KEY_PRODUCTION="${kp.publicKey}"`,
      `APP_NAME="${encryptValue('MapsHQ', kp.publicKey)}"`,
      `MAIL_FROM_NAME="${encryptValue('${APP_NAME}', kp.publicKey)}"`,
      `DB_PASSWORD="${encryptValue('hunter2', kp.publicKey)}"`,
      '',
    ].join('\n'), { mode: 0o600 })

    // Before rotation, the encrypted reference decrypts literally (parse() security invariant).
    expect(getEnv('MAIL_FROM_NAME', { file: '.env.production', cwd: dir }).output).toBe('${APP_NAME}')

    // Dry-run counts only the 2 values that will actually be re-encrypted (APP_NAME and DB_PASSWORD).
    const dryRun = rotateKeypair({ file: '.env.production', cwd: dir, dryRun: true })
    expect(dryRun.success).toBe(true)
    expect(dryRun.output).toContain('.env.production: 2 values would be re-encrypted')

    // Real rotation re-encrypts APP_NAME and DB_PASSWORD while restoring MAIL_FROM_NAME as a reference.
    const rotated = rotateKeypair({ file: '.env.production', cwd: dir })
    expect(rotated.success).toBe(true)

    const raw = readFileSync(join(dir, '.env.production'), 'utf8')
    expect(raw).toContain('MAIL_FROM_NAME="${APP_NAME}"')
    expect(getEnv('MAIL_FROM_NAME', { file: '.env.production', cwd: dir }).output).toBe('MapsHQ')
    expect(getEnv('DB_PASSWORD', { file: '.env.production', cwd: dir }).output).toBe('hunter2')
  })

  it('preserves the parser security invariant: decrypted secrets are never variable-expanded', () => {
    const kp = generateKeypair()
    const parsed = parse(
      `OTHER=leaked\nSECRET=${encryptValue('${OTHER} $(echo no)', kp.publicKey)}\n`,
      { privateKey: kp.privateKey, processEnv: {} },
    )
    expect(parsed.parsed.SECRET).toBe('${OTHER} $(echo no)')
  })
})
