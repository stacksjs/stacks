import type { DashboardDesktopPresence } from './dashboard-preferences'

/**
 * Minimal Craft WebView bridge surface used by the desktop dashboard settings.
 * Each method is optional so browser tabs, older Craft builds, and non-macOS
 * hosts degrade cleanly without throwing.
 */
export interface CraftDesktopBridge {
  app?: {
    hideDockIcon?: () => Promise<void>
    showDockIcon?: () => Promise<void>
    setDockIcon?: (icon: string) => Promise<void>
  }
  tray?: {
    setIcon?: (icon: string) => Promise<void>
  }
  autoLaunch?: {
    enable?: () => Promise<boolean>
    disable?: () => Promise<boolean>
    isEnabled?: () => Promise<boolean>
  }
  supports?: (capability: string) => boolean
}

function runtimeCraftBridge(): CraftDesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined

  return (window as unknown as { craft?: CraftDesktopBridge }).craft
}

export function hasCraftDesktopBridge(craft: CraftDesktopBridge | undefined = runtimeCraftBridge()): boolean {
  return Boolean(craft && (craft.app || craft.tray || craft.autoLaunch))
}

export async function applyDesktopPresence(
  presence: DashboardDesktopPresence,
  craft: CraftDesktopBridge | undefined = runtimeCraftBridge(),
): Promise<void> {
  const app = craft?.app
  if (!app) return

  try {
    if (presence === 'menubar')
      await app.hideDockIcon?.()
    else
      await app.showDockIcon?.()
  }
  catch {
    // Non-macOS hosts or builds without Dock visibility control ignore this.
  }
}

export async function applyDesktopOpenAtLogin(
  enabled: boolean,
  craft: CraftDesktopBridge | undefined = runtimeCraftBridge(),
): Promise<boolean | null> {
  const autoLaunch = craft?.autoLaunch
  if (!autoLaunch || craft?.supports?.('autoLaunch') === false) return null

  try {
    const result = enabled ? await autoLaunch.enable?.() : await autoLaunch.disable?.()
    return typeof result === 'boolean' ? result : null
  }
  catch {
    return null
  }
}

export async function applyDesktopAppIcon(
  iconUrl: string,
  craft: CraftDesktopBridge | undefined = runtimeCraftBridge(),
): Promise<void> {
  if (!craft || !iconUrl) return

  try {
    await craft.app?.setDockIcon?.(iconUrl)
  }
  catch {
    // Hosts without runtime Dock icon updates pick up the choice on next launch.
  }

  try {
    await craft.tray?.setIcon?.(iconUrl)
  }
  catch {
    // Ignore when no system tray status item is attached.
  }
}
