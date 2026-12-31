import type { TinkerValue } from './serialize'
import type { TinkerEvaluation, TinkerFrame, TinkerPanel, TinkerSession, TinkerSessionInfo } from './session'
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { serveTinker } from './protocol'
import { serialize } from './serialize'
import { compileSnippet, createTinkerSession } from './session'

export * from './magic'
export * from './protocol'
export * from './serialize'
export * from './session'
export * from './settle'

export interface TinkerConfig {
  /** Additional modules to preload into the REPL session */
  preload?: string[]
  /** Custom history file path (default: ~/.stacks_tinker_history) */
  historyFile?: string
  /** Maximum history entries to persist (default: 5000) */
  historySize?: number
  /** Working directory for the REPL (default: process.cwd()) */
  cwd?: string
  /** Whether to show the welcome banner (default: true) */
  banner?: boolean
  /** Boot the Stacks app into the session: config, models, jobs, framework helpers (default: true) */
  stacksPreload?: boolean
  /**
   * Speak the frame protocol on stdio instead of a prompt: requests in as JSON
   * lines, frames out. With `eval` or `print`, evaluate that once and exit.
   */
  serve?: boolean
  /** Optional setup script evaluated before `eval`/`print` or the interactive prompt */
  setup?: string
  /** Evaluate a single expression and exit */
  eval?: string
  /** Evaluate and print a single expression, then exit */
  print?: string
  /** Also show the queries and log lines each line produced */
  verbose?: boolean
}

export const REPL_DOT_COMMANDS = [
  '.help',
  '.exit',
  '.models',
  '.routes',
  '.schema',
  '.sql',
  '.panels',
  '.reset',
  '.reload',
  '.editor',
  '.clear',
  '.clear-history',
] as const

export type ReplDotCommand = (typeof REPL_DOT_COMMANDS)[number]

/**
 * Get the path to the tinker history file.
 */
export function getHistoryPath(config?: TinkerConfig): string {
  return config?.historyFile ?? join(homedir(), '.stacks_tinker_history')
}

/**
 * Read history entries from file.
 */
export function readHistory(config?: TinkerConfig): string[] {
  const historyPath = getHistoryPath(config)

  if (!existsSync(historyPath)) {
    return []
  }

  const content = readFileSync(historyPath, 'utf-8')
  return content.split('\n').filter(Boolean)
}

/**
 * Append a single entry to the history file.
 *
 * The history file lives at `~/.stacks_tinker_history` and accumulates
 * every expression a developer types — including any one-off pasted
 * tokens, API keys, or DB credentials. Forcing 0600 permissions keeps
 * the file readable only by the file's owner so other users on a shared
 * machine can't grep it for accidentally-committed secrets.
 */
const historyCountByPath = new Map<string, number>()

export function appendHistory(entry: string, config?: TinkerConfig): void {
  const historyPath = getHistoryPath(config)
  const maxSize = config?.historySize ?? 5000
  const existed = existsSync(historyPath)

  // Create/append with mode 0o600 directly (no TOCTOU 0644 window).
  appendFileSync(historyPath, `${entry}\n`, { mode: 0o600 })

  if (!existed) {
    try { chmodSync(historyPath, 0o600) } catch { /* best-effort */ }
  }

  let count = historyCountByPath.get(historyPath)

  if (count === undefined) {
    count = existed ? readHistory(config).length : 1
    historyCountByPath.set(historyPath, count)
  }
  else {
    count += 1
    historyCountByPath.set(historyPath, count)
  }

  // Only perform a full read+trim when the tracked count exceeds maxSize,
  // avoiding a synchronous full-file read on every single REPL command.
  if (count > maxSize) {
    const entries = readHistory(config)

    if (entries.length > maxSize) {
      const trimmed = entries.slice(entries.length - maxSize)
      writeFileSync(historyPath, `${trimmed.join('\n')}\n`, { mode: 0o600 })
      try { chmodSync(historyPath, 0o600) } catch { /* best-effort */ }
      historyCountByPath.set(historyPath, trimmed.length)
    }
    else {
      historyCountByPath.set(historyPath, entries.length)
    }
  }
}

/**
 * Clear the tinker history file.
 */
export function clearHistory(config?: TinkerConfig): void {
  const historyPath = getHistoryPath(config)
  writeFileSync(historyPath, '', { mode: 0o600 })
  try { chmodSync(historyPath, 0o600) } catch { /* best-effort */ }
  historyCountByPath.set(historyPath, 0)
}

function buildBanner(info: TinkerSessionInfo): string {
  const lines = [
    '',
    `  \x1B[36mStacks Tinker\x1B[0m (Bun v${info.bun})`,
    info.booted
      ? '  Your app is booted: models, jobs, config and framework helpers are globals.'
      : '  Bare session: the app context is not booted.',
  ]
  for (const warning of info.warnings)
    lines.push(`  \x1B[33m${warning}\x1B[0m`)
  lines.push(
    '',
    '  \x1B[2mDeclarations persist between lines. A query needs no await: User.first() is the row.',
    '  dump(value) inspects, dd(value) inspects and stops. Tab completes names and members.',
    '  .help for commands, .exit or Ctrl+D to leave.\x1B[0m',
    '',
    '',
  )
  return lines.join('\n')
}

export function buildReplHelpText(): string {
  return [
    '  .models            list registered models and their tables',
    '  .routes            list registered application routes',
    '  .schema [table]    inspect database tables, columns, and row counts',
    '  .sql <query>       run a raw SQL query against the active database',
    '  .panels            show app, services, runtime, and driver panels',
    '  .reset             clear user-declared session variables',
    '  .reload            reload .tinkerbelle/driver.{ts,js}',
    '  .editor            enter multiline editor mode (.end or Ctrl+D to run, .cancel to abort)',
    '  .clear             clear the terminal screen',
    '  .clear-history     wipe the persisted tinker history file',
    '  .help              show this command list',
    '  .exit              leave the session',
    '  dump(v), dd(v)     inspect a value; dd also stops the line',
    '',
  ].join('\n')
}

/** Write to the terminal directly. The session captures `process.stdout`, so the REPL's own output must not go through it. */
function terminal(text: string, fd: 1 | 2 = 1): void {
  writeSync(fd, text)
}

/** Print a described value for a terminal. The inverse of `serialize`, lossy on purpose. */
export function renderValue(value: TinkerValue, indent = ''): string {
  const inner = `${indent}  `

  switch (value.t) {
    case 'undefined': return 'undefined'
    case 'null': return 'null'
    case 'boolean': return String(value.v)
    case 'number': return String(value.v)
    case 'bigint': return `${value.v}n`
    case 'string': return JSON.stringify(value.v) + (value.truncated ? ` ... ${value.truncated} more characters` : '')
    case 'symbol': return `Symbol(${value.v})`
    case 'function': return `[${value.kind === 'class' ? 'class' : 'Function'}: ${value.name}]`
    case 'date': return value.v ?? 'Invalid Date'
    case 'regexp': return value.v
    case 'url': return value.v
    case 'promise': return 'Promise {}'
    case 'bytes': return `${value.ctor}(${value.length}) <${value.hex}${value.length > 64 ? ' ...' : ''}>`
    case 'ref': return `[Circular *${value.id}]`
    case 'cut': return `[${value.ctor ?? 'Object'}]`
    case 'error': return value.stack ?? `${value.name}: ${value.message}`
    case 'array': {
      if (!value.items.length && !value.more)
        return `${value.ctor ? `${value.ctor} ` : ''}[]`
      const items = value.items.map(item => `${inner}${renderValue(item, inner)}`)
      if (value.more)
        items.push(`${inner}... ${value.more} more`)
      return `${value.ctor ? `${value.ctor} ` : ''}[\n${items.join(',\n')}\n${indent}]`
    }
    case 'set': {
      const items = value.items.map(item => `${inner}${renderValue(item, inner)}`)
      if (value.more)
        items.push(`${inner}... ${value.more} more`)
      return items.length ? `Set(${value.size}) {\n${items.join(',\n')}\n${indent}}` : 'Set(0) {}'
    }
    case 'map': {
      const entries = value.entries.map(([key, item]) => `${inner}${renderValue(key, inner)} => ${renderValue(item, inner)}`)
      if (value.more)
        entries.push(`${inner}... ${value.more} more`)
      return entries.length ? `Map(${value.size}) {\n${entries.join(',\n')}\n${indent}}` : 'Map(0) {}'
    }
    case 'html': return `[${value.kind}${value.title ? ` ${value.title}` : ''}: ${value.html.length} characters of markup]`
    case 'model': {
      const entries = value.attributes.map(([key, item]) => `${inner}${key}: ${renderValue(item, inner)}`)
      for (const name of value.hidden ?? [])
        entries.push(`${inner}${name}: [hidden]`)
      for (const [name, item] of value.loaded ?? [])
        entries.push(`${inner}${name}: ${renderValue(item, inner)}`)
      if (value.more)
        entries.push(`${inner}... ${value.more} more`)
      return `${value.model} {\n${entries.join(',\n')}\n${indent}}`
    }
    case 'object': {
      if (!value.entries.length && !value.more)
        return `${value.ctor ? `${value.ctor} ` : ''}{}`
      const entries = value.entries.map(([key, item]) => `${inner}${key}: ${renderValue(item, inner)}`)
      if (value.more)
        entries.push(`${inner}... ${value.more} more`)
      return `${value.ctor ? `${value.ctor} ` : ''}{\n${entries.join(',\n')}\n${indent}}`
    }
  }
}

function formatPanelsForTerminal(panels: TinkerPanel[]): string {
  if (!panels.length)
    return '  No panels available.\n'

  const lines: string[] = []

  for (const panel of panels) {
    lines.push(`  \x1B[36m${panel.title}\x1B[0m`)

    for (const section of panel.sections) {
      if (section.title)
        lines.push(`    \x1B[1m${section.title}\x1B[0m`)
      const width = section.rows.reduce((max, [k]) => Math.max(max, k.length), 0)
      for (const [key, value] of section.rows)
        lines.push(`      ${key.padEnd(width)}  ${value}`)
    }
  }

  return `${lines.join('\n')}\n`
}

/**
 * Build a Node/Bun `readline` completer backed by `session.complete()`.
 */
export function buildReplCompleter(session: Pick<TinkerSession, 'complete'>): (line: string) => [string[], string] {
  return (line: string): [string[], string] => {
    const trimmed = line.trimStart()

    if (trimmed.startsWith('.') && !trimmed.includes(' ')) {
      const hits = REPL_DOT_COMMANDS.filter(cmd => cmd.startsWith(trimmed))
      return [hits.length ? [...hits] : [...REPL_DOT_COMMANDS], trimmed]
    }

    const items = session.complete(line)
    const dotMatch = /\.([A-Z_$][\w$]*)?$/i.exec(line)

    if (dotMatch) {
      const memberPrefix = dotMatch[1] ?? ''
      return [items.map(item => item.label), memberPrefix]
    }

    const identMatch = /([A-Z_$][\w$]*)$/i.exec(line)
    const prefix = identMatch ? identMatch[1]! : ''
    return [items.map(item => item.label), prefix]
  }
}

export type ReplDotCommandOutcome = 'continue' | 'exit' | 'editor'

/**
 * Execute an interactive REPL dot-command (e.g. `.models`, `.routes`, `.schema`, `.sql`, `.panels`, `.reset`, `.reload`, `.editor`, `.clear`, `.clear-history`, `.help`, `.exit`).
 */
export async function executeReplDotCommand(
  trimmed: string,
  session: TinkerSession,
  config: TinkerConfig,
  write: (text: string, fd?: 1 | 2) => void = terminal,
): Promise<ReplDotCommandOutcome> {
  if (trimmed === '.exit')
    return 'exit'

  if (trimmed === '.editor') {
    write('  \x1B[2m// Entering editor mode (.end or Ctrl+D to evaluate, .cancel to abort)\x1B[0m\n')
    return 'editor'
  }

  if (trimmed === '.help') {
    write(buildReplHelpText())
    return 'continue'
  }

  if (trimmed === '.clear') {
    write('\x1B[2J\x1B[H')
    return 'continue'
  }

  if (trimmed === '.clear-history') {
    clearHistory(config)
    write('  History cleared.\n')
    return 'continue'
  }

  if (trimmed === '.reset') {
    session.reset()
    write('  Session variables cleared.\n')
    return 'continue'
  }

  if (trimmed === '.reload') {
    try {
      const driver = await session.loadDriver({ reload: true })
      if (driver)
        write(`  Reloaded driver "${driver.name || driver.path}"${driver.hasPanels ? ' (with panels)' : ''}.\n`)
      else
        write('  No .tinkerbelle/driver.{ts,js} found in this directory.\n')
    }
    catch (error) {
      write(`  Reload failed: ${error instanceof Error ? error.message : String(error)}\n`, 2)
    }

    return 'continue'
  }

  if (trimmed === '.models') {
    const models = session.models()

    if (!models.length) {
      write('  No models registered in this session.\n')
      return 'continue'
    }

    const width = models.reduce((max, model) => Math.max(max, model.name.length), 0)

    for (const model of models) {
      const table = model.table ? ` (${model.table})` : ''
      write(`  ${model.name.padEnd(width)}  ${model.attributes.length} attributes${table}\n`)
    }

    return 'continue'
  }

  if (trimmed === '.routes') {
    const routeList = await session.routes()

    if (!routeList.length) {
      write('  No routes registered in this session.\n')
      return 'continue'
    }

    const width = routeList.reduce((max, r) => Math.max(max, r.method.length), 0)

    for (const r of routeList) {
      const meta = [r.name ? `[${r.name}]` : '', r.middleware?.length ? `(${r.middleware.join(', ')})` : ''].filter(Boolean).join(' ')
      write(`  ${r.method.padEnd(width)}  ${r.path}${meta ? `  ${meta}` : ''}\n`)
    }

    return 'continue'
  }

  if (trimmed === '.schema' || trimmed.startsWith('.schema ')) {
    const tableArg = trimmed.slice('.schema'.length).trim() || undefined
    const tables = await session.schema(tableArg)

    if (!tables.length) {
      write(tableArg ? `  Table "${tableArg}" not found.\n` : '  No database tables available.\n')
      return 'continue'
    }

    for (const table of tables) {
      const count = table.rowCount !== undefined ? ` (${table.rowCount} rows)` : ''
      write(`  \x1B[36m${table.name}\x1B[0m${count}\n`)

      for (const col of table.columns) {
        const flags = [col.primaryKey ? 'PK' : '', col.nullable === false ? 'NOT NULL' : ''].filter(Boolean).join(', ')
        write(`    ${col.name}: ${col.type}${flags ? ` [${flags}]` : ''}\n`)
      }
    }

    return 'continue'
  }

  if (trimmed === '.sql' || trimmed.startsWith('.sql ')) {
    const query = trimmed.slice('.sql'.length).trim()

    if (!query) {
      write('  Usage: .sql <query>\n')
      return 'continue'
    }

    try {
      const result = await session.sql(query)
      write(`${renderValue(serialize(result.rows))}\n`)
      write(`  \x1B[2m(${result.rows.length} row${result.rows.length === 1 ? '' : 's'}, ${result.durationMs}ms)\x1B[0m\n`)
    }
    catch (error) {
      write(`  SQL error: ${error instanceof Error ? error.message : String(error)}\n`, 2)
    }

    return 'continue'
  }

  if (trimmed === '.panels') {
    const panelList = await session.panels()
    write(formatPanelsForTerminal(panelList))
    return 'continue'
  }

  write(`  unknown command ${trimmed}\n`)
  return 'continue'
}

function printFrame(frame: TinkerFrame, verbose: boolean): void {
  switch (frame.type) {
    case 'stdout':
      terminal(frame.text)
      break
    case 'stderr':
      terminal(frame.text, 2)
      break
    case 'dump':
      terminal(`${renderValue(frame.value)}\n`)
      break
    case 'probe':
      terminal(`\x1B[2m  line ${frame.line + 1}:\x1B[0m ${frame.kind === 'time' ? `${frame.ms} ms` : renderValue(frame.value, '  ')}\n`)
      break
    case 'query':
      if (verbose)
        terminal(`\x1B[2m  ${frame.durationMs ?? '?'}ms  ${frame.sql}\x1B[0m\n`, 2)
      break
    case 'log':
      if (verbose)
        terminal(`\x1B[2m  [${frame.level}] ${frame.message}\x1B[0m\n`, 2)
      break
    case 'cancelled':
      terminal('  \x1B[33mEvaluation cancelled.\x1B[0m\n', 2)
      break
  }
}

async function loadPreloads(modules: string[] | undefined, cwd: string): Promise<string[]> {
  const failed: string[] = []

  for (const mod of modules ?? []) {
    const name = mod.replace(/[@/\-.]/g, '_').replace(/^_+/, '')

    try {
      const specifier = mod.startsWith('.') ? resolve(cwd, mod) : mod
      ;(globalThis as Record<string, unknown>)[name] = await import(specifier)
    }
    catch (error) {
      failed.push(`${mod}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return failed
}

const INCOMPLETE = /Unexpected end of file|Unterminated|Expected "\}" but found end of file|Expected "\)" but found end of file|Expected "\]" but found end of file/

/** Whether a parse failure means "keep typing" rather than "this is wrong". */
export function isIncompleteSnippet(code: string, cwd: string): boolean {
  try {
    compileSnippet(code, cwd)
    return false
  }
  catch (error) {
    const messages = error instanceof AggregateError
      ? error.errors.map(item => String((item as { message?: unknown })?.message ?? item))
      : [String((error as { message?: unknown })?.message ?? error)]
    return messages.some(message => INCOMPLETE.test(message))
  }
}

/**
 * Start a Stacks tinker session.
 *
 * Boots the app in this process (config overrides, then models, jobs and
 * framework helpers as globals) and evaluates TypeScript against it. Without
 * `eval`, `print` or `serve` it is an interactive prompt whose declarations
 * persist from line to line.
 *
 * @example
 * ```ts
 * import { startTinker } from '@stacksjs/tinker'
 *
 * await startTinker()                                  // interactive
 * await startTinker({ print: 'User.count()' })         // evaluate, print, exit
 * await startTinker({ serve: true })                   // speak the frame protocol on stdio
 * ```
 */
export async function startTinker(config: TinkerConfig = {}): Promise<{ exitCode: number }> {
  const cwd = config.cwd ?? process.cwd()
  const boot = config.stacksPreload !== false

  if (config.serve) {
    const once = config.eval ?? config.print
    const { ok } = await serveTinker({ cwd, boot, ...(once !== undefined ? { once } : {}) })
    return { exitCode: ok ? 0 : 1 }
  }

  const verbose = config.verbose === true
  const session = await createTinkerSession({ cwd, boot, onFrame: frame => printFrame(frame, verbose) })
  for (const failure of await loadPreloads(config.preload, session.info.cwd))
    terminal(`\x1B[33mpreload failed: ${failure}\x1B[0m\n`, 2)

  const report = (evaluation: TinkerEvaluation, print: boolean): void => {
    if (!evaluation.ok) {
      if (evaluation.cancelled)
        return

      const thrown = evaluation.thrown
      terminal(`${thrown instanceof Error ? Bun.inspect(thrown, { colors: Boolean(process.stderr.isTTY) }) : `Uncaught ${Bun.inspect(thrown)}`}\n`, 2)
      return
    }

    if (print && evaluation.value !== undefined) {
      // Reuse the captured snapshot. Reading a getter or calling toJSON again can change it.
      const result = evaluation.frames.find(frame => frame.type === 'result')
      if (result)
        terminal(`${renderValue(result.value)}\n`)
    }
  }

  if (config.setup) {
    const setupEval = await session.evaluate(config.setup)

    if (!setupEval.ok) {
      report(setupEval, false)

      if (config.eval !== undefined || config.print !== undefined) {
        session.dispose()
        return { exitCode: 1 }
      }
    }
  }

  if (config.eval !== undefined || config.print !== undefined) {
    for (const warning of session.info.warnings)
      terminal(`\x1B[33m${warning}\x1B[0m\n`, 2)
    const evaluation = await session.evaluate(config.print ?? config.eval ?? '')
    report(evaluation, config.print !== undefined)
    session.dispose()
    return { exitCode: evaluation.ok ? 0 : 1 }
  }

  if (config.banner !== false)
    terminal(buildBanner(session.info))

  const { createInterface } = await import('node:readline')
  const { Writable } = await import('node:stream')
  const output = new Writable({
    // eslint-disable-next-line pickier/no-unused-vars
    write(chunk, encoding, callback) {
      terminal(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      callback()
    },
  })
  const historySize = config.historySize ?? 5000
  const reader = createInterface({
    input: process.stdin,
    output,
    terminal: Boolean(process.stdin.isTTY),
    // readline wants newest first; the file is oldest first.
    history: readHistory(config).slice(-historySize).reverse(),
    historySize,
    prompt: '> ',
    completer: buildReplCompleter(session),
  })

  let buffer = ''
  let editorMode = false
  let exitCode = 0
  reader.prompt()

  try {
    for await (const line of reader) {
      const trimmed = line.trim()

      if (editorMode) {
        if (trimmed === '.cancel') {
          editorMode = false
          buffer = ''
          terminal('  Editor buffer discarded.\n')
          reader.setPrompt('> ')
          reader.prompt()
          continue
        }

        if (trimmed === '.end') {
          editorMode = false
          const code = buffer
          buffer = ''

          if (code.trim()) {
            try {
              appendHistory(code.replace(/\n/g, ' '), config)
            }
            catch {
              // An unwritable history file is not a reason to refuse the line.
            }

            const evaluation = await session.evaluate(code)
            report(evaluation, true)
            exitCode = evaluation.ok ? 0 : 1
          }

          reader.setPrompt('> ')
          reader.prompt()
          continue
        }

        buffer = buffer ? `${buffer}\n${line}` : line
        reader.setPrompt('... ')
        reader.prompt()
        continue
      }

      if (!buffer && trimmed.startsWith('.')) {
        const outcome = await executeReplDotCommand(trimmed, session, config)
        if (outcome === 'exit')
          break

        if (outcome === 'editor') {
          editorMode = true
          buffer = ''
          reader.setPrompt('... ')
          reader.prompt()
          continue
        }

        reader.prompt()
        continue
      }

      buffer = buffer ? `${buffer}\n${line}` : line

      if (!buffer.trim()) {
        buffer = ''
        reader.prompt()
        continue
      }

      if (isIncompleteSnippet(buffer, session.info.cwd)) {
        reader.setPrompt('... ')
        reader.prompt()
        continue
      }

      const code = buffer
      buffer = ''

      try {
        appendHistory(code.replace(/\n/g, ' '), config)
      }
      catch {
        // An unwritable history file is not a reason to refuse the line.
      }

      const evaluation = await session.evaluate(code)
      report(evaluation, true)
      exitCode = evaluation.ok ? 0 : 1
      reader.setPrompt('> ')
      reader.prompt()
    }

    // If EOF (Ctrl+D) ended editor mode with accumulated code, evaluate it cleanly.
    if (editorMode && buffer.trim()) {
      const evaluation = await session.evaluate(buffer)
      report(evaluation, true)
      exitCode = evaluation.ok ? 0 : 1
    }
  }
  finally {
    reader.close()
    session.dispose()
  }

  return { exitCode }
}

/**
 * Convenience function to evaluate a single expression in tinker context
 * and return the result.
 */
export async function tinkerEval(expression: string, config: TinkerConfig = {}): Promise<{ exitCode: number }> {
  return startTinker({ ...config, eval: expression })
}

/**
 * Convenience function to evaluate and print a single expression.
 */
export async function tinkerPrint(expression: string, config: TinkerConfig = {}): Promise<{ exitCode: number }> {
  return startTinker({ ...config, print: expression })
}
