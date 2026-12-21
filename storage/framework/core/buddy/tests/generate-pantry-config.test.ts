// `buddy generate:pantry-config` (and `buddy generate --pantry`) used to call a
// stub that logged "Successfully generated ./pantry.yaml" and wrote nothing, so
// a config/deps.ts change could only reach deps.yaml through a full `buddy setup`.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { optimizePantryDeps } from '../src/commands/setup'

const source = readFileSync(join(import.meta.dir, '../src/commands/generate.ts'), 'utf8')

describe('generate:pantry-config writes deps.yaml', () => {
  test('both entry points call the real generator', () => {
    expect(source).not.toContain('generatePantryConfig')
    expect(source).toContain('optimizePantryDeps(projectPath())')
    expect(source).toMatch(/if \(options\.pantry\)\s+process\.exit\(await regeneratePantryDeps\(\)\)/)
  })

  test('the generator it calls writes a dependency added to config/deps.ts', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'pantry-config-'))
    try {
      mkdirSync(join(cwd, 'config'))
      writeFileSync(join(cwd, 'config/deps.ts'), `export const config = { dependencies: { bun: '1.4.4', 'duckdb.org': '^1.4.0' } }\n`)
      expect(await optimizePantryDeps(cwd)).toBeTrue()
      expect(existsSync(join(cwd, 'deps.yaml'))).toBeTrue()
      expect(readFileSync(join(cwd, 'deps.yaml'), 'utf8')).toContain('duckdb.org: ^1.4.0')
    }
    finally { rmSync(cwd, { recursive: true, force: true }) }
  })
})

describe('a pantry service group', () => {
  async function generate(env: string, deps: string): Promise<string> {
    const cwd = mkdtempSync(join(tmpdir(), 'pantry-groups-'))
    try {
      mkdirSync(join(cwd, 'config'))
      writeFileSync(join(cwd, '.env'), env)
      writeFileSync(join(cwd, 'config/deps.ts'), deps)
      expect(await optimizePantryDeps(cwd)).toBeTrue()
      return readFileSync(join(cwd, 'deps.yaml'), 'utf8')
    }
    finally { rmSync(cwd, { recursive: true, force: true }) }
  }

  test('keeps a second database it names, beside the one DB_CONNECTION selects', async () => {
    const yaml = await generate('DB_CONNECTION=sqlite\n', `export const config = { dependencies: { sqlite: '^3.47.2' }, services: { groups: { test: ['postgres'] } } }\n`)
    expect(yaml).toContain('  sqlite: ^3.47.2')
    expect(yaml).toContain('  postgresql.org: ^17.10')
    // Named in a group, so it starts on demand, not by itself.
    expect(yaml).not.toContain('autoStart')
    expect(yaml.trimEnd().endsWith('  groups:\n    test:\n      - postgres')).toBeTrue()
  })

  test('keeps the version the project declared for that database', async () => {
    const yaml = await generate('DB_CONNECTION=sqlite\n', `export const config = { dependencies: { sqlite: '^3.47.2', 'postgresql.org': '^17.12' }, services: { groups: { test: ['postgres'] } } }\n`)
    expect(yaml).toContain('  postgresql.org: ^17.12')
    expect(yaml).not.toContain('^17.10')
  })

  test('still drops an engine no group names', async () => {
    const yaml = await generate('DB_CONNECTION=postgres\n', `export const config = { dependencies: { sqlite: '^3.47.2' }, services: { groups: { test: ['redis'] } } }\n`)
    expect(yaml).not.toContain('sqlite')
    expect(yaml).toContain('postgresql.org')
  })

  test('is written after the other services keys', async () => {
    const yaml = await generate('DB_CONNECTION=postgres\n', `export const config = { dependencies: {}, services: { define: { worker: { command: 'bun run worker' } }, groups: { test: ['postgres'] } } }\n`)
    const order = ['autoStart:', 'define:', 'groups:'].map(key => yaml.indexOf(`  ${key}`))
    expect(order.every(index => index > 0)).toBeTrue()
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })
})
