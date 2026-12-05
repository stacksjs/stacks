import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cli } from '@stacksjs/cli'
import { commandInventoryEntry } from '../src/commands/list'
import { loadCommand } from '../src/lazy-commands'

const COMMANDS_DIR = join(import.meta.dir, '../src/commands')

const HEAVY_BARRELS = new Set([
  '@stacksjs/actions',
  '@stacksjs/ai',
  '@stacksjs/cloud',
  '@stacksjs/config',
  '@stacksjs/database',
  '@stacksjs/dns',
  '@stacksjs/httx',
  '@stacksjs/router',
  '@stacksjs/storage',
  '@stacksjs/ts-cloud',
])

const LAZY_COMMAND_FILES = [
  'about.ts',
  'add.ts',
  'ai-access.ts',
  'cloud.ts',
  'commit.ts',
  'deploy-cli.ts',
  'dns.ts',
  'doctor.ts',
  'domains.ts',
  'email.ts',
  'generate.ts',
  'http.ts',
  'server.ts',
  'setup.ts',
  'stacks.ts',
]

describe('buddy CLI lazy runtime imports', () => {
  it('keeps heavy framework barrels out of top-level runtime imports in lazy command modules', () => {
    const transpiler = new Bun.Transpiler({ loader: 'ts' })
    const violations: string[] = []

    for (const file of LAZY_COMMAND_FILES) {
      const source = readFileSync(join(COMMANDS_DIR, file), 'utf8')
      const imports = transpiler.scanImports(source)
      for (const imp of imports) {
        if (imp.kind === 'import-statement' && HEAVY_BARRELS.has(imp.path)) {
          violations.push(`${file} eagerly imports ${imp.path}`)
        }
      }
    }

    expect(violations).toEqual([])
  })

  it('registers all lazy-optimized commands cleanly on a CLI instance', async () => {
    const buddy = cli('buddy')
    const commands = [
      'about',
      'add',
      'ai:access',
      'cloud',
      'commit',
      'deploy',
      'deploy:rollback',
      'dns',
      'doctor',
      'domains',
      'email',
      'generate',
      'http',
      'server:flash',
      'setup',
      'stack',
    ]

    for (const cmd of commands) {
      const loaded = await loadCommand(cmd, buddy, true)
      expect(loaded, `failed to load "${cmd}"`).toBe(true)
    }

    const registered = new Set(buddy.commands.map(c => commandInventoryEntry(c).name))
    expect(registered.has('add')).toBe(true)
    expect(registered.has('about')).toBe(true)
    expect(registered.has('ai:access')).toBe(true)
    expect(registered.has('cloud')).toBe(true)
    expect(registered.has('deploy')).toBe(true)
    expect(registered.has('deploy:rollback')).toBe(true)
    expect(registered.has('deploy:preview')).toBe(true)
    expect(registered.has('email:verify')).toBe(true)
    expect(registered.has('http')).toBe(true)
  })
})
