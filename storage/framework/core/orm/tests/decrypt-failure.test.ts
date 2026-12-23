/**
 * An encrypted attribute that cannot be decrypted (stacksjs/stacks#3615).
 *
 * It used to read as `null` with only a warning in the log, so a replaced app
 * key or a value changed in the database went unnoticed. The failure now
 * goes to the error reporter, and under a compliance profile the read throws
 * an `EncryptedAttributeError`. Without one the value still reads as `null`.
 * Either way, saving the model afterwards leaves the stored value as it was.
 */
import type { ErrorReport } from '@stacksjs/types'
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from 'bun:test'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { configureOrm, getDatabase } from 'bun-query-builder'
import { config, overridesReady } from '@stacksjs/config'
import { acquireDbConfigLock } from '@stacksjs/database'
import { registerErrorReporter } from '@stacksjs/error-handling'
import { EncryptedAttributeError } from '../src'
import { defineModel } from '../src/define-model'
import { _clearEncryptedKeyCache } from '../src/utils/encrypted'

// The app's config replaces whole sections once it has loaded.
await overridesReady

const KEY_A = `base64:${Buffer.from('decrypt-failure-test-key-a-32byt').toString('base64')}`
const KEY_B = `base64:${Buffer.from('decrypt-failure-test-key-b-32byt').toString('base64')}`

const Patient = defineModel({
  name: 'DecryptFailurePatient',
  table: 'decrypt_failure_patients',
  primaryKey: 'id',
  autoIncrement: true,
  attributes: {
    name: { type: 'string', fillable: true },
    ssn: { type: 'string', fillable: true, encrypted: true },
  },
} as const) as any

const settings = config.database as { encryptedAttributes?: { throwOnDecryptFailure?: boolean } }
const savedProfile = config.compliance.profile
const previousKey = process.env.APP_KEY
const reports: ErrorReport[] = []
let releaseDbConfigLock: () => void = () => {}
let detachReporter: () => void = () => {}

function useKey(key: string): void {
  process.env.APP_KEY = key
  _clearEncryptedKeyCache()
}

function stored(id: number): { name: string, ssn: string | null } {
  return getDatabase().query('SELECT name, ssn FROM decrypt_failure_patients WHERE id = ?').get(id) as { name: string, ssn: string | null }
}

/** A row written under one key and then read under another, which is what replacing `APP_KEY` does. */
async function writtenUnderAnotherKey(): Promise<{ id: number, ciphertext: string }> {
  useKey(KEY_A)
  const created = await Patient.create({ name: 'Ada', ssn: '123-45-6789' })
  const id = Number(created.id)
  useKey(KEY_B)
  return { id, ciphertext: String(stored(id).ssn) }
}

/** The reporter is loaded on demand, so a report lands a moment after the read that made it. */
function reportsDelivered(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

/** What `read` threw, or rejected with: a model read answers in place, so it can be either. */
async function failureOf(read: () => unknown): Promise<unknown> {
  try {
    await read()
  }
  catch (error) {
    return error
  }
  return undefined
}

beforeAll(async () => {
  releaseDbConfigLock = await acquireDbConfigLock()
  configureOrm({ database: ':memory:' })
  getDatabase().run('CREATE TABLE decrypt_failure_patients (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, ssn TEXT, created_at TEXT, updated_at TEXT)')
  detachReporter = registerErrorReporter({ name: 'decrypt-failure-test', report: event => void reports.push(event) })
})

afterEach(() => {
  config.compliance.profile = savedProfile
  delete settings.encryptedAttributes
  reports.length = 0
  setSystemTime()
})

afterAll(() => {
  detachReporter()
  if (previousKey === undefined)
    delete process.env.APP_KEY
  else
    process.env.APP_KEY = previousKey
  _clearEncryptedKeyCache()
  releaseDbConfigLock()
})

describe('without a compliance profile', () => {
  it('the value reads as null and the failure is reported, naming the attribute and not the value', async () => {
    config.compliance.profile = false
    setSystemTime(new Date('2027-01-01T00:00:00Z'))
    const { id, ciphertext } = await writtenUnderAnotherKey()

    const patient = await Patient.find(id)
    expect(patient.name).toBe('Ada')
    expect(patient.ssn).toBeNull()

    await reportsDelivered()
    expect(reports).toHaveLength(1)
    const error = reports[0]!.error
    expect(error).toBeInstanceOf(EncryptedAttributeError)
    expect(error).toMatchObject({ reason: 'wrong-key', model: 'DecryptFailurePatient', table: 'decrypt_failure_patients', attribute: 'ssn' })
    expect(error.message).toContain('DecryptFailurePatient.ssn')
    expect(error.message).not.toContain(ciphertext)
  })

  it('is reported once a minute for each attribute, not once for each row read', async () => {
    config.compliance.profile = false
    setSystemTime(new Date('2027-01-02T00:00:00Z'))
    const { id } = await writtenUnderAnotherKey()

    await Patient.find(id)
    await Patient.find(id)
    await Patient.all()
    await reportsDelivered()
    expect(reports).toHaveLength(1)

    setSystemTime(new Date('2027-01-02T00:01:01Z'))
    await Patient.find(id)
    await reportsDelivered()
    expect(reports).toHaveLength(2)
  })
})

describe('under a compliance profile', () => {
  for (const [day, profile] of [[3, 'soc2'], [4, 'hipaa']] as const) {
    it(`${profile}: the read throws an EncryptedAttributeError, and it is reported too`, async () => {
      config.compliance.profile = profile
      setSystemTime(new Date(`2027-01-0${day}T00:00:00Z`))
      const { id, ciphertext } = await writtenUnderAnotherKey()

      const error = await failureOf(() => Patient.find(id))
      expect(error).toBeInstanceOf(EncryptedAttributeError)
      expect(error).toMatchObject({ name: 'EncryptedAttributeError', reason: 'wrong-key', model: 'DecryptFailurePatient', attribute: 'ssn' })
      expect((error as Error).message).not.toContain(ciphertext)
      // A caller that catches it, as the generated API does to answer 500, may only log it.
      await reportsDelivered()
      expect(reports.map(report => report.error)).toEqual([error as Error])
    })
  }

  it('a query, a list and a page throw too', async () => {
    config.compliance.profile = 'hipaa'
    const { id } = await writtenUnderAnotherKey()

    expect(await failureOf(() => Patient.where('id', id).first())).toBeInstanceOf(EncryptedAttributeError)
    expect(await failureOf(() => Patient.where('id', id).get())).toBeInstanceOf(EncryptedAttributeError)
    expect(await failureOf(() => Patient.all())).toBeInstanceOf(EncryptedAttributeError)
    expect(await failureOf(() => Patient.where('id', id).paginate())).toBeInstanceOf(EncryptedAttributeError)
  })

  it('a value that decrypts reads as before', async () => {
    config.compliance.profile = 'hipaa'
    useKey(KEY_A)
    const created = await Patient.create({ name: 'Grace', ssn: '987-65-4321' })

    expect((await Patient.find(Number(created.id))).ssn).toBe('987-65-4321')
  })
})

describe('database.encryptedAttributes.throwOnDecryptFailure', () => {
  it('false keeps reading null under a profile', async () => {
    config.compliance.profile = 'hipaa'
    settings.encryptedAttributes = { throwOnDecryptFailure: false }
    const { id } = await writtenUnderAnotherKey()

    expect((await Patient.find(id)).ssn).toBeNull()
  })

  it('true throws without one', async () => {
    config.compliance.profile = false
    settings.encryptedAttributes = { throwOnDecryptFailure: true }
    const { id } = await writtenUnderAnotherKey()

    expect(await failureOf(() => Patient.find(id))).toBeInstanceOf(EncryptedAttributeError)
  })
})

describe('a save after a failed read', () => {
  it('leaves the stored ciphertext as it was, so the right key still reads it', async () => {
    config.compliance.profile = false
    const { id, ciphertext } = await writtenUnderAnotherKey()
    const patient = await Patient.find(id)
    expect(patient.ssn).toBeNull()

    patient.name = 'Ada Lovelace'
    await patient.save()
    expect(stored(id)).toEqual({ name: 'Ada Lovelace', ssn: ciphertext })

    await patient.update({ name: 'Ada King' })
    expect(stored(id)).toEqual({ name: 'Ada King', ssn: ciphertext })

    // A form that sends the record back as it was read.
    patient.fill({ name: 'Ada, Countess of Lovelace', ssn: patient.ssn })
    await patient.save()
    expect(stored(id)).toEqual({ name: 'Ada, Countess of Lovelace', ssn: ciphertext })

    useKey(KEY_A)
    expect((await Patient.find(id)).ssn).toBe('123-45-6789')
  })
})
