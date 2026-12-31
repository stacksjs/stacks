import { projectConfigSection } from '@stacksjs/defaults/resources/functions/dashboard/project-config-sections'
import { settingsPanes } from '@stacksjs/defaults/resources/functions/dashboard/settings-panes'
import { nativeWindow } from '@stacksjs/desktop/browser'

const windowName = 'stacks-dashboard-settings'
const paneChannel = 'stacks.dashboard.settings-pane'
const pendingPaneTtlMs = 15_000
let browserWindow: Window | null = null
let pendingPaneRequest: { href: string, at: number } | null = null
let handshakeChannel: BroadcastChannel | null = null
let handshakeTimer: ReturnType<typeof setTimeout> | null = null

function postSettingsPane(relativeHref: string): void {
  if (typeof BroadcastChannel === 'undefined')
    return

  pendingPaneRequest = { href: relativeHref, at: Date.now() }

  if (!handshakeChannel) {
    handshakeChannel = new BroadcastChannel(paneChannel)
    handshakeChannel.onmessage = ({ data }) => {
      if (data && typeof data === 'object' && (data as { type?: string }).type === 'ready' && pendingPaneRequest) {
        if (Date.now() - pendingPaneRequest.at <= pendingPaneTtlMs) {
          handshakeChannel?.postMessage({ type: 'navigate', href: pendingPaneRequest.href })
        }

        pendingPaneRequest = null
      }
    }
  }

  handshakeChannel.postMessage({ type: 'navigate', href: relativeHref })
  if (handshakeTimer)
    clearTimeout(handshakeTimer)
  handshakeTimer = setTimeout(() => {
    pendingPaneRequest = null
    handshakeChannel?.close()
    handshakeChannel = null
    handshakeTimer = null
  }, pendingPaneTtlMs)
}

export function isDashboardSettingsPath(path: string): boolean {
  const normalized = path.replace(/\/+$/, '')
  if (normalized === '/settings' || settingsPanes.some(pane => pane.href === normalized))
    return true

  const prefix = '/settings/config/'
  const section = normalized.startsWith(prefix) && projectConfigSection(normalized.slice(prefix.length))
  return Boolean(section && section.id !== 'general')
}

/** Return false when the link should continue through ordinary navigation. */
export function openDashboardSettings(href = '/settings'): boolean {
  let url: URL

  try {
    url = new URL(href, location.href)
  }
  catch {
    return false
  }

  if (url.origin !== location.origin || !isDashboardSettingsPath(url.pathname) || isDashboardSettingsPath(location.pathname))
    return false

  if (nativeWindow.available) {
    void nativeWindow.open({
      name: windowName,
      url: url.href,
      title: 'Stacks Settings',
      width: 746,
      height: 680,
      minWidth: 668,
      minHeight: 480,
      titlebarHidden: true,
      webWindowMaterial: true,
      chromeControls: false,
      persistentStorage: true,
    }).then(() => {
      // Craft focuses an existing named window and leaves its webview in place.
      // Post the requested settings URL and keep a short handshake window so a
      // newly booting settings webview receives the pane once its listener mounts.
      postSettingsPane(url.pathname + url.search + url.hash)
    }).catch(() => {
      location.assign(url.href)
    })

    return true
  }

  if (!browserWindow || browserWindow.closed) {
    browserWindow = window.open(url.href, windowName, 'popup,width=746,height=680')
    if (!browserWindow)
      return false
  }
  else if (url.pathname !== '/settings' || url.search) {
    // Plain "Settings" only brings the open window forward, on the pane the
    // person left it at; a link to a named pane moves it there.
    // An authentication redirect can temporarily take the popup off-origin.
    // When it is already on a same-origin settings page, navigate via BroadcastChannel
    // to preserve SPA state instead of forcing a full document reload.
    let currentUrl: URL | null = null
    try { currentUrl = new URL(browserWindow.location.href) }
    catch {}
    const relativeHref = url.pathname + url.search + url.hash

    if (
      currentUrl
      && currentUrl.origin === location.origin
      && isDashboardSettingsPath(currentUrl.pathname)
      && typeof BroadcastChannel !== 'undefined'
    ) {
      if (currentUrl.href !== url.href)
        postSettingsPane(relativeHref)
    }
    else if (currentUrl?.href !== url.href) {
      browserWindow.location.href = url.href
    }
  }

  browserWindow.focus()
  return true
}

export function handleDashboardSettingsClick(event: MouseEvent): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return

  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null
  if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self'))
    return

  if (openDashboardSettings(link.href)) {
    event.preventDefault()
    event.stopPropagation()
  }
}

export function listenForSettingsPane(navigate: (href: string) => void): () => void {
  if (typeof BroadcastChannel === 'undefined')
    return () => {}

  const channel = new BroadcastChannel(paneChannel)
  channel.onmessage = ({ data }) => {
    const rawHref = typeof data === 'string'
      ? data
      : (data && typeof data === 'object' && (data as { type?: string, href?: unknown }).type === 'navigate' && typeof (data as { href?: unknown }).href === 'string')
          ? (data as { href: string }).href
          : ''
    if (!rawHref || !rawHref.startsWith('/') || rawHref.startsWith('//'))
      return

    let url: URL

    try {
      url = new URL(rawHref, location.href)
    }
    catch {
      return
    }

    if (url.origin === location.origin && isDashboardSettingsPath(url.pathname) && url.href !== location.href)
      navigate(url.pathname + url.search + url.hash)
  }
  // Announce readiness so an opener that spawned this settings window can replay
  // any pane update sent before this listener mounted.
  try {
    channel.postMessage({ type: 'ready' })
  }
  catch {}
  return () => channel.close()
}

export function listenForSettingsCommand(open: () => void): (() => void) | undefined {
  return (window as Window & { craft?: { settings?: { onOpen?: (handler: () => void) => () => void } } }).craft?.settings?.onOpen?.(open)
}

export function isNativeSettingsWindow(): boolean {
  return nativeWindow.available
}

export function dragSettingsWindow(event: MouseEvent): void {
  if (event.button === 0 && event.target === event.currentTarget)
    void nativeWindow.startDrag()
}

export function setSettingsWindowAppearance(mode: 'system' | 'light' | 'dark'): void {
  void nativeWindow.setAppearance(mode)
}

export function returnToDashboard(event: MouseEvent, canLeave?: () => boolean): void {
  if (canLeave && !canLeave()) {
    // WKWebView / window.close() can bypass beforeunload; confirm explicitly.
    const confirmed = typeof window.confirm === 'function'
      ? window.confirm('You have unsaved changes. Leave settings without saving?')
      : false

    if (!confirmed) {
      event.preventDefault()
      return
    }
  }

  if (window.opener && !window.opener.closed) {
    event.preventDefault()
    window.opener.focus()
    window.close()
  }
}
