/**
 * Regression for stacksjs/stacks#3525 (upstream stacksjs/stx#2298):
 *
 * A Dashboard `<Button variant="secondary" :disabled="loading() || !nextCursor()">`
 * inside a conditional `:if` pager must forward a `true -> false` disabled
 * transition to its actual descendant `button[data-dashboard-button="secondary"]`
 * node and become keyboard operable once loading finishes.
 */
import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const frameworkRoot = resolve(import.meta.dir, '../../../../..')
const componentsDir = join(frameworkRoot, 'storage/framework/defaults/resources/components/Dashboard/UI')

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = probe.port!
  await probe.stop(true)
  return port
}

describe('Dashboard Button inside conditional pager (#3525)', () => {
  test('forwards true-to-false :disabled transition to the actual button node and allows keyboard activation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-conditional-button-'))
    const viewsDir = join(root, 'views')
    let child: ReturnType<typeof Bun.spawn> | undefined
    let view: InstanceType<typeof Bun.WebView> | undefined

    try {
      await mkdir(viewsDir, { recursive: true })
      const port = await freePort()
      await Promise.all([
        symlink(join(frameworkRoot, 'node_modules'), join(root, 'node_modules'), 'junction'),
        writeFile(join(root, 'bunfig.toml'), 'preload = []\n'),
        writeFile(join(viewsDir, 'index.stx'), `<!doctype html>
<html>
<head><title>Pager</title></head>
<body>
  <section :if="loaded()">
    <nav :if="hasPager()" aria-label="Pagination">
      <Button
        variant="secondary"
        :disabled="loading() || !nextCursor()"
        @click="advance()"
      >
        Next page
      </Button>
    </nav>
  </section>
  <span id="page-count" :text="String(pages())">0</span>
  <script client>
    const loaded = state(false)
    const loading = state(true)
    const nextCursor = state(null)
    const pages = state(0)
    const hasPager = derived(() => loading() || Boolean(nextCursor()))
    function advance() {
      pages.set(pages() + 1)
    }
    window.__pager = {
      showLoading() {
        loaded.set(true)
        loading.set(true)
        nextCursor.set(null)
      },
      finishLoading(cursor) {
        nextCursor.set(cursor)
        loading.set(false)
      },
      pages: () => pages(),
    }
  </script>
</body>
</html>
`),
        writeFile(join(root, 'driver.ts'), `
import { serve } from 'bun-plugin-stx/serve'
serve({
  patterns: ['views'],
  componentsDir: ${JSON.stringify(componentsDir)},
  port: ${port},
  hostname: '127.0.0.1',
  quiet: true,
})
`),
      ])

      child = Bun.spawn([process.execPath, 'driver.ts'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
      })

      const base = `http://127.0.0.1:${port}`
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(1000) }).catch(() => null)
        if (res?.ok)
          break
        await Bun.sleep(100)
      }

      view = new Bun.WebView({ headless: true })
      await view.navigate(`${base}/`)

      const waitUntil = async (expr: string, timeoutMs = 10_000): Promise<void> => {
        const until = Date.now() + timeoutMs
        while (Date.now() < until) {
          if (await view!.evaluate(expr))
            return
          await Bun.sleep(25)
        }
        throw new Error(`Timed out waiting for: ${expr}`)
      }

      await waitUntil('Boolean(window.__pager)')

      // Reveal conditional parent + pager while loading is still true.
      await view.evaluate('window.__pager.showLoading()')
      await waitUntil('Boolean(document.querySelector("button[data-dashboard-button=\\"secondary\\"]"))')

      const whileLoading = await view.evaluate(`(() => {
        const btn = document.querySelector('button[data-dashboard-button="secondary"]')
        return { disabled: btn.disabled, hasAttr: btn.hasAttribute('disabled') }
      })()`) as { disabled: boolean, hasAttr: boolean }
      expect(whileLoading).toEqual({ disabled: true, hasAttr: true })

      // Finish loading with a next cursor -> button must enable on the real DOM node.
      await view.evaluate('window.__pager.finishLoading("cursor-2")')
      await waitUntil('!document.querySelector("button[data-dashboard-button=\\"secondary\\"]").disabled')

      const afterLoading = await view.evaluate(`(() => {
        const btn = document.querySelector('button[data-dashboard-button="secondary"]')
        btn.focus()
        const focused = document.activeElement === btn
        btn.click()
        return {
          disabled: btn.disabled,
          hasAttr: btn.hasAttribute('disabled'),
          focused,
          pages: window.__pager.pages(),
        }
      })()`) as { disabled: boolean, hasAttr: boolean, focused: boolean, pages: number }

      expect(afterLoading).toEqual({
        disabled: false,
        hasAttr: false,
        focused: true,
        pages: 1,
      })
    }
    finally {
      view?.close()
      if (child) {
        try {
          child.kill('SIGTERM')
          await Promise.race([child.exited, Bun.sleep(2000)])
          child.kill('SIGKILL')
        }
        catch {}
      }
      await rm(root, { recursive: true, force: true })
    }
  }, 45_000)
})
