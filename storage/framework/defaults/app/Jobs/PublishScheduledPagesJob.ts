import { cmsSubsystem, publishDueContent } from '@stacksjs/cms'
import { awaitConfig } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { jobDate } from './Support'

/**
 * Flip due `scheduled` CMS pages and posts to `published`.
 *
 * `status: 'scheduled'` + `scheduled_at` is a promise the editor made; this
 * job is what keeps it. Cheap when nothing is due.
 *
 * Leaves alone a table that is not migrated, or whose part of the CMS is off:
 * with `posts: false` the `posts` table is the app's own. The framework
 * schedules it every minute while the CMS is enabled.
 */
export default new Job({
  name: 'PublishScheduledPages',
  description: 'Publish CMS pages and posts whose scheduled time has arrived',
  queue: 'default',
  tries: 2,
  backoff: [30],

  async handle(payload?: { now?: Date | string }) {
    await awaitConfig()
    const result = await publishDueContent(jobDate(payload?.now), { pages: cmsSubsystem('pages'), posts: cmsSubsystem('posts') })
    if (result.skipped)
      log.debug('[cms] PublishScheduledPages skipped: the CMS is off or its tables are not migrated yet')

    if (result.total > 0) {
      log.info(
        `[cms] published ${result.pages} scheduled page${result.pages === 1 ? '' : 's'} and ${result.posts} scheduled post${result.posts === 1 ? '' : 's'}`,
      )
    }

    return result
  },
})
