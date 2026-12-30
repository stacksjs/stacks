import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Http } from '../../http/src/client'
import { fetcher } from '../src/fetcher'
import { AllowedFilter, ApiQueryBuilder } from '../src/query-builder'
import { renderScalarDocsHtml } from '../src/scalar-docs'

describe('wave 2 api & http hardening (#13-#15, #35)', () => {
  test('#13: Fetcher is immutable across multiple calls, honors Retry-After, and passes final attemptReq to response middleware', async () => {
    let hits = 0
    const seenAuth: Array<string | null> = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        hits++
        seenAuth.push(req.headers.get('authorization'))
        const url = new URL(req.url)
        if (url.pathname === '/flaky' && hits === 1) {
          return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } })
        }
        return Response.json({ path: url.pathname, hits })
      },
    })

    try {
      const seenMiddlewareReqs: Request[] = []
      const client = fetcher
        .baseUrl(`http://127.0.0.1:${server.port}`)
        .withToken('tok-123')
        .retry(2, 5)
        .withResponseMiddleware((res, req) => {
          seenMiddlewareReqs.push(req)
          return res
        })

      const r1 = await client.get<{ path: string }>('/flaky')
      expect(r1.status).toBe(200)
      expect(r1.data.path).toBe('/flaky')

      // Second call on same configured client MUST retain baseUrl and token!
      const r2 = await client.get<{ path: string }>('/second')
      expect(r2.status).toBe(200)
      expect(r2.data.path).toBe('/second')
      expect(seenAuth).toEqual(['Bearer tok-123', 'Bearer tok-123', 'Bearer tok-123'])
      expect(seenMiddlewareReqs).toHaveLength(2)
    }
    finally {
      server.stop(true)
    }
  })

  test('#14: Http.sink() streams response body directly to disk without buffering full payload in HttpResponse', async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('chunk-1-'))
            controller.enqueue(new TextEncoder().encode('chunk-2'))
            controller.close()
          },
        })
        return new Response(stream, { status: 200 })
      },
    })
    const dir = mkdtempSync(join(tmpdir(), 'stacks-http-sink-'))
    const dest = join(dir, 'out.txt')
    try {
      const res = await Http.sink(dest).get(`http://127.0.0.1:${server.port}/download`)
      expect(res.status()).toBe(200)
      expect(readFileSync(dest, 'utf8')).toBe('chunk-1-chunk-2')
      // Response body wasn't retained in memory while streaming to sink
      expect((res as any)._bytes.byteLength).toBe(0)
      // Lazy body() access still works if explicitly requested
      expect(res.body()).toBe('chunk-1-chunk-2')
    }
    finally {
      server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#15: ApiQueryBuilder clamps per_page via maxPerPage, escapes LIKE wildcards, and caps whereIn arrays', async () => {
    const calls: Array<{ op: string, args: unknown[] }> = []
    const fakeQuery: any = {
      where(...args: unknown[]) { calls.push({ op: 'where', args }); return fakeQuery },
      whereIn(...args: unknown[]) { calls.push({ op: 'whereIn', args }); return fakeQuery },
      async paginate(opts: unknown) { calls.push({ op: 'paginate', args: [opts] }); return opts },
    }

    const hugeIds = Array.from({ length: 700 }, (_, i) => String(i + 1)).join(',')
    const qb = ApiQueryBuilder.for(
      fakeQuery,
      `?filter[name]=100%25_test\\x&filter[id]=${hugeIds}&per_page=999999&page=2`,
    )
      .allowedFilters([AllowedFilter.partial('name'), AllowedFilter.exact('id')])
      .maxPerPage(50)

    await qb.paginate()

    const likeCall = calls.find(c => c.op === 'where' && c.args[1] === 'like')
    expect(likeCall?.args[2]).toBe('%100\\%\\_test\\\\x%')

    const inCall = calls.find(c => c.op === 'whereIn')
    expect((inCall?.args[1] as unknown[]).length).toBe(500)

    const pageCall = calls.find(c => c.op === 'paginate')
    expect((pageCall?.args[0] as { perPage: number, page: number }).perPage).toBe(50)
    expect((pageCall?.args[0] as { perPage: number, page: number }).page).toBe(2)
  })

  test('#35: renderScalarDocsHtml embeds inline spec once and blocks control-char javascript URLs', () => {
    const spec = { openapi: '3.1.0', info: { title: 'UniqueSpecMarker999', version: '1.0.0' }, paths: {} }
    const html = renderScalarDocsHtml({
      spec,
      specUrl: 'java\tscript:alert(1)',
      favicon: '\x00javascript:alert(2)',
    })
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('java\tscript:')
    const occurrences = html.split('UniqueSpecMarker999').length - 1
    expect(occurrences).toBe(1)

    const protoRel = renderScalarDocsHtml({
      specUrl: '//evil.example/openapi.json',
      cdnUrl: '///evil.example/scalar.js',
      favicon: '/\\evil.example/icon.png',
    })
    expect(protoRel).not.toContain('evil.example')
    expect(protoRel).toContain('/__openapi.json')
  })
})
