import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { AGENT_PROCESS_ENV, enterAgentProcess, selfCommand, spawnAgentProcess } from '../src/agent-process'
import { renderWebviewEntry, webviewAgentProcesses } from '../src/webview-launcher'

const dir = mkdtempSync(join(tmpdir(), 'stacks-agent-process-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const manifest = { appName: 'F', appId: 'org.f.app', version: '0.1.0', runtime: 'embedded', window: { title: 'F', width: 1, height: 2 } }

describe('helper processes of a desktop app', () => {
  test('a script is started again by its runtime, a compiled app by itself', () => {
    expect(selfCommand({ execPath: '/bin/bun', execArgv: ['--smol'], main: '/p/entry.ts' })).toEqual(['/bin/bun', '--smol', '/p/entry.ts'])
    expect(selfCommand({ execPath: '/Applications/F.app/Contents/MacOS/F', execArgv: [], main: '/$bunfs/root/entry' })).toEqual(['/Applications/F.app/Contents/MacOS/F'])
    expect(selfCommand({ execPath: 'C:\\F\\F.exe', execArgv: [], main: 'B:\\~BUN\\root\\entry.js' })).toEqual(['C:\\F\\F.exe'])
    expect(selfCommand({ execPath: '/Applications/F.app/Contents/MacOS/F', execArgv: [], main: 'home:standalone' })).toEqual(['/Applications/F.app/Contents/MacOS/F'])
  })

  test('the app itself goes on to start; a helper runs only its own module', async () => {
    const ran: string[] = []
    const modules = {
      engine: async () => ({ default: () => { ran.push('engine') } }),
      empty: async () => ({}),
    }
    expect(await enterAgentProcess(modules, {})).toBe(false)
    const env = { [AGENT_PROCESS_ENV]: 'engine' }
    expect(await enterAgentProcess(modules, env)).toBe(true)
    expect(ran).toEqual(['engine'])
    expect(env).toEqual({})
    expect(enterAgentProcess(modules, { [AGENT_PROCESS_ENV]: 'toString' })).rejects.toThrow('no process named "toString". It has: engine, empty')
    expect(enterAgentProcess(modules, { [AGENT_PROCESS_ENV]: 'empty' })).rejects.toThrow('default export')
    expect(() => spawnAgentProcess('missing')).toThrow('desktop.webview.agent.processes')
  })

  test('the entry loads the app only when it is not a helper', () => {
    const entry = renderWebviewEntry({ manifest, launcherModule: '@stacksjs/desktop-build', migrations: { 'a.sql': '/p/a.sql' }, processes: { engine: '/p/app/Desktop/Engine.ts' } })
    expect(entry).toContain('"engine": () => import("/p/app/Desktop/Engine.ts"),')
    expect(entry).not.toMatch(/^import \{ (?:runWebviewApp|migrateCompiledDatabase)/m)
    expect(entry.indexOf('if (!helper)')).toBeLessThan(entry.indexOf('runWebviewApp } = await import'))
    expect(entry).toContain('{ migrateCompiledDatabase } = await import("@stacksjs/database/compiled-migrations")')
    expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(entry)).not.toThrow()
    expect(renderWebviewEntry({ manifest })).not.toContain('enterAgentProcess')
  })

  test('a module that is not there stops the build', () => {
    writeFileSync(join(dir, 'Engine.ts'), 'export default () => {}')
    expect(webviewAgentProcesses(dir, { engine: 'Engine.ts' })).toEqual({ engine: join(dir, 'Engine.ts') })
    expect(() => webviewAgentProcesses(dir, { engine: 'Missing.ts' })).toThrow('agent.processes.engine does not exist')
  })

  test('talks to a helper from source and from a compiled app', async () => {
    const module = JSON.stringify(join(import.meta.dir, '../src/agent-process.ts'))
    writeFileSync(join(dir, 'helper.ts'), `export default () => {
      process.on('message', ({ value }) => process.send!({ got: value, helper: process.env.${AGENT_PROCESS_ENV} ?? 'unset' }))
      process.on('disconnect', () => process.exit())
      process.send!('ready')
    }`)
    writeFileSync(join(dir, 'app.ts'), `import { enterAgentProcess, spawnAgentProcess } from ${module}
    if (!await enterAgentProcess({ helper: () => import('./helper.ts') })) {
      const child = spawnAgentProcess('helper', { serialization: 'advanced', ipc(message) {
        if (message === 'ready') return void child.send({ value: 9007199254740993n })
        console.log(JSON.stringify({ got: String(message.got), helper: message.helper }))
        child.kill()
      } })
      await child.exited
    }`)
    const executable = join(dir, process.platform === 'win32' ? 'app.exe' : 'app')
    const build = Bun.spawnSync([process.execPath, 'build', '--compile', join(dir, 'app.ts'), '--outfile', executable], { stderr: 'pipe' })
    expect(build.stderr.toString()).not.toContain('error')
    for (const command of [[process.execPath, join(dir, 'app.ts')], [executable]])
      expect(Bun.spawnSync(command, { cwd: tmpdir(), timeout: 10_000 }).stdout.toString().trim()).toBe('{"got":"9007199254740993","helper":"unset"}')
  }, 60_000)

  test('talks to a helper over framed stdio IPC under the Home runtime', async () => {
    const module = JSON.stringify(join(import.meta.dir, '../src/agent-process.ts'))
    writeFileSync(join(dir, 'home-helper.ts'), `export default () => {
      process.on('message', ({ ping }) => {
        process.send!({ pong: ping + 1, envCleared: !process.env.${AGENT_PROCESS_ENV} })
      })
      process.on('disconnect', () => process.exit(0))
      process.send!({ ready: true })
    }`)
    writeFileSync(join(dir, 'home-app.ts'), `import { enterAgentProcess, spawnAgentProcess } from ${module}
    ;(globalThis as { __home_require?: unknown }).__home_require = () => ({})
    if (!await enterAgentProcess({ helper: () => import('./home-helper.ts') })) {
      const child = spawnAgentProcess('helper', { ipc(message: { ready?: boolean, pong?: number, envCleared?: boolean }) {
        if (message.ready) return void child.send({ ping: 41 })
        console.log(JSON.stringify(message))
        child.disconnect()
      } })
      await child.exited
    }`)
    const run = Bun.spawnSync([process.execPath, join(dir, 'home-app.ts')], { cwd: tmpdir(), timeout: 10_000 })
    expect(run.exitCode).toBe(0)
    expect(run.stdout.toString().trim()).toBe('{"pong":42,"envCleared":true}')
  }, 30_000)

  test('streams batched multi-message bursts and multi-byte UTF-8 over stdio IPC', async () => {
    const module = JSON.stringify(join(import.meta.dir, '../src/agent-process.ts'))
    writeFileSync(join(dir, 'home-burst-helper.ts'), `export default () => {
      process.on('message', (msg: { seq: number, text: string }) => {
        process.send!({ seq: msg.seq, echoed: msg.text })
      })
      process.on('disconnect', () => process.exit(0))
      process.send!({ ready: true })
    }`)
    writeFileSync(join(dir, 'home-burst-app.ts'), `import { enterAgentProcess, spawnAgentProcess } from ${module}
    ;(globalThis as { __home_require?: unknown }).__home_require = () => ({})
    if (!await enterAgentProcess({ helper: () => import('./home-burst-helper.ts') })) {
      const total = 64
      const received: number[] = []
      const payload = 'QueryBird-🚀-日本語-äöü'
      const child = spawnAgentProcess('helper', { ipc(message: { ready?: boolean, seq?: number, echoed?: string }) {
        if (message.ready) {
          for (let i = 0; i < total; i++) child.send({ seq: i, text: payload })
          return
        }
        if (message.echoed !== payload) throw new Error('UTF-8 mismatch: ' + message.echoed)
        received.push(message.seq!)
        if (received.length === total) {
          console.log(JSON.stringify({ count: received.length, first: received[0], last: received[received.length - 1] }))
          child.disconnect()
        }
      } })
      await child.exited
    }`)
    const run = Bun.spawnSync([process.execPath, join(dir, 'home-burst-app.ts')], { cwd: tmpdir(), timeout: 10_000 })
    expect(run.exitCode).toBe(0)
    expect(run.stdout.toString().trim()).toBe('{"count":64,"first":0,"last":63}')
  }, 30_000)
})
