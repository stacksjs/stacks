import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createAnthropicDriver, chat as claudeChat, streamChat as claudeStream } from '../src/drivers/anthropic'
import { chat as ollamaChat, streamChat as ollamaStream } from '../src/drivers/ollama'
import { chat as openaiChat, configure as configureOpenAI, transcribe } from '../src/drivers/openai'
import { analyzeImage } from '../src/image'
import { analyzeSentiment, classifyText, createProfile, extractUserInterests, recommend, recordInteraction } from '../src/personalization'
import { fetchWithDeadline } from '../src/utils/deadline'
import { acceptsSampling, anthropicText, openaiLimits, samplingFor } from '../src/utils/request-shape'

const originalFetch = globalThis.fetch
const originalKey = process.env.ANTHROPIC_API_KEY
let sent: Array<{ url: string, body: any }> = []

function answerWith(make: () => Response): void {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body })
    return make()
  }) as unknown as typeof fetch
}

/** What a model that thinks first sends back. */
function claudeAnswer(text: string): Response {
  return Response.json({
    model: 'claude-sonnet-5-5',
    content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text }],
    usage: { input_tokens: 3, output_tokens: 2 },
    stop_reason: 'end_turn',
  })
}

beforeEach(() => {
  sent = []
  process.env.ANTHROPIC_API_KEY = 'test-key'
})
afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = originalKey
})

describe('sampling settings', () => {
  test('go only to models that take them', () => {
    for (const model of ['claude-opus-5-6', 'claude-opus-4-7', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'global.anthropic.claude-sonnet-5-5'])
      expect(acceptsSampling(model)).toBe(false)
    for (const model of ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-sonnet-4-20250514', 'global.anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-3-5-sonnet-20241022', 'amazon.nova-lite-v1:0'])
      expect(acceptsSampling(model)).toBe(true)
    expect(samplingFor('claude-sonnet-4-6', { temperature: 0.3 }, '2026-10-21')).toEqual({})
  })

  test('are left out of a Claude request that would be refused, and kept otherwise', async () => {
    answerWith(() => claudeAnswer('ok'))
    const driverConfig = { apiKey: 'k' }
    await claudeChat([{ role: 'user', content: 'hi' }], { model: 'claude-sonnet-5-5', temperature: 0.2, topP: 0.5, driverConfig })
    await claudeChat([{ role: 'user', content: 'hi' }], { model: 'claude-sonnet-4-6', temperature: 0.2, driverConfig })
    expect(sent[0]!.body).not.toHaveProperty('temperature')
    expect(sent[0]!.body).not.toHaveProperty('top_p')
    expect(sent[1]!.body.temperature).toBe(0.2)
  })

  test('and the output limit are named as the OpenAI model wants them', async () => {
    expect(openaiLimits('gpt-4o', { maxTokens: 9, temperature: 0.1 })).toEqual({ max_tokens: 9, temperature: 0.1, top_p: undefined })
    for (const model of ['gpt-5', 'gpt-5.4-mini', 'o3-pro', 'o1'])
      expect(openaiLimits(model, { maxTokens: 9, temperature: 0.1 })).toEqual({ max_completion_tokens: 9 })

    answerWith(() => Response.json({ model: 'gpt-5', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }))
    await openaiChat([{ role: 'user', content: 'hi' }], { model: 'gpt-5', maxTokens: 50, driverConfig: { apiKey: 'k' } })
    expect(sent[0]!.body.max_completion_tokens).toBe(50)
    expect(sent[0]!.body).not.toHaveProperty('max_tokens')
  })
})

describe('an answer that starts with thinking', () => {
  test('is read past the thinking block', async () => {
    expect(anthropicText([{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }])).toBe('ab')
    expect(anthropicText(undefined)).toBe('')

    answerWith(() => claudeAnswer('Paris'))
    expect(await createAnthropicDriver({ apiKey: 'k' }).process('Capital?', '', [])).toBe('Paris')
    const image = { type: 'base64' as const, mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }
    expect((await analyzeImage(image, 'What?')).content).toBe('Paris')
  })

  test('and ends before any text is an error, not undefined', async () => {
    answerWith(() => Response.json({ content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens' }))
    await expect(createAnthropicDriver({ apiKey: 'k' }).process('Capital?', '', [])).rejects.toThrow('max_tokens')
  })
})

describe('time limits', () => {
  /** Sends `parts` with `gap` ms before each, honouring the request's abort. */
  function drip(parts: string[], gap: number): typeof fetch {
    return (async (_url: unknown, init?: RequestInit) => new Response(new ReadableStream({
      async start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason))
        for (const part of parts) {
          await Bun.sleep(gap)
          if (init?.signal?.aborted) return
          controller.enqueue(new TextEncoder().encode(part))
        }
        controller.close()
      },
    }))) as unknown as typeof fetch
  }

  test('a stream that keeps arriving outlasts the limit', async () => {
    globalThis.fetch = drip(Array.from({ length: 8 }, (_, i) => `${JSON.stringify({ message: { content: String(i) }, done: i === 7 })}\n`), 30)
    let text = ''
    for await (const part of ollamaStream([{ role: 'user', content: 'hi' }], { timeoutMs: 120 }))
      text += part
    expect(text).toBe('01234567')
  })

  test('a stream cut off before it is done is an error, not a short answer', async () => {
    globalThis.fetch = drip([`${JSON.stringify({ message: { content: 'half' } })}\n`], 1)
    const read = async () => {
      for await (const _ of ollamaStream([{ role: 'user', content: 'hi' }])) { /* read on */ }
    }
    await expect(read()).rejects.toThrow('ended prematurely')
  })

  test('a stream that goes quiet is given up on', async () => {
    globalThis.fetch = drip(['event: ping\ndata: {"type":"ping"}\n\n', 'late'], 150)
    const read = async () => {
      for await (const _ of claudeStream([{ role: 'user', content: 'hi' }], { timeoutMs: 60, maxRetries: 0, driverConfig: { apiKey: 'k' } })) { /* read on */ }
    }
    await expect(read()).rejects.toMatchObject({ name: 'TimeoutError' })
  })

  test('a slow reader is not mistaken for a silent provider', async () => {
    globalThis.fetch = drip(['a', 'b'], 1)
    const reader = (await fetchWithDeadline('http://model.test', {}, { stream: true, timeoutMs: 40 })).body!.getReader()
    await reader.read()
    await Bun.sleep(90)
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('b')
  })

  test('a whole answer is limited by the caller, and stays cancellable', async () => {
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
    })) as unknown as typeof fetch
    await expect(ollamaChat([{ role: 'user', content: 'hi' }], { timeoutMs: 20 })).rejects.toMatchObject({ name: 'TimeoutError' })
    const controller = new AbortController()
    const call = ollamaChat([{ role: 'user', content: 'hi' }], { signal: controller.signal })
    controller.abort(new Error('changed my mind'))
    await expect(call).rejects.toThrow('changed my mind')
  })
})

describe('transcribe()', () => {
  test('returns the transcript for formats that are not JSON', async () => {
    configureOpenAI({ apiKey: 'k' })
    const srt = '1\n00:00:00,000 --> 00:00:01,000\nHello\n'
    answerWith(() => new Response(srt))
    expect(await transcribe(new Blob(['x']), { responseFormat: 'srt' })).toEqual({ text: srt })
    answerWith(() => Response.json({ text: 'Hello' }))
    expect(await transcribe(new Blob(['x']))).toEqual({ text: 'Hello' })
  })
})

describe('personalization never makes an answer up', () => {
  const profile = recordInteraction(createProfile('u', ['news']), { type: 'like', itemId: 'a', timestamp: 1 })
  const items = [{ id: 'a', content: 'A' }, { id: 'b', content: 'B' }]

  test('an unusable reply throws from every helper', async () => {
    answerWith(() => claudeAnswer('I am positive this is not JSON.'))
    await expect(analyzeSentiment('Great')).rejects.toThrow()
    await expect(classifyText('Broken', ['billing', 'bug'])).rejects.toThrow()
    await expect(recommend(profile, items)).rejects.toThrow()
    await expect(extractUserInterests(profile, items)).rejects.toThrow()
  })

  test('a label that was not offered is refused', async () => {
    answerWith(() => claudeAnswer('{"label":"spam","confidence":0.9,"allLabels":[]}'))
    await expect(classifyText('Broken', ['billing', 'bug'])).rejects.toThrow('schema validation')
    await expect(classifyText('Broken', [])).rejects.toThrow('at least one label')
  })

  test('a usable reply is asked for by schema and returned', async () => {
    answerWith(() => claudeAnswer('{"label":"bug","confidence":0.9,"allLabels":[{"label":"bug","confidence":0.9}]}'))
    expect((await classifyText('Broken', ['billing', 'bug'])).label).toBe('bug')
    expect(sent[0]!.body.output_config.format.type).toBe('json_schema')
  })

  test('only items that were offered are recommended', async () => {
    answerWith(() => claudeAnswer('{"recommendations":[{"itemId":"zz","score":1,"reason":"r"},{"itemId":"b","score":0.5,"reason":"r"}]}'))
    expect((await recommend(profile, items)).recommendations.map(item => item.itemId)).toEqual(['b'])
  })
})
