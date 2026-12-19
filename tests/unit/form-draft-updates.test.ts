import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { cache } from '@stacksjs/cache'
import { config } from '@stacksjs/config'
import * as forms from '@stacksjs/forms'
import { CacheBackedFormDraftStore, getFormDraftStore, resetFormDraftStore, setFormDraftStore } from '../../storage/framework/defaults/app/Actions/Forms/draft-store'
import Resume from '../../storage/framework/defaults/app/Actions/Forms/FormDraftResumeAction'
import Save from '../../storage/framework/defaults/app/Actions/Forms/FormDraftSaveAction'

const form: forms.FormDefinition = {
  id: 1,
  uuid: 'application-form',
  name: 'Application',
  siteId: null,
  handle: 'application',
  status: 'active',
  fields: [
    { name: 'name', label: 'Name', type: 'text', required: true, width: 'full', position: 0, options: {}, conditions: null },
    { name: 'email', label: 'Email', type: 'email', required: true, width: 'full', position: 1, options: {}, conditions: null },
  ],
  steps: [
    { id: 'intro', title: 'Introduction', fields: ['name'] },
    { id: 'contact', title: 'Contact', fields: ['email'] },
  ],
  settings: {},
}

const previousKey = process.env.APP_KEY
const previousStore = getFormDraftStore()
const request = (body: Record<string, unknown>) => ({ params: { uuid: form.uuid }, body, headers: new Headers() } as any)
const save = async (body: Record<string, unknown>): Promise<Response> => Save.handle(request(body))
const resume = async (token: string) => (await Resume.handle(request({ token }))).json()
const start = async () => {
  const result = await save({ step_index: 1, values: { name: 'Pat', email: 'pat@example.test' } })
  expect(result.status).toBe(201)
  return await result.json() as { draft_id: string, token: string }
}

let restore: () => void
beforeEach(() => {
  process.env.APP_KEY = 'test-only-form-updates'
  resetFormDraftStore()
  const lookup = spyOn(forms, 'loadFormByUuid').mockResolvedValue(form)
  restore = () => lookup.mockRestore()
})
afterEach(() => {
  restore()
  setFormDraftStore(previousStore)
  if (previousKey === undefined) delete process.env.APP_KEY
  else process.env.APP_KEY = previousKey
})

test('a partial update validates the current step using saved answers', async () => {
  const { token } = await start()
  const response = await save({ token, stepIndex: 1, validateStep: true, data: { name: 'Alex' } })
  expect(response.status).toBe(201)
  expect(await resume(token)).toMatchObject({ values: { name: 'Alex', email: 'pat@example.test' } })
})

test('field-only autosaves preserve the latest step even with an older link', async () => {
  const { token } = await start()
  await save({ token, step_index: 0, values: { name: 'A' } })
  await save({ token, step_index: 1, values: { name: 'B' } })
  await save({ token, values: { name: 'C' } })
  expect(await resume(token)).toMatchObject({ step_index: 1, values: { name: 'C' } })
})

test('updating an evicted draft answers with a recoverable missing-draft response', async () => {
  const { token, draft_id } = await start()
  await getFormDraftStore().delete(draft_id)
  const result = await save({ token, values: { name: 'Alex' } })
  expect(result.status).toBe(404)
  expect(await result.json()).toMatchObject({ reason: 'not_found' })
})

test('eviction between validation and the write returns the missing-draft response', async () => {
  class EvictingStore extends forms.InMemoryFormDraftStore {
    override get(id: string, nowMs?: number) {
      const draft = super.get(id, nowMs)
      this.delete(id)
      return draft
    }
  }
  setFormDraftStore(new EvictingStore())
  const { token } = await start()
  const result = await save({ token, values: { name: 'Alex' } })
  expect(result.status).toBe(404)
  expect(await result.json()).toMatchObject({ reason: 'not_found' })
})

test('concurrent patches must fit the combined draft size without losing the accepted patch', async () => {
  const { token } = await start()
  const data = 'x'.repeat(40_000)
  const results = await Promise.all(['bio', 'notes'].map(field => save({ token, values: { [field]: data } })))
  expect(results.map(response => response.status).sort()).toEqual([201, 413])
  const accepted = results[0]!.status === 201 ? 'bio' : 'notes'
  expect(await resume(token)).toMatchObject({ values: { name: 'Pat', [accepted]: data } })
})

test('a refused durable write cannot issue a successful save receipt', async () => {
  const driver = config.cache.driver
  const write = spyOn(cache, 'set').mockResolvedValue(false)
  try {
    config.cache.driver = 'sqlite'
    setFormDraftStore(new CacheBackedFormDraftStore())
    await expect(save({ values: { name: 'Pat' } })).rejects.toThrow('Could not save form draft')
  }
  finally {
    config.cache.driver = driver
    write.mockRestore()
  }
})

test('invalid step numbers cannot reset or strand a draft', async () => {
  const { token } = await start()
  for (const field of ['stepIndex', 'step_index'])
    expect((await save({ token, [field]: null })).status).toBe(422)
  for (const stepIndex of [-1, 2, 0.5, false, '0x1']) {
    const result = await save({ token, stepIndex, values: { name: 'Invalid' } })
    expect(result.status).toBe(422)
  }
  expect(await resume(token)).toMatchObject({ step_index: 1, values: { name: 'Pat' } })
})

test('malformed draft answers and form validation flags never silently succeed', async () => {
  for (const values of [[], 'invalid', null])
    expect((await save({ values })).status).toBe(422)
  expect((await save({ step_index: '1', validate_step: 'true', values: { email: 'invalid' } })).status).toBe(422)
  expect((await save({ step_index: '1', validate_step: 'false', values: { email: 'partial' } })).status).toBe(201)
})
