import { expect, test } from 'bun:test'
import { applyModelFilters } from './model-filters'
import { duplicateFieldErrors, modelCreateFields, modelSchemaColumns, parseRowKey, prepareModelFields } from './model-write'
import { serializeRowsToNdjson } from './ModelExportAction'
import ModelSaveAction from './ModelSaveAction'

async function invalidSave(input: Record<string, unknown>): Promise<void> {
  // An invalid slug keeps even a regression away from model resolution.
  const result = await ModelSaveAction.handle({ all: () => input, getParam: () => '' } as never)
  expect(result).toBeInstanceOf(Response)
  expect((result as Response).status).toBe(422)
}

test('a combined save refuses malformed changes before processing any valid edits', async () => {
  for (const operation of ['create', 'update', 'destroy']) {
    await invalidSave({ fields: { title: 'April' }, related: [{ slug: 'line', [operation]: {} }] })
  }
  await invalidSave({ fields: ['April'], related: [{ slug: 'line', destroy: [1] }] })
})

test('only exact row identifiers can target an edit or delete', async () => {
  await invalidSave({ related: [{ slug: 'line', destroy: [Number.MAX_SAFE_INTEGER + 1] }] })
  expect(parseRowKey({}, ' 7 ')).toBeNull()
  expect(parseRowKey({}, [7])).toBeNull()
  expect(parseRowKey({ autoIncrement: false }, ['blue'])).toBeNull()
  expect(parseRowKey({ autoIncrement: false }, '007')).toBe('007')
})

test('a malformed picker value never links a different record', () => {
  const model = { belongsTo: ['Shelf'] }
  for (const shelfId of [true, [7], '1e2', '0x10', '0007']) {
    expect(prepareModelFields(model, { shelfId }).errors.shelfId).toBeDefined()
  }
  const keyed = new Set(['shelfId'])
  expect(prepareModelFields(model, { shelfId: ['red'] }, true, keyed).errors.shelfId).toBeDefined()
  expect(prepareModelFields(model, { shelfId: '0007' }, true, keyed).data).toEqual({ shelfId: '0007' })
})

test('numeric fields reject values that would silently turn into another amount', () => {
  const model = { attributes: { total: { type: 'number', fillable: true } } }
  for (const total of [false, [], [5], ' ', '2lbs', 'Infinity', '0xff', '9007199254740993']) {
    expect(prepareModelFields(model, { total }).errors.total).toBeDefined()
  }
  expect(prepareModelFields(model, { total: '-1.25e2' }).data.total).toBe(-125)
})

test('a snake case foreign key yields one required picker accepting both spellings', () => {
  const model = { belongsTo: ['Shelf'], attributes: { shelf_id: { fillable: true, required: true } } }
  expect(modelCreateFields(model)).toMatchObject([{ name: 'shelfId', required: true, type: 'relation' }])
  expect(prepareModelFields(model, { shelfId: 7 })).toEqual({ errors: {}, data: { shelfId: 7 } })
  expect(prepareModelFields(model, { shelf_id: 7 })).toEqual({ errors: {}, data: { shelfId: 7 } })
  expect(prepareModelFields(model, {}).errors.shelfId).toBeDefined()
})

test('an empty table lists its declared link column instead of a guessed one', () => {
  const model = { belongsTo: [{ model: 'Shelf', foreignKey: 'homeSlot' }], traits: { useTimestamps: false } }
  expect(modelSchemaColumns(model)).toEqual(['id', 'home_slot'])
})

test('a form refuses calendar rollovers before normalizing moments to UTC', () => {
  const model = { attributes: { due: { fillable: true, type: 'date' }, launch: { fillable: true, type: 'datetime' } } }
  const invalid = prepareModelFields(model, { due: '2025-02-29', launch: '2024-04-31T00:00:00Z' })
  expect(Object.keys(invalid.errors)).toEqual(['due', 'launch'])
  expect(prepareModelFields(model, { due: '2024-02-29', launch: '2024-03-01T01:00:00+02:00' }).data)
    .toEqual({ due: '2024-02-29', launch: '2024-02-29 23:00:00' })
})

test('date and timestamp filters reject impossible days at both ends of a range', () => {
  const query = { where() { return this }, whereIn() { return this } }
  for (const kind of ['date', 'datetime'] as const) {
    const filters = [{ name: 'due', label: 'Due', kind }]
    const invalid = kind === 'date' ? '2025-02-29' : '2025-02-29T12:00:00Z'
    for (const due of [invalid, { from: invalid }, { to: invalid }])
      expect(applyModelFilters(query, { due }, filters).error).toContain('Due')
    expect(applyModelFilters(query, { due: { from: '2024-02-29' } }, filters).error).toBeNull()
  }
})

test('NDJSON preserves large integer keys and nested totals without losing precision', () => {
  const rows = [{ id: 9007199254740993n, summary: { total: 17n }, quantity: 4, extra: 5 }]
  expect(serializeRowsToNdjson(['id', 'summary', 'quantity'], rows))
    .toBe('{"id":"9007199254740993","summary":{"total":"17"},"quantity":4}\n')
})

test('a composite conflict identifies the pair even when the form also writes a unique code', () => {
  const model = {
    attributes: { code: { unique: true }, section: {}, position: {} },
    indexes: [{ unique: true, name: 'slot_position', columns: ['section', 'position'] }],
  }
  const error = new Error('UNIQUE constraint failed: slots.section, slots.position')
  expect(duplicateFieldErrors(model, ['code', 'section', 'position'], error))
    .toEqual({ section: ['That section and position combination is already in use.'] })
})
