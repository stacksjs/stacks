import { scrubSecretsFromObject, scrubSecretsFromString } from './secret-scanner'

/**
 * RFC 9457 (`application/problem+json`) Structured API Error Builder.
 *
 * Guarantees consistent, machine-readable error contracts for external API
 * integrators while scrubbing accidental secrets and attaching correlation IDs.
 */

export interface ProblemDetails {
  type: string
  title: string
  status: number
  detail: string
  code: string
  instance?: string
  requestId?: string
  errors?: Record<string, unknown>
}

export function buildProblemDetails(input: {
  status: number
  code: string
  title: string
  detail: string
  typeBaseUrl?: string
  instance?: string
  requestId?: string
  errors?: Record<string, unknown>
}): ProblemDetails {

  const safeCode = input.code.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_') || 'internal_error'
  const base = (input.typeBaseUrl ?? 'https://stacksjs.org/problems').replace(/\/+$/, '')
  const rawStatus = Number.isFinite(input.status) ? Math.floor(input.status) : 500
  const status = Math.max(400, Math.min(599, rawStatus))

  const problem: ProblemDetails = {
    type: `${base}/${safeCode}`,
    title: scrubSecretsFromString(input.title.trim().slice(0, 140)),
    status,
    detail: scrubSecretsFromString(input.detail.trim().slice(0, 400)),
    code: safeCode,
  }

  if (input.instance)
    problem.instance = scrubSecretsFromString(input.instance.replace(/\?.*$/s, '').slice(0, 200))

  if (input.requestId) {
    // eslint-disable-next-line no-control-regex
    const cleanId = input.requestId.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 64)
    if (cleanId)
      problem.requestId = cleanId
  }

  if (input.errors)
    problem.errors = scrubSecretsFromObject(input.errors)

  return problem
}

export function problemJsonResponse(
  input: Parameters<typeof buildProblemDetails>[0],
  extraHeaders: Record<string, string> = {},
): Response {
  const problem = buildProblemDetails(input)
  return new Response(JSON.stringify(problem), {
    status: problem.status,
    headers: {
      'Content-Type': 'application/problem+json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      ...(problem.requestId ? { 'X-Request-Id': problem.requestId } : {}),
      ...extraHeaders,
    },
  })
}
