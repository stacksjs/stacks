import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AUTH_TABLES } from '../../database/src/auth-tables'
import { PROTECTED_MODELS } from '../../database/src/seeder'

/**
 * The ApiKey model maps the table `@stacksjs/auth` already writes
 * (stacksjs/stacks#3555), so keys minted by `createApiKey` and rows read
 * through the model are the same rows, and the migration generator, which
 * skips runtime-owned tables, never creates a second copy.
 */
const model = readFileSync(join(import.meta.dir, '..', '..', '..', 'defaults', 'app', 'Models', 'ApiKey.ts'), 'utf8')
const definition = (await import('../../../defaults/app/Models/ApiKey')).default as any

describe('the ApiKey model', () => {
  it('maps the runtime-owned api_keys table', () => {
    expect(definition.table).toBe('api_keys')
    expect(AUTH_TABLES).toContain('api_keys')
  })

  it('never serialises or mass-assigns the key hash', () => {
    expect(definition.attributes.keyHash.hidden).toBe(true)
    expect(definition.attributes.keyHash.guarded).toBe(true)
  })

  it('leaves the owner, kind and lifecycle to @stacksjs/auth', () => {
    for (const column of ['ownerType', 'ownerId', 'kind', 'prefix', 'scopes', 'allowedOrigins', 'allowedIps', 'expiresAt', 'lastUsedAt', 'revokedAt'])
      expect(definition.attributes[column].guarded).toBe(true)
    // Minting returns the plaintext once and revoking evicts caches: no generic CRUD.
    expect(model).not.toMatch(/useApi\s*:/)
  })

  it('declares every column the auth layer creates', () => {
    const ddl = readFileSync(join(import.meta.dir, '..', '..', 'database', 'src', 'auth-tables.ts'), 'utf8')
    const block = ddl.slice(ddl.indexOf('CREATE TABLE IF NOT EXISTS api_keys'), ddl.indexOf('idx_api_keys_key_hash'))
    const columns = [...block.matchAll(/^\s+([a-z_]+) (?:VARCHAR|TEXT|\$\{)/gm)].map(match => match[1]!).filter(name => !['created_at', 'updated_at'].includes(name))
    const camel = (name: string) => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
    expect(columns.length).toBeGreaterThan(10)
    for (const column of columns)
      expect(Object.keys(definition.attributes)).toContain(camel(column))
  })

  it('is not seeded with fake keys', () => {
    expect(PROTECTED_MODELS).toContain('ApiKey')
  })
})
