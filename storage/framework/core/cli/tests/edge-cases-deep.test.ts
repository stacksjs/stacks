import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  align,
  ansi256,
  box,
  buddyOptionArgs,
  colorize,
  discoverCommandFiles,
  formatTable,
  getColor,
  parseArgv,
  parseOptions,
  progress,
  resolveCommands,
  stripAnsi,
  table,
  trueColor,
} from '../src/index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-cli-deep-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@stacksjs/cli deep edge cases', () => {
  test('parseArgv stops parsing flags after "--", preserves bare "-", and blocks prototype pollution', () => {
    const res = parseArgv([
      'run',
      '-',
      '--__proto__=polluted',
      '--constructor=evil',
      '--prototype=bad',
      '--port=3000',
      '--',
      '--not-a-flag',
      '-xyz',
      'tail',
    ])

    expect(res.args).toEqual(['run', '-', '--not-a-flag', '-xyz', 'tail'])
    expect(res.options).toEqual({ port: 3000 })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.hasOwn(res.options, '__proto__')).toBe(false)
    expect(Object.hasOwn(res.options, 'constructor')).toBe(false)
    expect(Object.hasOwn(res.options, 'prototype')).toBe(false)
  })

  test('parseArgv does not truncate semver, ISO dates, or suffixed strings to numbers', () => {
    const res = parseArgv([
      '--version=10.2.3',
      '--since=2026-06-01',
      '--size=300px',
      '--address=123 Main St',
      '--count=42',
      '--ratio=-3.5',
      '--sci=1e3',
      '--inf=Infinity',
      '--flag=true',
      '--off=false',
    ])

    expect(res.options.version).toBe('10.2.3')
    expect(res.options.since).toBe('2026-06-01')
    expect(res.options.size).toBe('300px')
    expect(res.options.address).toBe('123 Main St')
    expect(res.options.count).toBe(42)
    expect(res.options.ratio).toBe(-3.5)
    expect(res.options.sci).toBe(1000)
    expect(res.options.inf).toBe('Infinity')
    expect(res.options.flag).toBe(true)
    expect(res.options.off).toBe(false)

    // coerceValues: false preserves raw strings
    const raw = parseArgv(['--id=0042', '--active=true'], { coerceValues: false })
    expect(raw.options.id).toBe('0042')
    expect(raw.options.active).toBe('true')
  })

  test('parseOptions blocks prototype keys and stops at "--"', () => {
    const origArgv = process.argv
    try {
      process.argv = ['bun', 'script.ts', '--__proto__', 'polluted', '--constructor', 'evil', '--dry-run', '--', '--verbose']
      const opts = parseOptions()
      expect(opts.dryRun).toBe(true)
      expect(opts.verbose).toBe(false)
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(Object.hasOwn(opts, '__proto__')).toBe(false)
      expect(Object.hasOwn(opts, 'constructor')).toBe(false)
    }
    finally {
      process.argv = origArgv
    }
  })

  test('buddyOptionArgs preserves spaces in values and omits non-flag/falsy/non-primitive options', () => {
    const args = buddyOptionArgs({
      '--': ['extra'],
      _: ['pos'],
      forwardSignals: true,
      dryRun: false,
      empty: undefined,
      nil: null,
      nested: { a: 1 },
      fn: () => {},
      sym: Symbol('x'),
      force: true,
      address: '12 St James Sq',
      port: 0,
    })

    expect(args).toEqual(['--force', '--address', '12 St James Sq', '--port', '0'])
  })

  test('getColor, colorize, ansi256, and trueColor handle prototype names and NaN/Infinity safely', () => {
    expect(getColor('toString')('hello')).toBe('hello')
    expect(getColor('constructor')('hello')).toBe('hello')
    expect(colorize('world', 'valueOf')).toBe('world')

    const c1 = ansi256(Number.NaN)('x')
    const c2 = ansi256(Number.POSITIVE_INFINITY)('x')
    const c3 = trueColor(Number.NaN, -10, Number.POSITIVE_INFINITY)('x')
    expect(c1).not.toContain('NaN')
    expect(c2).not.toContain('Infinity')
    expect(c3).not.toContain('NaN')
    expect(stripAnsi(c1)).toBe('x')
    expect(stripAnsi(c3)).toBe('x')
  })

  test('align and box handle NaN, Infinity, invalid borderStyle, ANSI codes, and emoji titles without throwing', () => {
    expect(align('hi', Number.POSITIVE_INFINITY)).toBe('hi')
    expect(align('hi', Number.NaN)).toBe('hi')
    expect(align('hi', -5)).toBe('hi')
    expect(align('hi', 6.9, 'right')).toBe('    hi')

    const b1 = box('hello', { padding: Number.NaN, margin: Number.POSITIVE_INFINITY, borderStyle: 'invalid' as any })
    expect(b1).toContain('┌───────┐')
    expect(b1).toContain('│ hello │')
    expect(b1).toContain('└───────┘')

    // Emoji title must not split surrogate pairs when truncated
    const b2 = box('ab', { padding: 1, title: '🚀🚀🚀🚀' })
    expect(b2.includes('\uFFFD')).toBe(false)
    for (const ch of b2) {
      const code = ch.charCodeAt(0)
      // Check no lone surrogate
      expect(code < 0xD800 || code > 0xDFFF || b2.includes('🚀')).toBe(true)
    }
  })

  test('formatTable and table handle prototype column keys, NaN/Infinity padding, empty data, and multiline cells', () => {
    expect(formatTable([], [])).toBe('')
    const rendered = formatTable(['Name', 'Bio'], [['Alice', 'line1\nline2']], {
      border: 'ascii',
      padding: Number.NaN,
    })
    expect(rendered).toContain('+-------+-------------+')
    expect(rendered).toContain('| Alice | line1 line2 |')

    const infPad = formatTable(['A'], [['1']], { padding: Number.POSITIVE_INFINITY })
    expect(infPad).toContain('│ 1 │')

    const protoTable = table([{ name: 'Alice' }], { columns: ['name', 'toString', 'constructor'] })
    expect(protoTable).not.toContain('[native code]')
    expect(protoTable.split('\n')[2]).toBe('Alice')
  })

  test('progress ignores NaN updates, clamps Infinity, sanitizes invalid width, and blocks prototype format tokens', () => {
    const origLog = console.log
    const origCi = process.env.CI
    const lines: string[] = []
    process.env.CI = '1'
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }

    try {
      const bar = progress({
        total: 10,
        width: -5,
        format: '{bar} {percentage}% {toString} {unknown}',
      })
      bar.start()
      bar.update(Number.NaN)
      expect(bar.value).toBe(0)

      bar.update(Number.POSITIVE_INFINITY)
      expect(bar.value).toBe(10)

      bar.update(Number.NEGATIVE_INFINITY)
      expect(bar.value).toBe(0)

      bar.finish()
      expect(bar.value).toBe(10)
      expect(lines.length).toBeGreaterThan(0)
      expect(lines.every(l => !l.includes('NaN'))).toBe(true)
      expect(lines.every(l => !l.includes('[native code]'))).toBe(true)
      expect(lines.some(l => l.includes('{toString}') && l.includes('{unknown}'))).toBe(true)

      const floatWidthBar = progress({ total: 10, width: 10.7 })
      floatWidthBar.finish()
      expect(floatWidthBar.value).toBe(10)
    }
    finally {
      console.log = origLog
      if (origCi === undefined)
        delete process.env.CI
      else
        process.env.CI = origCi
    }
  })

  test('discoverCommandFiles and resolveCommands skip test/spec/bench/d.ts/underscore/dot files and missing registry targets', async () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, 'Admin'), { recursive: true })
    mkdirSync(join(dir, '.hidden'), { recursive: true })
    mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true })

    writeFileSync(join(dir, 'Deploy.ts'), 'export default () => {}\n')
    writeFileSync(join(dir, 'Admin/Sync.ts'), 'export default () => {}\n')
    writeFileSync(join(dir, '_Helper.ts'), 'export default () => {}\n')
    writeFileSync(join(dir, 'Deploy.test.ts'), 'export {}\n')
    writeFileSync(join(dir, 'Deploy.spec.ts'), 'export {}\n')
    writeFileSync(join(dir, 'Deploy.d.ts'), 'export {}\n')
    writeFileSync(join(dir, '.hidden/Secret.ts'), 'export default () => {}\n')
    writeFileSync(join(dir, 'node_modules/pkg/Ignored.ts'), 'export default () => {}\n')

    expect(discoverCommandFiles(join(dir, 'missing'))).toEqual([])
    expect(discoverCommandFiles(dir)).toEqual(['Admin/Sync', 'Deploy'])

    const resolved = await resolveCommands({
      commandsDir: dir,
      registry: {
        'ghost': 'DoesNotExist',
        'deploy': { file: 'Deploy', aliases: ['d'], enabled: false },
      },
    })

    expect(resolved.map(r => r.file)).toEqual(['Deploy', 'Admin/Sync'])
    expect(resolved[0]?.enabled).toBe(false)
    expect(resolved[0]?.aliases).toEqual(['d'])
    expect(resolved[1]?.source).toBe('auto')
  })
})
