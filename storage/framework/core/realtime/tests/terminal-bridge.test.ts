import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDenHostPool, createDenTerminalBridge, createTerminalWebSocketServer } from '../src/terminal-bridge'
import type { TerminalEvent, TerminalRunsRow } from '../src/terminal-bridge'

const DEND_BIN = '/Users/chris/Code/Tools/den/zig-out/bin/dend'

describe('DenTerminalBridge + WebSocket multi-client sync (libghostty-vt)', () => {
  const hasDend = Bun.file(DEND_BIN).size > 0
  let tempDir = ''
  let sockPath = ''
  let daemon: ReturnType<typeof Bun.spawn> | null = null
  let wsServer: ReturnType<typeof createTerminalWebSocketServer> | null = null

  beforeAll(async () => {
    if (!hasDend) return
    tempDir = mkdtempSync(join(tmpdir(), 'stacks-dend-'))
    sockPath = join(tempDir, 'dend.sock')
    daemon = Bun.spawn([DEND_BIN, '--socket', sockPath], {
      env: { ...process.env, DEN_DAEMON_SOCK: sockPath, DEN_DAEMON_SHELL: '/bin/sh' },
      stdout: 'ignore',
      stderr: 'ignore',
    })

    // Wait for Unix socket to appear
    const bridge = createDenTerminalBridge({ socketPath: sockPath })
    for (let i = 0; i < 40; i++) {
      if (await bridge.ping()) break
      await Bun.sleep(50)
    }

    wsServer = createTerminalWebSocketServer({
      bridge,
      hostname: '127.0.0.1',
      port: 0,
      token: 'test-secret-token',
    })
  })

  afterAll(async () => {
    wsServer?.stop(true)
    if (daemon) {
      daemon.kill('SIGTERM')
      await daemon.exited
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  })

  it.skipIf(!hasDend)('syncs a live PTY + libghostty-vt session across desktop & mobile WebSocket clients', async () => {
    const bridge = createDenTerminalBridge({ socketPath: sockPath })
    expect(await bridge.ping()).toBe(true)

    const session = await bridge.createSession({
      name: 'Claude Code',
      cmd: `printf '\\033]2;Claude Code ~/code/storefront\\007\\033]7501;state=working:app=claude:progress=80\\007\\033[32mSTACKS_GHOSTTY_SYNC\\033[0m\\n'; cat`,
      cols: 100,
      rows: 30,
    })

    await Bun.sleep(250)

    const sessions = await bridge.listSessions()
    const found = sessions.find(s => s.id === session.id)
    expect(found).toBeDefined()
    expect(found!.title).toBe('Claude Code ~/code/storefront')
    expect(found!.agent_state).toBe('working')
    expect(found!.agent_app).toBe('claude')
    expect(found!.agent_progress).toBe(80)

    // Unauthorized WebSocket upgrade must be rejected
    const badRes = await fetch(`http://127.0.0.1:${wsServer!.port}/ws/terminal/${session.id}?token=wrong`)
    expect(badRes.status).toBe(401)

    // Attach TWO WebSocket clients (desktop + mobile) to the same live session
    const desktopEvents: TerminalEvent[] = []
    const mobileEvents: TerminalEvent[] = []

    const desktopWs = new WebSocket(`ws://127.0.0.1:${wsServer!.port}/ws/terminal/${session.id}?format=html&token=test-secret-token`)
    const mobileWs = new WebSocket(`ws://127.0.0.1:${wsServer!.port}/ws/terminal/${session.id}?format=html&unwrap=1&token=test-secret-token`)

    desktopWs.onmessage = (e) => { desktopEvents.push(JSON.parse(String(e.data)) as TerminalEvent) }
    mobileWs.onmessage = (e) => { mobileEvents.push(JSON.parse(String(e.data)) as TerminalEvent) }

    await Promise.all([
      new Promise<void>((res, rej) => { desktopWs.onopen = () => res(); desktopWs.onerror = () => rej(new Error('desktop ws err')) }),
      new Promise<void>((res, rej) => { mobileWs.onopen = () => res(); mobileWs.onerror = () => rej(new Error('mobile ws err')) }),
    ])

    // Wait for initial libghostty-vt HTML snapshots on both clients
    for (let i = 0; i < 30; i++) {
      if (desktopEvents.some(e => e.type === 'snapshot') && mobileEvents.some(e => e.type === 'snapshot')) break
      await Bun.sleep(50)
    }

    const desktopSnap = desktopEvents.find(e => e.type === 'snapshot')
    const mobileSnap = mobileEvents.find(e => e.type === 'snapshot')
    expect(desktopSnap && desktopSnap.type === 'snapshot' && desktopSnap.data.includes('STACKS_GHOSTTY_SYNC')).toBe(true)
    expect(mobileSnap && mobileSnap.type === 'snapshot' && mobileSnap.data.includes('STACKS_GHOSTTY_SYNC')).toBe(true)

    // Type from the mobile client -> verify BOTH desktop and mobile see the live echoed frame!
    mobileWs.send(JSON.stringify({ type: 'input', data: 'HELLO_FROM_IPHONE\n' }))

    for (let i = 0; i < 40; i++) {
      const dHit = desktopEvents.some(e => (e.type === 'frame' || e.type === 'snapshot') && e.data.includes('HELLO_FROM_IPHONE'))
      const mHit = mobileEvents.some(e => (e.type === 'frame' || e.type === 'snapshot') && e.data.includes('HELLO_FROM_IPHONE'))
      if (dHit && mHit) break
      await Bun.sleep(50)
    }

    expect(desktopEvents.some(e => (e.type === 'frame' || e.type === 'snapshot') && e.data.includes('HELLO_FROM_IPHONE'))).toBe(true)
    expect(mobileEvents.some(e => (e.type === 'frame' || e.type === 'snapshot') && e.data.includes('HELLO_FROM_IPHONE'))).toBe(true)

    // Resize to mobile viewport width & verify libghostty-vt updates session dimensions
    mobileWs.send(JSON.stringify({ type: 'resize', cols: 44, rows: 36 }))
    await Bun.sleep(150)
    const snapAfterResize = await bridge.snapshot(session.id, { format: 'plain' })
    expect(snapAfterResize.session.cols).toBe(44)
    expect(snapAfterResize.content).toContain('HELLO_FROM_IPHONE')

    desktopWs.close()
    mobileWs.close()
    await bridge.killSession(session.id)
  })

  it.skipIf(!hasDend)('streams O(viewport) runs diffs, lazy scrollback, session metadata, and DenHostPool', async () => {
    const pool = createDenHostPool()
    const bridge = pool.addHost({ id: 'local', label: 'Local Mac', kind: 'local', socketPath: sockPath })

    const session = await bridge.createSession({
      name: 'Runs Test',
      group: 'den-app',
      tab_id: 'tab-1',
      restart_cmd: 'echo restarted',
      cmd: `printf '\\033[1;31mRUNS_OK\\033[0m \\033[38;2;242;92;25mEMBER\\033[0m\\n'; cat`,
      cols: 80,
      rows: 20,
    })

    await Bun.sleep(200)

    const allSessions = await pool.listAllSessions()
    const found = allSessions.find(s => s.id === session.id)
    expect(found).toBeDefined()
    expect(found!.hostId).toBe('local')
    expect(found!.group).toBe('den-app')
    expect(found!.tab_id).toBe('tab-1')
    expect(found!.restart_cmd).toBe('echo restarted')

    const updated = await bridge.setSessionMeta(session.id, { group: 'studio', tab_id: 'tab-2' })
    expect(updated.group).toBe('studio')
    expect(updated.tab_id).toBe('tab-2')

    const runsEvents: TerminalEvent[] = []
    const runsWs = new WebSocket(`ws://127.0.0.1:${wsServer!.port}/ws/terminal/${session.id}?format=runs&diff=1&token=test-secret-token`)
    runsWs.onmessage = (e) => { runsEvents.push(JSON.parse(String(e.data)) as TerminalEvent) }
    await new Promise<void>((res, rej) => { runsWs.onopen = () => res(); runsWs.onerror = () => rej(new Error('runs ws err')) })

    for (let i = 0; i < 30; i++) {
      if (runsEvents.some(e => e.type === 'snapshot')) break
      await Bun.sleep(50)
    }

    const snap = runsEvents.find(e => e.type === 'snapshot')
    expect(snap && snap.type === 'snapshot' && snap.format === 'runs' && Array.isArray(snap.lines)).toBe(true)
    const rows = (snap && snap.type === 'snapshot' ? snap.lines : []) as TerminalRunsRow[]
    expect(rows.length).toBe(20)
    const flatText = rows.map(r => r.r.map(run => run[0]).join('')).join('\n')
    expect(flatText).toContain('RUNS_OK')
    expect(flatText).toContain('EMBER')

    const sb = await bridge.getScrollback(session.id, { offset: 0, limit: 10 })
    expect(sb.lines.length).toBeGreaterThan(0)

    runsWs.close()
    await bridge.killSession(session.id)
    pool.dispose()
  })
})
