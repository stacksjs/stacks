import { test } from 'bun:test'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing'

test('the rate runner schedules each enabled job once, under its file name, and no disabled one', async () => {
  assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/disabled-rate.ts`, { envFile: false, preload: [] }), 'disabled rate OK')
})
