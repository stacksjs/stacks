import type {
  CacheEntry,
  CacheEventType,
  DebugbarHttpMethod,
  DebugbarJobEvent,
  DebugbarLogLevel,
  DebugbarQueryOptions,
  DebugbarSecurityOptions,
  DebugbarSummary,
  ExecutionLogInput,
  ExecutionMeta,
  ExecutionQueryInput,
  JobEntry,
  LogEntry,
  MeasureEntry,
  MeasureGroup,
  PulseOutboundHttpInput,
  PulseRequestInput,
  PulseSlowOutboundHttp,
  PulseSlowRequest,
  QueryEntry,
  QueryKind,
  RouteSection,
  TelescopeDashboardStatusFilter,
  TelescopeDashboardTypeFilter,
} from '../src/index'
import { addMeasure } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _CacheType = Expect<Equal<CacheEventType, 'hit' | 'miss' | 'write' | 'forget'>>
type _CacheEntryType = Expect<Equal<CacheEntry['type'], CacheEventType>>
type _MeasureGroup = Expect<Equal<MeasureEntry['group'], MeasureGroup>>
type _AddMeasureGroup = Expect<Equal<Parameters<typeof addMeasure>[3], MeasureGroup | undefined>>
type _QueryKind = Expect<Equal<QueryEntry['kind'], QueryKind | undefined>>
type _ExecQueryKind = Expect<Equal<ExecutionQueryInput['kind'], QueryKind | undefined>>
type _LogLevel = Expect<Equal<LogEntry['level'], DebugbarLogLevel>>
type _ExecLogLevel = Expect<Equal<ExecutionLogInput['level'], DebugbarLogLevel>>
type _JobEvent = Expect<Equal<JobEntry['event'], DebugbarJobEvent>>
type _RouteMethod = Expect<Equal<RouteSection['method'], DebugbarHttpMethod>>
type _SummaryMethod = Expect<Equal<DebugbarSummary['method'], DebugbarHttpMethod>>
type _PulseReqMethod = Expect<Equal<PulseRequestInput['method'], DebugbarHttpMethod>>
type _PulseOutMethod = Expect<Equal<PulseOutboundHttpInput['method'], DebugbarHttpMethod>>
type _PulseSlowReqMethod = Expect<Equal<PulseSlowRequest['method'], DebugbarHttpMethod>>
type _PulseSlowOutMethod = Expect<Equal<PulseSlowOutboundHttp['method'], DebugbarHttpMethod>>
type _ExecMetaMethod = Expect<Equal<ExecutionMeta['method'], DebugbarHttpMethod | undefined>>
type _DashType = Expect<Equal<TelescopeDashboardTypeFilter, 'request' | 'job' | 'schedule' | 'command' | 'all' | 'exceptions'>>
type _DashStatus = Expect<Equal<TelescopeDashboardStatusFilter, 'ok' | 'error' | 'failed' | 'all'>>

const _group: MeasureGroup = 'middleware'
const _kind: QueryKind = 'select'
const _level: DebugbarLogLevel = 'warning'
const _job: DebugbarJobEvent = 'processed'
const _method: DebugbarHttpMethod = 'POST'
const _secOpts: DebugbarSecurityOptions = { allowedIps: ['127.0.0.1'] as const, trustedProxies: ['10.0.0.1'] as const }
const _queryOpts: DebugbarQueryOptions = { type: ['request', 'job'] as const, status: ['ok', 'failed'] as const, tag: ['billing'] as const }
addMeasure('render', 0, 12, _group)
void [_group, _kind, _level, _job, _method, _secOpts, _queryOpts]

type _All = [
  _CacheType,
  _CacheEntryType,
  _MeasureGroup,
  _AddMeasureGroup,
  _QueryKind,
  _ExecQueryKind,
  _LogLevel,
  _ExecLogLevel,
  _JobEvent,
  _RouteMethod,
  _SummaryMethod,
  _PulseReqMethod,
  _PulseOutMethod,
  _PulseSlowReqMethod,
  _PulseSlowOutMethod,
  _ExecMetaMethod,
  _DashType,
  _DashStatus,
]
export type { _All }
