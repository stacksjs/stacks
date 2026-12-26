import assert from 'node:assert/strict'
import process from 'node:process'

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
await db.unsafe('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT, payload TEXT, attempts INTEGER, reserved_at BIGINT, available_at BIGINT, created_at TEXT)').execute()

const { log } = await import('@stacksjs/logging')
const warnings: string[] = []
;(log as any).warn = (message: string) => { warnings.push(String(message)) }

const { Bus, Job } = await import('../../src/index')
const { failJobChain } = await import('../../src/chain')
const inline = (globalThis as any)[Symbol.for('stacks.queue.inlineJobs')] ??= new Map<string, unknown>()
const step = (name: string) => new Job({ name, handle: () => {} })

// The worker of these is another process: this one never hears that they ended.
const caught: string[] = []
const dispatch = () => Bus.chain([step('One'), step('Two')]).catch((error) => { caught.push(error.message) }).dispatch()
const first = await dispatch()
let last = first
for (let i = 0; i < 1000; i++) last = await dispatch()
assert.equal(inline.size, 2000, 'the steps of the oldest chain went with it')
assert.equal(inline.has(`chain:${first.chainId}:0`), false)
assert.equal(warnings.filter(message => message.includes('.catchJob(')).length, 1, 'said once, not per chain')

// A worker in this same process still reaches the handler, once.
const state = { chainId: last.chainId, stepIndex: 0, totalSteps: 2, remaining: [] } as never
await failJobChain(state, new Error('step failed'))
await failJobChain(state, new Error('again'))
assert.deepEqual(caught, ['step failed'])
assert.equal(inline.size, 1998)

console.log('chain local handlers OK')
process.exit(0)
