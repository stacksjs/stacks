import { expect, test } from 'bun:test'
import { ratedAppJobs } from '../src/app-jobs'

/**
 * `buddy new` ships this repository's app/Jobs, and `buddy deploy` runs a
 * scheduler of about 170 MB for an app with a `rate` in there. A starter job
 * that declares one would add that process to every new app.
 */
test('no job a new app starts with has a rate', async () => {
  expect(await ratedAppJobs()).toEqual([])
})
