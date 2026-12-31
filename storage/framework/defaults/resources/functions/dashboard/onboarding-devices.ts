import { isLoopbackHost } from '@stacksjs/env'
import { toSvg } from 'ts-qr-codes'
import type { DashboardOnboardingDevices } from '../../../views/dashboard/composables/dashboard-onboarding'

export function dashboardOnboardingDevices(viewer: 'local' | number | undefined, configuredUrl?: string): DashboardOnboardingDevices | null {
  if (viewer === 'local') return { mode: 'local' }
  if (viewer === undefined || !configuredUrl?.trim()) return null

  let url: URL

  try {
    const value = configuredUrl.trim()
    url = new URL(value.includes('://') ? value : `https://${value}`)
  }
  catch {
    return null
  }

  const host = url.hostname.replace(/\.$/, '')

  if (!['http:', 'https:'].includes(url.protocol) || isLoopbackHost(host)
    || /^127\.(?:\d+\.){2}\d+$/.test(host) || host.startsWith('[::ffff:7f') || host === '0.0.0.0' || host === '[::]') return null

  // The code opens the configured dashboard, never a request-specific link.
  const destination = `${url.origin}${url.pathname}`

  try {
    const svg = toSvg(destination, { size: 208, title: 'Open the dashboard' })
    return { mode: 'deployed', url: destination, qr: `data:image/svg+xml,${encodeURIComponent(svg)}` }
  }
  catch {
    return null
  }
}
