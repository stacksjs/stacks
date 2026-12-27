import type {
  CircuitBreakerLike,
  HttpCircuitBreakerOptions,
  HttpCircuitBreakerState,
  HttpContentType,
  HttpMethod,
  HttpRequest,
  HttpResponse,
  HttpStatusCode,
  MutableRequestContext,
  ResponseSequence,
} from '../src/index'
import { Http } from '../src/index'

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

type _All = [_ReqMethod, _CtxMethod, _ResStatus, _BreakerState]
export type { _All }
