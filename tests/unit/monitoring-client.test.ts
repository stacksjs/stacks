import { expect, spyOn, test } from 'bun:test'
import { fetchErrorGroupPage, useErrors } from '../../storage/framework/defaults/functions/monitoring/errors'

test('an unavailable provider reports the reason instead of a successful empty search', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    data: { groups: [], total: 0, page: 1, types: [] },
    unavailable: 'No connection',
  }))
  try {
    await expect(fetchErrorGroupPage(new URLSearchParams())).rejects.toThrow('No connection')
  }
  finally {
    fetch.mockRestore()
  }
})

test('a slow earlier refresh cannot overwrite newer statistics or timeline data', async () => {
  const { fetchErrorStats, fetchErrorTimeline, errorStats, errorTimeline } = useErrors()
  const saved = { stats: errorStats.value, timeline: errorTimeline.value }
  const stats = Promise.withResolvers<Response>()
  const timeline = Promise.withResolvers<Response>()
  const fetch = spyOn(globalThis, 'fetch')
    .mockReturnValueOnce(stats.promise)
    .mockReturnValueOnce(timeline.promise)
    .mockResolvedValueOnce(Response.json({ data: { total: 9 } }))
    .mockResolvedValueOnce(Response.json({ data: [{ hour: '04:00', count: 9 }] }))
  try {
    const earlier = Promise.all([fetchErrorStats(), fetchErrorTimeline()])
    await Promise.all([fetchErrorStats(), fetchErrorTimeline()])
    stats.resolve(Response.json({ data: { total: 3 } }))
    timeline.resolve(Response.json({ data: [{ hour: '04:00', count: 3 }] }))
    await earlier
    expect(errorStats.value?.total).toBe(9)
    expect(errorTimeline.value[0]?.count).toBe(9)
  }
  finally {
    fetch.mockRestore()
    errorStats.value = saved.stats
    errorTimeline.value = saved.timeline
  }
})

test('a successful HTTP status alone does not confirm a group mutation', async () => {
  const { resolveErrorGroup, ignoreErrorGroup, unresolveErrorGroup, deleteErrorGroup } = useErrors()
  const fetch = spyOn(globalThis, 'fetch')
  try {
    for (const write of [resolveErrorGroup, ignoreErrorGroup, unresolveErrorGroup, deleteErrorGroup]) {
      fetch.mockResolvedValueOnce(Response.json({ data: { success: false } }))
      expect(await write('Timeout', 'Failed')).toBeFalse()
      fetch.mockResolvedValueOnce(Response.json({ data: { success: true } }))
      expect(await write('Timeout', 'Failed')).toBeTrue()
    }
  }
  finally {
    fetch.mockRestore()
  }
})
