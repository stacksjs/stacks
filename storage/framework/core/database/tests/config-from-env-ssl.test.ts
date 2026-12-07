/**
 * `getConfigFromEnv()` reports `DB_SSL` the way the connection reads it.
 *
 * bun-query-builder opens the connection with TLS only for a raw `DB_SSL` of
 * `true` or `1`, and `buildConnectionUrl()` follows it. The `env` proxy turns
 * `true` and `TRUE` into the boolean `true`. Compared with the string 'true',
 * that reported TLS off for a connection that used it; accepted as a boolean,
 * it reported TLS on for `TRUE`, which the connection does not use.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import process from 'node:process'
import { getConfigFromEnv } from '../src/driver-config'
import { buildConnectionUrl } from '../src/ensure-database'

const original = process.env.DB_SSL

afterEach(() => {
  if (original === undefined) delete process.env.DB_SSL
  else process.env.DB_SSL = original
})

function withDbSsl<T>(value: string | undefined, read: () => T): T {
  if (value === undefined) delete process.env.DB_SSL
  else process.env.DB_SSL = value
  return read()
}

const ssl = (driver: 'singlestore' | 'vitess', value: string | undefined): unknown =>
  withDbSsl(value, () => (getConfigFromEnv(driver) as { ssl?: unknown }).ssl)

const OFF = [undefined, '', 'false', '0', 'TRUE', 'True', 'yes', 'on']

describe('getConfigFromEnv() reads DB_SSL as the connection does', () => {
  for (const driver of ['singlestore', 'vitess'] as const) {
    test(`${driver}: true and 1 turn TLS on`, () => {
      expect(ssl(driver, 'true')).toBe(true)
      expect(ssl(driver, '1')).toBe(true)
    })

    test(`${driver}: any other value leaves it off`, () => {
      for (const value of OFF)
        expect([value, ssl(driver, value)]).toEqual([value, false])
    })
  }

  test('it agrees with the maintenance connection on every value', () => {
    const target = { dialect: 'mysql' as const, driver: 'singlestore', database: 'stacks', host: '127.0.0.1', port: 3306, username: 'root', password: '' }
    for (const value of ['true', '1', ...OFF]) {
      const url = withDbSsl(value, () => buildConnectionUrl(target, 'stacks'))
      expect([value, ssl('singlestore', value)]).toEqual([value, url.endsWith('?ssl=true')])
    }
  })
})
