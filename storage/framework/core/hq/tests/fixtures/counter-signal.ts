/**
 * A process holding a counter with exit hooks, for `counter.test.ts`: records
 * a unit, says READY, and waits. SIGTERM must flush the unit and still end it.
 */
import { createCounter } from '../../src/counter'

const store = {
  async add(delta: { owner: string, meter: string, delta: number }) {
    console.log(`FLUSHED ${delta.owner}/${delta.meter}=${delta.delta}`)
    return delta.delta
  },
  async read() {
    return 0
  },
}
createCounter({ flushMs: 60_000, store }).record(7, 'requests', 3)
// A second counter in the same process must not make the first wait for it.
if (process.env.TWO_COUNTERS)
  createCounter({ flushMs: 60_000, store }).record(8, 'sessions', 2)
if (process.env.EXTRA_LISTENER)
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 50))
console.log('READY')
setInterval(() => {}, 1000)
