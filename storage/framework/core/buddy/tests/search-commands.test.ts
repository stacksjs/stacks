import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function run(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures/search-commands.ts'), ...args], {
    cwd: join(import.meta.dir, '../../../../..'),
    env: { ...process.env, APP_ENV: 'test', NODE_ENV: 'test' },
    stdout: 'pipe', stderr: 'pipe', timeout: 20000,
  })
  const output = result.stdout.toString() + result.stderr.toString()
  const line = result.stdout.toString().split('\n').find(value => value.startsWith('{"call":'))
  return { code: result.exitCode, output, call: line ? JSON.parse(line) : undefined }
}

for (const command of ['search-engine:update', 'search-engine:settings']) {
  test(`${command} accepts an omitted model through the actual CLI parser`, () => {
    const result = run(command)
    expect(result.code, result.output).toBe(0)
    expect(result.call?.call).toBe('runAction')
    expect(result.call?.options.model).toBeUndefined()
  }, 25000)

  test(`${command} forwards an explicit model and refuses a valueless flag`, () => {
    const selected = run(command, '--model', 'User')
    expect(selected.code, selected.output).toBe(0)
    expect(selected.call?.options.model).toBe('User')
    const missing = run(command, '--model')
    expect(missing.code).not.toBe(0)
    expect(missing.call).toBeUndefined()
    expect(missing.output).toContain('requires a value')
  }, 45000)
}

function status(healthy: boolean, ...args: string[]) {
  const command = args[0] === 'streets' ? ['search:import', ...args] : ['search:status', ...args]
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'fixtures/search-status.ts'), ...command], {
    cwd: join(import.meta.dir, '../../../../..'),
    env: { ...process.env, APP_ENV: 'test', NODE_ENV: 'test', FAKE_SEARCH_HEALTHY: healthy ? '1' : '0' },
    stdout: 'pipe', stderr: 'pipe', timeout: 20000,
  })
  return { code: result.exitCode, stdout: result.stdout.toString(), output: result.stdout.toString() + result.stderr.toString() }
}

test('search:status prints health, memory and documents per index, and exits 0 when healthy', () => {
  const result = status(true)
  expect(result.code, result.output).toBe(0)
  expect(result.stdout).toContain('Health   ok')
  expect(result.stdout).toContain('Memory   3.0 MiB')
  expect(result.stdout).toMatch(/streets\s+12/)
}, 25000)

test('search:status exits non-zero and says why when the engine is not ready', () => {
  const result = status(false)
  expect(result.code).not.toBe(0)
  expect(result.stdout).toContain('UNHEALTHY (HTTP 503 (still loading or not ready))')
  expect(result.stdout).not.toContain('Memory')
}, 25000)

test('search:reindex --swap dispatches the build-then-swap action with its flags', () => {
  const result = run('search:reindex', 'Street', '--swap', '--keep-previous')
  expect(result.code, result.output).toBe(0)
  expect(result.call?.action).toBe('search/reindex-swap')
  expect(result.call?.options).toMatchObject({ model: 'Street', swap: true, keepPrevious: true })
}, 25000)

test('search:reindex without --swap keeps the in-place import, and refuses swap-only flags', () => {
  const plain = run('search:reindex', 'Street')
  expect(plain.call?.action).toBe('search/import')
  const misused = run('search:reindex', 'Street', '--keep-previous')
  expect(misused.code).not.toBe(0)
  expect(misused.call).toBeUndefined()
}, 45000)

test('search:import streams the file to the engine and exits non-zero when documents were refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-search-import-'))
  try {
    const good = join(dir, 'good.jsonl')
    writeFileSync(good, '{"id":1}\n{"id":2}\n')
    const ok = status(true, 'streets', good, '--batch-size', '50')
    expect(ok.code, ok.output).toBe(0)
    expect(ok.stdout).toContain('"batchSize":50')
    expect(ok.output).toContain('2 imported, 0 failed')

    const bad = join(dir, 'bad.jsonl')
    writeFileSync(bad, '{"id":1}\nnot json\n')
    const result = status(true, 'streets', bad)
    expect(result.code).not.toBe(0)
    expect(result.output).toContain('1 imported, 1 failed')
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 45000)
