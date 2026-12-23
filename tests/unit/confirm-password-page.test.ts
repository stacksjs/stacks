import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { defaultConfig } from '@stacksjs/stx/config'
import { processDirectives } from '@stacksjs/stx/process'
import { click, findChrome, launch, navigate, settle } from '@stacksjs/testing/browser'

const components = resolve(import.meta.dir, '../../storage/framework/defaults/resources/components/Dashboard')

test.skipIf(!findChrome())('the confirm-password page explains a wrong password, and returns to the page after a right one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stacks-confirm-'))
  const html = await processDirectives('<!doctype html><html><body><main><ConfirmPassword /></main></body></html>', {}, join(root, 'Page.stx'), { ...defaultConfig, root, componentsDir: join(components, 'Auth'), additionalComponentsDirs: [join(components, 'UI')], cache: false }, new Set())
  const posted: Array<{ path: string, password: string }> = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (request.method === 'POST') {
        const { password } = await request.json() as { password: string }
        posted.push({ path: pathname, password })
        return password === 'right' ? Response.json({ confirmed: true }) : Response.json({ message: 'The password is incorrect.' }, { status: 422 })
      }
      return new Response(pathname === '/billing' ? '<!doctype html><h1>Billing</h1>' : html, { headers: { 'Content-Type': 'text/html' } })
    },
  })
  let browser: Awaited<ReturnType<typeof launch>> | undefined
  try {
    browser = await launch()
    const { cdp } = browser
    const submit = async (password: string): Promise<void> => {
      await cdp.evaluate(`(() => { const input = document.querySelector('input[name=password]'); input.value = ${JSON.stringify(password)}; input.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await settle(cdp)
      await click(cdp, 'button[type=submit]')
      await settle(cdp)
    }
    await navigate(cdp, `http://127.0.0.1:${server.port}/confirm-password?redirect=%2Fbilling`)
    await settle(cdp)
    await submit('wrong')
    expect(await cdp.evaluate("document.querySelector('[role=alert]')?.textContent.trim()")).toBe('The password is incorrect.')
    await submit('right')
    await settle(cdp)
    expect(await cdp.evaluate('location.pathname')).toBe('/billing')
    expect(posted.map(entry => entry.password)).toEqual(['wrong', 'right'])
    expect(posted[0]!.path).toEndWith('/confirm-password')
  }
  finally {
    await browser?.close()
    server.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
}, 40_000)
