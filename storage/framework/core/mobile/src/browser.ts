import { deepLinks as craftDeepLinks } from 'craft-native/mobile'
import { craftHost, whenBridgeReady } from './bridge'
import type { DeepLinksApi } from './types'

export { craftRoot, hasNativeMobileHost, whenBridgeReady } from './bridge'
export { deepLinkPath, followDeepLinks } from './navigation'
export type { DeepLinksApi } from './types'

export function normalizeDeepLinkURL(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (!value || typeof value !== 'object') return null
  const url = (value as { url?: unknown }).url
  return typeof url === 'string' && url.trim() ? url : null
}

/**
 * Deep links, asked of the bridge once there is one.
 *
 * A page mounts before Craft installs its bridge, and a page that follows its
 * links from mount (NativeAppShell does) asked too early: getInitialURL found
 * no bridge and answered null, and the launch link, delivered a moment later
 * marked `initial`, was skipped as already handled. An app opened from a link
 * landed on its home screen. Both calls now wait for the bridge; Craft holds
 * any link that arrives meanwhile until the first subscriber.
 */
export const deepLinks: DeepLinksApi = {
  async getInitialURL() {
    if (!await whenBridgeReady()) return null
    return normalizeDeepLinkURL(await craftDeepLinks.getInitialURL?.())
  },
  onLink(callback) {
    let stop: (() => void) | null = null
    let cancelled = false
    const subscribe = (): void => {
      if (cancelled) return
      stop = craftDeepLinks.onLink?.((value: unknown, link?: { initial?: boolean }) => {
        const url = normalizeDeepLinkURL(value)
        if (url) callback(url, { initial: link?.initial === true })
      }) ?? null
    }
    // Synchronous when the bridge is already there.
    if (craftHost()?.craft) subscribe()
    else void whenBridgeReady().then(subscribe)
    return () => {
      cancelled = true
      stop?.()
    }
  },
}
