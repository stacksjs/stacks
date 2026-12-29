import type {
  CircuitBreakerLike,
  HttpCircuitBreakerOptions,
  HttpCircuitBreakerState,
  HttpContentType,
  HttpMethod,
  HttpRequest,
  HttpRequestHeadersInit,
  HttpResponse,
  HttpResponseHeadersInit,
  HttpStatusCode,
  MutableRequestContext,
  ResponseSequence,
  SendOptions,
} from '../src/index'
import { fetchWithBudget, Http } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// HttpContentType accepts common MIME literals and custom vendor types
const _jsonAccept: HttpContentType = 'application/json'
const _vendorAccept: HttpContentType = 'application/vnd.stacks+json'
void _jsonAccept
void _vendorAccept

Http.accept('application/json')
Http.accept('text/event-stream')
Http.accept('application/vnd.custom+json')

// HttpStatusCode preserves standard status literals while allowing custom codes
const _ok: HttpStatusCode = 200
const _customStatus: HttpStatusCode = 499
void _ok
void _customStatus

Http.response({ ok: true }, 201)
Http.response(null, 204)

declare const seq: ResponseSequence
seq.push({ id: 1 }, 201).pushString('created', 202).pushStatus(429)

// HttpRequest.method() and MutableRequestContext.method carry HttpMethod
declare const req: HttpRequest
type _ReqMethod = Expect<Equal<ReturnType<typeof req.method>, HttpMethod>>
type _CtxMethod = Expect<Equal<MutableRequestContext['method'], HttpMethod>>

// HttpResponse.status() carries HttpStatusCode
declare const res: HttpResponse
type _ResStatus = Expect<Equal<ReturnType<typeof res.status>, HttpStatusCode>>

// Circuit breaker states carry HttpCircuitBreakerState
type _BreakerState = Expect<Equal<ReturnType<CircuitBreakerLike['state']>, HttpCircuitBreakerState>>
const _cbOpts: HttpCircuitBreakerOptions = {
  name: 'billing',
  onStateChange(event) {
    const _from: HttpCircuitBreakerState = event.from
    const _to: HttpCircuitBreakerState = event.to
    void _from
    void _to
  },
}
void _cbOpts

// Http.pool accepts readonly tuples
const _poolCall = () => Http.pool(pool => [pool.get('/a'), pool.get('/b')] as const)
void _poolCall

// Http.allowStrayRequests and Http.assertSentInOrder accept readonly arrays
const _stray = ['https://example.com/*'] as const
Http.allowStrayRequests(_stray)

const _preds = [(r: HttpRequest) => r.method() === 'GET'] as const
Http.assertSentInOrder(_preds)

// HttpRequestHeadersInit and HttpResponseHeadersInit provide known-header autocomplete while accepting custom headers and plain Record<string, string>
const _reqHeaders: HttpRequestHeadersInit = {
  'Authorization': 'Bearer tok',
  'X-Request-Id': 'req-1',
  'X-Custom-Header': 'ok',
}
const _resHeaders: HttpResponseHeadersInit = {
  'Cache-Control': 'no-store',
  'ETag': '"v1"',
  'X-Custom-Resp': 'ok',
}
const _dynamicHeaders: Record<string, string> = { 'X-Dynamic': '1' }
Http.withHeaders(_reqHeaders).replaceHeaders(_dynamicHeaders)
Http.response({ ok: true }, 200, _resHeaders)
Http.response({ ok: true }, 200, _dynamicHeaders)
seq.push({ id: 1 }, 201, { 'Location': '/items/1', 'X-Trace': 't1' })
const _sendOpts: SendOptions = { headers: { 'Idempotency-Key': 'abc' } }
void _sendOpts

// fetchWithBudget narrows method to HttpMethod while remaining compatible with RequestInit
const _budgetCall = () => fetchWithBudget('https://example.com', { method: 'POST', timeoutMs: 5000 })
void _budgetCall

type _All = [_ReqMethod, _CtxMethod, _ResStatus, _BreakerState]
export type { _All }
