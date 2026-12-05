import { publishDueContent } from '@stacksjs/cms'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'

function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = String(e?.message ?? err ?? '').toLowerCase()
  return e?.code === '42P01'
    || e?.code === 'ER_NO_SUCH_TABLE'
    || msg.includes('no such table')
    || msg.includes("doesn't exist")
    || /relation "[^"]*" does not exist/i.test(msg)
}

/**
 * Flip due `scheduled` CMS pages and posts to `published`.
 *
 * `status: 'scheduled'` + `scheduled_at` is a promise the editor made; this
 * job is what keeps it. Every minute, cheap when nothing is due. Calls
 * `publishDueContent()` so both scheduled pages and scheduled posts go live
 * on time.
 */
export default new Job({
  name: 'PublishScheduledPages',
  description: 'Publish CMS pages and posts whose scheduled time has arrived',
  queue: 'default',
  tries: 2,
  backoff: [30],

  async handle(payload?: { now?: Date }) {
    try {
      const result = await publishDueContent(payload?.now)
      if (result.total > 0) {
        log.info(
          `[cms] published ${result.pages} scheduled page${result.pages === 1 ? '' : 's'} and ${result.posts} scheduled post${result.posts === 1 ? '' : 's'}`,
        )
      }
      return result
    }
    catch (err) {
      if (isMissingTableError(err)) {
        log.debug('[cms] PublishScheduledPages skipped: CMS tables not migrated yet')
        return { pages: 0, posts: 0, total: 0, skipped: true }
      }
      throw err
    }
  },
})
