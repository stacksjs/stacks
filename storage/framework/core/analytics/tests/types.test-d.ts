import type {
  AgentClassification,
  AnalyticsCspDirective,
  AnalyticsCspSources,
  AnalyticsCurrencyCode,
  AnalyticsEventCategory,
  AnalyticsHeadOutcome,
  CspSha256Source,
  TrackEventInput,
} from '../src/index'
import {
  classifyAgent,
  inlineScriptCspSource,
  insertAnalyticsHead,
  isPageviewRequest,
  referrerHost,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _CspDir = Expect<Equal<AnalyticsCspDirective, 'script-src' | 'connect-src'>>
type _HeadOutcome = Expect<Equal<AnalyticsHeadOutcome, 'injected' | 'duplicate' | 'no-head' | 'no-tags'>>

const agent = classifyAgent('Mozilla/5.0')
type _Agent = Expect<Equal<typeof agent, AgentClassification>>

const hash = inlineScriptCspSource('console.log(1)')
type _Hash = Expect<Equal<typeof hash, CspSha256Source>>
type _HashTpl = Expect<Equal<typeof hash, `'sha256-${string}'`>>

const nullRef = referrerHost(null, 'example.com')
const dynRef = referrerHost('https://ref.example.com', 'example.com')
type _NullRef = Expect<Equal<typeof nullRef, null>>
type _DynRef = Expect<Equal<typeof dynRef, string | null>>

const sources: AnalyticsCspSources = {
  'script-src': ['https://analyticshq.org', hash],
  'connect-src': ['https://analyticshq.org'],
}
const category: AnalyticsEventCategory = 'commerce'
const currency: AnalyticsCurrencyCode = 'USD'
const evt: TrackEventInput = {
  name: 'checkout_completed',
  category,
  currency,
  properties: { plan: 'pro' } as const,
}

void isPageviewRequest('GET', '/pricing', new Headers())
void insertAnalyticsHead('<html><head></head></html>', [] as const)

const _all: [_CspDir, _HeadOutcome, _Agent, _Hash, _HashTpl, _NullRef, _DynRef] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
]
void [sources, evt, _all]
