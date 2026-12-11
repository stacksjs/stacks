import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findChrome, launch } from '../src/browser'
import { auditLighthouse, basicAuditOrigin, formatLighthouseResult, isTransientLighthouseError, lighthouseScores, lighthouseTargets } from '../src/lighthouse'

const categories = { performance: { score: 1 }, accessibility: { score: 1 }, 'best-practices': { score: 1 }, seo: { score: 1 } }

test('protected audits scope credentials to one secure origin', () => {
  expect(basicAuditOrigin('https://preview.test', ['/', 'https://preview.test/pricing'])).toBe('https://preview.test')
  expect(basicAuditOrigin('http://localhost:3000', ['/'])).toBe('http://localhost:3000')
  expect(() => basicAuditOrigin('http://preview.test', ['/'])).toThrow('require HTTPS')
  expect(() => basicAuditOrigin('https://preview.test', ['/', 'https://other.test/'])).toThrow('share --base origin')
})

test('all four categories are required, including explicit zeroes and runtime failures', () => {
  expect(lighthouseScores({ categories })).toEqual({ performance: 100, accessibility: 100, 'best-practices': 100, seo: 100 })
  expect(lighthouseScores({ categories: { ...categories, performance: { score: 0 } } }).performance).toBe(0)
  for (const score of [null, undefined, Number.NaN, 2, -1, '1'])
    expect(() => lighthouseScores({ categories: { ...categories, seo: { score } } })).toThrow('no valid seo score')
  expect(() => lighthouseScores({ categories, runtimeError: { message: 'Navigation failed' } })).toThrow('Navigation failed')
})

test('a production sitemap selects distinct preview paths without changing query values', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
  try {
    const sitemap = join(directory, 'sitemap.xml')
    await writeFile(sitemap, '<urlset><url><loc>https://production.test/</loc></url><url><loc>https://production.test/races?a=1&amp;b=2</loc></url></urlset>')
    expect(await lighthouseTargets({ url: '/#top,/', sitemap, base: 'http://localhost:3942' })).toEqual(['http://localhost:3942/', 'http://localhost:3942/races?a=1&b=2'])
    await writeFile(sitemap, '<urlset/>')
    await expect(lighthouseTargets({ sitemap })).rejects.toThrow('no page URLs')
  }
  finally { await rm(directory, { recursive: true, force: true }) }
  await expect(lighthouseTargets({ url: 'file:///etc/passwd' })).rejects.toThrow('HTTP or HTTPS')
  await expect(lighthouseTargets({ url: 'https://user:password@example.test' })).rejects.toThrow('embedded credentials')
  await expect(lighthouseTargets({})).rejects.toThrow('Pass --url or --sitemap')
})

test('runs standard mobile and desktop profiles, retains failures and writes portable reports', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
  const calls: string[][] = []
  try {
    const results = await auditLighthouse({ urls: ['https://example.test/a-b', 'https://example.test/a/b'], outputDir: join(directory, 'new'), minimum: 100 }, async (args) => {
      calls.push(args)
      const output = args.find(arg => arg.startsWith('--output-path='))!.slice('--output-path='.length)
      await writeFile(`${output}.report.json`, JSON.stringify({ finalUrl: args[4], categories: { ...categories, performance: { score: calls.length === 1 ? .98 : 1 } }, audits: { contrast: { score: 0, title: 'Contrast' }, manual: { score: null } } }))
      await writeFile(`${output}.report.html`, '<html>Lighthouse report</html>')
      return { code: 0, stderr: '' }
    })
    expect(calls).toHaveLength(4)
    expect(calls[0]).not.toContain('--preset=desktop')
    expect(calls[1]).toContain('--preset=desktop')
    expect(calls.every(args => !args.includes('--save-assets'))).toBe(true)
    expect(calls.every(args => args.includes('--only-categories=performance,accessibility,best-practices,seo'))).toBe(true)
    expect(results.map(result => result.passed)).toEqual([false, true, true, true])
    expect(new Set(results.map(result => result.json)).size).toBe(4)
    expect(results[0]!.findings).toEqual([{ id: 'contrast', title: 'Contrast', value: undefined }])
    const summary = JSON.parse(await readFile(join(directory, 'new', 'summary.json'), 'utf8'))
    expect(summary.results).toHaveLength(4)
    expect(summary.minimum).toBe(100)
    expect(summary.status).toBe('complete')
  }
  finally { await rm(directory, { recursive: true, force: true }) }
})

test('can retain raw Lighthouse assets alongside the scored reports', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
  try {
    const results = await auditLighthouse({ urls: ['https://example.test'], outputDir: directory, minimum: 95, saveAssets: true }, async (args) => {
      expect(args).toContain('--save-assets')
      const output = args.find(arg => arg.startsWith('--output-path='))!.slice('--output-path='.length)
      await writeFile(`${output}.report.json`, JSON.stringify({ categories: { ...categories, performance: { score: .92 } } }))
      return { code: 0, stderr: '' }
    })
    expect(results.map(result => [result.device, result.passed])).toEqual([['mobile', false], ['desktop', false]])
  }
  finally { await rm(directory, { recursive: true, force: true }) }
})

test('rejects invalid thresholds before invoking Lighthouse and surfaces failed collection', async () => {
  let invoked = false
  const runner = async () => { invoked = true; return { code: 1, stderr: 'Chrome unavailable' } }
  for (const minimum of [101, -1, Number.NaN])
    await expect(auditLighthouse({ urls: ['https://example.test'], outputDir: '.', minimum }, runner)).rejects.toThrow('Minimum score')
  expect(invoked).toBe(false)
  const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
  try {
    await writeFile(join(directory, 'summary.json'), JSON.stringify({ status: 'complete', results: [{ passed: true }] }))
    await expect(auditLighthouse({ urls: ['https://example.test'], outputDir: directory }, async (args) => {
      if (!args.includes('--preset=desktop')) return runner()
      const output = args.find(arg => arg.startsWith('--output-path='))!.slice('--output-path='.length)
      await writeFile(`${output}.report.json`, JSON.stringify({ categories }))
      return { code: 0, stderr: '' }
    })).rejects.toThrow('Chrome unavailable')
    const receipt = JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8'))
    expect(receipt.status).toBe('failed')
    expect(receipt.results.map((result: { device: string }) => result.device)).toEqual(['desktop'])
    expect(receipt.failures).toEqual([{ url: 'https://example.test/', device: 'mobile', message: 'Chrome unavailable', attempts: 1 }])
    expect(receipt.error).toContain('Chrome unavailable')
  }
  finally { await rm(directory, { recursive: true, force: true }) }
})

test('runs a profile again when Lighthouse fails to record the load, and only then', async () => {
  const navstart = 'Runtime error encountered: Something went wrong with recording the trace over your page load. Please run Lighthouse again. (NO_NAVSTART)'
  expect(isTransientLighthouseError(navstart)).toBe(true)
  expect(isTransientLighthouseError('Lighthouse could not measure the page: The page did not paint any content. (NO_FCP)')).toBe(true)
  expect(isTransientLighthouseError('Runtime error encountered: Lighthouse was unable to reliably load the page you requested. (FAILED_DOCUMENT_REQUEST)')).toBe(false)
  expect(isTransientLighthouseError('Chrome unavailable')).toBe(false)
  await expect(auditLighthouse({ urls: ['https://example.test'], outputDir: '.', attempts: 0 }, async () => ({ code: 0, stderr: '' }))).rejects.toThrow('attempts')

  const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
  try {
    // The first mobile run loses its trace (a non-zero exit), the second records a runtime error in the report itself; the third measures the page.
    let mobileRuns = 0
    const results = await auditLighthouse({ urls: ['https://example.test/pricing'], outputDir: directory, device: 'mobile' }, async (args) => {
      const output = args.find(arg => arg.startsWith('--output-path='))!.slice('--output-path='.length)
      mobileRuns++
      if (mobileRuns === 1) {
        await writeFile(`${output}.report.json`, JSON.stringify({ categories: { ...categories, performance: { score: .1 } } }))
        return { code: 1, stderr: navstart }
      }
      await writeFile(`${output}.report.json`, JSON.stringify(mobileRuns === 2
        ? { runtimeError: { code: 'NO_SCREENSHOTS', message: 'Your page did not paint.' }, categories: {} }
        : { categories }))
      return { code: 0, stderr: '' }
    })
    expect(mobileRuns).toBe(3)
    expect(results.map(result => [result.device, result.passed])).toEqual([['mobile', true]])

    let runs = 0
    await expect(auditLighthouse({ urls: ['https://example.test/pricing'], outputDir: directory, device: 'mobile', attempts: 2 }, async () => {
      runs++
      return { code: 1, stderr: navstart }
    })).rejects.toThrow('NO_NAVSTART')
    expect(runs).toBe(2)
    expect(JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8')).failures).toEqual([{ url: 'https://example.test/pricing', device: 'mobile', message: navstart, attempts: 2 }])

    runs = 0
    await expect(auditLighthouse({ urls: ['https://example.test/pricing'], outputDir: directory, device: 'mobile' }, async () => {
      runs++
      return { code: 1, stderr: 'Chrome unavailable' }
    })).rejects.toThrow('Chrome unavailable')
    expect(runs).toBe(1)
  }
  finally { await rm(directory, { recursive: true, force: true }) }
})

test('reports the measured metric that cost the most performance points', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
  try {
    const [result] = await auditLighthouse({ urls: ['https://example.test'], outputDir: directory, device: 'desktop' }, async (args) => {
      const output = args.find(arg => arg.startsWith('--output-path='))!.slice('--output-path='.length)
      await writeFile(`${output}.report.json`, JSON.stringify({
        categories: {
          ...categories,
          performance: { score: .85, auditRefs: [{ id: 'speed-index', weight: 10 }, { id: 'cumulative-layout-shift', weight: 25 }, { id: 'first-contentful-paint', weight: 65 }, { id: 'diagnostic', weight: 0 }] },
        },
        audits: {
          'speed-index': { score: .5, title: 'Speed Index', displayValue: '1.4 s' },
          'cumulative-layout-shift': { score: .6, title: 'Cumulative Layout Shift', displayValue: '0.2' },
          'first-contentful-paint': { score: 1, title: 'First Contentful Paint' },
          'diagnostic': { score: 0, title: 'Unweighted finding' },
        },
      }))
      return { code: 0, stderr: '' }
    })
    expect(result?.largestPerformanceLoss).toEqual({ id: 'cumulative-layout-shift', title: 'Cumulative Layout Shift', value: '0.2', pointsLost: 10 })
    expect(result?.lcpTraceMs).toBeUndefined()
    expect(formatLighthouseResult(result!)).toContain('Cumulative Layout Shift 0.2 cost 10.00 performance points')
  }
  finally { await rm(directory, { recursive: true, force: true }) }
})

test('records observed LCP timings and identifies the slowest trace phase for an LCP miss', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
  try {
    const [result] = await auditLighthouse({ urls: ['https://example.test'], outputDir: directory, device: 'mobile' }, async (args) => {
      const output = args.find(arg => arg.startsWith('--output-path='))!.slice('--output-path='.length)
      await writeFile(`${output}.report.json`, JSON.stringify({
        categories: { ...categories, performance: { score: .96, auditRefs: [{ id: 'largest-contentful-paint', weight: 25 }] } },
        audits: {
          'largest-contentful-paint': { score: .84, title: 'Largest Contentful Paint', displayValue: '2.7 s' },
          'lcp-breakdown-insight': {
            details: { items: [{ items: [
              { subpart: 'timeToFirstByte', duration: 380.01 },
              { subpart: 'resourceLoadDelay', duration: 0 },
              { subpart: 'resourceLoadDuration', duration: 716.42 },
              { subpart: 'elementRenderDelay', duration: 30 },
              { subpart: 'anotherPhase', duration: 1000 },
              { subpart: 'resourceLoadDelay', duration: -1 },
            ] }] },
          },
        },
      }))
      return { code: 0, stderr: '' }
    })
    expect(result?.lcpTraceMs).toEqual({
      timeToFirstByte: 380.01,
      resourceLoadDelay: 0,
      resourceLoadDuration: 716.42,
      elementRenderDelay: 30,
    })
    expect(formatLighthouseResult(result!)).toContain('LCP trace resource download 716 ms')
    const receipt = JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8'))
    expect(receipt.results[0].lcpTraceMs).toEqual(result?.lcpTraceMs)
  }
  finally { await rm(directory, { recursive: true, force: true }) }
})

test('reports main-thread evidence for a Total Blocking Time miss without copying task URLs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
  try {
    const [result] = await auditLighthouse({ urls: ['https://example.test'], outputDir: directory, device: 'mobile' }, async (args) => {
      const output = args.find(arg => arg.startsWith('--output-path='))!.slice('--output-path='.length)
      await writeFile(`${output}.report.json`, JSON.stringify({
        categories: {
          ...categories,
          performance: { score: .85, auditRefs: [{ id: 'total-blocking-time', weight: 30 }] },
        },
        environment: { benchmarkIndex: 745 },
        audits: {
          'total-blocking-time': { score: .5, title: 'Total Blocking Time', displayValue: '410 ms' },
          'long-tasks': { details: { items: [{ duration: 84 }, { duration: 295.12, url: 'https://example.test/private.js?token=fixture' }, { duration: '900' }] } },
        },
      }))
      return { code: 0, stderr: '' }
    })
    expect(result?.mainThread).toEqual({ benchmarkIndex: 745, longestTaskMs: 295.12 })
    expect(formatLighthouseResult(result!)).toContain('Longest main-thread task 295 ms | Host CPU benchmark 745')
    const summary = await readFile(join(directory, 'summary.json'), 'utf8')
    expect(JSON.parse(summary).results[0].mainThread).toEqual(result?.mainThread)
    expect(summary).not.toContain('private.js')
  }
  finally { await rm(directory, { recursive: true, force: true }) }
})

test('lighthouse source imports chrome helper locally instead of monorepo defaults path (#3663)', async () => {
  const source = await readFile(join(import.meta.dir, '../src/lighthouse.ts'), 'utf8')
  expect(source).toContain("from './chrome'")
  expect(source).not.toContain('../../../defaults/')
})

const realChrome = Boolean(findChrome()) && (process.env.CI ? process.env.STACKS_BROWSER_TESTS === '1' : process.env.STACKS_BROWSER_TESTS !== '0')
describe.skipIf(!realChrome)('warming Chrome before the first audit', () => {
  test('loads every page once, in the given Chrome, before Lighthouse records any', async () => {
    const loads: string[] = []
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      const path = new URL(request.url).pathname
      if (path === '/favicon.ico') return new Response(null, { status: 404 })
      loads.push(path)
      return new Response(`<!doctype html><title>${path}</title><p>${path}`, { headers: { 'content-type': 'text/html' } })
    } })
    const chrome = await launch({ shared: false, viewport: false })
    const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
    const loadsBeforeAudits: string[][] = []
    try {
      const urls = ['/', '/pricing'].map(path => new URL(path, server.url).href)
      await auditLighthouse({ urls, outputDir: directory, device: 'mobile', chromePort: chrome.port, warmUp: true }, async (args) => {
        loadsBeforeAudits.push([...loads])
        const output = args.find(arg => arg.startsWith('--output-path='))!.slice('--output-path='.length)
        await writeFile(`${output}.report.json`, JSON.stringify({ categories }))
        return { code: 0, stderr: '' }
      })
      expect(loadsBeforeAudits[0]).toEqual(['/', '/pricing'])
      // The warm-up's tab is closed again: Lighthouse opens its own.
      const tabs = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(response => response.json()) as { type: string }[]
      expect(tabs.filter(tab => tab.type === 'page')).toHaveLength(1)
    }
    finally {
      await chrome.close()
      server.stop(true)
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)

  test('a custom runner audits without a warm-up unless asked', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
    try {
      // Port 9 is discard: a warm-up that tried to use it would throw.
      const results = await auditLighthouse({ urls: ['https://example.test'], outputDir: directory, device: 'mobile', chromePort: 9 }, async (args) => {
        const output = args.find(arg => arg.startsWith('--output-path='))!.slice('--output-path='.length)
        await writeFile(`${output}.report.json`, JSON.stringify({ categories }))
        return { code: 0, stderr: '' }
      })
      expect(results).toHaveLength(1)
    }
    finally { await rm(directory, { recursive: true, force: true }) }
  })
})
