/**
 * Standard 4xx/5xx HTTP error status codes with an open number branch so
 * custom status codes still type-check while standard error codes autocomplete.
 */
// eslint-disable-next-line ts/no-empty-object-type
export type HttpErrorStatus =
  | 400
  | 401
  | 402
  | 403
  | 404
  | 405
  | 408
  | 409
  | 410
  | 413
  | 415
  | 422
  | 423
  | 425
  | 426
  | 428
  | 429
  | 431
  | 451
  | 500
  | 501
  | 502
  | 503
  | 504
  | 507
  | 508
  | 511
  | (number & {})

export class HttpError<TDetails = unknown> extends Error {
  /**
   * Optional structured payload that will be serialized into the JSON
   * error response (`{ error: message, details: ... }`). Used by validation
   * to attach the per-field error map so clients can render inline messages
   * instead of having to parse `JSON.stringify(errors)` out of `.message`.
   */
  public details?: TDetails

  constructor(public status: HttpErrorStatus, message: string, details?: TDetails) {
    super(message)
    // Name maps to the standard HTTP reason phrase so clients see
    // `{ "error": "Unauthorized" }` for 401, `"Forbidden"` for 403, etc.
    // Used to be the literal string "Server Error!" for every status,
    // which made every 4xx look like a 5xx in dashboards and logs.
    this.name = httpStatusName(status)
    if (details !== undefined) this.details = details
  }
}

/** HTTP error pages need a 4xx or 5xx status and a response body. */
export function resolveErrorStatus(error: Error, status?: HttpErrorStatus): HttpErrorStatus {
  let candidate: unknown = status

  if (candidate === undefined) {
    if ('status' in error && typeof error.status === 'number')
      candidate = error.status
    else if ('statusCode' in error)
      candidate = error.statusCode
  }

  return typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate <= 599
    ? candidate as HttpErrorStatus
    : 500
}

function httpStatusName(status: number): string {
  switch (status) {
    case 400: return 'Bad Request'
    case 401: return 'Unauthorized'
    case 402: return 'Payment Required'
    case 403: return 'Forbidden'
    case 404: return 'Not Found'
    case 405: return 'Method Not Allowed'
    case 408: return 'Request Timeout'
    case 409: return 'Conflict'
    case 410: return 'Gone'
    case 413: return 'Payload Too Large'
    case 415: return 'Unsupported Media Type'
    case 422: return 'Unprocessable Entity'
    case 423: return 'Locked'
    case 425: return 'Too Early'
    case 426: return 'Upgrade Required'
    case 428: return 'Precondition Required'
    case 429: return 'Too Many Requests'
    case 431: return 'Request Header Fields Too Large'
    case 451: return 'Unavailable For Legal Reasons'
    case 500: return 'Internal Server Error'
    case 501: return 'Not Implemented'
    case 502: return 'Bad Gateway'
    case 503: return 'Service Unavailable'
    case 504: return 'Gateway Timeout'
    case 507: return 'Insufficient Storage'
    case 508: return 'Loop Detected'
    case 511: return 'Network Authentication Required'
    default: return status >= 400 && status < 500 ? 'Client Error' : 'Server Error'
  }
}
