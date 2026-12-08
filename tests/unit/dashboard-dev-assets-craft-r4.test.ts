import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')

function readSource(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8')
}

describe('Round 4 Commit 3b: Dev Assets, Cache Busting, HMR, Craft & Settings Window (#97-#100, #103-#104, #109)', () => {
  const originalGlobals = {
    craft: (globalThis as Record<string, unknown>).craft,
    BroadcastChannel: (globalThis as Record<string, unknown>).BroadcastChannel,
    window: (globalThis as Record<string, unknown>).window,
    location: (globalThis as Record<string, unknown>).location,
    fetch: globalThis.fetch,
    document: (globalThis as Record<string, unknown>).document,
  }

  afterEach(() => {
    ;(globalThis as Record<string, unknown>).craft = originalGlobals.craft
    ;(globalThis as Record<string, unknown>).BroadcastChannel = originalGlobals.BroadcastChannel
    ;(globalThis as Record<string, unknown>).window = originalGlobals.window
    ;(globalThis as Record<string, unknown>).location = originalGlobals.location
    globalThis.fetch = originalGlobals.fetch
    ;(globalThis as Record<string, unknown>).document = originalGlobals.document
  })

  it('#97: dashboard-assets normalizes weak ETags, tracks/closes icon watchers, and coalesces concurrent icon scans', () => {
    const src = readSource('storage/framework/core/actions/src/dashboard-assets.ts')
    expect(src).toContain('watchedIconDirs')
    expect(src).toContain('iconCssInFlight')
    expect(src).toContain('W\\/')
    expect(src).toContain('process.once(\'exit\'')
  })

  it('#98: toggles.ts and dashboard-config.ts use createRequire cache eviction instead of Bun ESM query-string imports', () => {
    const togglesSrc = readSource('storage/framework/defaults/resources/functions/dashboard/toggles.ts')
    const configSrc = readSource('storage/framework/core/actions/src/dev/dashboard-config.ts')
    expect(togglesSrc).toContain('createRequire')
    expect(togglesSrc).toContain('delete requireFrom.cache')
    expect(togglesSrc).not.toContain('pathToFileURL')
    expect(configSrc).toContain('createRequire')
    expect(configSrc).toContain('delete requireFrom.cache')
    expect(configSrc).not.toContain('?revision=')
  })

  it('#99: dashboard data.ts exports clearDashboardModelCache & bounded recentRows, and analytics.ts uses recentRows', async () => {
    const dataMod = await import('../../storage/framework/defaults/resources/functions/dashboard/data.ts')
    expect(typeof dataMod.clearDashboardModelCache).toBe('function')
    expect(typeof dataMod.recentRows).toBe('function')

    const analyticsSrc = readSource('storage/framework/defaults/resources/functions/dashboard/analytics.ts')
    expect(analyticsSrc).toContain('recentRows(Request')
    expect(analyticsSrc).not.toContain('Request.all()')
  })

  it('#100: frontend-hmr supports CRLF SSE delimiters with 1MB cap, and frontend-hmr-state guards URLs, scroll scan, events, and CSP nonce', () => {
    const hmrSrc = readSource('storage/framework/core/actions/src/dev/frontend-hmr.ts')
    expect(hmrSrc).toContain('MAX_PENDING_BYTES')
    expect(hmrSrc).toContain('\\r?\\n\\r?\\n')

    const stateSrc = readSource('storage/framework/core/actions/src/dev/frontend-hmr-state.ts')
    expect(stateSrc).toContain('data-stx-hmr')
    expect(stateSrc).toContain('nonce')
    expect(stateSrc).not.toContain('querySelectorAll(\'*\')')
    expect(stateSrc).toContain('new Event(\'input\'')
    expect(stateSrc).toContain('new Event(\'change\'')
  })

  it('#103: useCraftSidebarSelection registers a single native listener per sidebar bridge and swaps handlers cleanly', async () => {
    const registered: Array<(event: { itemId: string }) => void> = []
    ;(globalThis as Record<string, unknown>).craft = {
      sidebar: {
        onSelect(cb: (event: { itemId: string }) => void) {
          registered.push(cb)
        },
      },
    }

    const { useCraftSidebarSelection } = await import('../../storage/framework/defaults/functions/craft.ts')
    const callsA: string[] = []
    const callsB: string[] = []

    const unsubA = useCraftSidebarSelection(ev => callsA.push(ev.itemId))
    const unsubB = useCraftSidebarSelection(ev => callsB.push(ev.itemId))

    expect(registered).toHaveLength(1)
    registered[0]({ itemId: 'users' })
    expect(callsA).toEqual([])
    expect(callsB).toEqual(['users'])

    // Unsubscribing the superseded handler must not detach the active handler
    unsubA()
    registered[0]({ itemId: 'orders' })
    expect(callsB).toEqual(['users', 'orders'])

    // Unsubscribing active handler silences future dispatches
    unsubB()
    registered[0]({ itemId: 'ignored' })
    expect(callsB).toEqual(['users', 'orders'])

    const layoutSrc = readSource('storage/framework/defaults/views/dashboard/layouts/default.stx')
    expect(layoutSrc).toContain('removeSettingsCommand = undefined')
  })

  it('#104: settings-window supports BroadcastChannel ready handshake in popup/native modes and confirms unsaved changes in returnToDashboard', async () => {
    const channels = new Set<FakeBroadcastChannel>()
    class FakeBroadcastChannel {
      name: string
      onmessage: ((event: { data: unknown }) => void) | null = null
      closed = false
      constructor(name: string) {
        this.name = name
        channels.add(this)
      }
      postMessage(data: unknown): void {
        if (this.closed) return
        for (const ch of channels) {
          if (ch !== this && !ch.closed && ch.name === this.name)
            ch.onmessage?.({ data })
        }
      }
      close(): void {
        this.closed = true
        channels.delete(this)
      }
    }

    let confirmReturn = false
    let openerFocused = false
    let windowClosed = false
    const fakeOpener = { closed: false, focus: () => { openerFocused = true } }
    ;(globalThis as Record<string, unknown>).BroadcastChannel = FakeBroadcastChannel
    ;(globalThis as Record<string, unknown>).location = new URL('http://localhost:3000/settings')
    ;(globalThis as Record<string, unknown>).window = {
      opener: fakeOpener,
      confirm: () => confirmReturn,
      close: () => { windowClosed = true },
    }

    const mod = await import('../../storage/framework/defaults/views/dashboard/composables/settings-window.ts')
    const navigated: string[] = []
    const stop = mod.listenForSettingsPane(href => navigated.push(href))

    // Simulate opener sending pane update via BroadcastChannel
    const sender = new FakeBroadcastChannel('stacks.dashboard.settings-pane')
    sender.postMessage({ type: 'navigate', href: '/settings/appearance' })
    expect(navigated).toEqual(['/settings/appearance'])

    // Protocol-relative and external URLs must be rejected
    sender.postMessage({ type: 'navigate', href: '//evil.example/settings' })
    sender.postMessage({ type: 'navigate', href: 'https://evil.example/settings' })
    expect(navigated).toEqual(['/settings/appearance'])

    sender.close()
    stop()

    // returnToDashboard blocks when unsaved changes exist and confirm() returns false
    let prevented = false
    mod.returnToDashboard({ preventDefault: () => { prevented = true } } as MouseEvent, () => false)
    expect(prevented).toBe(true)
    expect(windowClosed).toBe(false)

    // Proceeds when user confirms
    confirmReturn = true
    prevented = false
    mod.returnToDashboard({ preventDefault: () => { prevented = true } } as MouseEvent, () => false)
    expect(prevented).toBe(true)
    expect(openerFocused).toBe(true)
    expect(windowClosed).toBe(true)

    const settingsLayoutSrc = readSource('storage/framework/defaults/views/dashboard/layouts/settings.stx')
    expect(settingsLayoutSrc).toContain('returnToDashboard($event, () => !hasUnsavedProjectConfig())')
  })

  it('#109: keepAlive reports offline/online transitions and ProjectSwitcher uses AbortController + 15s opening reset', async () => {
    let failMode = true
    globalThis.fetch = (async () => new Response(failMode ? 'err' : 'ok', { status: failMode ? 503 : 200 })) as unknown as typeof fetch
    ;(globalThis as Record<string, unknown>).document = {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }

    const { keepAlive } = await import('../../storage/framework/defaults/functions/projects.ts')
    const events: string[] = []
    const stop = keepAlive(15, {
      failureThreshold: 2,
      onOffline: n => events.push(`offline:${n}`),
      onOnline: () => events.push('online'),
    })

    await new Promise(resolve => setTimeout(resolve, 55))
    expect(events.some(e => e.startsWith('offline:'))).toBe(true)

    failMode = false
    await new Promise(resolve => setTimeout(resolve, 40))
    stop()
    expect(events).toContain('online')

    const switcherSrc = readSource('storage/framework/defaults/resources/components/Dashboard/ProjectSwitcher.stx')
    expect(switcherSrc).toContain('new AbortController()')
    expect(switcherSrc).toContain('loadController?.abort()')
    expect(switcherSrc).toContain('15_000')
    expect(switcherSrc).toContain('pageshow')
  })
})
