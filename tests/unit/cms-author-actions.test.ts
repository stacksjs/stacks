import { describe, expect, it } from 'bun:test'
import { validateActionPayload } from '@stacksjs/router'
import AuthorStoreAction from '../../storage/framework/defaults/app/Actions/Cms/AuthorStoreAction'
import AuthorUpdateAction from '../../storage/framework/defaults/app/Actions/Cms/AuthorUpdateAction'

function fakeRequest(input: Record<string, unknown>, params: Record<string, string> = {}) {
  return {
    getParam: (key: string) => params[key],
    get: (key: string, fallback?: unknown) => (input[key] !== undefined ? input[key] : fallback),
    only: (keys: string[]) => Object.fromEntries(keys.filter(key => key in input).map(key => [key, input[key]])),
    validate: async () => {},
  } as any
}

describe('CMS Author actions validation contract', () => {
  it('declares validations on AuthorStoreAction and rejects invalid payloads via router validator', async () => {
    expect(AuthorStoreAction.validations).toBeDefined()

    const missing = await validateActionPayload({}, AuthorStoreAction.validations)
    expect(missing.valid).toBe(false)
    expect(missing.errors.name?.length).toBeGreaterThan(0)
    expect(missing.errors.email?.length).toBeGreaterThan(0)

    const badEmail = await validateActionPayload({
      name: 'Grace Hopper',
      email: 'not-an-email',
    }, AuthorStoreAction.validations)
    expect(badEmail.valid).toBe(false)
    expect(badEmail.errors.email?.length).toBeGreaterThan(0)

    const valid = await validateActionPayload({
      name: 'Grace Hopper',
      email: 'grace@example.com',
    }, AuthorStoreAction.validations)
    expect(valid.valid).toBe(true)
  })

  it('declares optional PATCH validations on AuthorUpdateAction and preserves partial updates', async () => {
    expect(AuthorUpdateAction.validations).toBeDefined()

    const nameOnly = await validateActionPayload({
      name: 'Rear Admiral Hopper',
    }, AuthorUpdateAction.validations)
    expect(nameOnly.valid).toBe(true)

    const emailOnly = await validateActionPayload({
      email: 'admiral@example.com',
    }, AuthorUpdateAction.validations)
    expect(emailOnly.valid).toBe(true)

    const badEmail = await validateActionPayload({
      email: 'bad-address',
    }, AuthorUpdateAction.validations)
    expect(badEmail.valid).toBe(false)
    expect(badEmail.errors.email?.length).toBeGreaterThan(0)

    const shortName = await validateActionPayload({
      name: 'A',
    }, AuthorUpdateAction.validations)
    expect(shortName.valid).toBe(false)
    expect(shortName.errors.name?.length).toBeGreaterThan(0)
  })

  it('guards direct handle() calls against invalid payloads and malformed IDs', async () => {
    const storeMissing = await AuthorStoreAction.handle(fakeRequest({ name: '   ', email: 'grace@example.com' }))
    expect(storeMissing.status).toBe(422)

    const storeBadEmail = await AuthorStoreAction.handle(fakeRequest({ name: 'Grace Hopper', email: 'invalid' }))
    expect(storeBadEmail.status).toBe(422)

    const updateBadId = await AuthorUpdateAction.handle(fakeRequest({ name: 'Grace Hopper' }, { id: 'abc' }))
    expect(updateBadId.status).toBe(422)

    const updateZeroId = await AuthorUpdateAction.handle(fakeRequest({ name: 'Grace Hopper' }, { id: '0' }))
    expect(updateZeroId.status).toBe(422)
  })
})
