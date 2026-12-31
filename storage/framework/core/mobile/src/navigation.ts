/**
 * Back navigation for a screen pushed inside the app.
 *
 * A back button that links to its parent reloads the parent at the top, where
 * a phone user expects to land back where they were in the list. Going back
 * through history keeps that. It is only safe when the entry being left was
 * pushed by the app: the STX router marks the entries it pushes, while the
 * entry a cold start (or a link from another site) opens with carries only
 * its scroll token, or nothing. There the button follows its link instead, so
 * it never leaves the app.
 */

import type { DeepLinksApi } from './types'

/** The part of the window back navigation reads. */
export interface HistoryHost {
  history?: { state: unknown, back: () => void }
}

function historyHost(): HistoryHost | undefined {
  if (typeof window === 'undefined') return undefined

  return window as unknown as HistoryHost
}

/** The STX router's mark on an entry it pushed. */
const PUSHED_MARK = '__stxPushed'
/** The STX router's scroll token, on every entry, the first one too. */
const SCROLL_TOKEN = '__stxScroll'

/** Whether going back stays inside this app. */
export function canGoBack(host: HistoryHost | undefined = historyHost()): boolean {
  const state = host?.history?.state
  if (state === null || state === undefined) return false
  if (typeof state !== 'object') return true

  const entry = state as Record<string, unknown>
  if (PUSHED_MARK in entry) return entry[PUSHED_MARK] === true
  // A scroll token alone is the router stamping the entry the app opened
  // with: going back from it leaves the app, or does nothing in a phone app.
  return !(SCROLL_TOKEN in entry)
}

/**
 * Goes back through history when that stays inside the app, and says whether
 * it did. When it answers `false` the caller follows its own link.
 */
export function goBack(host: HistoryHost | undefined = historyHost()): boolean {
  if (!canGoBack(host)) return false

  host!.history!.back()
  return true
}

/** A screen the app has shown, by the path it was at and the name it showed. */
export interface NavTrailEntry {
  path: string
  title: string
}

/**
 * Records arriving at `path` on the trail of screens, and answers this
 * screen's entry and the one a back button returns to.
 *
 * Arriving at the screen just before the current one is going back, so the
 * current one is dropped; arriving at the current one again (a reload, a
 * re-render) changes nothing; anything else is a push. The trail is capped,
 * oldest first.
 */
export function enterNavTrail(trail: NavTrailEntry[], path: string, limit = 50): { current: NavTrailEntry, previous: NavTrailEntry | null } {
  const last = trail[trail.length - 1]
  if (trail.length >= 2 && trail[trail.length - 2]!.path === path)
    trail.pop()
  else if (!last || last.path !== path)
    trail.push({ path, title: '' })
  if (trail.length > limit)
    trail.splice(0, trail.length - limit)
  return { current: trail[trail.length - 1]!, previous: trail[trail.length - 2] ?? null }
}

/**
 * What a back button says: the name of the screen it returns to, as iOS
 * does, when that is short enough to sit beside the title; otherwise the
 * button's own word ("Back", "Workout").
 */
export function backLabelFor(previous: NavTrailEntry | null, fallback: string, max = 12): string {
  const title = previous?.title.trim() ?? ''
  return title && title.length <= max ? title : fallback
}

/** The trail for this window: it outlives each screen, not a full reload. */
export function navTrail(): NavTrailEntry[] {
  if (typeof window === 'undefined') return []

  const host = window as unknown as { __stacksNavTrail?: NavTrailEntry[] }
  return (host.__stacksNavTrail ??= [])
}

interface RouterScreen {
  url: string
  tab: string
  depth: number
  active: boolean
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url, 'http://local')
    return `${parsed.pathname}${parsed.search}`
  }
  catch {
    return url
  }
}

/**
 * The path a back from the screen on show returns to, in its own tab's stack.
 *
 * The trail is one list for the window, but the stx router keeps a stack per
 * tab, so a screen opened in Calendar after a visit to Today goes back to
 * Calendar, not to whatever was entered last. Answers null at a tab's root,
 * and undefined when there is no router that keeps tabs to ask.
 */
export function previousScreenPath(): string | null | undefined {
  if (typeof window === 'undefined') return undefined

  const router = (window as unknown as { stxRouter?: { screens?: () => RouterScreen[] } }).stxRouter
  if (typeof router?.screens !== 'function') return undefined

  const screens = router.screens()
  const active = screens.find(screen => screen.active)
  if (!active) return undefined

  const below = screens.filter(screen => screen.tab === active.tab && screen.depth < active.depth)
  if (!below.length) return null

  return pathOf(below.reduce((nearest, screen) => (screen.depth > nearest.depth ? screen : nearest)).url)
}

/** The part of the window `goBackToTabRoot` reads and drives. */
export interface TabRootHost {
  stxRouter?: { screens?: () => RouterScreen[] }
  history?: { go: (delta: number) => void }
}

/**
 * Back to the first screen of the current tab, in one move, the way a task
 * that is finished closes: a workout saved from Today (Today, the workout, its
 * player) lands on Today with the router's back transition, not on the
 * workout's page a back button would show, and not at the top of a list
 * scrolled away from.
 *
 * Answers `false` when there is nothing below in this tab (a screen opened on a
 * deep link, or already the first), or no STX router to ask, and the caller
 * then follows its own link. `history.go` rewinds every entry between, so Back
 * afterwards does not return to the finished screens.
 */
export function goBackToTabRoot(host: TabRootHost | undefined = typeof window === 'undefined' ? undefined : window as unknown as TabRootHost): boolean {
  const router = host?.stxRouter
  if (typeof router?.screens !== 'function' || typeof host?.history?.go !== 'function') return false

  const screens = router.screens()
  const active = screens.find(screen => screen.active)
  if (!active) return false

  const below = screens.filter(screen => screen.tab === active.tab && screen.depth < active.depth)
  if (!below.length) return false

  const root = below.reduce((first, screen) => (screen.depth < first.depth ? screen : first))
  host.history.go(root.depth - active.depth)
  return true
}

/** The latest trail entry for `path`, which carries that screen's name. */
export function trailEntryFor(trail: NavTrailEntry[], path: string): NavTrailEntry | null {
  for (let index = trail.length - 1; index >= 0; index--) {
    if (trail[index]!.path === path) return trail[index]!
  }

  return null
}

/**
 * The in-app path a deep link opens, or null when it is not this app's.
 *
 * A custom scheme carries the path after it — `myapp://m/workout/5` and
 * `myapp:///m/workout/5` both open `/m/workout/5` — and a universal link on
 * this app's origin opens its own path. A link to anywhere else is not
 * followed from inside the app.
 */
// A plain list, not a Set, so a bundle that never follows a deep link does not
// carry it: see the note on BLOCKED_DATA_URL_MIMES in native.ts.
const UNSAFE_DEEP_LINK_PROTOCOLS: readonly string[] = [
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'blob:',
  'tel:',
  'sms:',
  'mailto:',
  'ftp:',
  'intent:',
  'blob:',
  'about:',
  'chrome:',
  'chrome-extension:',
  'view-source:',
  'ws:',
  'wss:',
  'ssh:',
  'sftp:',
  'smb:',
  'ldap:',
  'ldaps:',
  'itms-services:',
  'market:',
  'facetime:',
  'callto:',
  'filesystem:',
]

function containsDecodedPathTraversal(rawPath: string): boolean {
  let current = rawPath

  for (let pass = 0; pass < 2; pass++) {
    if (/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(current) || current.includes('\0') || current.includes('\\'))
      return true

    try {
      const decoded = decodeURIComponent(current)
      if (decoded === current) break

      current = decoded
    }
    catch {
      return true
    }
  }

  return /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(current) || current.includes('\0') || current.includes('\\')
}

export function deepLinkPath(
  link: string,
  origin: string | undefined = currentOrigin(),
  allowedSchemes?: readonly string[],
): string | null {
  if (/[\x00-\x1F\x7F]/.test(link))
    return null
  // Inspect the raw path BEFORE `new URL()` collapses `..` and `%2e%2e` segments away
  const withoutFragmentOrQuery = link.split(/[?#]/, 1)[0] ?? ''
  const afterScheme = withoutFragmentOrQuery.replace(/^[a-z][a-z0-9+.-]*:(\/\/)?/i, '')
  if (containsDecodedPathTraversal(afterScheme))
    return null

  let url: URL

  try {
    url = new URL(link)
  }
  catch {
    return null
  }

  const protocol = url.protocol.toLowerCase()
  if (UNSAFE_DEEP_LINK_PROTOCOLS.includes(protocol))
    return null
  if (url.username !== '' || url.password !== '')
    return null

  const rest = `${url.search}${url.hash}`

  if (protocol === 'http:' || protocol === 'https:') {
    if (!origin || url.origin !== origin) return null

    const safePath = `/${(url.pathname || '/').replace(/\\/g, '/').replace(/^\/+/, '')}`
    if (containsDecodedPathTraversal(safePath))
      return null

    return `${safePath}${rest}`
  }

  if (allowedSchemes !== undefined) {
    const schemeName = protocol.replace(/:$/, '')
    if (!allowedSchemes.some(s => s.toLowerCase().replace(/:$/, '') === schemeName))
      return null
  }

  const combined = [url.host, url.pathname.replace(/^\/+/, '')]
    .filter(Boolean)
    .join('/')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
  const resultPath = `/${combined}`
  if (containsDecodedPathTraversal(resultPath))
    return null

  return `${resultPath}${rest}`
}

function currentOrigin(): string | undefined {
  if (typeof window === 'undefined') return undefined

  return (window as unknown as { location?: { origin?: string } }).location?.origin
}

const HANDLED_KEY = 'stacks-mobile-deep-link'

/**
 * Opens every deep link the app receives with `go`: the one it was launched
 * with, once, and each one after. Returns the unsubscribe.
 *
 * The launch link is remembered for the session, so a full page load inside
 * the app does not open it again.
 */
export function followDeepLinks(go: (path: string) => void, links: DeepLinksApi): () => void {
  let disposed = false
  let receivedNewerLink = false
  const unsubscribe = links.onLink((link, detail) => {
    if (disposed || detail?.initial) return

    const path = deepLinkPath(link)
    if (!path) return

    receivedNewerLink = true
    go(path)
  })

  void links.getInitialURL().then((link) => {
    if (!link || (disposed && !receivedNewerLink)) return

    const path = deepLinkPath(link)
    if (!path) return
    // A newer link supersedes the launch destination, including across a reload.
    try {
      if (sessionStorage.getItem(HANDLED_KEY) === link) return

      sessionStorage.setItem(HANDLED_KEY, link)
    }
    catch {
      // No session storage: open it; a reload may open it again.
    }

    if (!disposed && !receivedNewerLink) go(path)
  }).catch(() => {})

  return () => {
    if (disposed) return

    disposed = true
    unsubscribe()
  }
}
