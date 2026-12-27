import type { ResolvedSitesOptions, SiteContext, SiteStatus } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _SiteStatus = Expect<Equal<SiteContext['status'], SiteStatus>>

const _active: SiteStatus = 'active'
const _custom: SiteStatus = 'onboarding'
void _active
void _custom

const _opts: ResolvedSitesOptions = {
  enabled: true,
  baseDomain: 'example.com',
  platformHosts: ['app.example.com'] as const,
  trustedProxies: ['10.0.0.0/8'] as const,
  strict: true,
  trustProxyHost: true,
  cacheTtlSeconds: 60,
}
void _opts

type _All = [_SiteStatus]
export type { _All }
