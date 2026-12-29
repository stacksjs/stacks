import type {
  HostKind,
  HostKindName,
  ResolvedSitesOptions,
  SiteContext,
  SiteOwnershipConfig,
  SiteProvisionBlock,
  SiteProvisionPageStatus,
  SiteSnapshotShape,
  SiteStatus,
} from '../src/index'
import { siteOwnership, toSiteSnapshot } from '../src/index'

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

// Discriminated HostKind with complementary undefined fields
declare const hostKind: HostKind

if (hostKind.kind === 'subdomain') {
  const _sub: string = hostKind.subdomain
  const _noDom: undefined = hostKind.domain
  void [_sub, _noDom]
}
else if (hostKind.kind === 'custom') {
  const _dom: string = hostKind.domain
  const _noSub: undefined = hostKind.subdomain
  void [_dom, _noSub]
}
else {
  const _noSub: undefined = hostKind.subdomain
  const _noDom: undefined = hostKind.domain
  void [_noSub, _noDom]
}

// Overloaded toSiteSnapshot
declare const site: SiteContext
const _snap = toSiteSnapshot(site)
const _nullSnap = toSiteSnapshot(null)
const _undefSnap = toSiteSnapshot(undefined)
const _ownership = siteOwnership()
void [_snap, _nullSnap, _undefSnap, _ownership]

const _pageStatus: SiteProvisionPageStatus = 'published'
const _block: SiteProvisionBlock = { type: 'hero', props: { title: 'Hello' } as const }
void [_pageStatus, _block]

type _All = [
  _SiteStatus,
  Expect<Equal<typeof _snap, SiteSnapshotShape>>,
  Expect<Equal<typeof _nullSnap, null>>,
  Expect<Equal<typeof _undefSnap, null>>,
  Expect<Equal<typeof _ownership, SiteOwnershipConfig>>,
  Expect<Equal<typeof _ownership.field, 'site_id'>>,
  Expect<Equal<HostKindName, 'platform' | 'subdomain' | 'custom'>>,
]
export type { _All }
