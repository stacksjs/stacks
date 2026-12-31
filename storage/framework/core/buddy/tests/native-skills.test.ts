import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CATALOG_LINE_LIMIT, nativePackageCatalog, renderDriverCapabilities, renderNativeCatalog } from '../src/commands/docs/native-skills'

const root = new URL('../../../../../', import.meta.url).pathname
const skillRoot = join(root, 'storage/framework/defaults/ai/skills')

describe('native skill discovery coverage', () => {
  it('covers every core package with a real skill and source pointer', () => {
    const packages = nativePackageCatalog()
    expect(packages.length).toBeGreaterThan(80)

    for (const entry of packages) {
      expect(existsSync(join(root, entry.skillPath))).toBe(true)
      expect(existsSync(join(root, entry.entry))).toBe(true)
      for (const path of [...entry.dependencies, ...entry.tests])
        expect(existsSync(join(root, path))).toBe(true)
    }

    expect(packages.find(entry => entry.name === '@stacksjs/forms')?.skill).toBe('stacks-forms')
    expect(packages.find(entry => entry.name === '@stacksjs/action-runner')?.skill).toBe('stacks-action-runner')
  })

  it('fails when a new package has no task guidance instead of silently omitting it', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'stacks-native-coverage-'))

    try {
      const packageRoot = join(fixture, 'storage/framework/core/new-native-package')
      mkdirSync(packageRoot, { recursive: true })
      writeFileSync(join(packageRoot, 'package.json'), '{"name":"@stacksjs/new-native-package"}')
      expect(() => nativePackageCatalog(fixture)).toThrow('needs a skill')
    }
    finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })

  /**
   * The catalog used to state a test count per package, so any new test file
   * made it stale and four in ten commits that touched it changed only a number.
   * Adding a test must leave it alone; adding an export must not.
   */
  it('changes with the exported surface and never with the test files', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'stacks-native-stable-'))

    try {
      const packageRoot = join(fixture, 'storage/framework/core/widgets')
      const entry = join(packageRoot, 'src/index.ts')
      mkdirSync(join(packageRoot, 'src'), { recursive: true })
      mkdirSync(join(packageRoot, 'tests'), { recursive: true })
      mkdirSync(join(packageRoot, 'skills/stacks-widgets'), { recursive: true })
      writeFileSync(join(packageRoot, 'package.json'), '{"name":"@stacksjs/widgets"}')
      writeFileSync(join(packageRoot, 'skills/stacks-widgets/SKILL.md'), '')
      writeFileSync(entry, 'export const alpha = 1\n')
      const before = renderNativeCatalog(fixture)

      writeFileSync(join(packageRoot, 'tests/widgets.test.ts'), '')
      expect(renderNativeCatalog(fixture)).toBe(before)

      writeFileSync(entry, 'export const alpha = 1\nexport const beta = 2\n')
      expect(renderNativeCatalog(fixture)).toContain('widgets exports: alpha, beta')

      writeFileSync(entry, 'export const __first = 1\nexport const __second = 2\n')
      expect(renderNativeCatalog(fixture)).toContain('widgets exports: `__first`, `__second`')
    }
    finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })

  it('names the package on every line, and keeps each line short enough to search', () => {
    const catalog = renderNativeCatalog()
    const names = nativePackageCatalog().map(entry => entry.name.replace('@stacksjs/', ''))
    const body = catalog.slice(catalog.indexOf('\n## ')).split('\n').filter(line => line && !line.startsWith('## '))
    expect(body.filter(line => !names.some(name => line.startsWith(`${name} `)))).toEqual([])
    expect(body.filter(line => line.length > CATALOG_LINE_LIMIT)).toEqual([])
  })

  it('keeps generated guidance current with real source exports and driver evidence', () => {
    expect(readFileSync(join(skillRoot, 'stacks-native/CATALOG.md'), 'utf8')).toBe(renderNativeCatalog())
    const drivers = renderDriverCapabilities()
    expect(readFileSync(join(skillRoot, 'stacks-native/CAPABILITIES.md'), 'utf8')).toBe(drivers)
    expect(drivers).toContain('## queue: sqs\n\nStatus: **partial**')
    expect(drivers).toContain('## queue: beanstalkd\n\nStatus: **unsupported**')
    expect(drivers).toContain('## storage: azure\n\nStatus: **partial**')
    expect(drivers).toContain('not a live container round trip')
  })

  it('stacks-native agrees with the runtime registry about what needs an import', () => {
    const skill = readFileSync(join(skillRoot, 'stacks-native/SKILL.md'), 'utf8')
    const runtime = readFileSync(join(root, 'storage/framework/auto-imports/RUNTIME.md'), 'utf8')
    const server = runtime.slice(runtime.indexOf('## Server after Stacks boot'), runtime.indexOf('## STX client scripts'))
    const names = (text: string) => [...text.matchAll(/`([A-Za-z]+)`/g)].map(match => match[1]!)
    const line = (label: string) => skill.split('\n').find(entry => entry.includes(label))!

    const bare = names(line('**Server globals').split('plus `resources')[0]!)
    expect(bare.length).toBeGreaterThan(20)
    expect(bare.filter(name => !names(server).includes(name))).toEqual([])

    // `Job` is a global model, and the queue's `Job` is the import being asked for.
    const imported = names(line('**Always import explicitly').split('`Job` from')[0]!)
    expect(imported.length).toBeGreaterThan(5)
    expect(imported.filter(name => names(server).includes(name))).toEqual([])
  })
})
