/**
 * One renderer per tab. Each takes a record's section and returns an element;
 * none of them keeps state beyond what its own controls hold.
 */
import type { CacheEntry, DebugbarRecord, DebugbarSummary, EventEntry, ExceptionEntry, JobEntry, LogEntry, MailEntry, MeasureEntry, MessageEntry, ModelsSection, QueriesSection, QueryEntry, RouteSection, SignInAsListing, ViewSection } from '../types'
import type { Child } from './dom'
import { bytes, clear, copyButton, empty, h, keyValues, ms, plural, safe, tree } from './dom'
import { format, highlight, interpolate } from './sql'

export interface Entry {
  id: string
  method: string
  url: string
  status?: number
  kind: 'page' | 'fragment' | 'api'
  duration?: number
  at: number
  record?: DebugbarRecord
  missing?: boolean
}

export interface ClientOptions {
  shortcut?: string | false
  signInAs?: boolean
  tokenStorageKey?: string
  slowQueryMs?: number
}

export interface PanelHost {
  options: ClientOptions
  token: string
  entries: () => Entry[]
  currentId: () => string | undefined
  select: (id: string) => void
  recent: () => Promise<Array<{ id: string, startedAt: string, summary: DebugbarSummary }>>
  clearRecords: () => Promise<void>
  clearLocal?: () => void
  prefs: { follow: boolean, interpolate: boolean }
  /** Records listed from the server by "Load recent", kept across redraws. */
  serverEntries?: Entry[]
  savePrefs: () => void
  request: (path: string, init?: RequestInit) => Promise<Response>
}

function section<T>(record: DebugbarRecord, name: string): T | undefined {
  return record.collectors[name] as T | undefined
}

function at(value: number): HTMLElement {
  return h('span', { class: 'num dim', title: 'Time since the request began' }, `+${ms(value)}`)
}

function levelClass(level: string): string {
  if (level === 'error' || level === 'fatal' || level === 'critical')
    return 'tag bad'
  if (level === 'warning' || level === 'warn')
    return 'tag warn'

  return 'tag'
}

function filterable<T>(items: T[], text: (item: T) => string, render: (item: T, index: number) => HTMLElement, placeholder: string, extra?: (toolbar: HTMLElement, redraw: () => void) => ((item: T) => boolean) | void): HTMLElement {
  const list = h('ul', { class: 'rows' })
  const input = h('input', { 'class': 'input', 'type': 'search', 'placeholder': placeholder, 'aria-label': placeholder })
  const shown = h('span', { class: 'stat' })
  const toolbar = h('div', { class: 'toolbar' }, input)
  let predicate: ((item: T) => boolean) | void
  const redraw = (): void => {
    const needle = input.value.trim().toLowerCase()
    clear(list)
    let count = 0
    items.forEach((item, index) => {
      if (needle && !text(item).toLowerCase().includes(needle))
        return
      if (predicate && !predicate(item))
        return

      count++
      list.appendChild(render(item, index))
    })
    shown.textContent = count === items.length ? plural(items.length, 'entry', 'entries') : `${count} of ${items.length}`
    if (count === 0)
      list.appendChild(h('li', { class: 'empty' }, 'Nothing matches.'))
  }
  predicate = extra?.(toolbar, redraw)
  toolbar.append(h('span', { class: 'grow' }), shown)
  input.addEventListener('input', safe(redraw))
  redraw()
  return h('div', null, toolbar, list)
}

// Messages and logs ----------------------------------------------------------

export function messagesPanel(record: DebugbarRecord): HTMLElement {
  const messages = section<MessageEntry[]>(record, 'messages') ?? []
  if (messages.length === 0)
    return empty('No messages. Call debugbar.info(), .warn(), .error() or .addMessage() during a request.')

  return filterable(messages, message => `${message.level} ${message.label ?? ''} ${message.message}`, message => h('li', { class: 'row' },
    h('div', { class: 'main' },
      h('div', { class: 'mono' }, message.message),
      message.context !== undefined && h('div', { class: 'meta' }, tree(message.context)),
    ),
    h('div', { class: 'side' }, message.label && h('span', { class: 'tag accent' }, message.label), h('span', { class: levelClass(message.level) }, message.level), at(message.at)),
  ), 'Filter messages')
}

export function logsPanel(record: DebugbarRecord): HTMLElement {
  const logs = section<LogEntry[]>(record, 'logs') ?? []
  if (logs.length === 0)
    return empty('Nothing was logged during this request.')

  return filterable(logs, log => `${log.level} ${log.message}`, log => h('li', { class: 'row' },
    h('div', { class: 'main' },
      h('div', { class: 'mono' }, log.message),
      log.context !== undefined && h('div', { class: 'meta' }, tree(log.context)),
    ),
    h('div', { class: 'side' }, h('span', { class: levelClass(log.level) }, log.level), at(log.at)),
  ), 'Filter logs')
}

// Queries --------------------------------------------------------------------

function queryRow(query: QueryEntry, index: number, slowest: number, host: PanelHost): HTMLElement {
  const text = (): string => host.prefs.interpolate ? interpolate(query.sql, query.params) : query.sql
  const row = h('li', { 'class': 'row q', 'data-slow': query.slow, 'data-failed': Boolean(query.error) })
  const code = h('div', { 'role': 'button', 'tabindex': '0', 'aria-expanded': 'false', 'title': 'Show the whole statement' })
  const bindings = h('div', { class: 'bindings', hidden: true })

  const draw = (): void => {
    const open = row.hasAttribute('data-open')
    clear(code)
    code.appendChild(highlight(open ? format(text()) : text()))
    code.setAttribute('aria-expanded', String(open))
    bindings.hidden = !open || query.params.length === 0
  }
  const toggle = (): void => {
    row.toggleAttribute('data-open')
    draw()
  }
  code.addEventListener('click', safe(toggle))
  code.addEventListener('keydown', safe((event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      toggle()
    }
  }))
  if (query.params.length > 0)
    bindings.append(h('span', { class: 'dim' }, 'Bindings '), tree(query.params, 1))
  draw()

  const share = slowest > 0 ? Math.max(2, Math.round(query.duration / slowest * 100)) : 0
  row.append(
    h('div', { class: 'main' },
      h('div', { class: 'line' }, h('span', { class: 'idx' }, String(index + 1)), code),
      bindings,
      h('div', { class: 'meta' },
        query.source && h('span', { class: 'mono' }, query.source),
        query.rows !== undefined && h('span', null, plural(query.rows, 'row')),
        query.duplicates && h('span', { class: 'tag warn', title: 'Identical statement and bindings ran this many times' }, `duplicate x${query.duplicates}`),
        !query.duplicates && query.similar && query.similar > 1 && h('span', { class: 'tag', title: 'Statements with this shape in the request' }, `similar x${query.similar}`),
        query.slow && h('span', { class: 'tag warn' }, 'slow'),
        query.error && h('span', { class: 'tag bad' }, query.error),
      ),
    ),
    h('div', { class: 'side' },
      h('span', { class: `meter${query.slow ? ' warn' : ''}`, title: 'Share of the slowest statement' }, h('i', { style: `width:${share}%` })),
      h('span', { class: 'num' }, ms(query.duration)),
      copyButton(() => interpolate(query.sql, query.params)),
    ),
  )
  return row
}

function normalizeQueryShape(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/\$\d+/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\bIN\s*\([^)]*\)/gi, 'IN (?)')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function queriesPanel(record: DebugbarRecord, host: PanelHost): HTMLElement {
  const queries = section<QueriesSection>(record, 'queries')
  if (!queries || queries.statements.length === 0)
    return empty('No queries ran during this request.')

  const slowest = Math.max(...queries.statements.map(query => query.duration))
  const list = h('ul', { class: 'rows' })
  const search = h('input', { 'class': 'input', 'type': 'search', 'placeholder': 'Filter statements', 'aria-label': 'Filter statements' })
  const filters = { slow: false, duplicates: false, sortByTime: false, groupByShape: false }
  const toggle = (label: string, key: keyof typeof filters, count?: number): HTMLButtonElement => {
    const button = h('button', { 'class': 'btn', 'type': 'button', 'aria-pressed': 'false' }, count === undefined ? label : `${label} ${count}`)
    button.addEventListener('click', safe(() => {
      filters[key] = !filters[key]
      button.setAttribute('aria-pressed', String(filters[key]))
      draw()
    }))
    return button
  }
  const bindingsToggle = h('button', { 'class': 'btn', 'type': 'button', 'aria-pressed': String(host.prefs.interpolate), 'title': 'Write bound values into each statement' }, 'Bindings inline')
  bindingsToggle.addEventListener('click', safe(() => {
    host.prefs.interpolate = !host.prefs.interpolate
    host.savePrefs()
    bindingsToggle.setAttribute('aria-pressed', String(host.prefs.interpolate))
    draw()
  }))
  const shown = h('span', { class: 'stat' })

  function draw(): void {
    const needle = search.value.trim().toLowerCase()
    let rows = queries!.statements.map((query, index) => ({ query, index }))
    if (needle)
      rows = rows.filter(({ query }) => query.sql.toLowerCase().includes(needle) || (query.source ?? '').toLowerCase().includes(needle))
    if (filters.slow)
      rows = rows.filter(({ query }) => query.slow)
    if (filters.duplicates)
      rows = rows.filter(({ query }) => query.duplicates || (query.similar ?? 0) > 1)
    clear(list)

    if (filters.groupByShape) {
      const grouped = new Map<string, { sample: QueryEntry, count: number, totalMs: number, maxMs: number, slowCount: number, source?: string }>()

      for (const { query } of rows) {
        const shape = normalizeQueryShape(query.sql)
        const cur = grouped.get(shape)

        if (cur) {
          cur.count++
          cur.totalMs += query.duration
          if (query.duration > cur.maxMs)
            cur.maxMs = query.duration
          if (query.slow)
            cur.slowCount++
          if (!cur.source && query.source)
            cur.source = query.source
        }
        else {
          grouped.set(shape, {
            sample: query,
            count: 1,
            totalMs: query.duration,
            maxMs: query.duration,
            slowCount: query.slow ? 1 : 0,
            source: query.source,
          })
        }
      }

      const groups = [...grouped.values()].sort((a, b) => b.totalMs - a.totalMs || b.count - a.count)
      const totalSqlMs = Math.max(groups.reduce((acc, g) => acc + g.totalMs, 0), 0.01)

      for (const group of groups) {
        const pct = Math.min(100, Math.max(4, Math.round(group.totalMs / totalSqlMs * 100)))
        const avg = group.totalMs / group.count
        list.appendChild(h('li', { class: 'row' },
          h('div', { class: 'main' },
            highlight(group.sample.sql),
            h('div', { class: 'meta' },
              h('span', { class: group.count > 1 ? 'tag warn' : 'tag' }, `×${group.count}`),
              h('span', null, `avg ${ms(avg)}`),
              group.count > 1 && h('span', null, `max ${ms(group.maxMs)}`),
              h('span', null, `${Math.round(group.totalMs / totalSqlMs * 100)}% of SQL`),
              group.slowCount > 0 && h('span', { class: 'tag warn' }, `${group.slowCount} slow`),
              group.source && h('span', { class: 'dim' }, group.source),
            ),
          ),
          h('div', { class: 'side' },
            h('span', { class: `meter${group.count > 2 || group.slowCount > 0 ? ' warn' : ''}`, title: 'Share of total SQL time' }, h('i', { style: `width:${pct}%` })),
            h('span', { class: 'num' }, ms(group.totalMs)),
            copyButton(() => group.sample.sql),
          ),
        ))
      }

      if (groups.length === 0)
        list.appendChild(h('li', { class: 'empty' }, 'Nothing matches.'))
      shown.textContent = `${groups.length} ${groups.length === 1 ? 'shape' : 'shapes'} (${rows.length} queries)`
      return
    }

    if (filters.sortByTime)
      rows = [...rows].sort((a, b) => b.query.duration - a.query.duration)
    for (const { query, index } of rows)
      list.appendChild(queryRow(query, index, slowest, host))
    if (rows.length === 0)
      list.appendChild(h('li', { class: 'empty' }, 'Nothing matches.'))
    shown.textContent = rows.length === queries!.statements.length ? '' : `${rows.length} shown`
  }

  search.addEventListener('input', safe(draw))
  draw()

  const callouts: Child[] = queries.nPlusOne.map(group => h('div', { class: 'callout' },
    h('p', null, h('b', null, `Possible N+1: ${group.count} statements with one shape`), group.source ? ` from ${group.source}` : ''),
    highlight(group.sample),
  ))
  if (queries.dropped > 0)
    callouts.push(h('div', { class: 'callout' }, h('p', null, `${queries.dropped} more statements ran and were not kept. Raise debugbar.queries.maxQueries to see them.`)))

  const reqDuration = Math.max(record.summary.duration || 0, 0)
  const sqlShare = reqDuration > 0 ? ` (${Math.min(100, Math.round(queries.duration / reqDuration * 100))}% of req)` : ''

  return h('div', null,
    h('div', { class: 'toolbar' },
      search,
      toggle('Slow', 'slow', queries.slow),
      toggle('Repeated', 'duplicates', queries.duplicates),
      toggle('Slowest first', 'sortByTime'),
      toggle('Group by shape', 'groupByShape'),
      bindingsToggle,
      h('span', { class: 'grow' }),
      shown,
      h('span', { class: 'stat' }, h('b', null, String(queries.count)), ' statements in ', h('b', null, ms(queries.duration)), sqlShare),
      queries.failed > 0 && h('span', { class: 'tag bad' }, `${queries.failed} failed`),
      copyButton(() => queries.statements.map(query => `${interpolate(query.sql, query.params)};`).join('\n'), 'Copy all'),
    ),
    callouts,
    list,
  )
}

// Models ---------------------------------------------------------------------

export function modelsPanel(record: DebugbarRecord): HTMLElement {
  const models = section<ModelsSection>(record, 'models')
  if (!models || models.models.length === 0)
    return empty('No models were hydrated during this request.')

  const largest = Math.max(...models.models.map(entry => entry.count))
  return filterable(models.models, entry => `${entry.model} ${entry.table ?? ''}`, (entry) => {
    const share = largest > 0 ? Math.max(4, Math.round(entry.count / largest * 100)) : 0
    return h('li', { class: 'row' },
      h('div', { class: 'main' },
        h('div', { class: 'mono' }, entry.model),
        entry.table && h('div', { class: 'meta' }, h('span', { class: 'dim' }, entry.table)),
      ),
      h('div', { class: 'side' },
        h('span', { class: 'bar' }, h('span', { style: `width:${share}%` })),
        h('span', { class: 'num' }, String(entry.count)),
      ),
    )
  }, 'Filter models', (toolbar) => {
    toolbar.append(h('span', { class: 'stat' }, h('b', null, String(models.total)), ' hydrated across ', h('b', null, plural(models.models.length, 'model'))))
  })
}

// Timeline -------------------------------------------------------------------

export function timelinePanel(record: DebugbarRecord): HTMLElement {
  const timeline = section<{ duration: number, measures: MeasureEntry[], memory?: { rss: number, heapUsed: number } }>(record, 'timeline')
  const queries = section<QueriesSection>(record, 'queries')
  const total = Math.max(timeline?.duration ?? record.summary.duration, 0.01)
  const sqlDur = queries?.duration ?? 0
  const appDur = Math.max(0, total - sqlDur)
  const sqlPct = Math.min(100, Math.round(sqlDur / total * 100))
  const allSpans: Array<MeasureEntry & { slow?: boolean }> = [
    { label: `${record.summary.method} ${record.summary.path}`, start: 0, duration: total, group: 'request' },
    ...(timeline?.measures ?? []),
    ...(queries?.statements ?? []).map((query, index) => ({
      label: `query ${index + 1}: ${query.sql.replace(/\s+/g, ' ').slice(0, 60)}`,
      start: query.start,
      duration: query.duration,
      group: 'query',
      slow: query.slow,
    })),
  ]
  allSpans.sort((a, b) => a.start - b.start || b.duration - a.duration)

  const percent = (value: number): string => `${Math.min(100, Math.max(0, value / total * 100)).toFixed(3)}%`
  const rowsHost = h('div')
  const filters = { hideQueries: false, slowOnly: false }
  const draw = (): void => {
    clear(rowsHost)
    const visible = allSpans.filter((span) => {
      if (span.group === 'request')
        return true
      if (filters.hideQueries && span.group === 'query')
        return false
      if (filters.slowOnly && !span.slow && span.duration < total * 0.1)
        return false

      return true
    })

    for (const span of visible) {
      rowsHost.appendChild(h('div', { class: 'tl-row', title: `${span.label}\nStarts at ${ms(span.start)}, takes ${ms(span.duration)}` },
        h('div', { class: 'tl-label' }, span.group === 'middleware' ? `middleware: ${span.label}` : span.label),
        h('div', { class: 'tl-track' }, h('span', { class: `tl-bar g-${span.group}${span.slow ? ' slow' : ''}`, style: `left:${percent(span.start)};width:${percent(span.duration)}` })),
        h('div', { class: 'num' }, ms(span.duration)),
      ))
    }
  }
  const makeToggle = (label: string, key: keyof typeof filters): HTMLButtonElement => {
    const btn = h('button', { 'class': 'btn', 'type': 'button', 'aria-pressed': 'false' }, label)
    btn.addEventListener('click', safe(() => {
      filters[key] = !filters[key]
      btn.setAttribute('aria-pressed', String(filters[key]))
      draw()
    }))
    return btn
  }
  draw()

  const buildPerfReport = (): string => {
    const lines = [
      `### ${record.summary.method} ${record.summary.path} (${record.summary.status})`,
      `- **Total:** ${ms(total)}${queries && queries.count > 0 ? ` (App: ${ms(appDur)} · SQL: ${ms(sqlDur)} / ${sqlPct}%)` : ''}`,
    ]
    if (queries && queries.count > 0)
      lines.push(`- **Queries:** ${queries.count} statements (${queries.slow} slow, ${queries.duplicates} duplicates, ${queries.nPlusOne.length} N+1)`)
    if (timeline?.memory)
      lines.push(`- **Memory:** ${bytes(timeline.memory.rss)} RSS / ${bytes(timeline.memory.heapUsed)} heap`)

    if (queries && queries.nPlusOne.length > 0) {
      lines.push('- **N+1 hotspots:**')
      for (const n of queries.nPlusOne.slice(0, 5))
        lines.push(`  - ×${n.count}${n.source ? ` (${n.source})` : ''}: \`${n.sample.replace(/\s+/g, ' ').slice(0, 120)}\``)
    }

    if (queries && queries.statements.length > 0) {
      const top = [...queries.statements].sort((a, b) => b.duration - a.duration).slice(0, 3)
      lines.push('- **Slowest queries:**')
      for (const q of top)
        lines.push(`  - ${ms(q.duration)}${q.source ? ` (${q.source})` : ''}: \`${q.sql.replace(/\s+/g, ' ').slice(0, 120)}\``)
    }

    return lines.join('\n')
  }

  return h('div', { class: 'tl' },
    h('div', { class: 'toolbar', style: 'position:static;padding:0 0 8px;border:0' },
      h('span', { class: 'stat' }, 'Total ', h('b', null, ms(total))),
      queries && queries.count > 0 && h('span', { class: 'stat' }, 'App ', h('b', null, ms(appDur)), ` (${100 - sqlPct}%) · Queries `, h('b', null, ms(sqlDur)), ` (${sqlPct}%)`),
      timeline?.memory && h('span', { class: 'stat' }, 'Memory ', h('b', null, bytes(timeline.memory.rss)), ' RSS, ', h('b', null, bytes(timeline.memory.heapUsed)), ' heap'),
      h('span', { class: 'grow' }),
      queries && queries.count > 0 && makeToggle('Hide queries', 'hideQueries'),
      allSpans.length > 3 && makeToggle('Slow only', 'slowOnly'),
      copyButton(buildPerfReport, 'Copy perf report'),
    ),
    h('div', { class: 'tl-axis' }, h('div', null, 'Span'), h('div', null, h('span', null, '0'), h('span', null, ms(total / 2)), h('span', null, ms(total))), h('div', { class: 'num' }, 'Time')),
    rowsHost,
  )
}

// Exceptions -----------------------------------------------------------------

export function exceptionsPanel(record: DebugbarRecord): HTMLElement {
  const exceptions = section<ExceptionEntry[]>(record, 'exceptions') ?? []
  if (exceptions.length === 0)
    return empty('No exceptions were reported during this request.')

  return h('div', null, exceptions.map((exception) => {
    const copy = (): string => `${exception.name}: ${exception.message}\n${exception.frames.map(frame => `    at ${frame.function ?? '<anonymous>'} (${frame.file}:${frame.line ?? 0})`).join('\n')}`
    return h('div', { class: 'ex' },
      h('div', { class: 'toolbar', style: 'position:static;padding:0 0 4px;border:0' },
        h('p', { class: 'ex-title' }, `${exception.name}: ${exception.message}`),
        h('span', { class: 'grow' }),
        at(exception.at),
        copyButton(copy),
      ),
      exception.excerpt && h('div', null,
        h('div', { class: 'mono dim' }, `${exception.excerpt.file}:${exception.excerpt.line}`),
        h('div', { class: 'excerpt' }, exception.excerpt.lines.map((line, offset) => {
          const number = exception.excerpt!.start + offset
          return h('div', { 'data-hit': number === exception.excerpt!.line }, h('span', null, String(number)), h('span', null, line || ' '))
        })),
      ),
      exception.context !== undefined && h('div', null, h('span', { class: 'dim' }, 'Context '), tree(exception.context)),
      h('ol', { class: 'frames' }, exception.frames.map(frame => h('li', { 'data-app': frame.app },
        `${frame.function ?? '<anonymous>'} `, h('span', { class: 'dim' }, `${frame.file}${frame.line ? `:${frame.line}` : ''}`),
      ))),
    )
  }))
}

// Smaller sections -----------------------------------------------------------

export function eventsPanel(record: DebugbarRecord): HTMLElement {
  const events = section<EventEntry[]>(record, 'events') ?? []
  if (events.length === 0)
    return empty('No events were dispatched during this request.')

  return filterable(events, event => event.name, event => h('li', { class: 'row' },
    h('div', { class: 'main' }, h('div', { class: 'mono' }, event.name), event.payload !== undefined && h('div', { class: 'meta' }, tree(event.payload, 1))),
    h('div', { class: 'side' }, at(event.at)),
  ), 'Filter events')
}

export function cachePanel(record: DebugbarRecord): HTMLElement {
  const cache = section<{ hits: number, misses: number, writes: number, forgets: number, operations: CacheEntry[] }>(record, 'cache')
  if (!cache || cache.operations.length === 0)
    return empty('The cache was not touched during this request.')

  const cls: Record<string, string> = { hit: 'tag ok', miss: 'tag warn', write: 'tag accent', forget: 'tag' }
  return filterable(cache.operations, operation => `${operation.type} ${operation.key}`, operation => h('li', { class: 'row' },
    h('div', { class: 'main' }, h('span', { class: 'mono' }, operation.key)),
    h('div', { class: 'side' },
      operation.ttl !== undefined && h('span', { class: 'dim' }, operation.ttl === 0 ? 'forever' : `ttl ${operation.ttl}s`),
      h('span', { class: cls[operation.type] ?? 'tag' }, operation.type),
      operation.duration !== undefined && h('span', { class: 'num' }, ms(operation.duration)),
      at(operation.at),
    ),
  ), 'Filter keys', (toolbar) => {
    toolbar.append(h('span', { class: 'stat' }, h('b', null, String(cache.hits)), ' hits, ', h('b', null, String(cache.misses)), ' misses, ', h('b', null, String(cache.writes)), ' writes'))
  })
}

export function mailPanel(record: DebugbarRecord): HTMLElement {
  const mail = section<MailEntry[]>(record, 'mail') ?? []
  if (mail.length === 0)
    return empty('No mail was sent during this request.')

  return h('ul', { class: 'rows' }, mail.map(message => h('li', { class: 'row' },
    h('div', { class: 'main' },
      h('div', null, h('b', null, message.subject || '(no subject)')),
      h('div', { class: 'meta mono' }, `to ${message.to.join(', ') || '-'}`, message.from && ` from ${message.from}`, message.message && !message.success && h('span', { class: 'tag bad' }, message.message)),
    ),
    h('div', { class: 'side' }, h('span', { class: 'tag' }, message.driver), h('span', { class: message.success ? 'tag ok' : 'tag bad' }, message.success ? 'sent' : 'failed'), h('span', { class: 'num' }, ms(message.duration)), at(message.at)),
  )))
}

export function jobsPanel(record: DebugbarRecord): HTMLElement {
  const jobs = section<JobEntry[]>(record, 'jobs') ?? []
  if (jobs.length === 0)
    return empty('No jobs were dispatched during this request.')

  return h('ul', { class: 'rows' }, jobs.map(job => h('li', { class: 'row' },
    h('div', { class: 'main' },
      h('div', { class: 'mono' }, job.name),
      h('div', { class: 'meta' }, job.payload !== undefined && tree(job.payload, 1), job.error && h('span', { class: 'tag bad' }, job.error)),
    ),
    h('div', { class: 'side' }, h('span', { class: 'tag' }, job.queue), h('span', { class: job.event.endsWith('failed') ? 'tag bad' : 'tag accent' }, job.event.replace(/^job:/, '')), at(job.at)),
  )))
}

export function routePanel(record: DebugbarRecord): HTMLElement {
  const route = section<RouteSection>(record, 'route')
  const view = section<ViewSection>(record, 'views')
  const rows: Array<[string, unknown]> = []

  if (route) {
    rows.push(['method', route.method], ['pattern', route.path], ['handler', route.handler], ['middleware', route.middleware.length > 0 ? route.middleware.join(', ') : 'none'])
  }

  if (view) {
    rows.push(
      ['template', view.template ?? 'not resolved (dynamic route)'],
      ['layout', view.layout],
      ['response', view.fragment ? 'fragment for a router navigation' : 'full document'],
      ['render', ms(view.renderMs)],
    )
  }

  if (rows.length === 0)
    return empty('No route matched this request.')

  return h('div', { class: 'pad' }, keyValues(rows))
}

export function authPanel(record: DebugbarRecord): HTMLElement {
  const auth = section<{ authenticated: boolean, guard: string, user: { id: number | string, name?: string, email?: string } | null }>(record, 'auth')
  if (!auth)
    return empty('Nothing is known about who made this request.')

  return h('div', { class: 'pad' }, keyValues([
    ['authenticated', auth.authenticated ? 'yes' : 'no'],
    ['identified by', auth.guard],
    ['id', auth.user?.id],
    ['name', auth.user?.name],
    ['email', auth.user?.email],
  ]))
}

interface RequestSection {
  method: string
  url: string
  host?: string
  query: Record<string, unknown>
  headers: Record<string, string>
  cookies: string[]
  contentType?: string
  input?: unknown
  response: { status: number, headers: Record<string, string>, contentType?: string, size?: number }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function buildCurlCommand(request: RequestSection): string {
  const origin = typeof location !== 'undefined' ? location.origin : (request.host ? `http://${request.host}` : 'http://localhost')
  const url = /^https?:\/\//i.test(request.url) ? request.url : `${origin}${request.url.startsWith('/') ? '' : '/'}${request.url}`
  const parts = ['curl', '-X', request.method.toUpperCase(), shellQuote(url)]

  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase()
    if (lower === 'host' || lower === 'content-length' || lower === 'connection' || value === '[redacted]')
      continue

    parts.push('-H', shellQuote(`${name}: ${value}`))
  }

  if (request.input !== undefined && !['GET', 'HEAD'].includes(request.method.toUpperCase())) {
    const body = typeof request.input === 'string' ? request.input : JSON.stringify(request.input)
    parts.push('--data-raw', shellQuote(body))
  }

  return parts.join(' ')
}

export function requestPanel(record: DebugbarRecord): HTMLElement {
  const request = section<RequestSection>(record, 'request')
  if (!request)
    return empty('The request section was not collected.')

  const pairs = (object: Record<string, unknown>): Array<[string, unknown]> => Object.entries(object).sort(([a], [b]) => a.localeCompare(b))
  return h('div', null,
    h('div', { class: 'toolbar' },
      h('span', { class: 'stat' }, h('b', null, request.method), ' ', h('span', { class: 'mono' }, request.url)),
      h('span', { class: 'grow' }),
      copyButton(() => buildCurlCommand(request), 'Copy cURL'),
      copyButton(() => JSON.stringify(record, null, 2), 'Copy JSON'),
    ),
    h('div', { class: 'pad' },
      h('h3', null, 'Request'),
      keyValues([['method', request.method], ['url', request.url], ['host', request.host], ['content type', request.contentType], ['record', record.id], ['served by', record.summary.process === 'views' ? 'views server' : 'API server']]),
      Object.keys(request.query).length > 0 && [h('h3', null, 'Query'), keyValues(pairs(request.query))],
      request.input !== undefined && [h('h3', null, 'Input'), tree(request.input)],
      h('h3', null, 'Request headers'),
      keyValues(pairs(request.headers)),
      request.cookies.length > 0 && [h('h3', null, 'Cookies (names only)'), h('div', { class: 'mono' }, request.cookies.join(', '))],
      h('h3', null, 'Response'),
      keyValues([['status', request.response.status], ['content type', request.response.contentType], ['size', request.response.size === undefined ? 'streamed' : bytes(request.response.size)]]),
      h('h3', null, 'Response headers'),
      keyValues(pairs(request.response.headers)),
    ),
  )
}

export function environmentPanel(record: DebugbarRecord): HTMLElement {
  const environment = section<Record<string, unknown>>(record, 'environment')
  if (!environment)
    return empty('The environment section was not collected.')

  const git = environment.git as { branch?: string, sha?: string } | undefined
  return h('div', { class: 'pad' },
    keyValues([
      ['environment', environment.environment],
      ['stacks', environment.stacks],
      ['bun', environment.bun],
      ['platform', environment.platform],
      ['git', git?.branch || git?.sha ? `${git.branch ?? 'detached'}${git.sha ? ` @ ${git.sha}` : ''}` : undefined],
      ['process', `${String(environment.process)} (pid ${String(environment.pid)})`],
    ]),
    h('h3', null, 'Config'),
    tree(environment.config),
  )
}

export function customPanel(record: DebugbarRecord, name: string): HTMLElement {
  const data = record.collectors[name]
  return data === undefined ? empty('This collector returned nothing for this request.') : h('div', { class: 'pad' }, tree(data))
}

// Requests -------------------------------------------------------------------

function statusClass(status: number | undefined): string {
  if (!status)
    return 'tag'
  if (status >= 500)
    return 'tag bad'
  if (status >= 400)
    return 'tag warn'

  return 'tag ok'
}

export function requestsPanel(host: PanelHost): HTMLElement {
  const body = h('tbody')
  const table = h('table', { class: 'grid' },
    h('thead', null, h('tr', null, h('th', null, 'Status'), h('th', null, 'Method'), h('th', null, 'URL'), h('th', null, 'Kind'), h('th', { class: 'num' }, 'Time'), h('th', { class: 'num' }, 'Queries'))),
    body,
  )
  const search = h('input', { 'class': 'input', 'type': 'search', 'placeholder': 'Filter requests', 'aria-label': 'Filter requests' })
  const filters = { errorsOnly: false, sortBy: 'recent' as 'recent' | 'slowest' | 'queries' }
  const note = h('span', { class: 'stat' })

  const draw = (): void => {
    clear(body)
    const needle = search.value.trim().toLowerCase()
    const local = host.entries()
    const known = new Set(local.map(entry => entry.id))
    const server = host.serverEntries
    const allRows = [...local].reverse().concat((server ?? []).filter(entry => !known.has(entry.id)))
    let rows = needle
      ? allRows.filter(entry => `${entry.status ?? ''} ${entry.method} ${entry.url} ${entry.kind}`.toLowerCase().includes(needle))
      : allRows
    if (filters.errorsOnly)
      rows = rows.filter(entry => (entry.status ?? 0) >= 400)
    if (filters.sortBy === 'slowest')
      rows = [...rows].sort((a, b) => (b.record?.summary.duration ?? b.duration ?? 0) - (a.record?.summary.duration ?? a.duration ?? 0))
    else if (filters.sortBy === 'queries')
      rows = [...rows].sort((a, b) => (b.record?.summary.queries ?? -1) - (a.record?.summary.queries ?? -1))

    for (const entry of rows) {
      const summary = entry.record?.summary
      const row = h('tr', { 'tabindex': '0', 'data-current': entry.id === host.currentId() },
        h('td', null, h('span', { class: statusClass(entry.status) }, entry.status ? String(entry.status) : '...')),
        h('td', { class: 'mono' }, entry.method),
        h('td', { class: 'mono' }, entry.url),
        h('td', null, entry.kind),
        h('td', { class: 'num' }, ms(summary?.duration ?? entry.duration)),
        h('td', { class: 'num' }, summary ? String(summary.queries) : '-'),
      )
      const pick = (): void => host.select(entry.id)
      row.addEventListener('click', safe(pick))
      row.addEventListener('keydown', safe((event: KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          pick()
        }
      }))
      body.appendChild(row)
    }

    if (rows.length === 0)
      body.appendChild(h('tr', null, h('td', { colspan: '6', class: 'empty' }, 'Nothing matches.')))
    note.textContent = needle
      ? `${rows.length} of ${allRows.length}`
      : `${plural(local.length, 'request')} from this page${server ? `, ${server.length} recent on the server` : ''}`
  }

  search.addEventListener('input', safe(draw))
  const errorsBtn = h('button', { 'class': 'btn', 'type': 'button', 'aria-pressed': 'false' }, 'Errors')
  errorsBtn.addEventListener('click', safe(() => {
    filters.errorsOnly = !filters.errorsOnly
    errorsBtn.setAttribute('aria-pressed', String(filters.errorsOnly))
    draw()
  }))
  const slowestBtn = h('button', { 'class': 'btn', 'type': 'button', 'aria-pressed': 'false' }, 'Slowest')
  const queriesBtn = h('button', { 'class': 'btn', 'type': 'button', 'aria-pressed': 'false' }, 'Most SQL')
  const setSort = (mode: 'slowest' | 'queries'): void => {
    filters.sortBy = filters.sortBy === mode ? 'recent' : mode
    slowestBtn.setAttribute('aria-pressed', String(filters.sortBy === 'slowest'))
    queriesBtn.setAttribute('aria-pressed', String(filters.sortBy === 'queries'))
    draw()
  }
  slowestBtn.addEventListener('click', safe(() => setSort('slowest')))
  queriesBtn.addEventListener('click', safe(() => setSort('queries')))
  const follow = h('input', { type: 'checkbox' })
  follow.checked = host.prefs.follow
  follow.addEventListener('change', safe(() => {
    host.prefs.follow = follow.checked
    host.savePrefs()
  }))
  const load = h('button', { class: 'btn', type: 'button' }, 'Load recent')
  load.addEventListener('click', safe(async () => {
    load.disabled = true

    try {
      host.serverEntries = (await host.recent()).map(row => ({
        id: row.id,
        method: row.summary.method,
        url: row.summary.url,
        status: row.summary.status,
        kind: row.summary.kind,
        duration: row.summary.duration,
        at: Date.parse(row.startedAt),
      }))
    }
    finally {
      load.disabled = false
    }

    draw()
  }))
  const clearList = host.clearLocal ? h('button', { class: 'btn', type: 'button', title: 'Clear requests from this tab' }, 'Clear list') : false

  if (clearList) {
    clearList.addEventListener('click', safe(() => {
      host.clearLocal?.()
      draw()
    }))
  }

  const wipe = h('button', { class: 'btn', type: 'button', title: 'Delete every stored record' }, 'Clear stored')
  wipe.addEventListener('click', safe(async () => {
    await host.clearRecords()
    host.serverEntries = []
    draw()
  }))

  draw()
  return h('div', null,
    h('div', { class: 'toolbar' }, search, errorsBtn, slowestBtn, queriesBtn, h('label', { class: 'check' }, follow, 'Follow latest'), h('span', { class: 'grow' }), note, load, clearList, wipe),
    table,
  )
}

// Sign in as -----------------------------------------------------------------

export function signInPanel(host: PanelHost, onChange: () => void): HTMLElement {
  const list = h('div')
  const status = h('p', { class: 'error', role: 'alert', hidden: true })
  const filter = h('input', { 'class': 'input', 'type': 'search', 'placeholder': 'Filter users', 'aria-label': 'Filter users' })
  const current = h('span', { class: 'stat' })
  const signOutButton = h('button', { class: 'btn', type: 'button', hidden: true }, 'Sign out')
  let listing: SignInAsListing | undefined

  const fail = (message: string): void => {
    status.textContent = message
    status.hidden = false
  }
  const storedToken = (): string | null => {
    try {
      return host.options.tokenStorageKey ? localStorage.getItem(host.options.tokenStorageKey) : null
    }
    catch {
      return null
    }
  }
  const mutate = async (path: string, body?: unknown): Promise<Record<string, unknown> | undefined> => {
    status.hidden = true
    const response = await host.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Debugbar-Token': host.token },
      body: JSON.stringify(body ?? {}),
    })
    const answer = await response.json().catch(() => ({})) as Record<string, unknown>

    if (!response.ok) {
      fail(typeof answer.error === 'string' ? answer.error : `The request failed with status ${response.status}.`)
      return undefined
    }

    return answer
  }

  const signIn = async (id: number | string): Promise<void> => {
    const answer = await mutate('sign-in-as', { id })
    if (!answer)
      return

    const key = typeof answer.tokenStorageKey === 'string' ? answer.tokenStorageKey : host.options.tokenStorageKey

    try {
      if (key && typeof answer.token === 'string')
        localStorage.setItem(key, answer.token)
    }
    catch { /* storage may be unavailable: the cookie still signs the browser in */ }
    window.dispatchEvent(new CustomEvent('stacks:debugbar:signed-in', { detail: { user: answer.user, token: answer.token } }))
    onChange()
    location.reload()
  }

  signOutButton.addEventListener('click', safe(async () => {
    const answer = await mutate('sign-out')
    if (!answer)
      return

    try {
      if (host.options.tokenStorageKey)
        localStorage.removeItem(host.options.tokenStorageKey)
    }
    catch { /* nothing stored to remove */ }
    window.dispatchEvent(new CustomEvent('stacks:debugbar:signed-out'))
    onChange()
    location.reload()
  }))

  const draw = (): void => {
    clear(list)
    if (!listing)
      return

    current.textContent = listing.current ? `Signed in as ${listing.current.name}` : 'Not signed in'
    signOutButton.hidden = !listing.current
    const needle = filter.value.trim().toLowerCase()
    const users = listing.users.filter(user => !needle || `${user.name} ${user.email ?? ''} ${user.badge ?? ''} ${user.description ?? ''} ${user.id}`.toLowerCase().includes(needle))
    if (listing.users.length === 0)
      list.appendChild(empty('No users to offer. Seed the users table, or return some from debugbar.signInAs.users.'))
    else if (users.length === 0)
      list.appendChild(empty('Nothing matches.'))

    for (const user of users) {
      const isCurrent = listing.current !== null && String(listing.current.id) === String(user.id)
      const button = h('button', { class: isCurrent ? 'btn' : 'btn primary', type: 'button', disabled: isCurrent }, isCurrent ? 'Current' : 'Sign in')
      button.addEventListener('click', safe(async () => {
        button.disabled = true
        await signIn(user.id).finally(() => { button.disabled = isCurrent })
      }))
      list.appendChild(h('div', { 'class': 'user', 'data-current': isCurrent },
        h('div', { style: 'min-width:0' },
          h('div', null, h('span', { class: 'name' }, user.name), ' ', user.badge && h('span', { class: 'tag accent' }, user.badge), ' ', h('span', { class: 'dim mono' }, `#${user.id}`)),
          h('div', { class: 'sub' }, [user.email, user.description].filter(Boolean).join('  ·  ')),
        ),
        button,
      ))
    }
  }

  const load = async (): Promise<void> => {
    const token = storedToken()
    const response = await host.request('users', token ? { headers: { Authorization: `Bearer ${token}` } } : undefined)

    if (!response.ok) {
      fail(`Could not load users (status ${response.status}).`)
      return
    }

    listing = await response.json() as SignInAsListing
    if (!listing.enabled)
      fail('Sign in as is disabled in config/debugbar.ts.')
    draw()
  }

  filter.addEventListener('input', safe(draw))
  const refresh = h('button', { class: 'btn', type: 'button' }, 'Refresh')
  refresh.addEventListener('click', safe(load))
  void load().catch(() => fail('Could not load users.'))

  return h('div', null,
    h('div', { class: 'toolbar' }, filter, h('span', { class: 'grow' }), current, signOutButton, refresh),
    status,
    list,
  )
}
