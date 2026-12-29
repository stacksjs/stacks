import type {
  AnalyticsTopPage,
  ApproveFailureReason,
  ApproveResult,
  ConnectCodeStatus,
  ConnectDescription,
  ConnectProject,
  CountedAdmission,
  DiscoveredProfileSource,
  HqGrant,
  HqResult,
  HQServiceId,
  IssueTagFilter,
  MemoryRateLimitResult,
  QuotaExceededErrorJson,
  SharedFailureMode,
  UptimeMonitorStatus,
} from '../src/index'
import type { ExpectedStatus, RouteManifestSummary } from '../src/route-manifest'
import { enforceQuota, graceCeiling, nextPeriodStart } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Discriminated MemoryRateLimitResult
declare const rateRes: MemoryRateLimitResult

if (rateRes.ok) {
  const _retryZero: 0 = rateRes.retryAfter
  const _rem: number = rateRes.remaining
  void [_retryZero, _rem]
}
else {
  const _remZero: 0 = rateRes.remaining
  const _retry: number = rateRes.retryAfter
  void [_remZero, _retry]
}

// Discriminated HqResult
declare const hqRes: HqResult<string>

if (hqRes.ok) {
  const _data: string = hqRes.data
  const _noReason: undefined = hqRes.reason
  void [_data, _noReason]
}
else {
  const _unavail: true = hqRes.unavailable
  const _noData: undefined = hqRes.data
  void [_unavail, _noData]
}

// Discriminated ApproveResult
declare const approveRes: ApproveResult

if (approveRes.ok) {
  const _proj: ConnectProject = approveRes.project
  const _noReason: undefined = approveRes.reason
  void [_proj, _noReason]
}
else {
  const _reason: ApproveFailureReason = approveRes.reason
  const _noProj: undefined = approveRes.project
  void [_reason, _noProj]
}

// Overloaded graceCeiling and nextPeriodStart
const _numCeiling = graceCeiling(100)
const _nullCeiling = graceCeiling(null)
const _enforced = enforceQuota('events', 5, 100)
const _nextMonth = nextPeriodStart('month')
const _nextDay = nextPeriodStart('day')
const _nextAnchored = nextPeriodStart({ anchorDay: 15 })
const _nextCustom = nextPeriodStart(() => 'custom')
void [_numCeiling, _nullCeiling, _enforced, _nextMonth, _nextDay, _nextAnchored, _nextCustom]

type _Checks = [
  Expect<Equal<typeof _numCeiling, number>>,
  Expect<Equal<typeof _nullCeiling, null>>,
  Expect<Equal<typeof _enforced.allowed, true>>,
  Expect<Equal<typeof _nextMonth, Date>>,
  Expect<Equal<typeof _nextDay, Date>>,
  Expect<Equal<typeof _nextAnchored, Date>>,
  Expect<Equal<typeof _nextCustom, undefined>>,
  Expect<Equal<UptimeMonitorStatus, 'up' | 'down' | 'paused' | 'unknown'>>,
  Expect<Equal<ConnectCodeStatus, 'pending' | 'approving' | 'approved' | 'locked'>>,
  Expect<Equal<SharedFailureMode, 'open' | 'closed'>>,
  Expect<Equal<DiscoveredProfileSource, 'saved' | 'stacks' | 'env'>>,
]

const _serviceId: HQServiceId = 'mapshq'
const _status: ExpectedStatus = '2xx'
declare const _topPage: AnalyticsTopPage
declare const _tag: IssueTagFilter
declare const _desc: ConnectDescription
declare const _grant: HqGrant
declare const _counted: CountedAdmission
declare const _errJson: QuotaExceededErrorJson
declare const _summary: RouteManifestSummary
void [_serviceId, _status, _topPage, _tag, _desc, _grant, _counted, _errJson, _summary]

export type { _Checks }
