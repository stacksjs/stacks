import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { configure, generateImage as generateWithDriver } from '../src/drivers/openai'
import { createImageVariation, editImage, generateImage } from '../src/image'
import { DEFAULT_OPENAI_IMAGE_MODEL } from '../src/models'

const realFetch = globalThis.fetch
const realKey = process.env.OPENAI_API_KEY
let requests: Array<{ path: string, body: Record<string, unknown> }> = []

beforeEach(() => {
  requests = []
  process.env.OPENAI_API_KEY = 'test-key'
  configure({ apiKey: 'test-key' })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(String(init?.body))
    requests.push({ path: new URL(String(input)).pathname, body })
    return Response.json({ data: [{ b64_json: 'aW1hZ2U=' }] })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  if (realKey === undefined)
    delete process.env.OPENAI_API_KEY
  else
    process.env.OPENAI_API_KEY = realKey
})

const picture = new Blob(['png'], { type: 'image/png' })

describe('OpenAI image requests', () => {
  test('the default is a model that is served, with nothing it refuses', async () => {
    const result = await generateImage('a cat')
    await generateWithDriver('a cat')
    expect(DEFAULT_OPENAI_IMAGE_MODEL).not.toContain('dall-e')
    expect(requests.map(request => request.body)).toEqual([
      { model: DEFAULT_OPENAI_IMAGE_MODEL, prompt: 'a cat' },
      { model: DEFAULT_OPENAI_IMAGE_MODEL, prompt: 'a cat' },
    ])
    expect(result).toEqual({ images: [{ url: undefined, b64_json: 'aW1hZ2U=', revisedPrompt: undefined }], provider: 'openai', model: DEFAULT_OPENAI_IMAGE_MODEL })
  })

  test('the DALL-E quality names keep working', async () => {
    await generateImage('a cat', { quality: 'hd', size: '1536x864', n: 2, responseFormat: 'b64_json' })
    await generateImage('a cat', { quality: 'standard' })
    await generateImage('a cat', { quality: 'max' })
    expect(requests[0]!.body).toEqual({ model: DEFAULT_OPENAI_IMAGE_MODEL, prompt: 'a cat', quality: 'high', size: '1536x864', n: 2 })
    expect(requests.map(request => request.body.quality)).toEqual(['high', 'medium', 'max'])
  })

  test('options only DALL-E had say so instead of failing at the provider', async () => {
    await expect(generateImage('a cat', { responseFormat: 'url' })).rejects.toThrow('read b64_json, not url')
    await expect(generateImage('a cat', { style: 'vivid' })).rejects.toThrow('describe the style in the prompt')
    expect(requests).toEqual([])
  })

  test('a DALL-E model on a server that still has one gets its own parameters', async () => {
    await generateWithDriver('a cat', { model: 'dall-e-3', quality: 'hd', style: 'natural', responseFormat: 'url' })
    expect(requests[0]!.body).toEqual({ model: 'dall-e-3', prompt: 'a cat', quality: 'hd', style: 'natural', response_format: 'url' })
  })

  test('edits use the same model, and a variation is an edit', async () => {
    await editImage(picture, 'add a hat', { mask: picture, quality: 'low' })
    await createImageVariation(picture, { n: 3 })
    await createImageVariation(picture, { prompt: 'in blue' })
    expect(requests.map(request => request.path)).toEqual(Array.from({ length: 3 }, () => '/v1/images/edits'))
    expect(requests[0]!.body).toMatchObject({ model: DEFAULT_OPENAI_IMAGE_MODEL, prompt: 'add a hat', quality: 'low' })
    expect(requests[0]!.body.mask).toBeInstanceOf(Blob)
    expect(requests[1]!.body).toMatchObject({ n: '3', prompt: expect.stringContaining('variation') })
    expect(requests[2]!.body.prompt).toBe('in blue')
    expect(requests.some(request => 'response_format' in request.body)).toBe(false)
  })
})
