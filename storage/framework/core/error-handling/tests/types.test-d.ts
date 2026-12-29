import type { HttpErrorStatus, ProblemDetailsOptions } from '../src'
import { createHttpErrorHandler, createProblemDetailsResponse, HttpError, renderHttpError } from '../src'
import { resolveErrorStatus } from '../src/http-error'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const err422 = new HttpError(422, 'Validation failed', { email: ['Required'] })
const status: HttpErrorStatus = err422.status
const details: { email: string[] } | undefined = err422.details

const customStatus: HttpErrorStatus = 418
const opts: ProblemDetailsOptions = { status: 404, title: 'Not Found' }
const res: Response = createProblemDetailsResponse(err422, undefined, opts)
const resolved = resolveErrorStatus(err422, 422)
type _ResolvedStatus = Expect<Equal<typeof resolved, HttpErrorStatus>>

const handler = createHttpErrorHandler()
const _handled: Promise<Response> = handler.handle(err422, 422)
const _rendered: Promise<Response> = renderHttpError(err422, undefined, { status: 503 })

void [status, details, customStatus, res, _handled, _rendered]

type _All = [_ResolvedStatus]
export type { _All }
