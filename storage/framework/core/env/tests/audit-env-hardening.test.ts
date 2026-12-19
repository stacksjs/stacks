import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadEnvFiles, parse } from '../src/parser'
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

it('updates the effective exported assignment in place and keeps its comment and line endings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-env-update-'))
  try {
    const path = join(dir, '.env')
    writeFileSync(path, 'APP_NAME=base\r\n  export APP_NAME = "old # title" # site\r\n')
    writeEnv('APP_NAME', 'new name', { path })
    const content = readFileSync(path, 'utf8')
    expect(parse(content, { processEnv: {} }).parsed.APP_NAME).toBe('new name')
    expect(content).toBe('APP_NAME=base\r\n  export APP_NAME = "new name" # site\r\n')
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('expands references to preceding files using the effective merged value', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-env-layer-'))
  try {
    const files = ['base', 'override', 'derived'].map(name => join(dir, name))
    writeFileSync(files[0]!, 'COLOR=blue')
    writeFileSync(files[1]!, 'COLOR=green\nLOCAL=${COLOR}')
    writeFileSync(files[2]!, 'TITLE=${COLOR} sky')
    for (const overload of [true, false]) {
      const { parsed } = await loadEnvFiles(files, { processEnv: {}, overload })
      expect(parsed.LOCAL).toBe(overload ? 'green' : 'blue')
      expect(parsed.TITLE).toBe(overload ? 'green sky' : 'blue sky')
    }
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
