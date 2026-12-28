import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const dashboardDevSource = readFileSync(
  join(process.cwd(), 'storage/framework/core/actions/src/dev/dashboard.ts'),
  'utf8',
)

describe('dashboard rendered route cache', () => {
  test('caches source-derived dashboard shells through native STX serving', () => {
    expect(dashboardDevSource).toContain('renderCache: true')
    // By source, unless the app resolves a dashboard language per request:
    // a page rendered in one language must never be served to a reader of
    // another, so those renders vary by request instead (stacksjs/stacks#3521).
    expect(dashboardDevSource).toContain("renderCacheVary: dashboardLocale ? 'request' : 'source'")
    expect(dashboardDevSource).toContain('publicDir: publicPath()')
  })

  test('does not prewarm, so a request never queues behind background renders', () => {
    // Prewarming rendered every route on the serving thread for minutes after
    // "ready", and pages took 3-28s while it ran (stacksjs/stacks#2964).
    expect(dashboardDevSource).toContain('prewarmRenderCache: false')
    expect(dashboardDevSource).not.toMatch(/prewarmRenderCache:\s*(true|\d)/)
  })

  test('invalidates client bundles when dashboard composables change', () => {
    // Both halves of the override chain are watched: the project's own
    // functions and the framework's. The second reads through `defaultsPath`
    // rather than a hardcoded `storage/framework/defaults`, so that it still
    // points at the defaults when they are not vendored (stacksjs/stacks#2941).
    expect(dashboardDevSource).toContain("projectPath('resources/functions')")
    expect(dashboardDevSource).toContain("defaultsPath('resources/functions')")
  })

  test('keeps renders across restarts, watching what the sidebar is built from', () => {
    // A restart used to cost every page its ~1s render again (#3035). A kept
    // page is served only while its inputs are unchanged, and the sidebar
    // reads `config/dashboard.ts` and the models manifest at render time, so
    // both must be watched or a kept page would show an old sidebar.
    // Kept on disk for a standalone dashboard. Behind the serve relay, a rolling
    // restart's old worker could render with stale modules into the shared
    // cache, so each worker keeps its pages in memory instead (e1a427bd2b).
    // Nor are pages kept on disk when they are rendered per language: a kept
    // page has no reader to ask which language it should be in (#3521).
    expect(dashboardDevSource).toContain('renderCachePersist: !relay && !dashboardLocale')
    expect(dashboardDevSource).toContain("projectPath('config')")
    expect(dashboardDevSource).toContain("storagePath('framework/runtime/dashboard')")
    // Rewriting an unchanged manifest would move its mtime on every boot,
    // which reads as a change and discards every kept page.
    expect(dashboardDevSource).toContain('await writeDashboardManifest(')
    expect(readFileSync(join(process.cwd(), 'storage/framework/core/actions/src/dashboard-manifest.ts'), 'utf8')).toContain('writeFileIfChanged(manifestPath,')
  })
})
