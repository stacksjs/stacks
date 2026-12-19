import { describe, expect, it } from 'bun:test'
import { exec } from '../src/exec'
import { spawnOwnedProcess } from '../src/owned-process'
import { parseArgv, parseOptions } from '../src/parse'
import { listSignalHandlers, offSignal, onSignal } from '../src/signals'

describe('CLI hardening: owned-process stop latency, signal disposal, parse, and exec stdin', () => {
  it('spawnOwnedProcess().stop() exits promptly when the child exits on SIGTERM instead of sleeping full stopGraceMs', async () => {
    const proc = spawnOwnedProcess(
      [process.execPath, '-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 10000)'],
      { stopGraceMs: 8000, stdout: 'ignore', stderr: 'ignore' },
    )
    await proc.started
    // Give the child a moment to install its SIGTERM handler
    await Bun.sleep(60)
    const t0 = performance.now()
    await proc.stop()
    const elapsed = performance.now() - t0
    expect(elapsed).toBeLessThan(2000)
  })

  it('onSignal attaches OS listeners while handlers exist and detaches them on disposal', () => {
    const baseSigint = process.listenerCount('SIGINT')
    const baseSigterm = process.listenerCount('SIGTERM')

    const disposeA = onSignal('audit-a', () => {})
    const disposeB = onSignal('audit-b', () => {})
    expect(listSignalHandlers()).toContain('audit-a')
    expect(listSignalHandlers()).toContain('audit-b')
    expect(process.listenerCount('SIGINT')).toBe(baseSigint + 1)
    expect(process.listenerCount('SIGTERM')).toBe(baseSigterm + 1)

    disposeA()
    expect(process.listenerCount('SIGINT')).toBe(baseSigint + 1)

    offSignal('audit-b')
    expect(listSignalHandlers()).toEqual([])
    expect(process.listenerCount('SIGINT')).toBe(baseSigint)
    expect(process.listenerCount('SIGTERM')).toBe(baseSigterm)
    disposeB()
  })

  it('parseArgv coerces space-separated long options and parseOptions supports --key=val and short flags', () => {
    const res = parseArgv(['--count', '42', '--enabled', 'true'])
    expect(res.options.count).toBe(42)
    expect(res.options.enabled).toBe(true)

    const orig = process.argv
    try {
      process.argv = ['bun', 'script.ts', '--port=3005', '--dry-run', '-v']
      const opts = parseOptions()
      expect(opts.port).toBe('3005')
      expect(opts.dryRun).toBe(true)
    }
    finally {
      process.argv = orig
    }
  })

  it('exec() closes piped stdin even when input is empty string ""', async () => {
    const res = await exec(
      [process.execPath, '-e', 'const chunks = []; for await (const c of Bun.stdin.stream()) chunks.push(c); console.log("eof:" + chunks.length)'],
      { stdin: 'pipe', input: '', stdout: 'pipe', stderr: 'pipe', timeoutMs: 3000 },
    )
    expect(res.isOk).toBe(true)
    if (res.isOk) {
      const out = await new Response(res.value.stdout).text()
      expect(out.trim()).toBe('eof:0')
    }
  })
})

it('recognizes negative numbers as values or positional arguments instead of short flags', () => {
  const tokens = ['-3', '--offset', '-2.5e-3', '-n', '-12', '--verbose']
  expect(parseArgv(tokens)).toEqual({
    args: ['-3'],
    options: { offset: -0.0025, n: -12, verbose: true },
  })
  expect(parseArgv(tokens, { coerceValues: false }).options.n).toBe('-12')
  const original = process.argv
  try {
    process.argv = ['bun', 'script.ts', ...tokens]
    expect(parseOptions().offset).toBe('-2.5e-3')
  }
  finally {
    process.argv = original
  }
})

it('keeps a renewed cleanup registration when an older disposer runs', () => {
  const cleanup = () => {}
  const previous = onSignal('renewed', cleanup)
  const current = onSignal('renewed', cleanup)
  try {
    previous()
    expect(listSignalHandlers()).toContain('renewed')
  }
  finally {
    current()
  }
})
