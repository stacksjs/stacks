import type {
  DatabaseConstraintError,
  ErrorHandlerOptions,
  ErrorPageConfig,
  ErrorPageEditor,
  ErrorPageTheme,
  ErrorTagValue,
  FalsyResult,
  HttpErrorFormat,
  HttpErrorHandlerOptions,
  HttpErrorStatus,
  PreparedExceptionReport,
  ProblemDetails,
  ProblemDetailsOptions,
} from '../src'
import {
  createHttpErrorHandler,
  createProblemDetailsResponse,
  errorContext,
  Exceptions,
  handleError,
  HttpError,
  isForeignKeyViolation,
  isNotNullViolation,
  isUniqueViolation,
  parseStackTrace,
  renderHttpError,
  throwIf,
} from '../src'
import { resolveErrorStatus } from '../src/http-error'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const err422 = new HttpError(422, 'Validation failed', { email: ['Required'] })
const status: HttpErrorStatus = err422.status
const details: { email: string[] } | undefined = err422.details

const customStatus: HttpErrorStatus = 418
const opts: ProblemDetailsOptions = { status: 404, title: 'Not Found', extensions: { traceId: 'abc' } as const }
const res: Response = createProblemDetailsResponse(err422, undefined, opts)
const resolved = resolveErrorStatus(err422, 422)
type _ResolvedStatus = Expect<Equal<typeof resolved, HttpErrorStatus>>
type _ProblemStatus = Expect<Equal<ProblemDetails['status'], HttpErrorStatus>>

const pageCfg: ErrorPageConfig = {
  theme: 'dark' satisfies ErrorPageTheme,
  editor: 'cursor' satisfies ErrorPageEditor,
  basePaths: ['/app'] as const,
}
const handlerOpts: HttpErrorHandlerOptions = { isDevelopment: true, config: pageCfg }
const handler = createHttpErrorHandler(handlerOpts)
const _handled: Promise<Response> = handler.handle(err422, 422)
const _rendered: Promise<Response> = renderHttpError(err422, undefined, { status: 503 })
const _fmt: HttpErrorFormat = 'problem'

// Discriminated PreparedExceptionReport
declare const prepared: PreparedExceptionReport

if (!prepared.shouldReport) {
  type _SkippedHalted = Expect<Equal<typeof prepared.halted, false>>
  const _neverHalted: false = prepared.halted
  void _neverHalted
}
else {
  const _ctx: Record<string, unknown> = prepared.context
  void _ctx
}

// Type-guard narrowing for constraint violations
declare const unknownErr: unknown

if (isUniqueViolation(unknownErr)) {
  const _dbErr: DatabaseConstraintError = unknownErr
  const _code: string | undefined = unknownErr.code
  void [_dbErr, _code]
}

if (isNotNullViolation(unknownErr)) {
  const _errno: number | string | undefined = unknownErr.errno
  void _errno
}

if (isForeignKeyViolation(unknownErr)) {
  const _msg: string | undefined = unknownErr.message
  void _msg
}

// throwIf narrows return value to FalsyResult<T>
declare const maybeFlag: boolean
const falsyFlag = throwIf(maybeFlag, 'boom')
type _FalsyFlag = Expect<Equal<typeof falsyFlag, false>>

declare const maybeObj: { id: number } | null
const falsyObj = throwIf(maybeObj, 'boom')
type _FalsyObj = Expect<Equal<typeof falsyObj, null>>
type _FalsyStr = Expect<Equal<FalsyResult<string>, ''>>

// Context & handler options
const tagVal: ErrorTagValue = 42
errorContext.run(() => 'ok', { tags: { tenant: tagVal } as const })
const _errOpts: ErrorHandlerOptions = { silent: true, skipCapture: true }
const _handledErr: Error = handleError('failed', new Error('root'))
const _frames = parseStackTrace(err422.stack, ['/app'] as const)
const _mapped = Exceptions.map(HttpError, e => new Error(e.message))

void [status, details, customStatus, res, _handled, _rendered, _fmt, _errOpts, _handledErr, _frames, _mapped, falsyFlag, falsyObj]

type _All = [_ResolvedStatus, _ProblemStatus, _FalsyFlag, _FalsyObj, _FalsyStr]
export type { _All }
