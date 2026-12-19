import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordStories, storyReportFailed } from '../src/stories'

test('story listing picks up changes at the same config path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stories-refresh-'))
  try {
    for (const title of ['First', 'Second']) {
      await Bun.write(join(root, 'config/stories.ts'), `export default { stories: [{
        id: 'order', title: '${title}', driver: { platform: 'browser', open() {} },
        scenes: [{ id: 'cart', title: 'Cart', run() {} }]
      }] }`)
      expect((await recordStories({ root, list: true })).inventory[0]!.title).toBe(title)
    }
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a partial report cannot pass when a selected story is absent', () => {
  expect(storyReportFailed({ results: [] }, { only: ['order'] })).toBe(true)
})
