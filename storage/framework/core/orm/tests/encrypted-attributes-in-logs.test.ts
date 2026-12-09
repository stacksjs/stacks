/**
 * A model's encrypted attributes stay out of the logs (stacksjs/stacks#3612).
 *
 * An attribute declared `encrypted: true` is one the app has said must not be
 * read in plaintext, and a log line is plaintext. `defineModel()` registers
 * each one with the logger, which then redacts it wherever a log line, a
 * transport record or an error report carries it: in a model handed to the
 * logger, or in a plain object that only names it. Hidden attributes are not
 * registered: a model handed to the logger is logged as its `toJSON()`, which
 * leaves them out, and their names (`file`, `trace`, `subject` among the
 * built-in models) are not secret anywhere else.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const file = join(mkdtempSync(join(tmpdir(), 'stacks-encrypted-logs-')), 'test.sqlite')
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = file
process.env.APP_KEY ??= 'base64:dGVzdC1rZXktZm9yLWVuY3J5cHRlZC1yb3dzLXRlc3RzLTEyMzQ='
const { db, acquireDbConfigLock, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { defineModel } = await import('../src/define-model')
const { configureOrm } = await import('bun-query-builder')
const { clearScrubFields, isSensitiveKey, scrubValue } = await import('@stacksjs/logging')

/** Every value below that must not be logged carries this, so a leak names itself. */
const MARK = 's3cr3t'

let unlock: () => void
// eslint-disable-next-line ts/no-explicit-any -- a table defined for this file only
let Chart: any

beforeAll(async () => {
  unlock = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({ database: { default: 'sqlite', connections: { sqlite: { database: file }, mysql: {}, postgres: {} } } })
  configureOrm({ database: file })
  await db.unsafe('CREATE TABLE encrypted_log_charts (id INTEGER PRIMARY KEY AUTOINCREMENT, patient_name TEXT, diagnosis TEXT, intake_code TEXT, created_at TEXT, updated_at TEXT)').execute()
  Chart = defineModel({
    name: 'EncryptedLogChart',
    table: 'encrypted_log_charts',
    attributes: {
      patientName: { fillable: true },
      diagnosis: { fillable: true, encrypted: true },
      intakeCode: { fillable: true, hidden: true },
    },
  } as never)
})

afterAll(() => {
  clearScrubFields()
  unlock?.()
})

describe('an attribute declared encrypted', () => {
  it('is a key the logger redacts, by its whole name in any spelling', () => {
    for (const key of ['diagnosis', 'Diagnosis', 'DIAGNOSIS'])
      expect(isSensitiveKey(key), key).toBe(true)
    for (const key of ['diagnosis_code', 'diagnoses', 'patientName', 'patient_name'])
      expect(isSensitiveKey(key), key).toBe(false)
  })

  it('is redacted in a model handed to the logger, which leaves the hidden one out', async () => {
    const chart = await Chart.create({ patientName: 'Ada', diagnosis: `diagnosis-${MARK}`, intakeCode: `intake-${MARK}` })
    // What the logger is handed: the decrypted value, and no hidden attribute.
    expect(JSON.stringify(chart)).toContain(`diagnosis-${MARK}`)
    expect(JSON.stringify(chart)).not.toContain(`intake-${MARK}`)

    const logged = JSON.stringify(scrubValue({ chart }))
    expect(logged).toContain('"diagnosis":"[REDACTED]"')
    expect(logged).toContain('Ada')
    expect(logged).not.toContain(MARK)
  })

  it('is redacted in a plain object that only names it', () => {
    expect(scrubValue({ visit: { Diagnosis: `flu-${MARK}`, ward: 'B' } })).toEqual({ visit: { Diagnosis: '[REDACTED]', ward: 'B' } })
  })
})

describe('a hidden attribute', () => {
  it('is not a key the logger redacts elsewhere', () => {
    expect(isSensitiveKey('intakeCode')).toBe(false)
  })
})
