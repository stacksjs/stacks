/**
 * The debugbar client.
 *
 * Loaded by one script tag the views server appends to each document. It
 * draws the bar inside a closed shadow root on its own element, fetches the
 * record for the page from `/__debugbar/requests/:id`, and then watches the
 * page's own `fetch` and `XMLHttpRequest` traffic for further record ids.
 *
 * It is a guest on the page. It never throws into it, never styles it (one
 * padding value on the root element while the panel is open, restored on
 * close), and keeps nothing on `window` but a single handle.
 */
import type { DebugbarRecord, DebugbarSummary } from '../types'
import type { ClientOptions, Entry, PanelHost } from './panels'
import { bytes, clear, empty, h, ms, safe } from './dom'
import { authPanel, cachePanel, customPanel, environmentPanel, eventsPanel, exceptionsPanel, jobsPanel, logsPanel, mailPanel, messagesPanel, modelsPanel, queriesPanel, requestPanel, requestsPanel, routePanel, signInPanel, timelinePanel } from './panels'
import { styles } from './styles'

const ID_HEADER = 'x-debugbar-id'
const PREFIX = '/__debugbar/'
const STORAGE_KEY = 'stacks-debugbar'
const MAX_ENTRIES = 60
const BAR_HEIGHT = 34

interface Handle {
  /** Called when the script runs again for a new document in the same window. */
  page: (id: string, token: string) => void
}

interface Prefs {
  open: boolean
  minimized: boolean
  tab: string
  height: number
  follow: boolean
  interpolate: boolean
  badgeSide: 'left' | 'right'
}

interface TabSpec {
  id: string
  label: string
  count?: number
  tone?: 'bad' | 'warn'
}

const BUILT_IN_TABS: Array<[string, string]> = [
  ['messages', 'Messages'],
  ['timeline', 'Timeline'],
  ['queries', 'Queries'],
  ['models', 'Models'],
  ['exceptions', 'Exceptions'],
  ['logs', 'Logs'],
  ['route', 'Route'],
  ['events', 'Events'],
  ['cache', 'Cache'],
  ['mail', 'Mail'],
  ['jobs', 'Jobs'],
  ['auth', 'Auth'],
  ['request', 'Request'],
  ['environment', 'Environment'],
]
// Sections drawn inside another tab, or by a tab of a different name.
const FOLDED = new Set(['views'])
const ALWAYS = new Set(['timeline', 'queries', 'request'])

function loadPrefs(): Prefs {
  const narrow = typeof window !== 'undefined' && window.innerWidth < 640
  const defaults: Prefs = { open: false, minimized: false, tab: 'queries', height: 320, follow: false, interpolate: false, badgeSide: 'right' }

  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Prefs>
    return {
      open: !narrow && stored.open === true,
      minimized: stored.minimized === true,
      tab: typeof stored.tab === 'string' ? stored.tab : defaults.tab,
      height: typeof stored.height === 'number' && stored.height >= 120 ? stored.height : defaults.height,
      follow: stored.follow === true,
      interpolate: stored.interpolate === true,
      badgeSide: stored.badgeSide === 'left' ? 'left' : 'right',
    }
  }
  catch {
    return defaults
  }
}

function icon(path: string): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  shape.setAttribute('d', path)
  svg.appendChild(shape)
  return svg
}

function parseShortcut(shortcut: string | false | undefined): ((event: KeyboardEvent) => boolean) | undefined {
  if (!shortcut)
    return undefined

  const parts = shortcut.toLowerCase().split('+').map(part => part.trim()).filter(Boolean)
  const key = parts.pop()
  if (!key)
    return undefined

  const wants = (name: string): boolean => parts.includes(name)
  return event => event.altKey === wants('alt')
    && event.shiftKey === wants('shift')
    && event.ctrlKey === (wants('ctrl') || wants('control'))
    && event.metaKey === (wants('meta') || wants('cmd'))
    // `code` as well as `key`: with Alt held, macOS reports the composed character.
    && (event.key.toLowerCase() === key || event.code.toLowerCase() === `key${key}` || event.code.toLowerCase() === key)
}

class App implements PanelHost {
  options: ClientOptions
  token: string
  prefs: Prefs
  serverEntries: Entry[] | undefined
  private readonly nativeFetch: typeof fetch
  private readonly list: Entry[] = []
  private readonly loading = new Map<string, Promise<void>>()
  private current: string | undefined
  private pageId: string
  private readonly host: HTMLElement
  private readonly root: HTMLElement
  private readonly chips: HTMLElement
  private readonly tabs: HTMLElement
  private readonly body: HTMLElement
  private readonly panel: HTMLElement
  private readonly switcher: HTMLSelectElement
  private readonly badge: HTMLButtonElement
  private readonly brand: HTMLButtonElement
  private readonly resizer: HTMLElement
  private originalPadding: string | undefined
  private renderedFor: string | undefined
  private tabsSignature: string | undefined
  /** Bumped when a listed request's record arrives, so the Requests tab redraws. */
  private listVersion: number = 0
  private signInDirty: boolean = true

  constructor(id: string, token: string, options: ClientOptions, nativeFetch: typeof fetch) {
    this.options = options
    this.token = token
    this.pageId = id
    this.nativeFetch = nativeFetch
    this.prefs = loadPrefs()

    this.host = document.createElement('stacks-debugbar')
    this.host.setAttribute('data-stacks-debugbar-host', '')
    const shadow = this.host.attachShadow({ mode: 'closed' })
    this.adoptStyles(shadow)

    this.brand = h('button', { 'class': 'brand', 'type': 'button', 'aria-expanded': 'false', 'title': this.shortcutHint('Toggle the panel') }, 'Stacks', h('span', { class: 'caret' }))
    this.chips = h('div', { class: 'chips' })
    this.switcher = h('select', { 'class': 'switch', 'aria-label': 'Request to inspect', 'title': 'Requests made by this page' })
    this.resizer = h('div', { 'class': 'resize', 'role': 'separator', 'tabindex': '0', 'aria-orientation': 'horizontal', 'aria-label': 'Resize the panel' })
    this.tabs = h('div', { 'class': 'tabs', 'role': 'tablist', 'aria-label': 'Debugbar sections' })
    this.body = h('div', { class: 'body', role: 'tabpanel', tabindex: '0' })
    this.panel = h('div', { class: 'panel' }, this.resizer, this.tabs, this.body)
    const minimize = h('button', { 'class': 'icon', 'type': 'button', 'aria-label': 'Minimise the debugbar', 'title': 'Minimise' }, icon('M3 12h10'))
    this.badge = h('button', { 'class': 'badge', 'type': 'button', 'aria-label': 'Show the debugbar' })
    this.root = h('div', { class: 'root' },
      this.panel,
      h('div', { 'class': 'bar', 'role': 'toolbar', 'aria-label': 'Stacks debugbar' }, this.brand, this.chips, h('div', { class: 'tools' }, this.switcher, minimize)),
    )
    shadow.append(this.root, this.badge)

    this.brand.addEventListener('click', safe(() => this.toggle()))
    minimize.addEventListener('click', safe(() => this.setMinimized(true)))
    this.badge.addEventListener('click', safe(() => this.setMinimized(false)))
    this.badge.addEventListener('contextmenu', safe((event: MouseEvent) => {
      event.preventDefault()
      this.prefs.badgeSide = this.prefs.badgeSide === 'right' ? 'left' : 'right'
      this.savePrefs()
      this.apply()
    }))
    this.switcher.addEventListener('change', safe(() => this.select(this.switcher.value)))
    this.root.addEventListener('keydown', safe((event: KeyboardEvent) => this.onKey(event)))
    this.bindResize()
    this.bindShortcut()
    this.bindThemeSync()

    this.mount()
    this.note({ id, method: 'GET', url: location.pathname + location.search, kind: 'page', status: undefined })
    this.current = id
    this.apply()
    void this.load(id)
  }

  // PanelHost ---------------------------------------------------------------

  entries(): Entry[] {
    return this.list
  }

  currentId(): string | undefined {
    return this.current
  }

  select(id: string): void {
    if (!this.list.some(entry => entry.id === id))
      this.list.push({ id, method: '', url: '', kind: 'api', at: Date.now() })
    this.current = id
    this.render()
    void this.load(id)
  }

  savePrefs(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.prefs))
    }
    catch { /* private mode, or storage disabled: preferences last for the page */ }
  }

  request(path: string, init?: RequestInit): Promise<Response> {
    return this.nativeFetch(PREFIX + path, { credentials: 'same-origin', ...init })
  }

  async recent(): Promise<Array<{ id: string, startedAt: string, summary: DebugbarSummary }>> {
    const response = await this.request('requests?limit=50')
    return response.ok ? ((await response.json()) as { requests: Array<{ id: string, startedAt: string, summary: DebugbarSummary }> }).requests : []
  }

  async clearRecords(): Promise<void> {
    await this.request('requests', { method: 'DELETE', headers: { 'X-Debugbar-Token': this.token } })
  }

  clearLocal(): void {
    const keep = this.list.filter(entry => entry.id === this.pageId)
    this.list.length = 0
    this.list.push(...keep)
    if (this.current !== this.pageId)
      this.current = this.pageId
    this.listVersion++
    this.render()
  }

  // Lifecycle ---------------------------------------------------------------

  /** A new document or a router navigation: `id` is now the page's record. */
  page(id: string, token?: string): void {
    if (token)
      this.token = token
    this.pageId = id
    this.signInDirty = true
    const known = this.list.find(entry => entry.id === id)
    if (known)
      known.kind = known.kind === 'api' ? 'fragment' : known.kind
    else
      this.note({ id, method: 'GET', url: location.pathname + location.search, kind: 'page', status: undefined })
    this.mount()
    this.select(id)
  }

  /** Record that a request produced a record. Called for every response the page receives. */
  note(seen: { id: string, method: string, url: string, kind: Entry['kind'], status: number | undefined, duration?: number }): void {
    const existing = this.list.find(entry => entry.id === seen.id)

    if (existing) {
      existing.status ??= seen.status
      return
    }

    this.list.push({ ...seen, at: Date.now() })
    // Found after the fact, without its method: read the record to name it.
    if (!seen.method)
      void this.load(seen.id)

    if (this.list.length > MAX_ENTRIES) {
      // Never drop the page itself or what is on screen.
      const index = this.list.findIndex(entry => entry.id !== this.pageId && entry.id !== this.current)
      if (index >= 0)
        this.list.splice(index, 1)
    }

    if (this.prefs.follow && seen.kind === 'api' && this.current !== undefined)
      this.select(seen.id)
    else if (this.current !== undefined)
      this.render()
  }

  /** The record a router navigation to `url` produced, if the page fetched one. */
  navigated(url: string | undefined): void {
    let target: string | undefined

    try {
      const parsed = new URL(url ?? location.href, location.href)
      target = parsed.pathname + parsed.search
    }
    catch { /* fall back to the newest document */ }
    const documents = this.list.filter(entry => entry.kind !== 'api' && entry.id !== this.pageId)
    const match = [...documents].reverse().find(entry => entry.url === target) ?? documents[documents.length - 1]
    if (match)
      this.page(match.id)
    else
      this.mount()
  }

  private mount(): void {
    // A full-document swap by the router can discard the element.
    if (!this.host.isConnected)
      (document.documentElement ?? document.body).appendChild(this.host)
  }

  private adoptStyles(shadow: ShadowRoot): void {
    try {
      // A constructed sheet is not an inline style, so a page's Content
      // Security Policy does not block it.
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(styles)
      shadow.adoptedStyleSheets = [sheet]
    }
    catch {
      shadow.appendChild(h('style', null, styles))
    }
  }

  private load(id: string): Promise<void> {
    const entry = this.list.find(candidate => candidate.id === id)
    if (!entry || entry.record)
      return Promise.resolve()

    const existing = this.loading.get(id)
    if (existing)
      return existing

    const run = (async () => {
      // The record is written after the response is sent, so the first read
      // can be early. Back off briefly before giving up.
      for (const wait of [0, 60, 140, 300, 600, 1200]) {
        if (wait > 0)
          await new Promise(resolve => setTimeout(resolve, wait))

        try {
          const response = await this.request(`requests/${id}`)

          if (response.ok) {
            entry.record = await response.json() as DebugbarRecord
            entry.status = entry.record.summary.status
            entry.method = entry.record.summary.method
            entry.url = entry.record.summary.url
            entry.kind = entry.record.summary.kind
            break
          }

          if (response.status !== 404)
            break
        }
        catch {
          break
        }
      }

      if (!entry.record)
        entry.missing = true
      this.listVersion++
      this.render()
    })().finally(() => {
      this.loading.delete(id)
    })

    this.loading.set(id, run)
    return run
  }

  // State -------------------------------------------------------------------

  toggle(tab?: string): void {
    if (tab && (this.prefs.tab !== tab || !this.prefs.open)) {
      this.prefs.tab = tab
      this.prefs.open = true
    }
    else {
      this.prefs.open = !this.prefs.open
    }

    this.prefs.minimized = false
    this.savePrefs()
    this.apply()
  }

  private setMinimized(minimized: boolean): void {
    this.prefs.minimized = minimized
    this.savePrefs()
    this.apply()
    ;(minimized ? this.badge : this.brand).focus()
  }

  private maxHeight(): number {
    const ceiling = window.innerHeight - BAR_HEIGHT - 40
    if (window.innerWidth < 640)
      return Math.max(140, Math.min(ceiling, Math.round(window.innerHeight * 0.55)))

    return Math.max(160, ceiling)
  }

  private syncTheme(): void {
    const root = document.documentElement
    const attr = root.getAttribute('data-theme')?.toLowerCase()

    if (attr === 'dark' || attr === 'light') {
      this.host.setAttribute('data-theme', attr)
      return
    }

    if (root.classList.contains('dark')) {
      this.host.setAttribute('data-theme', 'dark')
      return
    }

    if (root.classList.contains('light')) {
      this.host.setAttribute('data-theme', 'light')
      return
    }

    this.host.removeAttribute('data-theme')
  }

  private bindThemeSync(): void {
    this.syncTheme()

    try {
      new MutationObserver(safe(() => this.syncTheme())).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-theme'],
      })
    }
    catch { /* MutationObserver unavailable */ }
    window.addEventListener('stx:color-mode', safe(() => this.syncTheme()))
  }

  private apply(): void {
    const open = this.prefs.open && !this.prefs.minimized
    this.root.toggleAttribute('data-open', open)
    this.root.toggleAttribute('data-min', this.prefs.minimized)
    this.badge.toggleAttribute('data-show', this.prefs.minimized)
    this.badge.setAttribute('data-side', this.prefs.badgeSide)
    this.brand.setAttribute('aria-expanded', String(open))
    const height = Math.min(this.prefs.height, this.maxHeight())
    this.panel.style.height = `${height}px`
    this.resizer.setAttribute('aria-valuenow', String(Math.round(height)))
    this.resizer.setAttribute('aria-valuemin', '120')
    this.resizer.setAttribute('aria-valuemax', String(this.maxHeight()))
    const reserved = this.prefs.minimized ? 0 : (open ? height + BAR_HEIGHT : BAR_HEIGHT)
    document.documentElement.style.setProperty('--stacks-debugbar-height', `${reserved}px`)
    this.pad(open ? height + BAR_HEIGHT : 0)
    this.render()
  }

  /** Make room under the page while the panel covers it, and give it back after. */
  private pad(pixels: number): void {
    const element = document.documentElement

    if (pixels > 0) {
      if (this.originalPadding === undefined)
        this.originalPadding = element.style.paddingBottom
      element.style.paddingBottom = `${pixels}px`
    }
    else if (this.originalPadding !== undefined) {
      element.style.paddingBottom = this.originalPadding
      this.originalPadding = undefined
    }
  }

  private shortcutHint(text: string): string {
    return this.options.shortcut ? `${text} (${this.options.shortcut})` : text
  }

  private bindShortcut(): void {
    const matches = parseShortcut(this.options.shortcut)
    if (!matches)
      return

    window.addEventListener('keydown', safe((event: KeyboardEvent) => {
      if (!matches(event))
        return

      event.preventDefault()
      if (this.prefs.minimized)
        this.setMinimized(false)
      else
        this.toggle()
      if (this.prefs.open)
        this.brand.focus()
    }), true)
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.prefs.open) {
      event.stopPropagation()
      this.toggle()
      this.brand.focus()
      return
    }

    const target = event.target as HTMLElement | null
    if (target?.getAttribute('role') !== 'tab')
      return

    const all = [...this.tabs.querySelectorAll<HTMLElement>('[role="tab"]')]
    const index = all.indexOf(target)
    const next = event.key === 'ArrowRight'
      ? all[(index + 1) % all.length]
      : event.key === 'ArrowLeft'
        ? all[(index - 1 + all.length) % all.length]
        : event.key === 'Home' ? all[0] : event.key === 'End' ? all[all.length - 1] : undefined
    if (!next)
      return

    event.preventDefault()
    this.prefs.tab = next.dataset.tab ?? this.prefs.tab
    this.savePrefs()
    this.render()
    this.tabs.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
  }

  private bindResize(): void {
    const set = (height: number): void => {
      this.prefs.height = Math.round(Math.min(this.maxHeight(), Math.max(120, height)))
      this.apply()
    }
    this.resizer.addEventListener('pointerdown', safe((event: PointerEvent) => {
      event.preventDefault()
      const startY = event.clientY
      const startHeight = this.panel.getBoundingClientRect().height
      this.resizer.setAttribute('data-drag', '')
      this.resizer.setPointerCapture(event.pointerId)
      const move = safe((moved: PointerEvent) => {
        this.prefs.height = Math.round(Math.min(this.maxHeight(), Math.max(120, startHeight + startY - moved.clientY)))
        this.panel.style.height = `${this.prefs.height}px`
        this.pad(this.prefs.height + BAR_HEIGHT)
      })
      const up = safe(() => {
        this.resizer.removeAttribute('data-drag')
        this.resizer.removeEventListener('pointermove', move)
        this.resizer.removeEventListener('pointerup', up)
        this.resizer.removeEventListener('pointercancel', up)
        this.savePrefs()
        this.apply()
      })
      this.resizer.addEventListener('pointermove', move)
      this.resizer.addEventListener('pointerup', up)
      this.resizer.addEventListener('pointercancel', up)
    }))
    this.resizer.addEventListener('keydown', safe((event: KeyboardEvent) => {
      const step = event.shiftKey ? 80 : 24
      if (event.key === 'ArrowUp')
        set(this.prefs.height + step)
      else if (event.key === 'ArrowDown')
        set(this.prefs.height - step)
      else
        return
      event.preventDefault()
      this.savePrefs()
    }))
    window.addEventListener('resize', safe(() => {
      if (this.prefs.open && !this.prefs.minimized)
        this.apply()
    }))
  }

  // Rendering ---------------------------------------------------------------

  private record(): DebugbarRecord | undefined {
    return this.list.find(entry => entry.id === this.current)?.record
  }

  private tabSpecs(record: DebugbarRecord | undefined): TabSpec[] {
    const specs: TabSpec[] = []
    const sections = record?.collectors ?? {}
    const size = (name: string): number | undefined => Array.isArray(sections[name]) ? (sections[name] as unknown[]).length : undefined

    for (const [id, label] of BUILT_IN_TABS) {
      const present = id === 'route' ? sections.route !== undefined || sections.views !== undefined : sections[id] !== undefined
      if (!present && !ALWAYS.has(id))
        continue

      const spec: TabSpec = { id, label }

      if (id === 'queries') {
        const queries = sections.queries as { count?: number, nPlusOne?: unknown[], failed?: number, slow?: number, duplicates?: number } | undefined
        spec.count = queries?.count ?? 0
        if ((queries?.failed ?? 0) > 0)
          spec.tone = 'bad'
        else if ((queries?.nPlusOne?.length ?? 0) > 0 || (queries?.slow ?? 0) > 0 || (queries?.duplicates ?? 0) > 0)
          spec.tone = 'warn'
      }
      else if (id === 'models') {
        spec.count = (sections.models as { total?: number } | undefined)?.total
      }
      else if (id === 'cache') {
        spec.count = (sections.cache as { operations?: unknown[] } | undefined)?.operations?.length
      }
      else if (id === 'exceptions') {
        spec.count = size(id)
        spec.tone = 'bad'
      }
      else if (id === 'messages' || id === 'logs' || id === 'events' || id === 'mail' || id === 'jobs') {
        spec.count = size(id)
      }

      specs.push(spec)
    }

    const builtIn = new Set(BUILT_IN_TABS.map(([id]) => id))

    for (const name of Object.keys(sections)) {
      if (!builtIn.has(name) && !FOLDED.has(name))
        specs.push({ id: `custom:${name}`, label: record?.labels?.[name] ?? name })
    }

    specs.push({ id: 'requests', label: 'Requests', count: this.list.length })
    if (this.options.signInAs !== false)
      specs.push({ id: 'signin', label: 'Sign in as' })
    return specs
  }

  private render(): void {
    const record = this.record()
    this.renderChips(record)
    this.renderSwitcher()
    this.renderBadge(record)
    if (!this.prefs.open || this.prefs.minimized)
      return

    const specs = this.tabSpecs(record)
    if (!specs.some(spec => spec.id === this.prefs.tab))
      this.prefs.tab = specs.some(spec => spec.id === 'queries') ? 'queries' : specs[0]!.id

    // Rebuilt only when it would differ, so a request arriving in the
    // background does not take focus from the tab a keyboard user is on.
    const signature = JSON.stringify([specs, this.prefs.tab])
    const sameTabs = signature === this.tabsSignature
    this.tabsSignature = signature
    if (!sameTabs)
      clear(this.tabs)

    for (const spec of sameTabs ? [] : specs) {
      const selected = spec.id === this.prefs.tab
      const tab = h('button', { 'class': 'tab', 'type': 'button', 'role': 'tab', 'aria-selected': String(selected), 'tabindex': selected ? '0' : '-1', 'data-tab': spec.id },
        spec.label,
        spec.count !== undefined && spec.count > 0 && h('span', { class: `count${spec.tone ? ` ${spec.tone}` : ''}` }, String(spec.count)),
      )
      tab.addEventListener('click', safe(() => {
        this.prefs.tab = spec.id
        this.savePrefs()
        this.render()
      }))
      this.tabs.appendChild(tab)
    }

    // The sign-in list is fetched, and typing in its filter must survive the
    // re-render a late-arriving record causes.
    const key = `${this.prefs.tab}|${this.current}|${record ? 'r' : 'n'}|${this.prefs.tab === 'requests' ? `${this.list.length}.${this.listVersion}` : 0}`
    if (this.prefs.tab === 'signin' && this.renderedFor?.startsWith('signin|') && !this.signInDirty)
      return
    if (key === this.renderedFor)
      return

    this.renderedFor = key
    clear(this.body)
    this.body.scrollTop = 0
    this.body.setAttribute('aria-label', specs.find(spec => spec.id === this.prefs.tab)?.label ?? 'Section')
    this.body.appendChild(this.panelFor(this.prefs.tab, record))
  }

  private panelFor(tab: string, record: DebugbarRecord | undefined): HTMLElement {
    try {
      if (tab === 'requests')
        return requestsPanel(this)

      if (tab === 'signin') {
        this.signInDirty = false
        return signInPanel(this, () => { this.signInDirty = true })
      }

      if (!record) {
        const entry = this.list.find(candidate => candidate.id === this.current)
        return empty(entry?.missing ? 'This request\'s record is not on disk. It may have been pruned, or the server restarted before it was written.' : 'Loading the record...')
      }

      switch (tab) {
        case 'messages': return messagesPanel(record)
        case 'timeline': return timelinePanel(record)
        case 'queries': return queriesPanel(record, this)
        case 'models': return modelsPanel(record)
        case 'exceptions': return exceptionsPanel(record)
        case 'logs': return logsPanel(record)
        case 'route': return routePanel(record)
        case 'events': return eventsPanel(record)
        case 'cache': return cachePanel(record)
        case 'mail': return mailPanel(record)
        case 'jobs': return jobsPanel(record)
        case 'auth': return authPanel(record)
        case 'request': return requestPanel(record)
        case 'environment': return environmentPanel(record)
      }

      if (tab.startsWith('custom:'))
        return customPanel(record, tab.slice(7))

      return empty('Nothing to show.')
    }
    catch {
      return empty('This section could not be drawn.')
    }
  }

  private chip(tab: string, title: string, tone: string, ...children: Array<Node | string | false | undefined>): HTMLButtonElement {
    const pressed = this.prefs.open && !this.prefs.minimized && this.prefs.tab === tab
    const chip = h('button', { 'class': `chip${tone ? ` ${tone}` : ''}`, 'type': 'button', 'title': title, 'aria-pressed': String(pressed) }, ...children)
    chip.addEventListener('click', safe(() => this.toggle(tab)))
    return chip
  }

  private renderChips(record: DebugbarRecord | undefined): void {
    clear(this.chips)

    if (!record) {
      const entry = this.list.find(candidate => candidate.id === this.current)
      this.chips.appendChild(h('span', { class: 'chip' }, h('span', { class: 'lbl' }, entry?.missing ? 'No record for this request' : 'Loading...')))
      return
    }

    const summary = record.summary
    const queries = record.collectors.queries as { nPlusOne?: unknown[], slow?: number, failed?: number, duplicates?: number } | undefined
    const statusTone = summary.status >= 500 ? 'bad' : summary.status >= 400 ? 'warn' : 'ok'
    const timeTone = summary.duration >= 1000 ? 'bad' : summary.duration >= 200 ? 'warn' : ''
    const nPlusOneCount = queries?.nPlusOne?.length ?? 0
    const dupCount = queries?.duplicates ?? 0
    const queryTone = (queries?.failed ?? 0) > 0 ? 'bad' : nPlusOneCount > 0 || (queries?.slow ?? 0) > 0 || dupCount > 0 ? 'warn' : ''
    const queryTitle = nPlusOneCount > 0
      ? `Queries (${nPlusOneCount} possible N+1${dupCount > 0 ? `, ${dupCount} duplicate` : ''}). Opens Queries.`
      : dupCount > 0
        ? `Queries (${dupCount} duplicate). Opens Queries.`
        : 'Queries. Opens Queries.'
    this.chips.append(
      this.chip('request', 'Response status. Opens Request.', statusTone, h('b', null, String(summary.status))),
      this.chip('route', 'Route. Opens Route.', '', h('span', { class: 'route' }, summary.route ?? `${summary.method} ${summary.path}`)),
      this.chip('timeline', 'Total time. Opens Timeline.', timeTone, h('b', null, ms(summary.duration))),
      this.chip('queries', queryTitle, queryTone, h('span', { class: 'lbl' }, 'SQL'), h('b', null, String(summary.queries)), nPlusOneCount > 0 && h('span', { class: 'tag warn' }, 'N+1'), nPlusOneCount === 0 && dupCount > 0 && h('span', { class: 'tag warn' }, `${dupCount} dup`), summary.queries > 0 && h('span', { class: 'lbl' }, ms(summary.queryDuration))),
      this.chip('timeline', 'Resident memory of the server process. Opens Timeline.', '', h('span', { class: 'lbl' }, 'MEM'), h('b', null, bytes(summary.memory * 1048576))),
    )
    if ((summary.models ?? 0) > 0)
      this.chips.appendChild(this.chip('models', 'Hydrated models. Opens Models.', '', h('span', { class: 'lbl' }, 'MOD'), h('b', null, String(summary.models))))
    if (summary.logs > 0)
      this.chips.appendChild(this.chip(record.collectors.messages ? 'messages' : 'logs', 'Messages and log lines.', '', h('span', { class: 'lbl' }, 'LOG'), h('b', null, String(summary.logs))))
    if (summary.exceptions > 0)
      this.chips.appendChild(this.chip('exceptions', 'Exceptions. Opens Exceptions.', 'bad', h('span', { class: 'lbl' }, 'ERR'), h('b', null, String(summary.exceptions))))
    this.chips.appendChild(this.chip(this.options.signInAs !== false ? 'signin' : 'auth', 'Who this request was signed in as.', '', h('span', { class: 'lbl' }, 'USER'), h('b', null, summary.user ? summary.user.name ?? `#${summary.user.id}` : 'guest')))
  }

  private renderSwitcher(): void {
    const options = [...this.list].reverse().map((entry) => {
      const marker = entry.id === this.pageId ? 'page' : entry.kind
      const text = `${entry.status ?? '...'} ${entry.method} ${entry.url.length > 60 ? `${entry.url.slice(0, 57)}...` : entry.url}  (${marker})`
      const option = h('option', { value: entry.id }, text)
      option.selected = entry.id === this.current
      return option
    })
    clear(this.switcher)
    this.switcher.append(...options)
    const extra = this.list.length - 1
    this.switcher.title = extra > 0 ? `${extra} more ${extra === 1 ? 'request' : 'requests'} made by this page` : 'Requests made by this page'
  }

  private renderBadge(record: DebugbarRecord | undefined): void {
    clear(this.badge)
    const status = record?.summary.status ?? 0
    const queries = record?.collectors.queries as { nPlusOne?: unknown[], duplicates?: number, slow?: number, failed?: number } | undefined
    const hasQueryWarn = (queries?.nPlusOne?.length ?? 0) > 0 || (queries?.duplicates ?? 0) > 0 || (queries?.slow ?? 0) > 0
    const tone = status >= 500 || (record?.summary.exceptions ?? 0) > 0 || (queries?.failed ?? 0) > 0
      ? 'bad'
      : status >= 400 || hasQueryWarn || (record?.summary.duration ?? 0) >= 200
        ? 'warn'
        : ''
    const extraHint = (queries?.nPlusOne?.length ?? 0) > 0
      ? ' · N+1 detected'
      : (queries?.duplicates ?? 0) > 0
        ? ` · ${queries!.duplicates} duplicate SQL`
        : ''
    this.badge.title = `${this.shortcutHint('Show the debugbar')}${extraHint} (Right-click to switch corner)`
    this.badge.append(
      h('span', { class: `dot ${tone}` }),
      record ? `${ms(record.summary.duration)}  ${record.summary.queries} SQL` : 'Stacks',
    )
  }
}

// Network ---------------------------------------------------------------------

function sameOriginPath(input: string): { path: string, internal: boolean } | undefined {
  try {
    const url = new URL(input, location.href)
    return { path: url.origin === location.origin ? url.pathname + url.search : url.href, internal: url.origin === location.origin && url.pathname.startsWith(PREFIX) }
  }
  catch {
    return undefined
  }
}

/**
 * Watch the page's requests for record ids.
 *
 * Both wrappers return exactly what the originals return and observe from
 * the side: a failure in here cannot change what the page's code sees.
 */
function watchNetwork(app: () => App | undefined, nativeFetch: typeof fetch): void {
  const report = (id: string | null, method: string, url: string, status: number, document: boolean, duration?: number): void => {
    try {
      const target = sameOriginPath(url)
      if (!id || !target || target.internal || !/^[0-9a-z]{20,32}$/.test(id))
        return

      app()?.note({ id, method: method.toUpperCase(), url: target.path, status, kind: document ? 'fragment' : 'api', duration })
    }
    catch { /* observing only */ }
  }

  window.fetch = function debugbarFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const startedAt = performance.now()
    const promise = nativeFetch(input, init)
    try {
      const request = typeof Request !== 'undefined' && input instanceof Request ? input : undefined
      const url = request ? request.url : String(input)
      const method = init?.method ?? request?.method ?? 'GET'
      promise.then((response) => {
        const type = response.headers.get('content-type') ?? ''
        report(response.headers.get(ID_HEADER), method, url, response.status, type.startsWith('text/html'), performance.now() - startedAt)
      }, () => {})
    }
    catch { /* observing only */ }
    return promise
  } as typeof fetch

  const open = XMLHttpRequest.prototype.open
  const send = XMLHttpRequest.prototype.send
  const meta = new WeakMap<XMLHttpRequest, { method: string, url: string }>()
  XMLHttpRequest.prototype.open = function debugbarOpen(this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]): void {
    try {
      meta.set(this, { method, url: String(url) })
    }
    catch { /* observing only */ }
    return (open as (...args: unknown[]) => void).call(this, method, url, ...rest)
  } as typeof XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.send = function debugbarSend(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null): void {
    const startedAt = performance.now()
    try {
      this.addEventListener('loadend', () => {
        try {
          const info = meta.get(this)
          // `getAllResponseHeaders` lists only what the page may read, so a
          // cross-origin response without the header exposed logs no warning.
          const match = /^x-debugbar-id:\s*(\S+)/im.exec(this.getAllResponseHeaders() || '')
          if (info && match)
            report(match[1]!, info.method, info.url, this.status, (this.getResponseHeader('content-type') ?? '').startsWith('text/html'), performance.now() - startedAt)
        }
        catch { /* observing only */ }
      })
    }
    catch { /* observing only */ }
    return send.call(this, body)
  }
}

/**
 * Requests the page made before this script ran.
 *
 * A deferred script runs after the document's inline scripts, which have
 * often already fetched. Nothing was watching those, but the browser keeps
 * each response's `Server-Timing` on its resource timing entry, and the
 * server writes the record id there. Observed as well as read once, because
 * a request that began before this script may finish after it.
 */
function earlierRequests(app: App): void {
  const read = (entries: PerformanceEntry[]): void => {
    for (const entry of entries as Array<PerformanceResourceTiming & { responseStatus?: number }>) {
      if (entry.initiatorType !== 'fetch' && entry.initiatorType !== 'xmlhttprequest')
        continue

      const id = entry.serverTiming?.find(timing => timing.name === 'debugbar')?.description
      const target = id ? sameOriginPath(entry.name) : undefined
      if (!id || !target || target.internal || !/^[0-9a-z]{20,32}$/.test(id))
        continue
      // Resource timing does not record the method. The record fills it in.
      app.note({ id, method: '', url: target.path, status: entry.responseStatus || undefined, kind: 'api', duration: entry.duration || undefined })
    }
  }
  try {
    new PerformanceObserver(safe((list: PerformanceObserverEntryList) => read(list.getEntries()))).observe({ type: 'resource', buffered: true })
  }
  catch {
    try {
      read(performance.getEntriesByType('resource'))
    }
    catch { /* a browser without resource timing shows only what it watched */ }
  }
}

// Boot ------------------------------------------------------------------------

function boot(): void {
  const scope = window as unknown as { __stacksDebugbar?: Handle }
  const script = (document.currentScript as HTMLScriptElement | null)
    ?? document.querySelector<HTMLScriptElement>('script[data-stacks-debugbar]:last-of-type')
  const id = script?.dataset.id
  const token = script?.dataset.token ?? ''
  if (!id)
    return

  // The script ran before in this window: a router swapped the whole document.
  if (scope.__stacksDebugbar) {
    scope.__stacksDebugbar.page(id, token)
    return
  }

  let options: ClientOptions = {}

  try {
    options = JSON.parse(script?.dataset.options ?? '{}') as ClientOptions
  }
  catch { /* defaults */ }

  const nativeFetch = window.fetch.bind(window)
  let app: App | undefined
  watchNetwork(() => app, nativeFetch)
  scope.__stacksDebugbar = {
    page: (next, nextToken) => app?.page(next, nextToken),
  }

  const start = (): void => {
    app = new App(id, token, options, nativeFetch)
    earlierRequests(app)
    window.addEventListener('stx:navigate', safe((event: Event) => {
      app?.navigated((event as CustomEvent<{ url?: string }>).detail?.url)
    }))
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', safe(start), { once: true })
  else
    start()
}

try {
  boot()
}
catch { /* the bar failing must never be the page failing */ }
