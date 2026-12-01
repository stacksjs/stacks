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
