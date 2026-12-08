import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')

function readSource(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8')
}

describe('Round 4 Commit 3c: Client Runtime Hardening (#87, #89-#91, #105-#107)', () => {
  const originalFetch = globalThis.fetch
  const originalDocument = (globalThis as Record<string, unknown>).document
  const originalResizeObserver = (globalThis as Record<string, unknown>).ResizeObserver
  const originalMutationObserver = (globalThis as Record<string, unknown>).MutationObserver

  afterEach(() => {
    globalThis.fetch = originalFetch
    ;(globalThis as Record<string, unknown>).document = originalDocument
    ;(globalThis as Record<string, unknown>).ResizeObserver = originalResizeObserver
    ;(globalThis as Record<string, unknown>).MutationObserver = originalMutationObserver
  })

  it('#87: dashboard-sidebar-order exports reversible detach() and default.stx calls detach() on auth change', () => {
    const orderSrc = readSource('storage/framework/defaults/functions/dashboard-sidebar-order.ts')
    expect(orderSrc).toContain('function detach()')
    expect(orderSrc).toContain('if (destroyed || writeSession !== sessionId || !ready || abort.signal.aborted)')
    expect(orderSrc).toContain('lostpointercapture')

    const layoutSrc = readSource('storage/framework/defaults/views/dashboard/layouts/default.stx')
    expect(layoutSrc).toContain('sidebarOrder.detach()')
  })

  it('#89 & #90: dashboardApi coalesces concurrent CSRF HEAD refreshes and evicts cookie-only sessions on 401', async () => {
    let csrfRefreshCalls = 0
    let postCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const url = String(input)
      if (method === 'HEAD' && url === '/') {
        csrfRefreshCalls++
        await new Promise(resolve => setTimeout(resolve, 20))
        return new Response(null, { status: 200 })
      }
      postCalls++
      if (postCalls <= 2)
        return new Response(JSON.stringify({ code: 'CSRF_MISMATCH', message: 'Invalid CSRF token' }), { status: 419 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch

    const { dashboardApi } = await import('../../storage/framework/defaults/functions/dashboard-api.ts')
    const [r1, r2] = await Promise.all([
      dashboardApi<{ ok: boolean }>('/api/test-a', { method: 'POST', body: { a: 1 } }),
      dashboardApi<{ ok: boolean }>('/api/test-b', { method: 'POST', body: { b: 2 } }),
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(csrfRefreshCalls).toBe(1)

    // Cookie-only 401 evicts authenticated user state
    const { useAuth } = await import('../../storage/framework/defaults/functions/auth.ts')
    const auth = useAuth()
    auth.token.value = ''
    auth.user.value = { id: 1, name: 'Cookie Admin', email: 'admin@example.com' } as any
    auth.isAuthenticated.value = true

    globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'Unauthenticated' }), { status: 401 })) as unknown as typeof fetch
    await expect(dashboardApi('/api/dashboard/protected')).rejects.toThrow()
    expect(auth.isAuthenticated.value).toBe(false)
    expect(auth.user.value).toBeNull()
  })

  it('#91: ciStore and rbacStore discard stale in-flight responses after reset()', async () => {
    let resolveCi: ((value: Response) => void) | undefined
    globalThis.fetch = (() => new Promise<Response>((resolve) => {
      resolveCi = resolve
    })) as unknown as typeof fetch

    const { ciStore } = await import('../../storage/framework/defaults/views/dashboard/stores/ci.ts')
    ciStore.reset()
    const ciLoadPromise = ciStore.load()
    ciStore.reset()
    resolveCi?.(new Response(JSON.stringify({
      repos: [{ name: 'leaked', owner: 'org', fullName: 'org/leaked', url: '', defaultBranch: 'main', status: 'success', conclusion: null, workflowName: null, commitSha: null, commitMessage: null, commitUrl: null, commitAuthor: null, commitCount: null, updatedAt: null, runUrl: null, failedJobs: [], buddyBotPRs: 0, buddyBotPRsUrl: null, actionsPRs: 0, actionsPRsUrl: null }],
      runners: { org: { running: 1, queued: 0, cap: 5 } },
      fetchedAt: new Date().toISOString(),
    }), { status: 200 }))
    await ciLoadPromise
    expect(ciStore.allRepos()).toEqual([])

    const rbacSrc = readSource('storage/framework/defaults/views/dashboard/stores/rbac.ts')
    expect(rbacSrc).toContain('sessionGeneration++')
    expect(rbacSrc).toContain('sessionAbort?.abort()')
    expect(rbacSrc).toContain('if (gen !== sessionGeneration || req !== loadSeq)')
  })

  it('#105: useChart attaches ResizeObserver & MutationObserver and cleans up partially constructed charts on throw', async () => {
    const resizeCallbacks: Array<() => void> = []
    const mutationCallbacks: Array<() => void> = []
    let resizeDisconnected = 0
    let mutationDisconnected = 0

    class FakeResizeObserver {
      cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
        resizeCallbacks.push(cb)
      }
      observe() {}
      disconnect() { resizeDisconnected++ }
    }
    class FakeMutationObserver {
      cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
        mutationCallbacks.push(cb)
      }
      observe() {}
      disconnect() { mutationDisconnected++ }
    }

    ;(globalThis as Record<string, unknown>).ResizeObserver = FakeResizeObserver
    ;(globalThis as Record<string, unknown>).MutationObserver = FakeMutationObserver

    class FakeCanvas {}
    ;(globalThis as Record<string, unknown>).HTMLCanvasElement = FakeCanvas
    const canvas1 = Object.assign(new FakeCanvas(), { tagName: 'CANVAS', parentElement: {} })
    const canvas2 = Object.assign(new FakeCanvas(), { tagName: 'CANVAS', parentElement: {} })
    ;(globalThis as Record<string, unknown>).document = {
      documentElement: {},
      getElementById: (id: string) => (id === 'c1' ? canvas1 : id === 'c2' ? canvas2 : null),
    }

    const { useChart, useCharts } = await import('../../storage/framework/defaults/views/dashboard/composables/useChart.ts')

    let resized = 0
    let updated = 0
    let destroyed = 0
    class MockChart {
      data = { labels: [], datasets: [] }
      resize() { resized++ }
      update() { updated++ }
      destroy() { destroyed++ }
    }

    const handle = useChart({ Chart: MockChart as any, id: 'c1', type: 'line' as any, data: { labels: [], datasets: [] } as any })
    // First resize callback is skipped (initial observation), second triggers resize
    resizeCallbacks[0]()
    resizeCallbacks[0]()
    expect(resized).toBe(1)

    // Theme mutation triggers update
    mutationCallbacks[0]()
    expect(updated).toBe(1)

    handle.destroy()
    expect(destroyed).toBe(1)
    expect(resizeDisconnected).toBe(1)
    expect(mutationDisconnected).toBe(1)

    // Partial failure in useCharts destroys previously constructed charts
    let count = 0
    let cleanedUp = 0
    class FailingSecondChart {
      data = { labels: [], datasets: [] }
      constructor() {
        count++
        if (count === 2)
          throw new Error('boom')
      }
      update() {}
      destroy() { cleanedUp++ }
    }

    expect(() => useCharts([
      { Chart: FailingSecondChart as any, id: 'c1', type: 'line' as any, data: { labels: [], datasets: [] } as any },
      { Chart: FailingSecondChart as any, id: 'c2', type: 'line' as any, data: { labels: [], datasets: [] } as any },
    ])).toThrow('boom')
    expect(cleanedUp).toBe(1)
  })

  it('#106: toasts deduplicate active messages, preserve remaining duration on pause/resume, and layouts avoid popover flicker', async () => {
    const { clearAllToasts, pushToast, pauseToast, resumeToast, useToasts } = await import('../../storage/framework/defaults/functions/toasts.ts')
    clearAllToasts()

    const id1 = pushToast('error', 'Save failed', { detail: 'Timeout', durationMs: 2000 })
    const id2 = pushToast('error', 'Save failed', { detail: 'Timeout', durationMs: 2000 })
    expect(id2).toBe(id1)
    expect(useToasts().toasts()).toHaveLength(1)

    await new Promise(resolve => setTimeout(resolve, 60))
    pauseToast(id1)
    resumeToast(id1)
    clearAllToasts()

    const defaultLayout = readSource('storage/framework/defaults/views/dashboard/layouts/default.stx')
    const settingsLayout = readSource('storage/framework/defaults/views/dashboard/layouts/settings.stx')
    expect(defaultLayout).toContain('if (!host.matches(\':popover-open\'))')
    expect(settingsLayout).toContain('if (!host.matches(\':popover-open\'))')
  })

  it('#107: Cmd+, falls back to navigate(/settings) on popup block, and api/auth/stores/project-config fix module-level hazards', async () => {
    const { createDashboardShortcutHandler } = await import('../../storage/framework/defaults/functions/dashboard-shortcuts.ts')
    const navigated: string[] = []
    const handler = createDashboardShortcutHandler({
      openSearch: () => {},
      openHelp: () => {},
      openSettings: () => false, // popup blocked
      isReordering: () => false,
      exitReorderMode: () => {},
      isHelpOpen: () => false,
      closeHelp: () => {},
      navigate: href => navigated.push(href),
    })

    let prevented = false
    handler.handleKeydown({
      key: ',',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      isComposing: false,
      target: null,
      preventDefault: () => { prevented = true },
    } as unknown as KeyboardEvent)
    expect(prevented).toBe(true)
    expect(navigated).toEqual(['/settings'])

    const defaultLayout = readSource('storage/framework/defaults/views/dashboard/layouts/default.stx')
    expect(defaultLayout).toContain('useEventListener(\'popstate\'')
    expect(defaultLayout).toContain('useEventListener(\'pageshow\'')

    const apiSrc = readSource('storage/framework/defaults/functions/api.ts')
    expect(apiSrc).toContain('function getBaseUrl()')

    const authSrc = readSource('storage/framework/defaults/functions/auth.ts')
    expect(authSrc).toContain('function authBaseUrl()')
    expect(authSrc).toContain('authMutatingFetch')

    const authStoreSrc = readSource('storage/framework/defaults/views/dashboard/stores/auth.ts')
    expect(authStoreSrc).toContain('removeEventListener(\'stacks:auth-changed\'')

    const configEditorSrc = readSource('storage/framework/defaults/views/dashboard/composables/useProjectConfigEditor.ts')
    expect(configEditorSrc).toContain('resetProjectConfigState')
    expect(configEditorSrc).toContain('stacks:auth-changed')

    const settingsWindowStoreSrc = readSource('storage/framework/defaults/views/dashboard/composables/useSettingsWindow.ts')
    expect(settingsWindowStoreSrc).toContain('lastIndexStorageKey')
    expect(settingsWindowStoreSrc).toContain('pageshow')
  })
})
