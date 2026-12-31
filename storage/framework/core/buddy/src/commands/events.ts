import type { CLI } from '@stacksjs/types'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, extname, join, relative } from 'node:path'
import process from 'node:process'
import { bold, cyan, dim, formatTable, green, log, onUnknownSubcommand, yellow } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

export interface EventListenerEntry {
  event: string
  listener: string
  file: string
  source: 'Events.ts' | 'Listeners/' | 'Events.ts + Listeners/'
  shouldQueue: boolean
  queue?: string
  delay?: number
  tries?: number
}

function collectFiles(dir: string, extensions: readonly string[]): string[] {
  if (!existsSync(dir))
    return []

  const out: string[] = []

  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    let st

    try {
      st = statSync(full)
    }
    catch {
      continue
    }

    if (st.isDirectory()) {
      out.push(...collectFiles(full, extensions))
    }
    else if (st.isFile() && extensions.includes(extname(name))) {
      out.push(full)
    }
  }

  return out
}

function findNamedListenerFile(base: string, name: string): string | null {
  const clean = name.replace(/\.(ts|js)$/, '')
  const roots = [
    join(base, 'app', 'Listeners'),
    join(base, 'app', 'Actions'),
  ]

  for (const root of roots) {
    for (const ext of ['.ts', '.js']) {
      const direct = join(root, `${clean}${ext}`)
      if (existsSync(direct))
        return direct
    }

    const nested = collectFiles(root, ['.ts', '.js']).find(file => basename(file, extname(file)) === clean)
    if (nested)
      return nested
  }

  return null
}

function extractQueueMetadata(exported: unknown): { shouldQueue: boolean, queue?: string, delay?: number, tries?: number } {
  if (!exported || typeof exported !== 'object')
    return { shouldQueue: false }

  const obj = exported as Record<string, unknown>
  return {
    shouldQueue: obj.shouldQueue === true,
    ...(typeof obj.queue === 'string' && obj.queue ? { queue: obj.queue } : {}),
    ...(typeof obj.delay === 'number' ? { delay: obj.delay } : {}),
    ...(typeof obj.tries === 'number' ? { tries: obj.tries } : {}),
  }
}

/**
 * Discover all event-to-listener registrations from both `app/Events.ts` and
 * auto-discovered `app/Listeners/` modules without mutating the live event bus.
 */
export async function inspectAppEvents(options: { base?: string, event?: string } = {}): Promise<EventListenerEntry[]> {
  const base = options.base ?? process.cwd()
  const byKey = new Map<string, EventListenerEntry>()

  // 1. Inspect `app/Events.ts` (or `.js`)
  const eventsFile = ['ts', 'js']
    .map(ext => join(base, 'app', `Events.${ext}`))
    .find(candidate => existsSync(candidate))

  if (eventsFile) {
    try {
      const mod = await import(`${eventsFile}?t=${Date.now()}`)
      const map = (mod?.default ?? mod) as Record<string, unknown>

      if (map && typeof map === 'object') {
        for (const [eventName, rawListeners] of Object.entries(map)) {
          const list = Array.isArray(rawListeners) ? rawListeners : [rawListeners]

          for (const rawName of list) {
            if (typeof rawName !== 'string' || !rawName.trim())
              continue

            const listenerName = rawName.trim()
            const resolvedPath = findNamedListenerFile(base, listenerName)
            let queueMeta: { shouldQueue: boolean, queue?: string, delay?: number, tries?: number } = { shouldQueue: false }

            if (resolvedPath) {
              try {
                const lmod = await import(`${resolvedPath}?t=${Date.now()}`)
                queueMeta = extractQueueMetadata(lmod?.default ?? lmod)
              }
              catch {
                // Keep defaults when listener cannot be imported cleanly
              }
            }

            const relFile = resolvedPath ? relative(base, resolvedPath) : relative(base, eventsFile)
            const key = `${eventName}\0${resolvedPath ?? listenerName}`
            byKey.set(key, {
              event: eventName,
              listener: listenerName,
              file: relFile,
              source: 'Events.ts',
              ...queueMeta,
            })
          }
        }
      }
    }
    catch {
      // Unreadable Events.ts is ignored so Listeners/ discovery still works
    }
  }

  // 2. Inspect `app/Listeners/**` for `defineListener` / `{ listensTo, handle }` modules
  const listenersDir = join(base, 'app', 'Listeners')

  for (const filepath of collectFiles(listenersDir, ['.ts', '.js'])) {
    try {
      const mod = await import(`${filepath}?t=${Date.now()}`)
      const exported = mod?.default ?? mod
      if (!exported || typeof exported !== 'object' || typeof exported === 'function')
        continue

      const obj = exported as Record<string, unknown>
      if ((typeof obj.listensTo !== 'string' && !Array.isArray(obj.listensTo)) || typeof obj.handle !== 'function')
        continue

      const eventNames = (Array.isArray(obj.listensTo) ? obj.listensTo : [obj.listensTo])
        .map(v => String(v).trim())
        .filter(Boolean)
      const listenerName = typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : basename(filepath, extname(filepath))
      const queueMeta = extractQueueMetadata(obj)
      const relFile = relative(base, filepath)

      for (const eventName of eventNames) {
        const key = `${eventName}\0${filepath}`
        const existing = byKey.get(key)

        if (existing) {
          existing.source = 'Events.ts + Listeners/'
          existing.shouldQueue = existing.shouldQueue || queueMeta.shouldQueue
          if (queueMeta.queue) existing.queue = queueMeta.queue
          if (queueMeta.delay !== undefined) existing.delay = queueMeta.delay
          if (queueMeta.tries !== undefined) existing.tries = queueMeta.tries
        }
        else {
          byKey.set(key, {
            event: eventName,
            listener: listenerName,
            file: relFile,
            source: 'Listeners/',
            ...queueMeta,
          })
        }
      }
    }
    catch {
      // Skip unreadable listener files
    }
  }

  let entries = [...byKey.values()]

  const filterEvent = options.event?.trim().toLowerCase()

  if (filterEvent) {
    entries = entries.filter(e => e.event.toLowerCase().includes(filterEvent))
  }

  entries.sort((a, b) => a.event.localeCompare(b.event) || a.listener.localeCompare(b.listener))
  return entries
}

/**
 * Format discovered event listeners as an aligned CLI table with queued badges.
 */
export function formatEventList(entries: EventListenerEntry[]): string {
  if (entries.length === 0)
    return `${dim('No registered event listeners found.')}\n`

  const rows = entries.map((entry) => {
    const badge = entry.shouldQueue
      ? yellow(`QUEUED${entry.queue ? ` (${entry.queue})` : ''}`)
      : green('SYNC')
    return [
      cyan(entry.event),
      entry.listener,
      badge,
      dim(entry.source),
      dim(entry.file),
    ]
  })

  const border = process.stdout.isTTY ? 'unicode' : 'compact'
  return `${bold('Application Event Listeners')} ${dim(`(${entries.length})`)}\n${formatTable(['Event', 'Listener', 'Mode', 'Source', 'File'], rows, { border })}\n`
}

export function events(buddy: CLI): void {
  buddy
    .command('event:list', 'List all application events and their registered listeners')
    .option('--event <name>', 'Filter listeners by event name')
    .option('--json', 'Output event listeners as JSON', { default: false })
    .example('buddy event:list')
    .example('buddy event:list --event user:registered')
    .example('buddy event:list --json')
    .action(async (options: { event?: string, json?: boolean }) => {
      try {
        const entries = await inspectAppEvents({ event: options.event })

        if (options.json) {
          process.stdout.write(`${JSON.stringify({ total: entries.length, listeners: entries }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        process.stdout.write(formatEventList(entries))
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to list application events:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'event')
}
