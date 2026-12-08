/**
 * Whether a connection to a MySQL or Postgres server uses TLS
 * (stacksjs/stacks#3616).
 *
 * Without a profile `DB_SSL` decides, read the way bun-query-builder reads
 * it: `true` or `1`. Under a compliance profile, where the app is deployed,
 * a connection to a server on another host uses TLS even with `DB_SSL`
 * unset, and a `DB_SSL` that would turn it off is refused. The connection
 * still asks for TLS then, so a path that never checks the refusal does not
 * fall back to plaintext.
 */
import { describe, expect, test } from 'bun:test'
import { resolveDatabaseTls } from '../src/tls'

const remote = { driver: 'postgres', host: 'db.internal' }
// `appUrl` is always given, so the machine running the tests cannot decide them.
const deployed = { appEnv: 'production', appUrl: undefined, profile: 'hipaa' as const }
const OFF = ['false', '0', 'TRUE', 'True', 'yes', 'on', 'off']

describe('without a profile, DB_SSL decides, as before', () => {
  test('true and 1 turn TLS on', () => {
    for (const ssl of ['true', '1'])
      expect(resolveDatabaseTls(remote, { ssl, appEnv: 'production', profile: false })).toEqual({ ssl: true, refusal: null })
  })

  test('unset or any other value leaves it off, and nothing is refused', () => {
    for (const ssl of [undefined, '', ...OFF])
      expect([ssl, resolveDatabaseTls(remote, { ssl, appEnv: 'production', profile: false })]).toEqual([ssl, { ssl: false, refusal: null }])
  })
})

describe('a profile, where the app is deployed', () => {
  test('a server on another host gets TLS with DB_SSL unset', () => {
    for (const ssl of [undefined, '', '  '])
      expect([ssl, resolveDatabaseTls(remote, { ...deployed, ssl })]).toEqual([ssl, { ssl: true, refusal: null }])
    expect(resolveDatabaseTls(remote, { ...deployed, ssl: 'true' })).toEqual({ ssl: true, refusal: null })
  })

  test('a DB_SSL that turns TLS off is refused, and the connection still asks for TLS', () => {
    for (const ssl of OFF) {
      const tls = resolveDatabaseTls(remote, { ...deployed, ssl })
      expect([ssl, tls.ssl]).toEqual([ssl, true])
      expect(tls.refusal).toContain(`DB_SSL=${ssl}`)
      expect(tls.refusal).toContain('db.internal')
      expect(tls.refusal).toContain('HIPAA')
    }
    expect(resolveDatabaseTls(remote, { ssl: 'false', appEnv: 'staging', appUrl: undefined, profile: 'soc2' }).refusal).toContain('SOC 2')
  })

  test('an app deployed under APP_ENV=development is held to it by its public APP_URL', () => {
    const fromTemplate = { appEnv: 'development', appUrl: 'https://app.example.com', profile: 'hipaa' as const }
    expect(resolveDatabaseTls(remote, { ...fromTemplate, ssl: undefined })).toEqual({ ssl: true, refusal: null })
    const refusal = resolveDatabaseTls(remote, { ...fromTemplate, ssl: 'false' }).refusal
    expect(refusal).toContain('APP_ENV=development')
    expect(refusal).toContain('APP_URL=https://app.example.com')
  })

  test('every MySQL-wire driver is held to it, as Postgres is', () => {
    for (const driver of ['mysql', 'singlestore', 'vitess', 'postgres']) {
      expect([driver, resolveDatabaseTls({ driver, host: '10.0.0.5' }, { ...deployed, ssl: undefined }).ssl]).toEqual([driver, true])
      expect([driver, resolveDatabaseTls({ driver, host: '10.0.0.5' }, { ...deployed, ssl: 'false' }).refusal]).not.toEqual([driver, null])
    }
  })

  test('a server on this machine is not asked for TLS, whatever DB_SSL says', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1', '/var/run/postgresql']) {
      expect([host, resolveDatabaseTls({ driver: 'mysql', host }, { ...deployed, ssl: undefined })]).toEqual([host, { ssl: false, refusal: null }])
      expect([host, resolveDatabaseTls({ driver: 'mysql', host }, { ...deployed, ssl: 'false' })]).toEqual([host, { ssl: false, refusal: null }])
    }
    // DB_SSL=true still asks for it.
    expect(resolveDatabaseTls({ driver: 'mysql', host: '127.0.0.1' }, { ...deployed, ssl: 'true' }).ssl).toBe(true)
  })

  test('a connection that names no host is treated as remote', () => {
    expect(resolveDatabaseTls({ driver: 'postgres' }, { ...deployed, ssl: undefined }).ssl).toBe(true)
  })

  test('SQLite, Turso and DynamoDB are not network connections it decides', () => {
    for (const driver of ['sqlite', 'turso', 'dynamodb'])
      expect([driver, resolveDatabaseTls({ driver, host: 'db.internal' }, { ...deployed, ssl: 'false' })]).toEqual([driver, { ssl: false, refusal: null }])
  })
})

describe('on a developer\'s machine the profile changes nothing', () => {
  test('a remote server keeps DB_SSL\'s answer, and nothing is refused', () => {
    for (const appEnv of [undefined, 'local', 'development', 'test']) {
      for (const appUrl of [undefined, 'http://localhost:3000', 'https://stacks.localhost']) {
        expect([appEnv, appUrl, resolveDatabaseTls(remote, { appEnv, appUrl, profile: 'hipaa', ssl: undefined })]).toEqual([appEnv, appUrl, { ssl: false, refusal: null }])
        expect([appEnv, appUrl, resolveDatabaseTls(remote, { appEnv, appUrl, profile: 'hipaa', ssl: 'false' })]).toEqual([appEnv, appUrl, { ssl: false, refusal: null }])
      }
    }
  })
})
