import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBrowserFilm, serveFilmStudio } from '../src/browser-film'

describe('@stacksjs/docs Round 5 hardening', () => {
  it('serveFilmStudio serves 206 Partial Content for valid Range requests and 416 for invalid ranges', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stacks-film-range-'))
    const file = join(dir, 'sample.mp4')
    await writeFile(file, '0123456789ABCDEF')
    const studio = serveFilmStudio({ '/sample.mp4': file })
    try {
      const partial = await fetch(`${studio.url}sample.mp4`, { headers: { Range: 'bytes=4-9' } })
      expect(partial.status).toBe(206)
      expect(partial.headers.get('content-range')).toBe('bytes 4-9/16')
      expect(partial.headers.get('content-length')).toBe('6')
      expect(await partial.text()).toBe('456789')

      const suffix = await fetch(`${studio.url}sample.mp4`, { headers: { Range: 'bytes=-4' } })
      expect(suffix.status).toBe(206)
      expect(suffix.headers.get('content-range')).toBe('bytes 12-15/16')
      expect(await suffix.text()).toBe('CDEF')

      const invalid = await fetch(`${studio.url}sample.mp4`, { headers: { Range: 'bytes=50-60' } })
      expect(invalid.status).toBe(416)
      expect(invalid.headers.get('content-range')).toBe('bytes */16')
    }
    finally {
      studio.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('openBrowserFilm resets any previous window.__stacksFilm instead of reusing stale state', async () => {
    const evaluated: string[] = []
    await openBrowserFilm(async (script) => {
      evaluated.push(script)
      return true
    }, { fps: 30 })
    expect(evaluated[0]).toContain('delete window.__stacksFilm')
    expect(evaluated[0]).not.toContain('if (window.__stacksFilm) return true')
  })
})
