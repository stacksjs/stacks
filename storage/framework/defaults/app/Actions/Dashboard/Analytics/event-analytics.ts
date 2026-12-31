import type { AnalyticsRange } from './request-analytics'
import { analyticsTime } from './analytics-record'
import { analyticsDateKey } from './request-analytics'

export interface AnalyticsEventRow {
  id: string
  name: string
  category: string
  path: string
  value: number
  currency: string
  createdAt: string
}

const RANGE_DAYS: Record<AnalyticsRange, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
}

function normalizeCurrency(value: string): string {
  return value.trim().toUpperCase() || 'USD'
}

function titleCase(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, letter => letter.toUpperCase())
}

function percentage(value: number, total: number): number {
  return total > 0 ? Math.round((value / total) * 1000) / 10 : 0
}

export function buildEventAnalytics(
  allEvents: AnalyticsEventRow[],
  range: AnalyticsRange,
  now = new Date(),
) {
  const start = new Date(now.getTime() - RANGE_DAYS[range] * 24 * 60 * 60 * 1000)
  const events = allEvents
    .filter(event => analyticsTime(event.createdAt) >= start.getTime() && analyticsTime(event.createdAt) <= now.getTime())
    .map(event => ({
      ...event,
      category: event.category || 'custom',
      currency: normalizeCurrency(event.currency),
    }))
    .sort((left, right) => analyticsTime(right.createdAt) - analyticsTime(left.createdAt))

  const eventMap = new Map<string, { name: string, category: string, currency: string, count: number, value: number, lastSeen: string }>()

  for (const event of events) {
    const key = `${event.name}:${event.category}:${event.currency}`
    const total = eventMap.get(key) || {
      name: event.name,
      category: event.category,
      currency: event.currency,
      count: 0,
      value: 0,
      lastSeen: event.createdAt,
    }
    total.count++
    total.value += event.value
    if (analyticsTime(event.createdAt) > analyticsTime(total.lastSeen))
      total.lastSeen = event.createdAt
    eventMap.set(key, total)
  }

  const categoryMap = new Map<string, number>()
  for (const event of events)
    categoryMap.set(event.category, (categoryMap.get(event.category) || 0) + 1)

  const valueMap = new Map<string, { currency: string, value: number, events: number }>()

  for (const event of events) {
    if (event.value <= 0)
      continue

    const total = valueMap.get(event.currency) || { currency: event.currency, value: 0, events: 0 }
    total.value += event.value
    total.events++
    valueMap.set(event.currency, total)
  }

  const timelineMap = new Map<string, number>()

  for (const event of events) {
    const key = analyticsDateKey(analyticsTime(event.createdAt), range)
    timelineMap.set(key, (timelineMap.get(key) || 0) + 1)
  }

  return {
    source: 'analytics-events' as const,
    range,
    dateRange: {
      start: start.toISOString(),
      end: now.toISOString(),
    },
    overview: {
      occurrences: events.length,
      eventNames: new Set(events.map(event => event.name)).size,
      categories: categoryMap.size,
      valuedEvents: events.filter(event => event.value > 0).length,
    },
    events: [...eventMap.values()]
      .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
      .slice(0, 100),
    categories: [...categoryMap.entries()]
      .map(([name, count]) => ({
        name,
        label: titleCase(name),
        count,
        percentage: percentage(count, events.length),
      }))
      .sort((left, right) => right.count - left.count),
    valueByCurrency: [...valueMap.values()].sort((left, right) => right.value - left.value),
    timeline: [...timelineMap.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([date, count]) => ({ date, count })),
    recent: events.slice(0, 20),
  }
}
