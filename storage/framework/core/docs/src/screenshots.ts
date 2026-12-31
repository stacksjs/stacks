/** Reproducible documentation screenshots, using Bun's native browser view. */
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { captureMaskCss } from './capture-masks'
import { captureBrowser, captureWorkerTempTemplate } from './capture-browser'
import { discoverScreenshotModels, screenshotFixturePath, type ScreenshotFixtures, type ScreenshotModelOptions, type ScreenshotModelPlan } from './screenshot-models'

export { discoverScreenshotModels, planScreenshotModels, screenshotFixturePath } from './screenshot-models'
export type { ScreenshotFixtures, ScreenshotModel, ScreenshotModelOptions, ScreenshotModelPlan } from './screenshot-models'
import { filmScreenshots, type ScreenshotDocsOptions, type ScreenshotDocsPage, type ScreenshotFilm, type ScreenshotFilmOptions, validateScreenshotPublishing, writeScreensPage } from './screenshot-publish'

export { discoverViews, screensFromViews } from './screenshot-views'
export type { ViewScreen, ViewScreenOptions, ViewScreenRule } from './screenshot-views'
export type { ScreenshotDocsOptions, ScreenshotDocsPage, ScreenshotFilm, ScreenshotFilmOptions } from './screenshot-publish'
import { spawnOwnedProcess } from '@stacksjs/cli/owned-process'
import { ChromeLaunchError } from '@stacksjs/testing/browser'
import { version as generatorVersion } from '../package.json'

export type ScreenshotDeviceKind = 'desktop' | 'laptop' | 'tablet' | 'mobile' | 'ios' | 'android' | 'macos'
export type ScreenshotColorScheme = 'light' | 'dark'
export type ScreenshotBackend = 'webkit' | 'chrome'

export interface AllDeviceViewportsOptions {
  includeDark?: boolean
  includeLaptop?: boolean
  includeTabletDark?: boolean
}
export interface ScreenshotViewport {
  name: string
  width: number
  height: number
  /** Readable device/viewport label shown in documentation (e.g. "Desktop", "Tablet", "Mobile"). */
  label?: string
  /** Device form factor used for hardware/browser framing and grouping in documentation. */
  device?: ScreenshotDeviceKind
  /** Optional color scheme emulation (`light` or `dark`). */
  colorScheme?: ScreenshotColorScheme
  /** Optional device pixel ratio (1 to 3). */
  scale?: number
  /** Emulate mobile touch/viewport metrics when using Chrome. */
  mobile?: boolean
}

const VALID_DEVICES = new Set<ScreenshotDeviceKind>(['desktop', 'laptop', 'tablet', 'mobile', 'ios', 'android', 'macos'])

/** Infer a device form factor when a viewport omits `device`. */
export function inferScreenshotDevice(viewport: Pick<ScreenshotViewport, 'name' | 'width' | 'device'>): ScreenshotDeviceKind {
  if (viewport.device && VALID_DEVICES.has(viewport.device)) return viewport.device

  const lower = viewport.name.toLowerCase()
  if (lower.includes('ios') || lower.includes('iphone')) return 'ios'
  if (lower.includes('android') || lower.includes('pixel')) return 'android'
  if (lower.includes('macos') || lower.includes('macbook')) return 'macos'
  if (lower.includes('tablet') || lower.includes('ipad')) return 'tablet'
  if (lower.includes('mobile') || lower.includes('phone')) return 'mobile'
  if (lower.includes('laptop')) return 'laptop'
  if (viewport.width <= 480) return 'mobile'
  if (viewport.width <= 1024) return 'tablet'

  return 'desktop'
}

export type DeviceViewportKey = 'desktop' | 'laptop' | 'tablet' | 'mobile' | 'desktopDark' | 'tabletDark' | 'mobileDark'

/** Standard viewport presets covering desktop, laptop, tablet, mobile, and dark-mode captures. */
export const deviceViewports: Readonly<Record<DeviceViewportKey, Readonly<ScreenshotViewport>>> = {
  desktop: { name: 'desktop', label: 'Desktop', device: 'desktop', width: 1440, height: 900, colorScheme: 'light' },
  laptop: { name: 'laptop', label: 'Laptop', device: 'laptop', width: 1280, height: 800, colorScheme: 'light' },
  tablet: { name: 'tablet', label: 'Tablet', device: 'tablet', width: 820, height: 1180, colorScheme: 'light', mobile: true },
  mobile: { name: 'mobile', label: 'Mobile', device: 'mobile', width: 390, height: 844, colorScheme: 'light', mobile: true },
  desktopDark: { name: 'desktop-dark', label: 'Desktop (Dark)', device: 'desktop', width: 1440, height: 900, colorScheme: 'dark' },
  tabletDark: { name: 'tablet-dark', label: 'Tablet (Dark)', device: 'tablet', width: 820, height: 1180, colorScheme: 'dark', mobile: true },
  mobileDark: { name: 'mobile-dark', label: 'Mobile (Dark)', device: 'mobile', width: 390, height: 844, colorScheme: 'dark', mobile: true },
}

/** Convenience helper returning a multi-device viewport matrix for full responsive coverage. */
export function allDeviceViewports(options: AllDeviceViewportsOptions = {}): ScreenshotViewport[] {
  const list: ScreenshotViewport[] = [
    { ...deviceViewports.desktop },
    ...(options.includeLaptop ? [{ ...deviceViewports.laptop }] : []),
    { ...deviceViewports.tablet },
    { ...deviceViewports.mobile },
  ]

  if (options.includeDark) {
    list.push({ ...deviceViewports.desktopDark })
    if (options.includeTabletDark) list.push({ ...deviceViewports.tabletDark })
    list.push({ ...deviceViewports.mobileDark })
  }

  return list
}

export interface ScreenshotContext {
  view: Bun.WebView
  baseUrl: string
  profile: string
  viewport: ScreenshotViewport
  page: ScreenshotPage & { path: string }
  httpStatus?: number
}
export interface ScreenshotPathContext { fixtures: ScreenshotFixtures, models: ScreenshotModelPlan, profile: string }
export interface ScreenshotPage {
  /** Stable filename, independent of route parameters and translated titles. */
  id: string
  title: string
  path: string | ((context: ScreenshotPathContext) => string | Promise<string>)
  /** Route pattern for an asynchronous fixture-resolved path, without record secrets. */
  route?: string
  /** Explain what the reader sees and what decision this screen supports. */
  description: string
  reason?: string
  /** Bind dynamic route parameters from this model's synthetic fixture. */
  model?: string
  /** Project-relative template paths covered by this screen. */
  sources?: string[]
  profiles?: string[]
  /** Only these configured viewports, for a screen that exists at some sizes only. Default: all. */
  viewports?: string[]
  waitFor: string
  /** Intentional HTTP error screens must name their expected status. */
  expectedStatus?: number
  /** Run after navigation, before readiness and masking. */
  prepare?: (context: ScreenshotContext) => Promise<void>
  /** Application-specific readiness, e.g. data loaded instead of a skeleton. */
  ready?: (context: ScreenshotContext) => Promise<boolean>
  masks?: string[]
  /** A deliberate exclusion remains visible in the inventory. */
  skip?: string
}
export interface ScreenshotConfig {
  baseUrl: string
  outDir: string
  pages: ScreenshotPage[]
  viewports?: ScreenshotViewport[]
  /** Each profile runs in its own process, including Chrome's cookie store. */
  profiles?: Record<string, { prepare?: (context: ScreenshotContext) => Promise<void> }>
  backend?: ScreenshotBackend
  /** Refuse captures when the browser cannot report the document HTTP status. */
  requireHttpStatus?: boolean
  timeoutMs?: number
  /** More tries for a screen that misses its deadline (0 to 3, default 1). Other failures are final. */
  retries?: number
  /** Additional source/version files whose changes require recapture. */
  inputs?: string[]
  /** Optional template coverage. Every .stx needs a page or an explanation. */
  coverage?: { directories: string[], exclude?: Record<string, string> }
  /** Secret env values to redact if an application hook throws. */
  redactEnv?: string[]
  /** Own app models are discovered by default; framework defaults are opt-in. */
  models?: ScreenshotModelOptions | false
  fixtures?: ScreenshotFixtures
  /** Trusted fixture adapter; invoked only during capture, never list/check. */
  data?: {
    prepare: (plan: ScreenshotModelPlan) => Promise<ScreenshotFixtures>
    cleanup?: () => Promise<void>
  }
  /** Join the captured screens into one walkthrough MP4 per viewport, encoded by the capture's browser. */
  film?: ScreenshotFilmOptions | boolean
  /** Write a documentation page that shows every captured screen and the films. */
  docs?: ScreenshotDocsOptions
}
export interface ScreenshotResult {
  id: string
  profile: string
  viewport: ScreenshotViewport
  title: string
  description: string
  reason?: string
  path: string
  status: 'captured' | 'failed' | 'skipped'
  httpStatus?: number
  file?: string
  sha256?: string
  error?: string
  /** How many times a failed screen was tried. */
  attempts?: number
}
export interface ScreenshotReport {
  format: 1
  generator: '@stacksjs/docs/screenshots'
  generatorVersion: string
  configHash: string
  backend: string
  bun: string
  results: ScreenshotResult[]
  models: ScreenshotModelPlan
  inventory: Array<{ id: string, title: string, path: string, targetHash?: string, sources: string[], skip?: string }>
  films?: ScreenshotFilm[]
  docsPage?: ScreenshotDocsPage
}
export interface ScreenshotOptions {
  config?: string
  root?: string
  outDir?: string
  only?: string[]
  viewports?: string[]
  list?: boolean
  check?: boolean
  /** False captures without rebuilding the films and docs page; call publishScreenshots() when the batch is done. */
  publish?: boolean
  onProgress?: (result: ScreenshotResult) => void
}
export const defineScreenshotConfig = (config: ScreenshotConfig): ScreenshotConfig => config
/** The error a capture reports when it misses `timeoutMs`; the only one retried. */
const DEADLINE = 'Screenshot deadline exceeded'
const defaults: ScreenshotViewport[] = [{ name: 'desktop', width: 1440, height: 900 }, { name: 'mobile', width: 390, height: 844 }]
const hash = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const safeName = (value: string): boolean => /^[a-z0-9][a-z0-9._-]*$/i.test(value) && !value.endsWith('.') && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
const cleanPath = (value: string): string => { const url = new URL(value); return url.origin + url.pathname }

export async function validateScreenshotConfig(config: ScreenshotConfig, root: string = process.cwd()): Promise<void> {
  const base = new URL(config.baseUrl)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw new Error('baseUrl must be an http(s) URL without credentials, query or fragment')
  if (!config.outDir || !config.pages.length) throw new Error('outDir and at least one page are required')
  if (config.timeoutMs !== undefined && (!Number.isFinite(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 120_000))
    throw new Error('timeoutMs must be between 100 and 120000')
  if (config.retries !== undefined && (!Number.isInteger(config.retries) || config.retries < 0 || config.retries > 3))
    throw new Error('retries must be a whole number from 0 to 3')
  if (config.backend && !['webkit', 'chrome'].includes(config.backend)) throw new Error('backend must be webkit or chrome')
  if (config.requireHttpStatus !== undefined && typeof config.requireHttpStatus !== 'boolean') throw new Error('requireHttpStatus must be a boolean')

  const profiles = Object.keys(config.profiles ?? { default: {} })
  if (!profiles.length || profiles.some(name => !safeName(name))) throw new Error('Profile names must be safe filenames')

  const ids = new Set<string>()
  const covered = new Set<string>()

  for (const page of config.pages) {
    if (!safeName(page.id) || ids.has(page.id)) throw new Error(`Duplicate or invalid screen id: ${page.id}`)

    ids.add(page.id)
    if (page.expectedStatus !== undefined && (!Number.isInteger(page.expectedStatus) || page.expectedStatus < 100 || page.expectedStatus > 599)) throw new Error(`Invalid expected HTTP status for ${page.id}`)
    if (!page.title.trim() || !page.description.trim() || !page.waitFor.trim()) throw new Error(`Screen ${page.id} needs title, description and waitFor`)
    if (typeof page.path !== 'string' && (typeof page.path !== 'function' || !page.route)) throw new Error(`Screen ${page.id} needs a route pattern for its path resolver`)

    const target = new URL(typeof page.path === 'string' ? page.path : page.route!, base)
    if (target.origin !== base.origin || target.username || target.password) throw new Error(`Screen ${page.id} must stay on baseUrl's origin`)
    if (page.profiles?.some(name => !profiles.includes(name)) || page.profiles?.length === 0) throw new Error(`Unknown or empty profiles for ${page.id}`)

    for (const source of page.sources ?? []) {
      const absolute = resolve(root, source)
      if (isAbsolute(source) || relative(root, absolute).split(/[\\/]/)[0] === '..') throw new Error(`Source must be inside the project: ${source}`)

      await readFile(absolute)
      covered.add(relative(root, absolute).replaceAll('\\', '/'))
    }
  }

  const viewportNames = new Set<string>()

  for (const viewport of config.viewports ?? defaults) {
    if (!safeName(viewport.name) || viewportNames.has(viewport.name) || ![viewport.width, viewport.height].every(value => Number.isInteger(value) && value >= 200 && value <= 7680))
      throw new Error('Viewports need unique safe names and integer dimensions from 200 to 7680')
    if (viewport.device !== undefined && !VALID_DEVICES.has(viewport.device))
      throw new Error(`Unknown viewport device kind: ${String(viewport.device)}`)
    if (viewport.colorScheme !== undefined && viewport.colorScheme !== 'light' && viewport.colorScheme !== 'dark')
      throw new Error(`Invalid viewport colorScheme: ${String(viewport.colorScheme)}`)
    if (viewport.scale !== undefined && (!Number.isFinite(viewport.scale) || viewport.scale < 1 || viewport.scale > 3))
      throw new Error(`Viewport scale must be between 1 and 3: ${viewport.name}`)
    if (viewport.mobile !== undefined && typeof viewport.mobile !== 'boolean')
      throw new Error(`Viewport mobile flag must be a boolean: ${viewport.name}`)

    viewportNames.add(viewport.name)
  }

  if (!viewportNames.size) throw new Error('At least one viewport is required')

  const files = new Set<string>()

  for (const page of config.pages) {
    if (page.viewports !== undefined && (!page.viewports.length || page.viewports.some(name => !viewportNames.has(name)))) throw new Error(`Unknown or empty viewports for ${page.id}`)

    for (const profile of page.profiles ?? profiles) {
      for (const viewport of page.viewports ?? viewportNames) {
        const file = `${page.id}/${profile}-${viewport}.png`
        if (files.has(file.toLowerCase())) throw new Error(`Conflicting screenshot filename: ${file}`)

        files.add(file.toLowerCase())
      }
    }
  }

  for (const input of config.inputs ?? []) await readFile(resolve(root, input))
  validateScreenshotPublishing(config.film === true ? {} : config.film, config.docs, root, config.viewports ?? defaults)
  const missing: string[] = []
  const found = new Set<string>()

  for (const directory of config.coverage?.directories ?? []) {
    const absolute = resolve(root, directory)
    if (isAbsolute(directory) || relative(root, absolute).split(/[\\/]/)[0] === '..') throw new Error('Coverage directories must be inside the project')
    if (!(await stat(absolute)).isDirectory()) throw new Error(`Missing coverage directory: ${directory}`)

    let count = 0

    for await (const entry of new Bun.Glob('**/*.stx').scan({ cwd: absolute, onlyFiles: true })) {
      count++
      const source = relative(root, join(absolute, entry)).replaceAll('\\', '/')
      found.add(source)
      if (!covered.has(source) && !config.coverage?.exclude?.[source]?.trim()) missing.push(source)
    }

    if (!count) throw new Error(`No .stx screens found in ${directory}`)
  }

  for (const [source, reason] of Object.entries(config.coverage?.exclude ?? {})) {
    if (!reason.trim() || !found.has(source)) throw new Error(`Stale or unexplained coverage exclusion: ${source}`)
  }

  if (missing.length) throw new Error(`Undocumented screens:\n${missing.sort().join('\n')}`)
}

function screenshotInventory(config: ScreenshotConfig): ScreenshotReport['inventory'] {
  return config.pages.map((page) => {
    const target = new URL(typeof page.path === 'string' ? page.path : page.route!, config.baseUrl)
    // Preserve the public pathname while detecting changes to private query parameters.
    return { id: page.id, title: page.title, path: target.pathname, targetHash: hash(target.href), sources: page.sources ?? [], ...(page.skip ? { skip: page.skip } : {}) }
  })
}

async function load(configFile: string): Promise<ScreenshotConfig> {
  const config = (await import(`${configFile}?screenshots=${hash(await readFile(configFile))}`)).default as ScreenshotConfig
  if (!config || typeof config !== 'object') throw new Error('Screenshot configuration must have a default export')

  return config
}

async function until(read: () => Promise<boolean>, timeout: number): Promise<void> {
  const end = Date.now() + timeout

  while (!await read()) {
    if (Date.now() >= end) throw new Error('The screen did not become ready before its deadline')

    await Bun.sleep(100)
  }
}

function redacted(error: unknown, config: ScreenshotConfig): string {
  let text = error instanceof Error ? error.message : 'Screenshot capture failed'

  if (error instanceof ChromeLaunchError && error.diagnostics.stderrTail.trim()) {
    const stderr = error.diagnostics.stderrTail.trim()
    const diagnostic = stderr.split('\n').filter(line => /FATAL|Check failed/.test(line)).at(-1) ?? stderr.slice(-750)
    text = `${text.split('\n', 1)[0]}\n${diagnostic}`
  }

  for (const name of config.redactEnv ?? []) {
    const secret = process.env[name]
    if (secret) text = text.replaceAll(secret, '[redacted]')
  }

  return text.slice(0, 1000)
}

// One profile per process: native Chrome shares its process-wide cookie store
// between WebViews. A tab per role would silently leak the previous role's login.
async function captureProfile(configFile: string, profile: string, options: ScreenshotOptions & { staging: string }): Promise<ScreenshotResult[]> {
  const config = await load(configFile)
  const root = resolve(options.root!)
  const output = resolve(root, options.outDir ?? config.outDir)
  const results: ScreenshotResult[] = []
  const models = await discoverScreenshotModels(root, config.models)
  const browser = captureBrowser(config.backend ?? (process.platform === 'darwin' ? 'webkit' : 'chrome'))

  try {
  const fixtures = { ...config.fixtures, ...await config.data?.prepare(models) }
  const timeout = config.timeoutMs ?? 30_000
  const retries = config.retries ?? 1

  for (const viewport of config.viewports ?? defaults) {
    if (options.viewports?.length && !options.viewports.includes(viewport.name)) continue

    for (const page of config.pages) {
      if (options.only?.length && !options.only.includes(page.id)) continue
      if (!(page.profiles ?? Object.keys(config.profiles ?? { default: {} })).includes(profile)) continue
      if (page.viewports && !page.viewports.includes(viewport.name)) continue

      const result: ScreenshotResult = { id: page.id, profile, viewport, title: page.title, description: page.description, ...(page.reason ? { reason: page.reason } : {}), path: new URL(typeof page.path === 'string' ? page.path : page.route!, config.baseUrl).pathname, status: 'failed' }
      results.push(result)
      if (page.skip) { result.status = 'skipped'; result.error = page.skip; process.send?.({ type: 'screenshot-result', result }); continue }
      // A screen that misses its deadline gets another try: on a busy machine
      // the app can stall for a minute, and one stall should not fail a run.
      // Any other failure is the screen's own and repeats, so it is final.
      let tries = 0

      for (let attempt = 0; ; attempt++) {
      tries = attempt + 1
      let phase = 'starting the browser'
      let view: Bun.WebView | undefined
      let timer: ReturnType<typeof setTimeout> | undefined

      try {
        delete result.error
        view = await browser.view(viewport.width, viewport.height)
        await Promise.race([
          (async () => {
            const path = typeof page.path === 'function' ? await page.path({ fixtures, models, profile }) : screenshotFixturePath(page.path, page.model, fixtures, models)
            const target = new URL(path, config.baseUrl)
            if (target.origin !== new URL(config.baseUrl).origin || target.username || target.password) throw new Error('Resolved screenshot path must stay on the configured origin')

            const concrete = { ...page, path }
            const context: ScreenshotContext = { view: view!, baseUrl: config.baseUrl, profile, viewport, page: concrete }
            result.path = target.pathname
            phase = 'emulating the device and color scheme'
            let cdpEmulatedColorScheme = false
            const cdpCall = typeof (view as unknown as { cdp?: (method: string, params?: Record<string, unknown>) => Promise<unknown> }).cdp === 'function'
              ? (method: string, params?: Record<string, unknown>) => (view as unknown as { cdp: (method: string, params?: Record<string, unknown>) => Promise<unknown> }).cdp(method, params)
              : undefined

            if (cdpCall && (viewport.scale !== undefined || viewport.mobile !== undefined)) {
              try {
                await cdpCall('Emulation.setDeviceMetricsOverride', {
                  width: viewport.width,
                  height: viewport.height,
                  deviceScaleFactor: viewport.scale ?? 1,
                  mobile: Boolean(viewport.mobile),
                })
              }
              catch { /* WebKit and non-CDP views keep their configured viewport size. */ }
            }

            if (cdpCall && viewport.colorScheme) {
              try {
                await cdpCall('Emulation.setEmulatedMedia', {
                  features: [{ name: 'prefers-color-scheme', value: viewport.colorScheme }],
                })
                cdpEmulatedColorScheme = true
              }
              catch { /* Fall back to DOM color-scheme attributes after navigation. */ }
            }

            phase = 'preparing the review profile'
            await config.profiles?.[profile]?.prepare?.(context)
            phase = 'opening the screen'
            await view!.navigate(new URL(concrete.path, config.baseUrl).href)

            if (viewport.colorScheme && !cdpEmulatedColorScheme) {
              await view!.evaluate(`(() => {
                const scheme = ${JSON.stringify(viewport.colorScheme)};
                document.documentElement.style.colorScheme = scheme;
                document.documentElement.setAttribute('data-theme', scheme);
                document.documentElement.classList.toggle('dark', scheme === 'dark');
              })()`)
            }

            phase = 'checking the document HTTP status'
            const httpStatus = Number(await view!.evaluate(`performance.getEntriesByType('navigation')[0]?.responseStatus || 0`))

            if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) {
              context.httpStatus = result.httpStatus = httpStatus
            }

            if (!context.httpStatus && (config.requireHttpStatus || page.expectedStatus !== undefined)) throw new Error('The browser did not expose a document HTTP status; choose the chrome backend for HTTP-verified captures')
            if (page.expectedStatus !== undefined ? context.httpStatus !== page.expectedStatus : httpStatus >= 400) throw new Error(`The screen returned HTTP ${httpStatus}${page.expectedStatus !== undefined ? ` instead of ${page.expectedStatus}` : '; check its route, access and fixture'}`)

            phase = 'preparing the screen state'
            await page.prepare?.(context)
            phase = 'waiting for screen readiness'
            await until(async () => Boolean(await view!.evaluate(`Boolean(document.querySelector(${JSON.stringify(page.waitFor)}))`)) && (!page.ready || await page.ready(context)), timeout)
            const actual = String(await view!.evaluate('location.href'))
            if (cleanPath(actual) !== cleanPath(new URL(concrete.path, config.baseUrl).href)) throw new Error('The screen redirected to a different route; check its login and fixture')

            phase = 'loading fonts and visible images'
            await view!.evaluate(`(async () => {
              const style = document.createElement('style'); style.textContent = '*{animation:none!important;transition:none!important;scroll-behavior:auto!important;caret-color:transparent!important}'; document.head.append(style);
              for (const selector of ${JSON.stringify(page.masks ?? [])}) document.querySelectorAll(selector);
              const maskSheet = new CSSStyleSheet();
              maskSheet.replaceSync(${JSON.stringify(captureMaskCss(page.masks ?? []))});
              document.adoptedStyleSheets = [...document.adoptedStyleSheets, maskSheet];
              await document.fonts.ready;
              for (const image of document.images) { const box=image.getBoundingClientRect(); if(box.bottom>0 && box.top<innerHeight && !image.complete) await new Promise(resolve=>{image.addEventListener('load',resolve,{once:true});image.addEventListener('error',resolve,{once:true})}); }
              await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            })()`)
            const broken = await view!.evaluate<boolean>('[...document.images].some(image=>{const r=image.getBoundingClientRect();return r.bottom>0&&r.top<innerHeight&&image.complete&&image.naturalWidth===0})')
            if (broken) throw new Error('A visible image failed to load')

            phase = 'saving the screenshot'
            const picture = new Uint8Array(await (await view!.screenshot()).arrayBuffer())
            const file = `${page.id}/${profile}-${viewport.name}.png`
            const destination = join(output, file)
            await mkdir(dirname(destination), { recursive: true })
            const staged = join(options.staging, `${page.id}-${profile}-${viewport.name}.png`)
            await Bun.write(staged, picture)
            await rename(staged, destination)
            result.file = file
            result.sha256 = hash(picture)
            result.status = 'captured'
          })(),
          new Promise<never>((_, reject) => { timer = setTimeout(() => { view?.close(); reject(new Error(DEADLINE)) }, timeout) }),
        ])
      }
      catch (error) { result.error = `${phase}: ${redacted(error, config)}` }
      finally { if (timer) clearTimeout(timer); view?.close() }
      if (result.status === 'captured' || attempt >= retries || !result.error?.endsWith(DEADLINE)) break

      await Bun.sleep(2000)
      }

      if (result.status !== 'captured' && result.error) result.attempts = tries
      process.send?.({ type: 'screenshot-result', result })
    }
  }

  return results
  } finally {
    try { await browser.close() }
    finally { await config.data?.cleanup?.() }
  }
}

/** Capture the explicit inventory; failures remain in the report and fail CI. */
export async function captureScreenshots(options: ScreenshotOptions = {}): Promise<ScreenshotReport> {
  if (options.list && options.check) throw new Error('Choose list or check, not both')

  const root = resolve(options.root ?? process.cwd())
  const configFile = resolve(root, options.config ?? 'config/screenshots.ts')
  const config = await load(configFile)
  await validateScreenshotConfig(config, root)
  for (const id of options.only ?? []) if (!config.pages.some(page => page.id === id)) throw new Error(`Unknown screen: ${id}`)
  for (const name of options.viewports ?? []) if (!(config.viewports ?? defaults).some(viewport => viewport.name === name)) throw new Error(`Unknown viewport: ${name}`)
  const output = resolve(root, options.outDir ?? config.outDir)
  const inputs = [...new Set([...(config.inputs ?? []), ...config.pages.flatMap(page => page.sources ?? [])])].sort()
  const report: ScreenshotReport = { format: 1, generator: '@stacksjs/docs/screenshots', generatorVersion, models: await discoverScreenshotModels(root, config.models), configHash: hash(Buffer.concat([Buffer.from(generatorVersion), await readFile(configFile), ...await Promise.all(inputs.map(file => readFile(resolve(root, file))))])), inventory: screenshotInventory(config), backend: config.backend ?? (process.platform === 'darwin' ? 'webkit' : 'chrome'), bun: Bun.version, results: [] }
  if (options.list) return report

  if (options.check) {
    const existing = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8')) as ScreenshotReport
    if (existing.generator !== '@stacksjs/docs/screenshots') throw new Error('This is not a Stacks screenshot manifest')
    if (existing.generatorVersion !== generatorVersion || existing.configHash !== report.configHash || existing.models?.sourceHash !== report.models.sourceHash || existing.results.some(result => result.status === 'failed')) throw new Error('Screenshot SDK or inventory changed, or the previous capture failed; capture again')
    if (!coversInventory(existing, config)) throw new Error('Missing screenshot or unexpected result in screenshot inventory')

    await verifyScreenshots(existing, output)

    for (const film of existing.films ?? []) {
      if (isAbsolute(film.file) || relative(output, resolve(output, film.file)).split(/[\\/]/)[0] === '..' || hash(await readFile(join(output, film.file))) !== film.sha256) throw new Error(`Screen film changed: ${film.file}`)
    }

    if (config.film) {
      const selected = config.film === true ? undefined : config.film.viewports
      const counts = new Map<string, number>()

      for (const row of existing.results) {
        const name = row.viewport.name
        if (row.status === 'captured' && (!selected?.length || selected.includes(name))) counts.set(name, (counts.get(name) ?? 0) + 1)
      }

      if ((existing.films?.length ?? 0) !== counts.size || [...counts].some(([name, count]) => !existing.films?.some(film => film.viewport === name && film.screens === count && film.file === `film-${name}.mp4`)))
        throw new Error('A screen film is missing or incomplete; capture again')
    }

    if (config.docs && (!existing.docsPage || existing.docsPage.path !== config.docs.page || hash(await readFile(resolve(root, config.docs.page))) !== existing.docsPage.sha256)) throw new Error('The screens documentation page is missing or changed; capture again')

    return existing
  }

  let previous: ScreenshotReport | undefined

  try {
    const file = join(output, 'manifest.json')
    if ((await lstat(file)).isSymbolicLink()) throw new Error('Screenshot manifest must not be a symlink')

    previous = JSON.parse(await readFile(file, 'utf8')) as ScreenshotReport
    if (previous.generator !== '@stacksjs/docs/screenshots') throw new Error('Refusing to overwrite an unowned manifest')
    if ((options.only?.length || options.viewports?.length) && (previous.configHash !== report.configHash || previous.models?.sourceHash !== report.models.sourceHash || JSON.stringify(previous.inventory) !== JSON.stringify(report.inventory))) throw new Error('Capture inputs or SDK changed; use a fresh output directory or run a complete capture before updating individual screens')
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const owned = new Set(previous?.results.map(result => result.file).filter(Boolean))

  for (const page of config.pages) {
    const directory = join(output, page.id)
    try { if ((await lstat(directory)).isSymbolicLink()) throw new Error(`Screenshot directory is a symlink: ${page.id}`) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }

    for (const profile of page.profiles ?? Object.keys(config.profiles ?? { default: {} })) for (const viewport of config.viewports ?? defaults) {
      if (page.viewports && !page.viewports.includes(viewport.name)) continue

      const file = `${page.id}/${profile}-${viewport.name}.png`

      try {
        const info = await lstat(join(output, file))
        if (info.isSymbolicLink() || !owned.has(file)) throw new Error(`Refusing to overwrite an unowned screenshot: ${file}`)
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }

  for (const name of ['gallery.md', 'manifest.json.tmp']) {
    try {
      const info = await lstat(join(output, name))
      if (info.isSymbolicLink() || !previous) throw new Error(`Refusing to overwrite an unowned screenshot artifact: ${name}`)
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }

  await mkdir(output, { recursive: true })
  const temporary = await mkdtemp(join(output, '.stacks-screenshots-'))
  await Bun.write(join(temporary, 'bunfig.toml'), 'preload = []\n')

  try {
    for (const profile of Object.keys(config.profiles ?? { default: {} })) {
      const resultFile = join(temporary, `${profile}.json`)
      const selected = config.pages.filter(page => (!options.only?.length || options.only.includes(page.id)) && (page.profiles ?? Object.keys(config.profiles ?? { default: {} })).includes(profile))
      const count = selected.reduce((sum, page) => sum + (config.viewports ?? defaults).filter(viewport => (!options.viewports?.length || options.viewports.includes(viewport.name)) && (!page.viewports || page.viewports.includes(viewport.name))).length, 0)
      if (!count) continue

      const runtime = import.meta.path.startsWith('/$bunfs/') ? Bun.which('bun') : process.execPath
      if (!runtime) throw new Error('An installed Bun is required for screenshot workers')

      const entry = import.meta.path.startsWith('/$bunfs/') ? Bun.resolveSync('@stacksjs/docs/screenshots', root) : import.meta.path
      const workerTemp = await mkdtemp(captureWorkerTempTemplate(tmpdir(), process.platform))
      const env = { ...process.env, TMPDIR: workerTemp, TMP: workerTemp, TEMP: workerTemp }
      let worker: ReturnType<typeof spawnOwnedProcess> | undefined
      let timer: ReturnType<typeof setTimeout> | undefined

      try {
        let stderrTail = ''
        const running = worker = spawnOwnedProcess([runtime, '--no-env-file', `--config=${join(temporary, 'bunfig.toml')}`, entry, '--worker', configFile, profile, JSON.stringify({ ...options, root, staging: temporary }), resultFile], { ownerRuntime: runtime, cwd: root, env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', ipc: (message) => {
          const progress = message as { type?: string, result?: ScreenshotResult }
          if (progress?.type === 'screenshot-result' && progress.result) options.onProgress?.(progress.result)
        } })
        const stderrDone = running.stderr
          ? (async () => {
              const reader = running.stderr!.getReader()
              const decoder = new TextDecoder()

              try {
                while (true) {
                  const { done, value } = await reader.read()
                  if (done) break

                  stderrTail = (stderrTail + decoder.decode(value, { stream: true })).slice(-4096)
                }

                stderrTail = (stderrTail + decoder.decode()).slice(-4096)
              }
              catch { /* Worker stream closed during shutdown. */ }
              finally { reader.releaseLock() }
            })()
          : Promise.resolve()
        const code = await Promise.race([running.exited, new Promise<never>((_, reject) => { timer = setTimeout(() => { void running.stop(); reject(new Error(`Screenshot worker timed out for ${profile}`)) }, count * ((config.timeoutMs ?? 30_000) + 2000) * (1 + (config.retries ?? 1)) + 30_000) })])
        await stderrDone

        if (code.code !== 0) {
          const diagnostic = stderrTail.trim()
          throw new Error(diagnostic ? `Screenshot worker failed for ${profile}: ${diagnostic}` : `Screenshot worker failed for ${profile}`)
        }

        report.results.push(...JSON.parse(await readFile(resultFile, 'utf8')) as ScreenshotResult[])
      }
      catch (error) {
        for (const page of selected) for (const viewport of config.viewports ?? defaults) {
          if ((options.viewports?.length && !options.viewports.includes(viewport.name)) || (page.viewports && !page.viewports.includes(viewport.name))) continue

          report.results.push({ id: page.id, profile, viewport, title: page.title, description: page.description, path: new URL(typeof page.path === 'string' ? page.path : page.route!, config.baseUrl).pathname, status: 'failed', error: redacted(error, config) })
        }
      }
      finally {
        if (timer) clearTimeout(timer)
        await worker?.stop()
        await rm(workerTemp, { recursive: true, force: true })
      }
    }

    if (previous && (options.only?.length || options.viewports?.length)) {
      const refreshed = new Set(report.results.map(result => `${result.id}/${result.profile}/${result.viewport.name}`))
      report.results.unshift(...previous.results.filter(result => !refreshed.has(`${result.id}/${result.profile}/${result.viewport.name}`)))
    }
    // A failed refresh still owns the previous PNG, so a later retry can replace
    // it. Its failed status keeps that stale image out of the published gallery.
    for (const result of report.results) {
      if (result.status !== 'failed' || result.file) continue

      const old = previous?.results.find(row => row.id === result.id && row.profile === result.profile && row.viewport.name === result.viewport.name)
      if (old?.file) { result.file = old.file; result.sha256 = old.sha256 }
    }
    // A complete capture retires pictures of screens that no longer exist, so
    // a deleted view does not stay in the published folder. Only files the
    // previous manifest owned are removed.
    if (!options.only?.length && !options.viewports?.length) {
      const current = new Set(report.results.map(result => result.file).filter(Boolean))

      for (const file of owned) {
        if (!file || current.has(file) || isAbsolute(file) || relative(output, resolve(output, file)).split(/[\\/]/)[0] === '..') continue

        await rm(join(output, file), { force: true })
        await rmdir(dirname(join(output, file))).catch(() => { /* Other pictures still live there. */ })
      }
    }

    await mkdir(output, { recursive: true })
    // Publishing reads the merged results, so a partial refresh still films
    // and documents the whole inventory. A film failure keeps the manifest.
    let publishing: unknown

    try {
      if (options.publish !== false && coversInventory(report, config)) {
        if (previous && (config.film || config.docs) && (options.only?.length || options.viewports?.length)) await verifyScreenshots(report, output)
        if (config.film) report.films = await filmScreenshots(output, report.results, config.viewports ?? defaults, config.film === true ? {} : config.film, config.backend)
        if (config.docs) report.docsPage = await writeScreensPage(root, report, { ...config.docs, outDir: options.outDir ?? config.outDir })
      }
    }
    catch (error) { publishing = error }
    await Bun.write(join(output, 'manifest.json.tmp'), `${JSON.stringify(report, null, 2)}\n`)
    await rename(join(output, 'manifest.json.tmp'), join(output, 'manifest.json'))
    const escape = (value: string): string => value.replace(/[\\`*_[\]<>]/g, '\\$&').replaceAll('\n', ' ').replace(/\bhttps?:\/\/[^\s)<>]*[^\s)<>.,;:!?]/g, url => `<${url}>`)
    const gallery = ['# Screen captures', '', `Generated from the explicit screen inventory with @stacksjs/docs ${generatorVersion}. Review the images before publishing.`, '']

    for (const result of report.results) {
      gallery.push(`## ${escape(result.title)} (${result.profile}, ${result.viewport.name})`, '', escape(result.description), '', ...(result.reason ? [escape(result.reason), ''] : []), result.status === 'captured' ? `![${escape(result.title)}](${result.file})` : `**${result.status}:** ${escape(result.error ?? 'No image')}`, '')
    }

    await Bun.write(join(output, 'gallery.md'), `${gallery.join('\n').trimEnd()}\n`)
    if (publishing) throw publishing

    return report
  }
  finally { await rm(temporary, { recursive: true, force: true }) }
}

async function verifyScreenshots(report: ScreenshotReport, output: string): Promise<void> {
  for (const result of report.results) {
    if (result.status !== 'captured') continue

    const file = `${result.id}/${result.profile}-${result.viewport.name}.png`
    if (result.file !== file || !result.sha256 || hash(await readFile(join(output, file))) !== result.sha256)
      throw new Error(`Screenshot bytes changed: ${result.id}`)
  }
}

/**
 * Whether every screen in the inventory has a result, captured or skipped.
 * Films and the docs page describe the whole app, so a partial run into a
 * fresh folder (`--only` with `--out`) must not replace them with a handful.
 */
function coversInventory(report: ScreenshotReport, config: ScreenshotConfig): boolean {
  if (JSON.stringify(report.inventory) !== JSON.stringify(screenshotInventory(config))) return false

  const rows = new Map(report.results.map(row => [`${row.id}/${row.profile}/${row.viewport.name}`, row]))
  let expected = 0

  for (const page of config.pages) {
    for (const profile of page.profiles ?? Object.keys(config.profiles ?? { default: {} })) {
      for (const viewport of config.viewports ?? defaults) {
        if (page.viewports && !page.viewports.includes(viewport.name)) continue

        const row = rows.get(`${page.id}/${profile}/${viewport.name}`)
        if (!row || row.status !== (page.skip ? 'skipped' : 'captured')) return false
        if (row.viewport.width !== viewport.width || row.viewport.height !== viewport.height) return false

        expected++
      }
    }
  }

  return report.results.length === expected
}

/**
 * Rebuild the films and the docs page from the saved manifest, without
 * opening a browser. For a wrapper that captures in batches with
 * `publish: false`, and for changing film or page settings after a capture.
 */
export async function publishScreenshots(options: Pick<ScreenshotOptions, 'config' | 'root' | 'outDir'> = {}): Promise<ScreenshotReport> {
  const root = resolve(options.root ?? process.cwd())
  const config = await load(resolve(root, options.config ?? 'config/screenshots.ts'))
  await validateScreenshotConfig(config, root)
  const output = resolve(root, options.outDir ?? config.outDir)
  const file = join(output, 'manifest.json')
  if ((await lstat(file)).isSymbolicLink()) throw new Error('Screenshot manifest must not be a symlink')

  const report = JSON.parse(await readFile(file, 'utf8')) as ScreenshotReport
  if (report.generator !== '@stacksjs/docs/screenshots') throw new Error('This is not a Stacks screenshot manifest')
  if (!coversInventory(report, config)) throw new Error('This manifest pictures only part of the inventory; capture every screen before publishing its films and page')

  await verifyScreenshots(report, output)
  delete report.films
  delete report.docsPage
  if (config.film) report.films = await filmScreenshots(output, report.results, config.viewports ?? defaults, config.film === true ? {} : config.film, config.backend)
  if (config.docs) report.docsPage = await writeScreensPage(root, report, { ...config.docs, outDir: options.outDir ?? config.outDir })
  await Bun.write(join(output, 'manifest.json.tmp'), `${JSON.stringify(report, null, 2)}\n`)
  await rename(join(output, 'manifest.json.tmp'), file)
  return report
}

if (import.meta.main && process.argv[2] === '--worker') {
  try {
    const results = await captureProfile(process.argv[3]!, process.argv[4]!, JSON.parse(process.argv[5]!))
    await Bun.write(process.argv[6]!, JSON.stringify(results))
  }
  catch (error) {
    // eslint-disable-next-line no-console
    console.error(error instanceof Error ? (error.stack || error.message) : String(error))
    process.exitCode = 1
  }
}
