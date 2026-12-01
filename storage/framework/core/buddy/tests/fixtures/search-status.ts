/** `buddy search:status` through the real CLI parser, against a fake engine. */
import process from 'node:process'

const engine = await import('@stacksjs/search-engine')
const healthy = process.env.FAKE_SEARCH_HEALTHY === '1'
Bun.plugin({
  setup(build) {
    build.module('@stacksjs/search-engine', () => ({
      exports: {
        ...engine,
        searchEngineReady: async () => ({
          health: async () => healthy ? { ok: true } : { ok: false, detail: 'HTTP 503 (still loading or not ready)' },
          metrics: async () => ({ memoryBytes: 3 * 1024 * 1024, diskBytes: 1024, documents: 12, indexes: [{ name: 'streets', documents: 12 }], raw: {} }),
        }),
      },
      loader: 'object',
    }))
  },
})

const { cli } = await import('@stacksjs/cli')
const { search } = await import('../../src/commands/search')
const buddy = cli('buddy')
search(buddy)
await buddy.parse(['bun', 'buddy', ...process.argv.slice(2)])
