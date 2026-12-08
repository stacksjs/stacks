import { Action } from '@stacksjs/actions/runtime'
import { log } from '@stacksjs/logging'
import { response } from '@stacksjs/router'

/**
 * POST /api/buddy/jobs/:id/cancel
 *
 * Mark an in-flight job as cancelled.
 */
export default new Action({
  name: 'Buddy Job Cancel',
  description: 'Signal a running job to stop on its next checkpoint.',

  async handle(request) {
    const id = String(request.getParam?.('id') ?? request.get('id', '') ?? '').trim()
    if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
      return response.json({ error: 'Invalid job id' }, 400)

    try {
      const { cancelJob } = await import('@stacksjs/queue')
      await cancelJob(id)
      return response.json({ ok: true, id })
    }
    catch (err) {
      log.error('[Buddy] JobCancelAction failed:', err)
      return response.json({ error: 'Unable to cancel job' }, 500)
    }
  },
})
