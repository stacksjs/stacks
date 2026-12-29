export interface CdnOptions {
  /**
   * **CDN Driver**
   *
   * This value determines the default CDN driver that will be used when interacting with the
   * CDN service. This value may be overridden when interacting with the CDN service.
   *
   * @default "cloudfront"
   * @example "fastly"
   *
   * Supported runtime purge / reconciliation drivers:
   * - `cloudfront` (via `CLOUDFRONT_DISTRIBUTION_ID`)
   * - `cloudflare` (via `infrastructure.compute.proxy.cdn` or proxied `infrastructure.dns`)
   * - `fastly` (via `FastlyCdnClient` / `fastlyPurger` with `FASTLY_API_KEY` + `FASTLY_SERVICE_ID`)
   *
   * @see https://stacks.js.org/docs/cdn
   */
  driver: 'cloudfront' | 'cloudflare' | 'fastly' | (string & {})
}

export type CdnConfig = Partial<CdnOptions>
