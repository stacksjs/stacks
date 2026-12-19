import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { defineEnv, env, FRAMEWORK_NUMERIC_ENV_KEYS } from '../src'

/**
 * A variable typed `number` is a number at runtime.
 *
 * The proxy coerced by name suffix only, so 21 of the 26 framework variables
 * typed `number` came back as strings. `AUTH_TOKEN_EXPIRY=7200000` made
 * `Date.now() + tokenExpiry` a string concatenation and every token an
 * `Invalid Date`.
 */
const touched: string[] = []
function set(key: string, value: string): void {
  touched.push(key)
  process.env[key] = value
}

afterEach(() => {
  for (const key of touched.splice(0))
    delete process.env[key]
})

describe('numeric environment variables', () => {
  it('lists every variable types.ts declares as a number, and nothing else', () => {
    const source = readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8')
    const declared = [...source.matchAll(/^\s+([A-Z][A-Z0-9_]+):\s*number(?:\s*\|\s*undefined)?\s*$/gm)].map(match => match[1]!)

    expect(declared.length).toBeGreaterThan(20)
    expect([...FRAMEWORK_NUMERIC_ENV_KEYS].sort()).toEqual([...new Set(declared)].sort())
  })

  it('hands the auth lifetimes over as numbers', () => {
    set('AUTH_TOKEN_EXPIRY', '7200000')
    set('AUTH_PASSWORD_RESET_EXPIRE', '30')

    expect(env.AUTH_TOKEN_EXPIRY).toBe(7200000)
    expect(env.AUTH_PASSWORD_RESET_EXPIRE).toBe(30)
    expect(Number.isNaN(new Date(Date.now() + (env.AUTH_TOKEN_EXPIRY as number)).getTime())).toBe(false)
  })

  it('reads PORT_* as numbers, though the word is a prefix', () => {
    set('PORT_API', '3008')
    expect(env.PORT_API).toBe(3008)
  })

  it('keeps zero and decimals for a declared number', () => {
    set('AUTH_TOKEN_ROTATION', '0')
    set('STRIPE_CONNECT_FEE_PERCENT', '2.5')

    expect(env.AUTH_TOKEN_ROTATION).toBe(0)
    expect(env.STRIPE_CONNECT_FEE_PERCENT).toBe(2.5)
  })

  it('reads zero for a suffix-named setting, but keeps other leading zeros as text', () => {
    set('STACKS_PROBE_RETRIES', '0')
    set('STACKS_PROBE_TIMEOUT', '0042')

    expect((env as Record<string, unknown>).STACKS_PROBE_RETRIES).toBe(0)
    expect((env as Record<string, unknown>).STACKS_PROBE_TIMEOUT).toBe('0042')
  })

  it('treats a variable config/env.ts validates as a number as one', () => {
    defineEnv({ STACKS_PROBE_WIDGETS: { validation: { name: 'number' } as never, default: 0 } } as never)
    set('STACKS_PROBE_WIDGETS', '12')

    expect((env as Record<string, unknown>).STACKS_PROBE_WIDGETS).toBe(12)
  })

  it('keeps true and false as text for a variable config/env.ts validates as a string', () => {
    defineEnv({ STACKS_PROBE_UPLOAD: { validation: { name: 'string' } as never, default: 'true' } } as never)
    set('STACKS_PROBE_UPLOAD', 'false')
    expect((env as Record<string, unknown>).STACKS_PROBE_UPLOAD).toBe('false')
    // Undeclared, it is still a boolean.
    set('STACKS_PROBE_UNDECLARED_FLAG', 'false')
    expect((env as Record<string, unknown>).STACKS_PROBE_UNDECLARED_FLAG).toBe(false)
  })

  it('leaves a declared number that is not numeric alone', () => {
    set('PORT_API', 'auto')
    expect(env.PORT_API as unknown).toBe('auto')
  })
})

describe('an app process that never imports config/env.ts', () => {
  it('still reads its schema.number() variables as numbers', () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs') as typeof import('node:fs')
    const { join } = require('node:path') as typeof import('node:path')
    const { tmpdir } = require('node:os') as typeof import('node:os')
    const src = new URL('../src/index.ts', import.meta.url).pathname
    const app = mkdtempSync(join(tmpdir(), 'stacks-env-schema-'))
    try {
      mkdirSync(join(app, 'config'))
      writeFileSync(join(app, 'package.json'), '{"name":"app"}')
      writeFileSync(join(app, 'config', 'env.ts'), `import { defineEnv } from ${JSON.stringify(src)}\nexport default defineEnv({ APP_SEARCH_DEADLINE_MS: { validation: { name: 'number' } as any, default: 50 } })\n`)
      writeFileSync(join(app, 'read.ts'), `import { env } from ${JSON.stringify(src)}\nconst v = (env as any).APP_SEARCH_DEADLINE_MS\nconsole.log(typeof v, v)\n`)
      const run = Bun.spawnSync(['bun', '--no-env-file', 'read.ts'], { cwd: app, env: { ...process.env, APP_SEARCH_DEADLINE_MS: '70' } })
      expect(run.stdout.toString().trim()).toBe('number 70')
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})

it('respects string and enum declarations even for names ending in a numeric suffix', () => {
  defineEnv({
    STACKS_PROBE_PRINT_SIZE: { validation: { name: 'string' } },
    STACKS_PROBE_RUN_LIMIT: { validation: { name: 'enum' } },
  } as never)
  set('STACKS_PROBE_PRINT_SIZE', '12')
  set('STACKS_PROBE_RUN_LIMIT', '0')
  expect((env as Record<string, unknown>).STACKS_PROBE_PRINT_SIZE).toBe('12')
  expect((env as Record<string, unknown>).STACKS_PROBE_RUN_LIMIT).toBe('0')
})

it('uses the latest declaration when a schema is reloaded', () => {
  const probe = env as Record<string, unknown>
  defineEnv({ STACKS_PROBE_UNIT: { validation: { name: 'number' } } } as never)
  set('STACKS_PROBE_UNIT', '007')
  expect(probe.STACKS_PROBE_UNIT).toBe(7)
  defineEnv({ STACKS_PROBE_UNIT: { validation: { name: 'string' } } } as never)
  expect(probe.STACKS_PROBE_UNIT).toBe('007')
  defineEnv({ STACKS_PROBE_UNIT: { validation: { name: 'boolean' } } } as never)
  set('STACKS_PROBE_UNIT', 'false')
  expect(probe.STACKS_PROBE_UNIT).toBe(false)
})
