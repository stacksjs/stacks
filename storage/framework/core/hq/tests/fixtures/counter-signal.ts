/**
 * A process holding a counter with exit hooks, for `counter.test.ts`: records
 * a unit, says READY, and waits. SIGTERM must flush the unit and still end it.
 */
import { createCounter } from '../../src/counter'

const counter = createCounter({
  flushMs: 60_000,
  store: {
    async add(delta) {
      console.log(`FLUSHED ${delta.owner}/${delta.meter}=${delta.delta}`)
      return delta.delta
    },
    async read() {
      return 0
    },
  },
})
counter.record(7, 'requests', 3)
if (process.env.EXTRA_LISTENER)
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 50))
console.log('READY')
setInterval(() => {}, 1000)
