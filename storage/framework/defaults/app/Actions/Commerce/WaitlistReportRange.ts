import type { RequestInstance } from '@stacksjs/types'
import { parseSqlDateTime } from '@stacksjs/database/runtime'
import { isCalendarDate } from '@stacksjs/datetime'
import { response } from '@stacksjs/router'

function reportDate(value: unknown, end: boolean): Date | null {
  if (typeof value !== 'string' || !isCalendarDate(value.slice(0, 10)))
    return null
  if (value.length === 10)
    return new Date(value + (end ? 'T23:59:59.999Z' : 'T00:00:00Z'))

  return parseSqlDateTime(value)
}

export function waitlistReportRange(request: RequestInstance): { startDate: Date, endDate: Date } | Response {
  const rawEnd = request.get('endDate') ?? request.getParam('endDate')
  const rawStart = request.get('startDate') ?? request.getParam('startDate')
  const endDate = rawEnd == null || rawEnd === '' ? new Date() : reportDate(rawEnd, true)
  if (!endDate)
    return response.json({ message: 'endDate must be a valid date.' }, 422)

  const startDate = rawStart == null || rawStart === '' ? new Date(endDate.getTime() - 30 * 86400000) : reportDate(rawStart, false)
  if (!startDate)
    return response.json({ message: 'startDate must be a valid date.' }, 422)
  if (startDate > endDate)
    return response.json({ message: 'startDate must be on or before endDate.' }, 422)

  return { startDate, endDate }
}
