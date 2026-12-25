import type { MonitoringConfig } from '@stacksjs/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { gunzipSync } from 'node:zlib'
import { pendingServedScripts, startServedSourceMapUploads, uploadServedSourceMaps } from '../src/served-source-maps'

const KEYS = ['STX_DIR', 'STX_SOURCE_MAPS', 'BUGHQ_UPLOAD_TOKEN', 'BUGHQ_RELEASE', 'APP_RELEASE', 'APP_ENV', 'NODE_ENV'] as const
const config = { enabled: true, browser: { bughq: { key: 'public-key', host: 'https://bughq.example', environments: ['production'] } } } as unknown as MonitoringConfig

describe('source maps of served scripts', () => {
  let root: string
  let before: Record<string, string | undefined>
  /** The scripts on disk, and the map each has: null for one that holds nothing of the project. */
  let served: Record<string, object | null>
  let made: string[]
  let sent: Array<{ url: URL, auth: string | null, map: unknown }>
  let answer: (file: string) => Response

  const maker = {
    servedBundleFiles: () => Object.keys(served).sort(),
    servedBundleSourceMap: async (file: string) => {
      made.push(file)
      return served[file]
    },
    projectTemplates: () => [],
    readMinifiedScripts: () => [],
  }
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    sent.push({ url, auth: new Headers(init?.headers).get('authorization'), map: JSON.parse(gunzipSync(init?.body as Uint8Array).toString('utf8')) })
    return answer(url.searchParams.get('file')!)
  }) as typeof fetch
  const target = (release = 'rel-1') => ({ root, host: 'https://bughq.example', release })
  const round = (release?: string) => uploadServedSourceMaps(target(release), 'upload-token', maker, send)

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stacks-served-maps-'))
    before = Object.fromEntries(KEYS.map(key => [key, process.env[key]]))
    for (const key of KEYS) delete process.env[key]
    process.env.APP_ENV = 'production'
    process.env.STX_DIR = join(root, 'state')
    served = { 'modules.aaaaaaaaaaaaaaaa.js': { version: 3, sources: ['resources/views/index.stx'] }, 'modules.bbbbbbbbbbbbbbbb.js': null }
    made = []
    sent = []
    answer = () => new Response(null, { status: 200 })
  })
  afterEach(() => {
    for (const key of KEYS) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('uploads each script once, under the name and release an error carries', async () => {
    const first = await round()
    expect(first).toMatchObject({ uploaded: 1, failed: 0 })
    expect(first.message).toContain('rel-1')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url.origin + sent[0]!.url.pathname).toBe('https://bughq.example/api/debug-files')
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toEqual({ kind: 'sourcemap', release: 'rel-1', file: 'modules.aaaaaaaaaaaaaaaa.js' })
    expect(sent[0]!.auth).toBe('Bearer upload-token')
    expect(sent[0]!.map).toEqual({ version: 3, sources: ['resources/views/index.stx'] })

    // Neither the uploaded one nor the one without a map is made again.
    expect(await round()).toEqual({ uploaded: 0, failed: 0, message: '' })
    expect(made).toHaveLength(2)
    served['modules.cccccccccccccccc.js'] = { version: 3, sources: ['a.ts'] }
    expect(pendingServedScripts(target(), maker)).toEqual(['modules.cccccccccccccccc.js'])
    expect((await round()).uploaded).toBe(1)
    // Another release's errors look for their own maps.
    expect((await round('rel-2')).uploaded).toBe(2)
  })

  it('tries a refused script again next round, and does not hold up the others', async () => {
    served['modules.cccccccccccccccc.js'] = { version: 3, sources: ['c.ts'] }
    answer = file => new Response(null, { status: file.includes('aaaa') ? 503 : 200 })
    const first = await round()
    expect(first).toMatchObject({ uploaded: 1, failed: 1 })
    expect(first.message).toContain('modules.aaaaaaaaaaaaaaaa.js: HTTP 503')
    expect(first.message).not.toContain('upload-token')
    answer = () => new Response(null, { status: 200 })
    expect(await round()).toMatchObject({ uploaded: 1, failed: 0 })
  })

  it('stops asking a BugHQ that does not answer', async () => {
    served = Object.fromEntries(['1', '2', '3', '4', '5'].map(n => [`modules.${n.repeat(16)}.js`, { version: 3, sources: ['x.ts'] }]))
    answer = () => { throw new Error('connection refused') }
    expect(await round()).toMatchObject({ uploaded: 0, failed: 3 })
    expect(sent).toHaveLength(3)
    expect(existsSync(join(root, 'state/uploaded-source-maps.json.lock'))).toBe(false)
  })

  it('leaves a round to the process already at it, unless that one died', async () => {
    const lock = join(root, 'state/uploaded-source-maps.json.lock')
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(lock, '1')
    expect(await round()).toEqual({ uploaded: 0, failed: 0, message: '' })
    expect(sent).toHaveLength(0)
    const old = new Date(Date.now() - 60 * 60 * 1000)
    utimesSync(lock, old, old)
    expect((await round()).uploaded).toBe(1)
  })

  describe('on the page server', () => {
    const start = (options: { loadMaker?: () => Promise<object>, results?: Array<{ ok: boolean, output: string }> } = {}, monitoring = config) => {
      const lines: string[] = []
      const rounds: unknown[] = []
      const uploads = startServedSourceMapUploads(monitoring, {
        root,
        log: { info: line => lines.push(`info ${line}`), warn: line => lines.push(`warn ${line}`) },
        loadMaker: options.loadMaker ?? (async () => maker),
        runRound: async (to) => {
          rounds.push(to)
          return options.results?.shift() ?? { ok: true, output: '' }
        },
        firstRoundMs: 1,
        intervalMs: 5,
      })
      return { uploads, lines, rounds }
    }

    it('has stx keep what maps are made from, and starts a round only when a script is new', async () => {
      process.env.BUGHQ_UPLOAD_TOKEN = 'upload-token'
      process.env.BUGHQ_RELEASE = 'rel-1'
      const { uploads, rounds } = start()
      expect(process.env.STX_SOURCE_MAPS).toBe('1')
      await Bun.sleep(40)
      expect(rounds[0]).toEqual(target())
      await round()
      const before = rounds.length
      await Bun.sleep(40)
      uploads!.stop()
      expect(rounds.length - before).toBeLessThanOrEqual(1)
    })

    it('reports a failure once, not every round', async () => {
      process.env.BUGHQ_UPLOAD_TOKEN = 'upload-token'
      process.env.BUGHQ_RELEASE = 'rel-1'
      const failure = { ok: false, output: 'Uploaded 0 source map(s), 1 failed (HTTP 503).' }
      const { uploads, lines } = start({ results: [failure, { ...failure }, { ...failure }] })
      await Bun.sleep(60)
      uploads!.stop()
      expect(lines.filter(line => line.includes('HTTP 503'))).toHaveLength(1)
    })

    it('does nothing without a token, a release or browser reporting, and respects being turned off', () => {
      const noToken = start()
      expect(noToken.uploads).toBeNull()
      expect(noToken.lines.join()).toContain('BUGHQ_UPLOAD_TOKEN is not set')
      process.env.BUGHQ_UPLOAD_TOKEN = 'upload-token'
      expect(start().lines.join()).toContain('no release name')
      process.env.BUGHQ_RELEASE = 'rel-1'
      expect(start({}, { enabled: true } as MonitoringConfig).uploads).toBeNull()
      expect(process.env.STX_SOURCE_MAPS).toBeUndefined()
      process.env.STX_SOURCE_MAPS = '0'
      expect(start().uploads).toBeNull()
      expect(process.env.STX_SOURCE_MAPS).toBe('0')
    })

    it('says so once when stx is too old to make maps', async () => {
      process.env.BUGHQ_UPLOAD_TOKEN = 'upload-token'
      process.env.BUGHQ_RELEASE = 'rel-1'
      const { uploads, lines, rounds } = start({ loadMaker: async () => ({}) })
      await Bun.sleep(40)
      uploads!.stop()
      expect(rounds).toHaveLength(0)
      expect(lines.filter(line => line.includes('makes no source maps'))).toHaveLength(1)
    })
  })

  it('is started by the page server, before stx renders', () => {
    const server = readFileSync(join(import.meta.dir, '../../buddy/src/production-server.ts'), 'utf8')
    const at = server.indexOf('startServedSourceMapUploads(monitoringConfig')
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(server.indexOf('await stxServe({'))
  })
})
