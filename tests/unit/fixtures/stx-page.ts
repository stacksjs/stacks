import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect } from 'bun:test'
import { defaultConfig } from '@stacksjs/stx/config'
import { processDirectives } from '@stacksjs/stx/process'
import { launch, navigate, settle } from '@stacksjs/testing/browser'

const componentsDir = resolve(import.meta.dir, '../../../storage/framework/defaults/resources/components')

export interface StxPageOptions {
  /** The file the source belongs to, which its relative imports resolve from. */
  file?: string
  /** Answers every request but the page itself. Default: 404. */
  fetch?: (request: Request) => Response | Promise<Response>
  /** Runs in the browser before the page's own scripts. */
  before?: string
  /** Browser errors the test expects, such as the console's own line for a 500. */
  allowErrors?: boolean
}

/** Render stx source with the shipped components. */
export async function renderStx(source: string, file: string = join(tmpdir(), 'stacks-stx-page', 'Page.stx'), context: Record<string, unknown> = {}): Promise<string> {
  return processDirectives(source, context, file, { ...defaultConfig, root: dirname(file), componentsDir, cache: false }, new Set())
}

/** Render stx source and use it in a real browser. */
export async function withStxPage(source: string, run: (cdp: Awaited<ReturnType<typeof launch>>['cdp']) => Promise<void>, options: StxPageOptions = {}): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'stacks-stx-page-'))
  let server: ReturnType<typeof Bun.serve> | undefined
  let browser: Awaited<ReturnType<typeof launch>> | undefined
  try {
    const rendered = await renderStx(source.includes('<body') ? source : `<!doctype html><html><head><title>Page</title></head><body>${source}</body></html>`, options.file ?? join(root, 'Page.stx'))
    const html = options.before ? rendered.replace(/<head>/, () => `<head><script>${options.before}</script>`) : rendered
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        const { pathname } = new URL(request.url)
        if (pathname === '/')
          return new Response(html, { headers: { 'Content-Type': 'text/html' } })
        if (pathname === '/favicon.ico')
          return new Response(null, { status: 204 })
        return options.fetch?.(request) ?? new Response(null, { status: 404 })
      },
    })
    browser = await launch()
    await navigate(browser.cdp, `http://127.0.0.1:${server.port}/`)
    await settle(browser.cdp)
    await run(browser.cdp)
    if (!options.allowErrors)
      expect(browser.cdp.errors).toEqual([])
  }
  finally {
    await browser?.close()
    server?.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}
