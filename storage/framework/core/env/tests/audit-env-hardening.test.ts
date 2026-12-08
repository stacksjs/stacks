import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from '../src/parser'
import { writeEnv } from '../src/runtime'

describe('Env hardening: writeEnv $ escaping and parser export / inline comment / \\$ support', () => {
  it('round-trips $-containing values (like bcrypt hashes) through writeEnv and parse', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-env-audit-'))
    try {
      const envFile = join(dir, '.env')
      writeFileSync(envFile, 'APP_NAME=Stacks\n', 'utf8')
      const bcryptHash = '$2b$10$abcdef$HOME'
      writeEnv('PASSWORD_HASH' as any, bcryptHash, { path: envFile })
      const content = readFileSync(envFile, 'utf8')
      const { parsed } = parse(content, { processEnv: { HOME: '/Users/leaked' } })
      expect(parsed.PASSWORD_HASH).toBe(bcryptHash)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports export prefix, unquoted inline # comments, and \\$ escapes in parser', () => {
    const { parsed } = parse([
      'export APP_ENV=production # inline comment',
      'PLAIN=hello   # trailing note',
      'URL=https://example.com#anchor',
      'LITERAL="cost is \\$50 and ${APP_ENV}"',
    ].join('\n'))

    expect(parsed.APP_ENV).toBe('production')
    expect(parsed.PLAIN).toBe('hello')
    expect(parsed.URL).toBe('https://example.com#anchor')
    expect(parsed.LITERAL).toBe('cost is $50 and production')
  })
})
