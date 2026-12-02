/**
 * Every `@stacksjs/stx` name the composables import is one the browser runtime
 * provides.
 *
 * Composables are bundled into page client scripts (the dashboard's mobile
 * sidebar, modal and drawer import `@stacksjs/composables`). There a named
 * `@stacksjs/stx` import is not resolved by the bundler: stx turns it into a
 * lookup on `window.stx`, and reports a page error for any name that runtime
 * does not attach. `cloneSnapshot` once imported `toRaw`, which the runtime
 * does not export, and every dashboard page loaded with that error.
 *
 * The package's own preload mocks `@stacksjs/stx`, so its unit tests cannot
 * see this; this test bundles the real sources the way a page does and checks
 * the result against the real runtime.
 */

import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'

const entry = join(import.meta.dir, '../src/index.ts')

describe('composables in a client script', () => {
  it('import from stx only names the window.stx runtime provides', async () => {
    const stx = await import('@stacksjs/stx') as unknown as {
      getCachedSignalsRuntime: (debug: boolean) => Promise<string>
      transformAutoImports: (code: string) => { stxImports: string[] }
    }

    const build = await Bun.build({ entrypoints: [entry], external: ['@stacksjs/stx'], target: 'browser' })
    expect(build.success).toBe(true)
    const bundle = await build.outputs[0]!.text()
    const { stxImports } = stx.transformAutoImports(bundle)
    expect(stxImports.length).toBeGreaterThan(0)

    const runtime = await stx.getCachedSignalsRuntime(false)
    const start = runtime.indexOf('window.stx=Object.assign(')
    expect(start).toBeGreaterThan(-1)
    const attached = runtime.slice(start)

    const missing = stxImports.filter(name => !new RegExp(`[{,]\\s*${name}\\s*:`).test(attached))
    expect(missing).toEqual([])
  })
})
