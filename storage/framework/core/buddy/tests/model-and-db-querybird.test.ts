import { describe, expect, test } from 'bun:test'
import { describeDatabaseConnections, querybirdOpenUri } from '../src/commands/db'
import { inspectModelDefinition } from '../src/commands/model'

describe('model introspection and QueryBird database CLI helpers', () => {
  test('pluralizes multi-word model names to snake_case table names', () => {
    const info = inspectModelDefinition({
      name: 'OrderItem',
      attributes: {
        status: { enum: ['draft', 'paid', 'shipped'] },
        secretToken: { hidden: true, sensitive: true, encrypted: true },
      },
      states: {
        status: {
          initial: 'draft',
          transitions: { draft: ['paid'], paid: ['shipped'] },
        },
      },
      traits: {
        useSoftDeletes: true,
        useAudit: true,
        useUuid: true,
      },
    }, { name: 'OrderItem', file: 'app/Models/OrderItem.ts', source: 'app' })

    expect(info.table).toBe('order_items')
    expect(info.softDeletes).toBe(true)
    expect(info.auditable).toBe(true)
    expect(info.uuid).toBe(true)
    expect(info.states).toEqual({
      status: { initial: 'draft', transitions: { draft: ['paid'], paid: ['shipped'] } },
    })
    const statusAttr = info.attributes.find(a => a.name === 'status')
    expect(statusAttr?.enumValues).toEqual(['draft', 'paid', 'shipped'])
    const secretAttr = info.attributes.find(a => a.name === 'secretToken')
    expect(secretAttr?.hidden).toBe(true)
    expect(secretAttr?.sensitive).toBe(true)
    expect(secretAttr?.encrypted).toBe(true)
  })

  test('describeDatabaseConnections redacts passwords unless explicitly requested', () => {
    const dbConfig = {
      default: 'postgres',
      connections: {
        sqlite: { driver: 'sqlite', database: 'database/stacks.sqlite' },
        postgres: { driver: 'postgres', host: '127.0.0.1', port: 5432, database: 'shop', username: 'app', password: 'super-secret-password' },
      },
    }

    const redacted = describeDatabaseConnections(dbConfig, false, '/tmp/shop')
    expect(redacted.default).toBe('postgres')
    const pgRedacted = redacted.connections.find(c => c.name === 'postgres')!
    expect(pgRedacted.isDefault).toBe(true)
    expect(pgRedacted.hasPassword).toBe(true)
    expect(pgRedacted.password).toBeUndefined()
    expect(redacted.connections.find(c => c.name === 'sqlite')?.database).toBe('/tmp/shop/database/stacks.sqlite')

    const revealed = describeDatabaseConnections(dbConfig, true, '/tmp/shop')
    expect(revealed.connections.find(c => c.name === 'postgres')?.password).toBe('super-secret-password')
  })

  test('querybirdOpenUri builds canonical deep links', () => {
    expect(querybirdOpenUri('/tmp/shop')).toBe('querybird://open?project=%2Ftmp%2Fshop')
    expect(querybirdOpenUri('/tmp/shop', 'order_items')).toBe('querybird://open?project=%2Ftmp%2Fshop&table=order_items')
  })
})
