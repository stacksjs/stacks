import type {
  CacheEntry,
  CacheEventType,
  DebugbarHttpMethod,
  DebugbarJobEvent,
  DebugbarLogLevel,
  DebugbarSummary,
  JobEntry,
  LogEntry,
  MeasureEntry,
  MeasureGroup,
  QueryEntry,
  QueryKind,
  RouteSection,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _CacheType = Expect<Equal<CacheEventType, 'hit' | 'miss' | 'write' | 'forget'>>
type _CacheEntryType = Expect<Equal<CacheEntry['type'], CacheEventType>>
type _MeasureGroup = Expect<Equal<MeasureEntry['group'], MeasureGroup>>
type _QueryKind = Expect<Equal<QueryEntry['kind'], QueryKind | undefined>>
type _LogLevel = Expect<Equal<LogEntry['level'], DebugbarLogLevel>>
type _JobEvent = Expect<Equal<JobEntry['event'], DebugbarJobEvent>>
type _RouteMethod = Expect<Equal<RouteSection['method'], DebugbarHttpMethod>>
type _SummaryMethod = Expect<Equal<DebugbarSummary['method'], DebugbarHttpMethod>>

const _group: MeasureGroup = 'middleware'
const _kind: QueryKind = 'select'
const _level: DebugbarLogLevel = 'warning'
const _job: DebugbarJobEvent = 'processed'
const _method: DebugbarHttpMethod = 'POST'
void _group
void _kind
void _level
void _job
void _method

type _All = [_CacheType, _CacheEntryType, _MeasureGroup, _QueryKind, _LogLevel, _JobEvent, _RouteMethod, _SummaryMethod]
export type { _All }
