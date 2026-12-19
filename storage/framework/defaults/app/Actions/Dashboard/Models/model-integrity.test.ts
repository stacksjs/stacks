import { expect, test } from 'bun:test'
import { parseRowKey, prepareModelFields } from './model-write'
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
