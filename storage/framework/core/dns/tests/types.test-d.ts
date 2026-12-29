import type {
  DnsMxRecord,
  DnsPlanAction,
  DnsPlanItem,
  DnsSyncResult,
  PlanDnsSyncOptions,
  Route53ZoneClient,
  SyncDnsConfigOptions,
  UpdateNameserversOptions,
} from '../src/index'
import {
  deleteHostedZone,
  findHostedZone,
  getNameservers,
  planDnsSync,
  renderDnsConfig,
  updateNameservers,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Discriminated DnsPlanItem
declare const item: DnsPlanItem

if (item.action === 'skip') {
  const _reason: string = item.reason
  void _reason
}
else {
  const _noReason: undefined = item.reason
  void _noReason
}

// Discriminated DnsSyncResult
declare const syncRes: DnsSyncResult

if (syncRes.applied) {
  const _provider: string = syncRes.provider
  void _provider
}
else {
  const _createdZero: 0 = syncRes.created
  const _failedZero: 0 = syncRes.failed
  const _maybeProvider: string | null = syncRes.provider
  void [_createdZero, _failedZero, _maybeProvider]
}

// Readonly inputs and narrowed return types
const _readonlyRecords = [{ name: 'example.com', type: 'A', content: '93.184.216.34', ttl: 600 }] as const
const _plan = planDnsSync(_readonlyRecords, _readonlyRecords)
const _rendered = renderDnsConfig('example.com', _readonlyRecords)
const _ns = () => getNameservers('example.com')
const _updated = () => updateNameservers(['ns1.example.com'] as const, 'example.com')
const _deleted = () => deleteHostedZone('example.com')
const _found = () => findHostedZone('example.com')
void [_plan, _rendered, _ns, _updated, _deleted, _found]

type _Checks = [
  Expect<Equal<DnsPlanAction, 'create' | 'keep' | 'skip'>>,
  Expect<Equal<Awaited<ReturnType<typeof getNameservers>>, string[]>>,
  Expect<Equal<Awaited<ReturnType<typeof updateNameservers>>, boolean>>,
]

declare const _mx: DnsMxRecord
declare const _planOpts: PlanDnsSyncOptions
declare const _syncOpts: SyncDnsConfigOptions
declare const _r53: Route53ZoneClient
declare const _updateOpts: UpdateNameserversOptions
void [_mx, _planOpts, _syncOpts, _r53, _updateOpts]

export type { _Checks }
