/** `buddy search:status` and `search:import` through the real CLI parser, against a fake engine. */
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
          importDocuments: async (_index: string, source: ReadableStream<Uint8Array>, options: { batchSize?: number }) => {
            const text = await new Response(source).text()
            const lines = text.split('\n').filter(Boolean)
            const bad = lines.filter(line => !line.startsWith('{'))
            console.log(JSON.stringify({ call: 'importDocuments', batchSize: options.batchSize }))
            return { imported: lines.length - bad.length, failed: bad.length, failureSample: bad.map((_, i) => ({ line: i + 1, error: 'invalid JSON' })) }
          },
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
