import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * A skill as an agent can read it: the entrypoint and every reference it
 * discloses, with line wrapping removed. A fact may move between those files or
 * be reworded; what these tests pin is that it is still told somewhere.
 */
function readSkill(name: string): string {
  const directory = resolve('storage/framework/defaults/ai/skills', name)
  const files = ['SKILL.md', ...[...new Bun.Glob('references/*.md').scanSync({ cwd: directory })].sort()]
  return files.map(file => readFileSync(join(directory, file), 'utf8')).join('\n').replace(/\s+/g, ' ')
}

const skill = readSkill('stacks-dashboard')
const developmentSkill = readSkill('stacks-development')
const stxSkill = readSkill('stacks-stx')

describe('dashboard skill contract', () => {
  test('documents root-mounted page routes and dashboard-prefixed APIs', () => {
    expect(skill).toContain('Mount at root, not `/dashboard`')
    expect(skill).toContain('`/api/dashboard/*` is for data Actions')
    expect(skill).toContain('`/settings/config/:section`')
    expect(skill).toContain('`Cmd+,` opens General')
    expect(skill).not.toContain('/dashboard/commerce/products')
    expect(skill).not.toContain('/dashboard/content/posts')
    expect(skill).not.toContain('/dashboard/settings/app')
  })

  test('documents canonical component build and deployment behavior', () => {
    expect(skill).toContain('buddy build components')
    expect(skill).toContain('GET|PUT /api/dashboard/deployments/script')
    expect(skill).toContain('GET /api/dashboard/deployments/terminal')
    expect(skill).toContain('pauses when hidden')
  })

  test('documents native rendered shell caching boundaries', () => {
    expect(skill).toContain("`renderCache: true`, `renderCacheVary: 'source'`")
    expect(skill).toContain('prewarming off')
    expect(skill).toContain('`renderCachePersist: true`')
    expect(skill).not.toContain('four prewarm workers')
    expect(skill).toContain('set `const __stx_skip_cache = true`')
    expect(skill).toContain('Dynamic file routes are never cached')
  })

  test('documents the complete live dashboard audit', () => {
    expect(skill).toContain('scripts/audit.ts')
    expect(skill).toContain('--base-url http://127.0.0.1:3002')
    expect(skill).toContain('`X-STX-Router` fragment')
    expect(skill).toContain('every GET dashboard API')
    expect(skill).toContain('error payload behind a 200')
    expect(skill).toContain('stacks-browse/scripts/browse.ts crawl')
    expect(skill).toContain('console errors, failed subrequests, and horizontal overflow')
    expect(skill).toContain('repeated `--path` flags')
  })

  test('documents component and native input case semantics', () => {
    expect(stxSkill).toContain('**Component tag case is semantic')
    expect(stxSkill).toContain('<Input v-model:value="query">')
    expect(stxSkill).toContain('native void element')
  })

  test('documents server import aliases and browser bundle boundaries', () => {
    expect(stxSkill).toContain('`~/path` or `@/path` for project-root imports in `<script server>`')
    expect(stxSkill).toContain("never contain a bare `import '@stacksjs/browser'`")
    expect(stxSkill).toContain('can be referenced by name in `<script client>`')
  })

  test('keeps generated guidance free of separator dash typography', () => {
    expect(skill).not.toContain('\u2014')
    expect(skill).not.toContain('\u2013')
  })

  test('documents the same-origin dashboard config API', () => {
    expect(developmentSkill).toContain('Mounts the config API on the same dashboard origin')
    expect(developmentSkill).toContain('atomically modifies top-level scalar literals')
    expect(developmentSkill).not.toContain('Config API runs on `dashboardPort + 1`')
    expect(developmentSkill).not.toContain('dashboard config API (port 3003)')
  })

  test('documents the shared client and direct-handler CSRF boundary', () => {
    expect(skill).toContain('`dashboardApi()` for every dashboard network call')
    expect(skill).toContain('never raw `fetch()`')
    expect(skill).toContain('`auth: false` only for intentionally public routes')
    expect(skill).toContain('call `validateDevCsrfRequest()` before reading or mutating state')
  })

  test('keeps dashboard client and server imports in their native runtimes', () => {
    expect(developmentSkill).toContain('framework server helpers use explicit imports')
    expect(developmentSkill).toContain('Leaves `resources/functions` to the STX client auto-import pipeline')
  })
})
