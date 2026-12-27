import type { HttpErrorStatus, ProblemDetailsOptions } from '../src'
import { createProblemDetailsResponse, HttpError } from '../src'

const err422 = new HttpError(422, 'Validation failed', { email: ['Required'] })
const status: HttpErrorStatus = err422.status
const details: { email: string[] } | undefined = err422.details

const customStatus: HttpErrorStatus = 418
const opts: ProblemDetailsOptions = { status: 404, title: 'Not Found' }
const res: Response = createProblemDetailsResponse(err422, undefined, opts)

void [status, details, customStatus, res]
