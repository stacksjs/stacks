// eslint-disable-next-line ts/no-empty-object-type
export type SiteStatus = 'active' | 'draft' | 'suspended' | 'archived' | (string & {})

/**
 * What the resolver hands the rest of the request: enough to scope queries,
 * theme a render, and build absolute URLs - without another DB round trip.
 */
export interface SiteContext {
  id: number
  uuid: string
  name: string
  /** The subdomain under `config.sites.baseDomain`, e.g. `stmarks`. */
  subdomain: string
  /** The host that matched THIS request (custom domain or subdomain form). */
  host: string
  /** Owning team, for dashboard authorization. Null for unowned sites. */
  teamId: number | null
  status: SiteStatus
  settings: Record<string, unknown>
}

/** The pieces of `config.sites` the resolver actually reads, resolved to values. */
export interface ResolvedSitesOptions {
  enabled: boolean
  baseDomain: string
  platformHosts: readonly string[]
  strict: boolean
  trustProxyHost: boolean
  /**
   * Optional list of trusted reverse-proxy IPs or IPv4 CIDRs. When non-empty,
   * `X-Forwarded-Host` is only honored if the connection's peer address matches.
   */
  trustedProxies?: readonly string[]
  /**
   * Number of trusted proxy hops in front of this server (defaults to 1).
   * Picks the rightmost trusted hop in a comma-separated `X-Forwarded-Host`
   * header so client-supplied prefixes cannot spoof hosts.
   */
  trustedProxyHops?: number
  cacheTtlSeconds: number
}

export type HostKind
  = | { kind: 'platform', subdomain?: undefined, domain?: undefined }
    | { kind: 'subdomain', subdomain: string, domain?: undefined }
    | { kind: 'custom', domain: string, subdomain?: undefined }

export type HostKindName = HostKind['kind']

/**
 * The storage seam the resolver reads through, injectable so the pure
 * resolution pipeline is testable without a database. The default store
 * queries `sites` / `site_domains` via `@stacksjs/database`.
 */
export interface SiteStore {
  /** Site by verified custom domain, or null. */
  byDomain: (domain: string) => Promise<SiteContext | null>
  /** Site by subdomain slug, or null. */
  bySubdomain: (subdomain: string) => Promise<SiteContext | null>
}
