import type { SiteContext } from './types'

/**
 * The shape the stx serving layer stashes on the request-context snapshot
 * (`RequestContextSnapshot.site` in `@stacksjs/config`), which is how
 * `<script server>` blocks see the site. The snapshot rides on the request
 * scope both view servers enter at the start of onRequest.
 */
export interface SiteSnapshotShape {
  id: number
  uuid?: string
  name?: string
  subdomain?: string
  settings?: Record<string, unknown>
}

// eslint-disable-next-line pickier/no-unused-vars
export function toSiteSnapshot(site: SiteContext): SiteSnapshotShape
// eslint-disable-next-line pickier/no-unused-vars
export function toSiteSnapshot(site: null | undefined): null
// eslint-disable-next-line pickier/no-unused-vars
export function toSiteSnapshot(site: SiteContext | null | undefined): SiteSnapshotShape | null

export function toSiteSnapshot(site: SiteContext | null | undefined): SiteSnapshotShape | null {
  if (!site)
    return null

  return {
    id: site.id,
    uuid: site.uuid,
    name: site.name,
    subdomain: site.subdomain,
    settings: structuredClone(site.settings),
  }
}
