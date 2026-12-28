import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runScheduler } from '../../src/run'
import { Schedule } from '../../src/schedule'

const previous = process.cwd()
const directory = await mkdtemp(join(tmpdir(), 'stacks-disabled-rate-'))
try {
  await mkdir(join(directory, 'app/Jobs'), { recursive: true })
  await writeFile(join(directory, 'app/Scheduler.ts'), `
    import { schedule } from ${JSON.stringify(join(import.meta.dir, '../../src/schedule.ts'))}
    export default () => { schedule.job('Explicit').cron('0 0 2 2 *') }
  `)
  await writeFile(join(directory, 'app/Jobs/Disabled.ts'), 'export default { enabled: false, rate: "0 0 1 1 *", handle() {} }')
  await writeFile(join(directory, 'app/Jobs/Enabled.ts'), 'export default { enabled: true, rate: "0 0 1 1 *", handle() {} }')
  // A label of its own does not replace the file name, which is what is found on disk.
  await writeFile(join(directory, 'app/Jobs/SendDigest.ts'), 'export default { name: "Daily digest", rate: "0 0 1 1 *", handle() {} }')
  await writeFile(join(directory, 'app/Jobs/Explicit.ts'), 'export default { rate: "0 0 1 1 *", handle() {} }')
  // Neither one that cannot be imported nor one without a job stops the rest.
  // A missing file, not a package: Bun would look that up on npm, out here.
  await writeFile(join(directory, 'app/Jobs/Broken.ts'), 'import "./not-there"\nexport default { rate: "0 0 1 1 *" }')
  await writeFile(join(directory, 'app/Jobs/helpers.ts'), 'export const helper = 1')
  process.chdir(directory)
  await runScheduler()
  assert.equal(Schedule.isScheduled('Disabled'), false)
  assert.equal(Schedule.isScheduled('Enabled'), true)
  const scheduled = Schedule.listJobs().filter(job => ['0 0 1 1 *', '0 0 2 2 *'].includes(job.pattern ?? ''))
  assert.deepEqual(scheduled.map(job => [job.name, job.pattern]).sort(), [
    ['Enabled', '0 0 1 1 *'],
    ['Explicit', '0 0 2 2 *'],
    ['SendDigest', '0 0 1 1 *'],
  ])
  console.log('disabled rate OK')
}
finally {
  await Schedule.gracefulShutdown()
  process.chdir(previous)
  await rm(directory, { recursive: true, force: true })
}
