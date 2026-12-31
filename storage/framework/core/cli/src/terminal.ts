/**
 * Terminal primitives the CLI docs have described for a long time and this
 * package did not have: `table`, `progress`, `tasks`, `note`, `getTerminalSize`
 * and `isInteractive` (stacksjs/stacks#2581).
 *
 * They are built rather than removed because each one is small, each one has an
 * obvious right answer, and a CLI framework that cannot print a table sends
 * every command author to write their own - which is how twelve slightly
 * different table renderers end up in one repository.
 *
 * Everything here degrades when stdout is not a TTY. A progress bar redrawing
 * itself into a CI log is unreadable, so it prints one line per meaningful step
 * instead.
 */

import process from 'node:process'
import { box, stripAnsi } from './utils'

/** Return to the start of the line and erase it. */
const CLEAR_LINE = '\r\u001B[2K'

/** The terminal's size, with the fallback a pipe or a CI runner gets. */
export function getTerminalSize(): { columns: number, rows: number } {
  // 80x24 is the VT100 default, and the size every tool assumes when it cannot
  // ask. `process.stdout.columns` is `undefined` when stdout is a pipe.
  return {
    columns: process.stdout.columns ?? 80,
    rows: process.stdout.rows ?? 24,
  }
}

/**
 * Whether it is worth prompting or animating.
 *
 * `CI` is checked as well as `isTTY`: some CI providers allocate a TTY, and a
 * spinner still has nobody watching it.
 */
export function isInteractive(): boolean {
  return Boolean(process.stdout.isTTY) && !process.env.CI
}

/** A short boxed aside. Sugar over `box`, which is what it should look like. */
export function note(message: string, title?: string): void {
  console.log(box(message, title === undefined ? {} : { title }))
}

/*
 * `dump`, `dd` and `echo` are NOT here, though the CLI docs asked for them.
 * `@stacksjs/logging` already exports all three, and this package already
 * re-exports that package's `log`. A second implementation under the same name,
 * in a package that shares exports with the first, is how two functions called
 * `dd` end up exiting with different codes.
 *
 *   import { dd, dump, echo } from '@stacksjs/logging'
 */

export interface TableColumn {
  /** Key to read from each row. */
  key: string
  /** Header text. Defaults to the key. */
  header?: string
  /** Column alignment. Defaults to left. */
  align?: 'left' | 'right'
}

export interface TableOptions {
  /** Columns to render, in order. Defaults to the union of every row's keys. */
  columns?: Array<TableColumn | string>
  /** Print the header row. Defaults to true. */
  header?: boolean
}

export interface FormatTableOptions {
  /** Border style. Defaults to `'unicode'`. */
  border?: 'unicode' | 'ascii' | 'minimal' | 'none' | 'compact'
  /** Per-column alignment. Defaults to `'left'`. */
  align?: Array<'left' | 'right' | 'center'>
  /** Horizontal cell padding in spaces. Defaults to `1`. */
  padding?: number
}

export interface PromptTableOptions extends FormatTableOptions {
  /** Print the rendered table to stdout. Defaults to `true`. */
  print?: boolean
}

interface BoxChars {
  topLeft: string
  topMid: string
  topRight: string
  topLine: string
  midLeft: string
  midMid: string
  midRight: string
  midLine: string
  botLeft: string
  botMid: string
  botRight: string
  botLine: string
  vert: string
}

const UNICODE_BOX: BoxChars = {
  topLeft: '┌',
  topMid: '┬',
  topRight: '┐',
  topLine: '─',
  midLeft: '├',
  midMid: '┼',
  midRight: '┤',
  midLine: '─',
  botLeft: '└',
  botMid: '┴',
  botRight: '┘',
  botLine: '─',
  vert: '│',
}

const ASCII_BOX: BoxChars = {
  topLeft: '+',
  topMid: '+',
  topRight: '+',
  topLine: '-',
  midLeft: '+',
  midMid: '+',
  midRight: '+',
  midLine: '-',
  botLeft: '+',
  botMid: '+',
  botRight: '+',
  botLine: '-',
  vert: '|',
}

function alignCell(text: string, width: number, alignment: 'left' | 'right' | 'center' = 'left'): string {
  const visibleLength = stripAnsi(text).length
  const spare = Math.max(0, width - visibleLength)
  if (alignment === 'right')
    return `${' '.repeat(spare)}${text}`

  if (alignment === 'center') {
    const left = Math.floor(spare / 2)
    return `${' '.repeat(left)}${text}${' '.repeat(spare - left)}`
  }

  return `${text}${' '.repeat(spare)}`
}

/**
 * Format tabular data with headers and rows into a Unicode or ASCII box table string.
 * Column widths are measured with ANSI escape codes stripped.
 */
export function formatTable(
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  options: FormatTableOptions = {},
): string {
  const columnCount = Math.max(
    headers.length,
    ...rows.map(row => row.length),
  )
  if (columnCount === 0)
    return ''

  const normalizedHeaders = Array.from({ length: columnCount }, (_, i) => headers[i] ?? '')
  const normalizedRows = rows.map(row =>
    Array.from({ length: columnCount }, (_, i) => {
      const value = row[i]
      if (value === undefined || value === null)
        return ''

      return String(value).replace(/\r?\n/g, ' ')
    }),
  )

  const widths = Array.from({ length: columnCount }, (_, i) =>
    Math.max(
      stripAnsi(normalizedHeaders[i]!).length,
      ...normalizedRows.map(row => stripAnsi(row[i]!).length),
    ),
  )

  const border = options.border ?? 'unicode'
  const rawPadding = options.padding ?? 1
  const padding = Number.isFinite(rawPadding) ? Math.max(0, Math.floor(rawPadding)) : 1
  const padStr = ' '.repeat(padding)
  const alignments = options.align ?? []

  // For a reader that is not a person: columns are told apart, not lined up.
  if (border === 'compact')
    return [...(headers.length > 0 ? [normalizedHeaders] : []), ...normalizedRows].map(row => row.join('  ').trimEnd()).join('\n')

  if (border === 'none' || border === 'minimal') {
    const lines: string[] = []

    if (headers.length > 0) {
      lines.push(normalizedHeaders.map((h, i) => alignCell(h, widths[i]!, alignments[i])).join('  ').trimEnd())
      if (border === 'minimal')
        lines.push(widths.map(w => '─'.repeat(w)).join('  '))
    }

    for (const row of normalizedRows)
      lines.push(row.map((cell, i) => alignCell(cell, widths[i]!, alignments[i])).join('  ').trimEnd())
    return lines.join('\n')
  }

  const chars = border === 'ascii' ? ASCII_BOX : UNICODE_BOX
  const segment = (width: number, ch: string) => ch.repeat(width + padding * 2)
  const topBorder = `${chars.topLeft}${widths.map(w => segment(w, chars.topLine)).join(chars.topMid)}${chars.topRight}`
  const midBorder = `${chars.midLeft}${widths.map(w => segment(w, chars.midLine)).join(chars.midMid)}${chars.midRight}`
  const botBorder = `${chars.botLeft}${widths.map(w => segment(w, chars.botLine)).join(chars.botMid)}${chars.botRight}`
  const renderRow = (cells: string[]) =>
    `${chars.vert}${cells.map((cell, i) => `${padStr}${alignCell(cell, widths[i]!, alignments[i])}${padStr}`).join(chars.vert)}${chars.vert}`

  const lines: string[] = [topBorder]

  if (headers.length > 0) {
    lines.push(renderRow(normalizedHeaders))
    if (normalizedRows.length > 0)
      lines.push(midBorder)
  }

  for (const row of normalizedRows)
    lines.push(renderRow(row))
  lines.push(botBorder)

  return lines.join('\n')
}

/**
 * Render rows as an aligned text table, or print a formatted Unicode/ASCII box
 * table when called as `table(headers, rows, options?)`.
 *
 * Widths are measured with ANSI stripped, so a colored cell does not push its
 * column out by the length of the escape sequence - which is the bug every
 * hand-rolled table renderer has.
 */
export function table(rows: Array<Record<string, unknown>>, options?: TableOptions): string
export function table(headers: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<unknown>>, options?: PromptTableOptions): string
export function table(
  first: Array<Record<string, unknown>> | ReadonlyArray<string>,
  second?: TableOptions | ReadonlyArray<ReadonlyArray<unknown>>,
  third?: PromptTableOptions,
): string {
  if (Array.isArray(second)) {
    const rendered = formatTable(first as ReadonlyArray<string>, second, third)
    if (third?.print !== false && rendered)
      console.log(rendered)
    return rendered
  }

  const rows = first as Array<Record<string, unknown>>
  const options = (second as TableOptions | undefined) ?? {}
  const declared = options.columns ?? [...new Set(rows.flatMap(row => Object.keys(row)))]
  const columns: TableColumn[] = declared.map(entry => (typeof entry === 'string' ? { key: entry } : entry))

  if (columns.length === 0)
    return ''

  const cell = (row: Record<string, unknown>, column: TableColumn): string => {
    const value = Object.hasOwn(row, column.key) ? row[column.key] : undefined
    return value === undefined || value === null ? '' : String(value)
  }

  const widths = columns.map((column) => {
    const header = options.header === false ? '' : column.header ?? column.key
    return Math.max(stripAnsi(header).length, ...rows.map(row => stripAnsi(cell(row, column)).length))
  })

  const pad = (text: string, width: number, align: TableColumn['align']): string => {
    const spare = Math.max(0, width - stripAnsi(text).length)
    return align === 'right' ? ' '.repeat(spare) + text : text + ' '.repeat(spare)
  }

  const lines: string[] = []

  if (options.header !== false) {
    lines.push(columns.map((column, i) => pad(column.header ?? column.key, widths[i]!, column.align)).join('  ').trimEnd())
    lines.push(columns.map((_, i) => '-'.repeat(widths[i]!)).join('  '))
  }

  for (const row of rows)
    lines.push(columns.map((column, i) => pad(cell(row, column), widths[i]!, column.align)).join('  ').trimEnd())

  return lines.join('\n')
}

export interface ProgressRenderState {
  current: number
  total: number
  percentage: number
  label: string
  bar: string
}

export interface ProgressBar {
  /** Begin rendering the progress bar at step 0. */
  start: () => void
  /** Advance the progress bar by `n` steps (default 1). */
  advance: (n?: number) => void
  /** Update the current label and redraw. */
  label: (text: string) => void
  /** Complete the progress bar at 100% and finalize output. */
  finish: (message?: string) => void
  /** Set the current value and redraw. */
  update: (value: number, tokens?: Record<string, string | number>) => void
  /** Add to the current value and redraw. */
  increment: (by?: number) => void
  /** Finish, leaving the cursor on a fresh line. */
  stop: (message?: string) => void
  readonly value: number
  readonly total: number
  readonly currentLabel: string
}

export interface ProgressOptions {
  /** Total steps (alias for `steps`). */
  total?: number
  /** Total steps (Laravel Prompts style alias for `total`). */
  steps?: number
  /** Optional label displayed beside the bar. */
  label?: string
  /** `{label} {bar} {percentage} {value} {total}` plus any token passed to `update`. */
  format?: string
  /** Bar width in characters. Defaults to a third of the terminal. */
  width?: number
  /** Custom line renderer receiving current progress state. */
  render?: (state: ProgressRenderState) => string
}

/**
 * A single-line progress bar supporting both `{ total }` and Laravel Prompts
 * `{ label, steps, render? }` forms (`start`, `advance`, `label`, `finish`).
 *
 * Non-interactive output does not redraw: it prints a line each time the
 * percentage crosses a whole 10%, so a CI log gets ten lines rather than one
 * per update or a screenful of escape codes.
 */
export function progress(options: ProgressOptions): ProgressBar {
  const total = options.total ?? options.steps ?? Number.NaN
  if (!Number.isFinite(total) || total <= 0)
    throw new TypeError(`progress() needs a positive total; got ${options.total ?? options.steps}`)

  let currentLabel = options.label ?? ''
  const defaultFormat = options.label !== undefined
    ? '{label} |{bar}| {percentage}% ({value}/{total})'
    : '|{bar}| {percentage}% | {value}/{total}'
  const format = options.format ?? defaultFormat
  const rawWidth = options.width
  const width = typeof rawWidth === 'number' && Number.isFinite(rawWidth) && rawWidth > 0
    ? Math.floor(rawWidth)
    : Math.max(10, Math.floor(getTerminalSize().columns / 3))
  const interactive = isInteractive()

  let current = 0
  let lastDecile = -1

  const renderLine = (tokens: Record<string, string | number> = {}, force = false): void => {
    const ratio = Math.min(1, current / total)
    const filled = Math.round(ratio * width)
    const percentage = Math.round(ratio * 100)
    const barChars = '█'.repeat(filled) + '░'.repeat(width - filled)
    const line = options.render
      ? options.render({ current, total, percentage, label: currentLabel, bar: barChars })
      : (() => {
          const values: Record<string, string | number> = {
            bar: barChars,
            percentage,
            value: current,
            total,
            label: currentLabel,
            ...tokens,
          }
          return format.replace(/\{(\w+)\}/g, (match, key: string) => (Object.hasOwn(values, key) ? String(values[key]) : match))
        })()

    if (interactive) {
      process.stdout.write(`${CLEAR_LINE}${line}`)
      return
    }

    // Ten lines in a CI log, not one per update.
    const decile = Math.floor(ratio * 10)

    if (force || decile > lastDecile) {
      lastDecile = Math.max(lastDecile, decile)
      console.log(line)
    }
  }

  const bar: ProgressBar = {
    start() {
      current = 0
      lastDecile = -1
      renderLine({}, true)
    },
    advance(n = 1) {
      bar.update(current + n)
    },
    label(text: string) {
      currentLabel = text
      renderLine({}, interactive)
    },
    finish(message) {
      current = total
      renderLine({}, true)

      if (interactive) {
        if (message) {
          process.stdout.write(`${CLEAR_LINE}${message}\n`)
        }
        else {
          process.stdout.write('\n')
        }
      }
      else if (message) {
        console.log(message)
      }
    },
    update(value, tokens = {}) {
      if (Number.isNaN(value))
        return

      current = Math.max(0, Math.min(total, value))
      renderLine(tokens)
    },
    increment(by = 1) {
      bar.update(current + by)
    },
    stop(message) {
      if (interactive)
        process.stdout.write(CLEAR_LINE)
      if (message)
        console.log(message)
      else if (interactive)
        process.stdout.write('\n')
    },
    get value() {
      return current
    },
    get total() {
      return total
    },
    get currentLabel() {
      return currentLabel
    },
  }

  return bar
}

export interface TaskDefinition {
  title: string
  task: () => unknown | Promise<unknown>
  /** Skip this task, optionally saying why. */
  skip?: () => boolean | string
}

export interface TaskOutcome {
  title: string
  status: 'done' | 'skipped' | 'failed'
  /** Present only for `failed`. */
  error?: Error
  durationMs: number
}

/**
 * Run tasks in order, printing each one's outcome.
 *
 * Sequential on purpose: the titles are a narration, and a narration whose
 * lines arrive out of order is worse than no narration. Something that wants
 * concurrency wants `Promise.all` and its own reporting.
 *
 * Stops at the first failure and rethrows, because a task list is a procedure -
 * "build" after a failed "install" would fail differently and confusingly.
 */
export async function tasks(definitions: TaskDefinition[]): Promise<TaskOutcome[]> {
  const outcomes: TaskOutcome[] = []

  for (const definition of definitions) {
    const startedAt = Date.now()
    const skip = definition.skip?.()

    if (skip) {
      console.log(`- ${definition.title}${typeof skip === 'string' ? ` (${skip})` : ''}`)
      outcomes.push({ title: definition.title, status: 'skipped', durationMs: 0 })
      continue
    }

    try {
      await definition.task()
      console.log(`✓ ${definition.title}`)
      outcomes.push({ title: definition.title, status: 'done', durationMs: Date.now() - startedAt })
    }
    catch (error) {
      console.log(`✗ ${definition.title}`)
      outcomes.push({
        title: definition.title,
        status: 'failed',
        error: error instanceof Error ? error : new Error(String(error)),
        durationMs: Date.now() - startedAt,
      })
      throw error
    }
  }

  return outcomes
}
