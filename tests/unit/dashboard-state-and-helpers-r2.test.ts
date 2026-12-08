import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { rewriteConfigFields } from '../../storage/framework/core/actions/src/dev/dashboard-config'
import { useWindowControls } from '../../storage/framework/defaults/functions/craft'
import { LARGEST_PAGE, readEveryPage } from '../../storage/framework/defaults/functions/dashboard-list'
import { countBy, groupByDay, sumByDay } from '../../storage/framework/defaults/resources/functions/dashboard/data'
import { hiddenModelColumns } from '../../storage/framework/defaults/resources/functions/dashboard/model-columns'
import { useNavigation } from '../../storage/framework/defaults/views/dashboard/composables/useNavigation'

const ROOT = resolve(import.meta.dir, '../..')

const originalWindow = (globalThis as { window?: unknown }).window
const originalCraft = (globalThis as { craft?: unknown }).craft

describe('Phase 3b data helpers, list/store engines, craft bridge & config editor', () => {
  afterEach(() => {
    ;(globalThis as { window?: unknown }).window = originalWindow
    ;(globalThis as { craft?: unknown }).craft = originalCraft
  })

  it('countBy preserves falsy primitive values (0 and false) instead of collapsing them to unknown', () => {
    const counts = countBy([
      { active: false, retries: 0 },
      { active: true, retries: 1 },
      { active: null, retries: '' },
    ], 'active')
    expect(counts).toEqual({ false: 1, true: 1, unknown: 1 })

    const retryCounts = countBy([
      { retries: 0 },
      { retries: 0 },
      { retries: 2 },
    ], 'retries')
    expect(retryCounts).toEqual({ '0': 2, '2': 1 })
  })

  it('groupByDay and sumByDay bucket SQLite UTC timestamps into today UTC bucket', () => {
    const todayUtc = new Date().toISOString().slice(0, 10)
    const rows = [
      { created_at: `${todayUtc} 00:05:00`, total: 120 },
      { created_at: `${todayUtc} 23:55:00`, total: 80 },
    ]
    const counts = groupByDay(rows, 'created_at', 7)
    expect(counts.at(-1)).toEqual({ date: todayUtc, count: 2 })

    const sums = sumByDay(rows, 'created_at', 'total', 7)
    expect(sums.at(-1)).toEqual({ date: todayUtc, total: 200 })
  })

  it('hiddenModelColumns covers extended secret/recovery columns', () => {
    const hidden = hiddenModelColumns({ attributes: { secretNote: { hidden: true } } })
    for (const col of [
      'two_factor_recovery_codes',
      'recovery_codes',
      'password_hash',
      'private_key',
      'client_secret',
      'webhook_secret',
      'secret_note',
    ]) {
      expect(hidden.has(col)).toBe(true)
    }
  })

  it('readEveryPage honors maxPages and AbortSignal', async () => {
    let calls = 0
    const rows = await readEveryPage(
      async (page) => {
        calls++
        return {
          records: Array.from({ length: LARGEST_PAGE }, (_, i) => page * 1000 + i),
          total: 10_000,
        }
      },
      { maxPages: 3 },
    )
    expect(calls).toBe(3)
    expect(rows.length).toBe(3 * LARGEST_PAGE)

    const controller = new AbortController()
    controller.abort()
    await expect(readEveryPage(async () => ({ records: [], total: 0 }), { signal: controller.signal })).rejects.toThrow()
  })

  it('rewriteConfigFields supports no-substitution template literals and unary + numbers', () => {
    const src = 'export default {\n  host: `localhost`,\n  port: +3000,\n}\n'
    const updated = rewriteConfigFields(src, [
      { key: 'host', value: '127.0.0.1' },
      { key: 'port', value: 4000 },
    ])
    expect(updated).toContain('host: "127.0.0.1"')
    expect(updated).toContain('port: 4000')
  })

  it('useNavigation().replacePath preserves window.history.state', () => {
    const existingState = { scrollY: 420 }
    let replacedWith: unknown[] | null = null
    ;(globalThis as { window?: unknown }).window = {
      location: { pathname: '/orders', href: 'http://localhost:3333/orders' },
      history: {
        state: existingState,
        replaceState: (...args: unknown[]) => {
          replacedWith = args
        },
      },
    }

    useNavigation().replacePath('/orders?page=2')
    expect(replacedWith).toEqual([existingState, '', '/orders?page=2'])
  })

  it('useWindowControls resolves late-injected craft bridge lazily and swallows IPC rejections', async () => {
    ;(globalThis as { craft?: unknown }).craft = undefined
    const controls = useWindowControls()
    expect(controls.isNative).toBe(false)

    let minimized = 0
    ;(globalThis as { craft?: unknown }).craft = {
      window: {
        minimize: async () => { minimized++ },
        close: async () => { throw new Error('IPC closed') },
        toggle: async () => {},
        show: async () => {},
        hide: async () => {},
      },
    }

    expect(controls.isNative).toBe(true)
    await controls.minimize()
    expect(minimized).toBe(1)
    await controls.close()
  })

  it('kanban, ci, rbac, and model-page stores listen for stacks:auth-changed and avoid caching empty error payloads', () => {
    for (const rel of [
      'storage/framework/defaults/views/dashboard/stores/kanban.ts',
      'storage/framework/defaults/views/dashboard/stores/ci.ts',
      'storage/framework/defaults/views/dashboard/stores/rbac.ts',
      'storage/framework/defaults/views/dashboard/stores/model-page.ts',
    ]) {
      const source = readFileSync(join(ROOT, rel), 'utf8')
      expect(source).toContain('stacks:auth-changed')
      expect(source).toContain('reset')
    }
    const rbac = readFileSync(join(ROOT, 'storage/framework/defaults/views/dashboard/stores/rbac.ts'), 'utf8')
    expect(rbac).not.toContain('[cacheKey]: []')
    const ci = readFileSync(join(ROOT, 'storage/framework/defaults/views/dashboard/stores/ci.ts'), 'utf8')
    expect(ci).not.toContain('[runId]: []')
  })
})
