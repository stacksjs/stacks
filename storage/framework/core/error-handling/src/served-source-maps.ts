/**
 * Source maps of the scripts a page server builds while it runs (stacksjs/stx#2361).
 *
 * stx builds a page's scripts when the page is first rendered and serves them as
 * `/_stx/modules.<hash>.js`, so `buddy deploy` finds no `.map` file to upload:
 * there is none yet. The server that renders the pages uploads them instead. It
 * looks for new scripts every few minutes and, when there are any, starts this
 * file as a short-lived process that makes the maps and sends them to BugHQ.
 * Making a map of a large script takes a few hundred megabytes for a moment,
 * which must not stay with, or be taken from, the process answering visitors.
 *
 * Maps go to BugHQ only. The page server answers every `.map` address with 404.
 */
import type { MonitoringConfig } from '@stacksjs/types'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { constants, setPriority } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { resolveBrowserBugHqConfig, sendSourceMap } from './browser-bughq'

/** What stx offers to make the maps with (stacksjs/stx#2361). An older version has none of it. */
export interface ServedSourceMapMaker {
  servedBundleFiles: (projectRoot?: string) => string[]
  servedBundleSourceMap: (file: string, options: { projectRoot?: string, templates?: unknown, minified?: unknown }) => Promise<unknown>
  projectTemplates: (projectRoot?: string) => unknown
  readMinifiedScripts: (projectRoot?: string) => unknown
}

export interface ServedSourceMapTarget {
  root: string
  host: string
  release: string
}

/** Scripts of a release that need no further look, by file name. */
interface Handled {
  release: string
  files: string[]
}

/** A round that takes longer than this is stuck, and its lock no longer counts. */
const ROUND_TIMEOUT_MS = 5 * 60 * 1000
const FIRST_ROUND_MS = 60 * 1000
const ROUND_INTERVAL_MS = 5 * 60 * 1000
/** Failures in a row after which BugHQ is taken to be unreachable until the next round. */
const MAX_FAILURES = 3
const TARGET_VARIABLE = 'STACKS_SERVED_SOURCE_MAPS'

function stateFile(root: string): string {
  const dir = process.env.STX_DIR?.trim()
  const base = dir ? (isAbsolute(dir) ? dir : join(root, dir)) : join(root, 'storage/framework/stx')
  return join(base, 'uploaded-source-maps.json')
}

function handledFiles(target: ServedSourceMapTarget): Set<string> {
  try {
    const handled = JSON.parse(readFileSync(stateFile(target.root), 'utf8')) as Handled
    return new Set(handled.release === target.release ? handled.files : [])
  }
  catch {
    return new Set()
  }
}

function saveHandled(target: ServedSourceMapTarget, files: Set<string>): void {
  const file = stateFile(target.root)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ release: target.release, files: [...files].sort() } satisfies Handled))
  renameSync(tmp, file)
}

/** The scripts served since the last round. Cheap: one directory listing and one small file. */
export function pendingServedScripts(target: ServedSourceMapTarget, maker: Pick<ServedSourceMapMaker, 'servedBundleFiles'>): string[] {
  const handled = handledFiles(target)
  return maker.servedBundleFiles(target.root).filter(file => !handled.has(file))
}

/** One round: makes and uploads the map of every script not handled yet. */
export async function uploadServedSourceMaps(
  target: ServedSourceMapTarget,
  token: string,
  maker: ServedSourceMapMaker,
  send: typeof fetch = fetch,
): Promise<{ uploaded: number, failed: number, message: string }> {
  const lock = `${stateFile(target.root)}.lock`
  mkdirSync(dirname(lock), { recursive: true })
  try {
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > ROUND_TIMEOUT_MS)
      rmSync(lock, { force: true })
  }
  catch {
    // Another process removed the lock between existsSync and statSync.
  }
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' })
  }
  catch {
    // Another process of this server is at it.
    return { uploaded: 0, failed: 0, message: '' }
  }

  let uploaded = 0
  let failed = 0
  let lastError = ''
  try {
    const pending = pendingServedScripts(target, maker)
    if (pending.length === 0)
      return { uploaded, failed, message: '' }

    const handled = handledFiles(target)
    const templates = maker.projectTemplates(target.root)
    const minified = maker.readMinifiedScripts(target.root)
    let inARow = 0

    for (const file of pending) {
      let map: unknown

      try {
        map = await maker.servedBundleSourceMap(file, { projectRoot: target.root, templates, minified })
      }
      catch (error) {
        failed++
        lastError = `${file}: ${error instanceof Error ? error.message : String(error)}`
        continue
      }
      // Nothing of the project in it, such as stx's own runtime.
      if (map) {
        const error = await sendSourceMap({ host: target.host, release: target.release, token, file, map: JSON.stringify(map) }, send)

        if (error) {
          failed++
          lastError = `${file}: ${error}`
          if (++inARow === MAX_FAILURES) break
          continue
        }

        inARow = 0
        uploaded++
      }

      handled.add(file)
      saveHandled(target, handled)
    }
  }
  finally {
    rmSync(lock, { force: true })
  }
  return {
    uploaded,
    failed,
    message: failed === 0
      ? uploaded ? `Uploaded ${uploaded} source map${uploaded === 1 ? '' : 's'} of served scripts for release ${target.release} to BugHQ.` : ''
      : `Uploaded ${uploaded} source map(s) of served scripts to BugHQ, ${failed} failed (${lastError}). The next round tries again.`,
  }
}

export interface ServedSourceMapUploads {
  stop: () => void
}

/**
 * Has stx keep what maps are made from, and uploads them while the server runs.
 * Call before the first page is rendered. Does nothing, and says why where the
 * app asked for it, unless browser BugHQ is configured with an upload token.
 */
export function startServedSourceMapUploads(
  config: MonitoringConfig | undefined,
  options: {
    root?: string
    log: { info: (message: string) => void, warn: (message: string) => void }
    loadMaker?: () => Promise<Partial<ServedSourceMapMaker>>
    runRound?: (target: ServedSourceMapTarget) => Promise<{ ok: boolean, output: string }>
    firstRoundMs?: number
    intervalMs?: number
  },
): ServedSourceMapUploads | null {
  const root = options.root ?? process.cwd()
  const browser = resolveBrowserBugHqConfig(config, { cwd: root, onWarning: () => {} })
  if (!browser?.uploadSourceMaps)
    return null

  if (!process.env.BUGHQ_UPLOAD_TOKEN?.trim()) {
    options.log.info('BugHQ: BUGHQ_UPLOAD_TOKEN is not set, so stack traces from browsers name built scripts, not your files.')
    return null
  }

  if (!browser.release) {
    options.log.warn('BugHQ: this app has no release name (BUGHQ_RELEASE, APP_RELEASE or .stacks-release), so source maps cannot be matched to its errors.')
    return null
  }
  // An explicit value wins: `STX_SOURCE_MAPS=0` turns this off.
  process.env.STX_SOURCE_MAPS ??= '1'
  if (process.env.STX_SOURCE_MAPS !== '1' && process.env.STX_SOURCE_MAPS !== 'true')
    return null

  const target: ServedSourceMapTarget = { root, host: browser.host, release: browser.release }
  const loadMaker = options.loadMaker ?? (() => import('@stacksjs/stx') as Promise<Partial<ServedSourceMapMaker>>)
  const runRound = options.runRound ?? runRoundInProcess
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let lastFailure = ''

  const round = async (): Promise<void> => {
    try {
      const maker = await loadMaker()

      if (!isMaker(maker)) {
        options.log.warn('BugHQ: this version of @stacksjs/stx makes no source maps of served scripts. Update it to get readable stack traces from browsers.')
        return
      }

      if (pendingServedScripts(target, maker).length > 0) {
        const { ok, output } = await runRound(target)
        // Once for each kind of failure, not every five minutes.
        if (!ok && output !== lastFailure)
          options.log.warn(`BugHQ: ${output || 'source maps were not uploaded.'}`)
        else if (ok && output)
          options.log.info(`BugHQ: ${output}`)
        lastFailure = ok ? '' : output
      }
    }
    catch (error) {
      options.log.warn(`BugHQ: source maps were not uploaded (${error instanceof Error ? error.message : String(error)}).`)
    }

    schedule(options.intervalMs ?? ROUND_INTERVAL_MS)
  }
  const schedule = (ms: number): void => {
    if (stopped) return

    timer = setTimeout(() => void round(), ms)
    timer.unref?.()
  }
  schedule(options.firstRoundMs ?? FIRST_ROUND_MS)
  return {
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}

function isMaker(stx: Partial<ServedSourceMapMaker>): stx is ServedSourceMapMaker {
  return typeof stx.servedBundleFiles === 'function' && typeof stx.servedBundleSourceMap === 'function'
    && typeof stx.projectTemplates === 'function' && typeof stx.readMinifiedScripts === 'function'
}

async function runRoundInProcess(target: ServedSourceMapTarget): Promise<{ ok: boolean, output: string }> {
  const child = Bun.spawn([process.execPath, fileURLToPath(import.meta.url)], {
    cwd: target.root,
    env: { ...process.env, [TARGET_VARIABLE]: JSON.stringify(target) },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: ROUND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  // Loading stx may print lines of its own; the result starts like this.
  const result = out.split('\n').findLast(line => line.startsWith('Uploaded '))
  if (code === 0)
    return { ok: true, output: result ?? '' }

  return { ok: false, output: result ?? (err.trim().split('\n').at(-1) || `the process uploading source maps ended with code ${code}.`) }
}

if (import.meta.main) {
  // Visitors first: this gives way to the page server on a busy machine.
  try {
    setPriority(constants.priority.PRIORITY_LOW)
  }
  catch {}
  const target = JSON.parse(process.env[TARGET_VARIABLE] ?? 'null') as ServedSourceMapTarget | null
  const token = process.env.BUGHQ_UPLOAD_TOKEN?.trim()

  if (!target || !token) {
    console.error('Started by the page server with a target and BUGHQ_UPLOAD_TOKEN.')
    process.exit(1)
  }

  const { failed, message } = await uploadServedSourceMaps(target, token, await import('@stacksjs/stx') as unknown as ServedSourceMapMaker)
  if (message) console.log(message)
  process.exit(failed ? 1 : 0)
}
