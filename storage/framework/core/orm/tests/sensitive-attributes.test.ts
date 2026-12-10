import { afterAll, beforeAll, expect, test } from 'bun:test'
import process from 'node:process'
import { acquireDbConfigLock } from '@stacksjs/database'
import { scrubValue } from '@stacksjs/logging'
import { configureOrm, getDatabase, releaseOrm } from 'bun-query-builder'
import { defineModel, encryptRow, isEncrypted } from '../src'

const PatientNote = defineModel({
  name: 'SensitivePatientNote',
  table: 'sensitive_patient_notes',
  traits: { useTimestamps: false, useSearch: { searchable: ['title', 'medicalNote'], filterable: ['medical_note'] } },
  attributes: {
    title: { type: 'string', fillable: true },
    medicalNote: { type: 'string', fillable: true, sensitive: true },
  },
})

let unlock: () => void
beforeAll(async () => {
  process.env.APP_KEY ??= 'sensitive-field-tests-encryption-key'
  unlock = await acquireDbConfigLock()
  configureOrm({ database: ':memory:' })
  getDatabase().run('CREATE TABLE sensitive_patient_notes (id INTEGER PRIMARY KEY, title TEXT, medical_note TEXT)')
})

afterAll(() => {
  releaseOrm()
  unlock?.()
})

test('stores ciphertext and only serializes the plaintext after explicit selection', async () => {
  const note = await PatientNote.create({ title: 'Visit', medicalNote: 'private clinical detail' })
  const row = getDatabase().query('SELECT medical_note FROM sensitive_patient_notes WHERE id = ?').get(note.id) as { medical_note: string }
  expect(isEncrypted(row.medical_note)).toBe(true)
  expect(note.toJSON()).not.toHaveProperty('medical_note')
  expect(note.makeVisible('medicalNote').toJSON()).toHaveProperty('medical_note', 'private clinical detail')
})

test('redacts sensitive attribute names and refuses to index them even when declared', async () => {
  const note = await PatientNote.create({ title: 'Public title', medicalNote: 'private clinical detail' })
  expect(scrubValue({ entry: { 'MEDICAL-NOTE': 'private clinical detail', status: 'new' } }))
    .toEqual({ entry: { 'MEDICAL-NOTE': '[REDACTED]', status: 'new' } })
  expect(note.toSearchableObject()).toEqual({ id: String(note.id), title: 'Public title' })
})

test('query-builder encryption refuses non-text sensitive values', async () => {
  await expect(encryptRow('sensitive_patient_notes', { medical_note: 42 })).rejects.toThrow('requires a string')
})

test('keeps sensitive fields encrypted across instance, bulk, and forced writes', async () => {
  const note = await PatientNote.create({ title: 'Visit', medicalNote: 'initial' })
  const stored = () => getDatabase().query('SELECT medical_note FROM sensitive_patient_notes WHERE id = ?').get(note.id) as { medical_note: string }

  await note.update({ medicalNote: 'instance update' })
  expect(stored().medical_note).toStartWith('enc:')
  expect(note.makeVisible('medicalNote').toJSON()).toHaveProperty('medical_note', 'instance update')

  await PatientNote.where('id', note.id).update({ medical_note: 'bulk update' })
  expect(stored().medical_note).toStartWith('enc:')
  expect((await PatientNote.find(note.id))?.makeVisible('medicalNote').toJSON()).toHaveProperty('medical_note', 'bulk update')

  await PatientNote.forceUpdate(note.id, { medicalNote: 'forced update' })
  expect(stored().medical_note).toStartWith('enc:')
  expect((await PatientNote.find(note.id))?.makeVisible('medicalNote').toJSON()).toHaveProperty('medical_note', 'forced update')

  const forced = await PatientNote.forceCreate({ title: 'Forced visit', medicalNote: 'forced creation' })
  expect(getDatabase().query('SELECT medical_note FROM sensitive_patient_notes WHERE id = ?').get(forced.id))
    .toHaveProperty('medical_note', expect.stringContaining('enc:'))
})

test('leaves the ciphertext alone when only an unrelated field changes', async () => {
  const created = await PatientNote.create({ title: 'Visit', medicalNote: 'unchanged sensitive note' })
  const stored = () => getDatabase().query('SELECT medical_note FROM sensitive_patient_notes WHERE id = ?').get(created.id) as { medical_note: string }
  const before = stored()
  const note = (await PatientNote.find(created.id))!
  expect(note.isDirty('medical_note')).toBe(false)
  await note.update({ title: 'Updated title' })
  expect(stored()).toEqual(before)
})
