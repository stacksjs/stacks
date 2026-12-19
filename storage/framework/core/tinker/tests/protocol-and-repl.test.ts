import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFrameReader } from '../src/protocol'
import { redactConfigValue } from '../src/session'

async function runInSubprocess(script: string, cwd = mkdtempSync(join(tmpdir(), 'tinker-ext-'))): Promise<{ out: string, err: string, code: number, cwd: string }> {
  const entry = join(mkdtempSync(join(tmpdir(), 'tinker-entry-')), 'entry.ts')
  writeFileSync(entry, `import { createTinkerSession } from ${JSON.stringify(join(import.meta.dir, '../src/session.ts'))}
import { serveTinker } from ${JSON.stringify(join(import.meta.dir, '../src/protocol.ts'))}
import { buildReplCompleter, executeReplDotCommand, readHistory, appendHistory, startTinker } from ${JSON.stringify(join(import.meta.dir, '../src/index.ts'))}
import { writeSync } from 'node:fs'
const say = (value: unknown) => writeSync(1, JSON.stringify(value) + '\\n')
${script}
`)
  const proc = Bun.spawn([process.execPath, entry], { cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  proc.stdin.end()
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code, cwd }
}

const parsedLines = (out: string): any[] => out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))

describe('tinker protocol extensions & session methods', () => {
  test('driver & panels ops discover .tinkerbelle/driver.ts, boot, merge globals, and return App/Runtime/driver panels', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'tinker-drv-'))
    mkdirSync(join(cwd, '.tinkerbelle'), { recursive: true })
    writeFileSync(join(cwd, '.tinkerbelle/driver.ts'), `
let bootedCount = 0
export default {
  name: 'ShopDriver',
  async boot() {
    bootedCount++
  },
  globals: () => ({
    shopHelper: (n: number) => n * 3,
    bootedCountRef: () => bootedCount,
  }),
  panels: async () => [{
    title: 'Sales',
    sections: [{ title: 'Today', rows: [['Orders', 42], ['Revenue', '$1200']] }],
  }],
}
`)

    const { out, err, code } = await runInSubprocess(`
const requests = [
  JSON.stringify({ op: 'driver', id: 'd1' }),
  JSON.stringify({ op: 'eval', id: 'e1', code: 'shopHelper(14)' }),
  JSON.stringify({ op: 'panels', id: 'p1' }),
  JSON.stringify({ op: 'exit' }),
].join('\\n') + '\\n'
const frames: any[] = []
await serveTinker({
  boot: false,
  config: {
    app: { name: 'StacksShop', env: 'local', url: 'http://localhost:3000', debug: true },
    database: { default: 'sqlite' },
    cache: { driver: 'memory' },
  },
  input: (async function* () { yield new TextEncoder().encode(requests) })(),
  write: text => frames.push(JSON.parse(text.slice(1))),
})
say(frames)
`, cwd)

    expect(code, err).toBe(0)
    const frames = parsedLines(out)[0] as any[]
    const driverFrame = frames.find(f => f.type === 'driver' && f.id === 'd1')
    expect(driverFrame.driver).toMatchObject({ name: 'ShopDriver', hasPanels: true })
    expect(driverFrame.driver.path).toContain('.tinkerbelle/driver.ts')

    const evalFrame = frames.find(f => f.type === 'result' && f.id === 'e1')
    expect(evalFrame.value).toEqual({ t: 'number', v: 42 })

    const panelsFrame = frames.find(f => f.type === 'panels' && f.id === 'p1')
    expect(panelsFrame.panels.map((p: any) => p.title)).toEqual(['App', 'Runtime', 'Sales'])
    expect(panelsFrame.panels[0].sections[0].title).toBe('Application')
    expect(panelsFrame.panels[0].sections[1].title).toBe('Services')
    expect(panelsFrame.panels[2]).toEqual({
      title: 'Sales',
      sections: [{ title: 'Today', rows: [['Orders', '42'], ['Revenue', '$1200']] }],
    })
  })

  test('driver op returns null when no .tinkerbelle driver exists', async () => {
    const { out, code } = await runInSubprocess(`
const s = await createTinkerSession({ boot: false })
const info = await s.loadDriver()
say({ info })
`)
    expect(code).toBe(0)
    expect(parsedLines(out)[0]).toEqual({ info: null })
  })

  test('routes, schema, sql, and config ops work over wire protocol with secret redaction', async () => {
    const { out, err, code } = await runInSubprocess(`
import { Database } from 'bun:sqlite'
const db = new Database(':memory:')
db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, role TEXT)')
db.exec("INSERT INTO users (email, role) VALUES ('ada@example.com', 'admin'), ('grace@example.com', 'member')")

const requests = [
  JSON.stringify({ op: 'routes', id: 'r1' }),
  JSON.stringify({ op: 'schema', id: 's1' }),
  JSON.stringify({ op: 'sql', id: 'q1', query: 'SELECT email, role FROM users WHERE role = ?', params: ['admin'] }),
  JSON.stringify({ op: 'config', id: 'c1', section: 'database' }),
  JSON.stringify({ op: 'config', id: 'c2', section: 'database.password' }),
  JSON.stringify({ op: 'exit' }),
].join('\\n') + '\\n'

const frames: any[] = []
await serveTinker({
  boot: false,
  db,
  routes: [
    { method: 'GET', path: '/api/users', name: 'users.index', middleware: ['auth'] },
    { method: 'POST', path: '/api/users', name: 'users.store' },
  ],
  config: {
    database: {
      default: 'sqlite',
      password: 'super-secret-password',
      url: 'postgres://admin:topsecret@db.local:5432/app',
      primaryKey: 'id',
    },
  },
  input: (async function* () { yield new TextEncoder().encode(requests) })(),
  write: text => frames.push(JSON.parse(text.slice(1))),
})
db.close()
say(frames)
`)

    expect(code, err).toBe(0)
    const frames = parsedLines(out)[0] as any[]

    const routesFrame = frames.find(f => f.type === 'routes' && f.id === 'r1')
    expect(routesFrame.routes).toEqual([
      { method: 'GET', path: '/api/users', name: 'users.index', middleware: ['auth'] },
      { method: 'POST', path: '/api/users', name: 'users.store' },
    ])

    const schemaFrame = frames.find(f => f.type === 'schema' && f.id === 's1')
    expect(schemaFrame.tables).toHaveLength(1)
    expect(schemaFrame.tables[0].name).toBe('users')
    expect(schemaFrame.tables[0].rowCount).toBe(2)
    expect(schemaFrame.tables[0].columns.map((c: any) => c.name)).toEqual(['id', 'email', 'role'])
    expect(schemaFrame.tables[0].columns[0].primaryKey).toBe(true)

    const sqlFrame = frames.find(f => f.type === 'sql' && f.id === 'q1')
    expect(sqlFrame.columns).toEqual(['email', 'role'])
    expect(sqlFrame.rows).toEqual([{ email: 'ada@example.com', role: 'admin' }])
    expect(typeof sqlFrame.durationMs).toBe('number')

    const cfgFrame = frames.find(f => f.type === 'config' && f.id === 'c1')
    expect(cfgFrame.config).toEqual({
      default: 'sqlite',
      password: '[REDACTED]',
      url: 'postgres://admin:[REDACTED]@db.local:5432/app',
      primaryKey: 'id',
    })

    const secretLeafFrame = frames.find(f => f.type === 'config' && f.id === 'c2')
    expect(secretLeafFrame.config).toBe('[REDACTED]')
  })

  test('complete and reset ops return models, model static methods, session vars, object keys, and cleanly reset vars', async () => {
    const { out, err, code } = await runInSubprocess(`
const fakeUserModel = {
  getDefinition: () => ({ name: 'User', table: 'users', primaryKey: 'id', attributes: { id: {}, email: {} } }),
  find: () => null,
}
const requests = [
  JSON.stringify({ op: 'eval', id: 'e1', code: 'const myProfile = { displayName: "Ada", stats: { score: 99 } }; myProfile.displayName' }),
  JSON.stringify({ op: 'complete', id: 'comp-var', code: 'myPro' }),
  JSON.stringify({ op: 'complete', id: 'comp-prop', code: 'myProfile.st' }),
  JSON.stringify({ op: 'complete', id: 'comp-model', code: 'User.wh' }),
  JSON.stringify({ op: 'reset', id: 'rst' }),
  JSON.stringify({ op: 'eval', id: 'e2', code: 'typeof myProfile' }),
  JSON.stringify({ op: 'eval', id: 'e3', code: 'typeof User' }),
  JSON.stringify({ op: 'exit' }),
].join('\\n') + '\\n'

const frames: any[] = []
await serveTinker({
  boot: false,
  globals: { User: fakeUserModel },
  input: (async function* () { yield new TextEncoder().encode(requests) })(),
  write: text => frames.push(JSON.parse(text.slice(1))),
})
say(frames)
`)

    expect(code, err).toBe(0)
    const frames = parsedLines(out)[0] as any[]

    const compVar = frames.find(f => f.type === 'completions' && f.id === 'comp-var')
    expect(compVar.items.some((i: any) => i.label === 'myProfile' && i.kind === 'variable')).toBe(true)

    const compProp = frames.find(f => f.type === 'completions' && f.id === 'comp-prop')
    expect(compProp.items.some((i: any) => i.label === 'stats' && i.kind === 'property')).toBe(true)

    const compModel = frames.find(f => f.type === 'completions' && f.id === 'comp-model')
    expect(compModel.items.some((i: any) => i.label === 'where' && i.kind === 'method')).toBe(true)
    expect(compModel.items.some((i: any) => i.label === 'whereIn' && i.kind === 'method')).toBe(true)

    const resetFrame = frames.find(f => f.type === 'reset' && f.id === 'rst')
    expect(resetFrame).toEqual({ type: 'reset', id: 'rst', ok: true })

    // User-declared variable was cleared, while baseline model global stays intact
    expect(frames.find(f => f.type === 'result' && f.id === 'e2').value).toEqual({ t: 'string', v: 'undefined' })
    expect(frames.find(f => f.type === 'result' && f.id === 'e3').value).toEqual({ t: 'string', v: 'object' })
  })

  test('cancel op aborts an in-flight evaluation via AbortController and emits cancelled frame', async () => {
    const entryDir = mkdtempSync(join(tmpdir(), 'tinker-cancel-'))
    const entry = join(entryDir, 'serve.ts')
    writeFileSync(entry, `import { serveTinker } from ${JSON.stringify(join(import.meta.dir, '../src/protocol.ts'))}
await serveTinker({ boot: false })
process.exit(0)
`)
    const started = performance.now()
    const proc = Bun.spawn([process.execPath, entry], { cwd: entryDir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    proc.stdin.write(`${JSON.stringify({ op: 'eval', id: 'slow', code: 'await new Promise(resolve => setTimeout(resolve, 10000))' })}\n`)
    await proc.stdin.flush()
    await Bun.sleep(100)
    proc.stdin.write(`${JSON.stringify({ op: 'cancel', id: 'slow' })}\n`)
    proc.stdin.write(`${JSON.stringify({ op: 'eval', id: 'after', code: '2 + 2' })}\n`)
    proc.stdin.write(`${JSON.stringify({ op: 'exit' })}\n`)
    proc.stdin.end()

    const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    const elapsed = performance.now() - started
    const reader = createFrameReader()
    const frames = reader.push(out).flatMap(item => 'frame' in item ? [item.frame as any] : [])

    expect(elapsed).toBeLessThan(2000)
    expect(frames.some(f => f.type === 'cancelled' && f.id === 'slow')).toBe(true)
    expect(frames.some(f => f.type === 'done' && f.id === 'slow' && f.ok === false)).toBe(true)
    expect(frames.find(f => f.type === 'result' && f.id === 'after')?.value).toEqual({ t: 'number', v: 4 })
  })

  test('redactConfigValue handles circular references and preserves non-secret keys', () => {
    const circular: Record<string, unknown> = { host: 'localhost', apiKey: 'sk-123', primaryKey: 'id' }
    circular.self = circular
    const redacted = redactConfigValue(circular) as Record<string, unknown>
    expect(redacted.host).toBe('localhost')
    expect(redacted.apiKey).toBe('[REDACTED]')
    expect(redacted.primaryKey).toBe('id')
    expect(redacted.self).toBe('[Circular]')
  })
})

describe('interactive REPL completer & dot commands', () => {
  test('buildReplCompleter completes dot commands, globals, models, and member prefixes', async () => {
    const { out, err, code } = await runInSubprocess(`
const fakePost = {
  getDefinition: () => ({ name: 'Post', table: 'posts', attributes: { id: {}, title: {} } }),
}
const s = await createTinkerSession({ boot: false, globals: { Post: fakePost } })
await s.evaluate('const userBag = { alpha: 1, beta: 2 }')
const completer = buildReplCompleter(s)
say({
  dot: completer('.sc'),
  member: completer('userBag.al'),
  model: completer('Post.fi'),
})
s.dispose()
`)
    expect(code, err).toBe(0)
    const res = parsedLines(out)[0]
    expect(res.dot).toEqual([['.schema'], '.sc'])
    expect(res.member[0]).toContain('alpha')
    expect(res.member[1]).toBe('al')
    expect(res.model[0]).toContain('find')
    expect(res.model[0]).toContain('first')
    expect(res.model[1]).toBe('fi')
  })

  test('executeReplDotCommand supports all dot commands (.models, .routes, .schema, .sql, .panels, .reset, .reload, .editor, .clear, .clear-history, .help, .exit)', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'tinker-repl-'))
    const historyFile = join(cwd, 'history.txt')
    const { out, err, code } = await runInSubprocess(`
import { Database } from 'bun:sqlite'
const db = new Database(':memory:')
db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)')
db.exec("INSERT INTO items (name) VALUES ('Widget')")

const fakeItem = { getDefinition: () => ({ name: 'Item', table: 'items', attributes: { id: {}, name: {} } }) }
const s = await createTinkerSession({
  boot: false,
  db,
  globals: { Item: fakeItem },
  routes: [{ method: 'GET', path: '/items', name: 'items.index' }],
  config: { app: { name: 'Demo', env: 'testing' } },
})
await s.evaluate('const tempVar = 123')

const config = { historyFile: ${JSON.stringify(historyFile)} }
appendHistory('1 + 1', config)

const outputs: Record<string, string> = {}
const runCmd = async (cmd: string) => {
  let buf = ''
  const outcome = await executeReplDotCommand(cmd, s, config, text => { buf += text })
  outputs[cmd] = buf
  return outcome
}

const outcomes = {
  models: await runCmd('.models'),
  routes: await runCmd('.routes'),
  schema: await runCmd('.schema items'),
  sql: await runCmd('.sql SELECT name FROM items'),
  panels: await runCmd('.panels'),
  reset: await runCmd('.reset'),
  reload: await runCmd('.reload'),
  editor: await runCmd('.editor'),
  clear: await runCmd('.clear'),
  clearHistory: await runCmd('.clear-history'),
  help: await runCmd('.help'),
  exit: await runCmd('.exit'),
}
const afterReset = (await s.evaluate('typeof tempVar')).value
const historyAfter = readHistory(config)
db.close()
s.dispose()
say({ outcomes, outputs, afterReset, historyAfter })
`, cwd)

    expect(code, err).toBe(0)
    const res = parsedLines(out)[0]
    expect(res.outcomes.editor).toBe('editor')
    expect(res.outcomes.exit).toBe('exit')
    expect(res.outputs['.models']).toContain('Item')
    expect(res.outputs['.routes']).toContain('/items')
    expect(res.outputs['.schema items']).toContain('items')
    expect(res.outputs['.schema items']).toContain('Widget' ? 'name: TEXT' : 'name')
    expect(res.outputs['.sql SELECT name FROM items']).toContain('Widget')
    expect(res.outputs['.panels']).toContain('Runtime')
    expect(res.outputs['.panels']).toContain('Demo')
    expect(res.outputs['.clear']).toContain('\x1B[2J\x1B[H')
    expect(res.outputs['.help']).toContain('.clear-history')
    expect(res.outputs['.help']).toContain('.editor')
    expect(res.afterReset).toBe('undefined')
    expect(res.historyAfter).toEqual([])
  })

  test('interactive REPL .editor mode evaluates multiline block on .end', async () => {
    const entryDir = mkdtempSync(join(tmpdir(), 'tinker-editor-'))
    const entry = join(entryDir, 'repl.ts')
    writeFileSync(entry, `import { startTinker } from ${JSON.stringify(join(import.meta.dir, '../src/index.ts'))}
const { exitCode } = await startTinker({ stacksPreload: false, banner: false, historyFile: ${JSON.stringify(join(entryDir, 'hist'))} })
process.exit(exitCode)
`)
    const proc = Bun.spawn([process.execPath, entry], { cwd: entryDir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    proc.stdin.write('.editor\nconst a = 20\nconst b = 22\na + b\n.end\n.exit\n')
    proc.stdin.end()
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    expect(code, err).toBe(0)
    expect(out).toContain('42')
  })
})

test('one-shot evaluation stops if its setup fails', async () => {
  const { out, err } = await runInSubprocess(`
const original = console.log
const result = await startTinker({ stacksPreload: false, setup: "throw new Error('missing fixture')", eval: "globalThis.didRun = true" })
say([result.exitCode, !!globalThis.didRun, console.log === original])`)
  expect(err).toContain('missing fixture')
  expect(parsedLines(out)).toEqual([[1, false, true]])
})

test('print uses the captured result without evaluating getters twice', async () => {
  const { out } = await runInSubprocess(`
await startTinker({ stacksPreload: false, print: "let reads = 0; ({ get count() { return ++reads } })" })
say(globalThis.reads)`)
  expect(out.trim().split('\n').at(-1)).toBe('1')
})

test('driver reload retires removed bindings and restores shadowed values', async () => {
  const { out } = await runInSubprocess(`
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
mkdirSync('.tinkerbelle')
const driver = '.tinkerbelle/driver.ts'
writeFileSync(driver, "export default { globals: () => ({ label: 'first', obsolete: true }) }")
const s = await createTinkerSession({ boot: false, globals: { label: 'original' } })
await s.loadDriver()
say(globalThis.label)
writeFileSync(driver, "export default { globals: () => ({ newer: true }) }")
await s.loadDriver({ reload: true })
say([globalThis.label, 'obsolete' in globalThis, globalThis.newer])
unlinkSync(driver)
await s.loadDriver({ reload: true })
say(['newer' in globalThis, '__tinkerbelleDriver' in globalThis])
s.dispose()`)
  expect(parsedLines(out)).toEqual(['first', ['original', false, true], [false, false]])
})
