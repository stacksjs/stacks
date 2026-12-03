/**
 * stacksjs/stacks#3573: the typed event catalogue declared in
 * `notification.webhooks`, retention-driven pruning, and the endpoint
 * management helpers the dashboard actions use.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  configureWebhooks,
  createWebhookEndpoint,
  dispatchWebhook,
  findWebhookEndpoint,
  memoryWebhookStore,
  pruneWebhookDeliveries,
  resetWebhooks,
  sendTestWebhook,
  updateWebhookEndpoint,
  WebhookError,
  webhookEndpoints,
  webhookEventCatalogue,
} from '../src/webhooks'

const team = { type: 'team', id: 7 }
let clock = 1_800_000_000_000
const queued: string[] = []
const catalogue = {
  'batch.completed': { description: 'A batch finished.' },
  'usage.threshold': { description: 'Usage crossed a threshold.' },
}

beforeEach(() => {
  queued.length = 0
  clock = 1_800_000_000_000
  configureWebhooks({
    store: memoryWebhookStore(),
    enqueue: async (id) => { queued.push(id) },
    outbound: { allowPrivate: true, allowHttp: true },
    events: {},
    retentionDays: 30,
    now: () => clock,
  })
})
afterAll(() => resetWebhooks())

describe('the event catalogue', () => {
  test('lists the declared events with their descriptions', () => {
    configureWebhooks({ events: catalogue })
    expect(webhookEventCatalogue()).toEqual([
      { name: 'batch.completed', description: 'A batch finished.' },
      { name: 'usage.threshold', description: 'Usage crossed a threshold.' },
    ])
  })

  test('with none declared, any well-formed name is accepted', async () => {
    expect(webhookEventCatalogue()).toEqual([])
    const { endpoint } = await createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/hook', events: ['anything.goes'] })
    expect(endpoint.events).toEqual(['anything.goes'])
    expect(await dispatchWebhook(team, 'anything.goes', {})).toHaveLength(1)
  })

  test('when declared, an endpoint can only subscribe to declared events or `*`', async () => {
    configureWebhooks({ events: catalogue })
    await expect(createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/hook', events: ['batch.complete'] })).rejects.toThrow(/"batch\.complete" is not in notification\.webhooks\.events/)
    const star = await createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/a', events: ['*'] })
    const named = await createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/b', events: ['batch.completed'] })
    expect(star.endpoint.events).toEqual(['*'])
    expect(named.endpoint.events).toEqual(['batch.completed'])
  })

  test('when declared, dispatching an undeclared event throws instead of reaching nobody', async () => {
    configureWebhooks({ events: catalogue })
    await createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/a', events: ['*'] })
    const error = await dispatchWebhook(team, 'batch.complete', {}).catch(caught => caught)
    expect(error).toBeInstanceOf(WebhookError)
    expect((error as WebhookError).code).toBe('invalid')
    expect(queued).toHaveLength(0)
    expect(await dispatchWebhook(team, 'batch.completed', {})).toHaveLength(1)
  })

  test('`*` subscribes, it is never dispatched', async () => {
    await expect(dispatchWebhook(team, '*', {})).rejects.toThrow(/only for subscribing/)
  })

  test('the test event is always allowed', async () => {
    configureWebhooks({ events: catalogue })
    const { endpoint } = await createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/a', events: ['batch.completed'] })
    expect((await sendTestWebhook(endpoint.id)).event).toBe('webhook.test')
  })
})

describe('retention', () => {
  async function finishedAttemptAt(at: number): Promise<void> {
    clock = at
    const { endpoint } = await createWebhookEndpoint(team, { url: `http://127.0.0.1:9/${at}`, events: ['*'] })
    const [delivery] = await dispatchWebhook(team, 'batch.completed', {}, { endpointId: endpoint.id })
    // Mark it finished, as a delivery would.
    await configuredStore.updateDelivery(delivery!.id, { status: 'succeeded', completedAt: at })
  }
  let configuredStore: ReturnType<typeof memoryWebhookStore>

  beforeEach(() => {
    configuredStore = memoryWebhookStore()
    configureWebhooks({ store: configuredStore })
  })

  test('prunes after the configured retention by default', async () => {
    const day = 86_400_000
    await finishedAttemptAt(1_800_000_000_000 - 40 * day)
    await finishedAttemptAt(1_800_000_000_000 - 10 * day)
    clock = 1_800_000_000_000
    configureWebhooks({ retentionDays: 30 })
    expect(await pruneWebhookDeliveries()).toBe(1)
    configureWebhooks({ retentionDays: 5 })
    expect(await pruneWebhookDeliveries()).toBe(1)
  })

  test('an explicit number of days wins over the setting', async () => {
    await finishedAttemptAt(1_800_000_000_000 - 3 * 86_400_000)
    clock = 1_800_000_000_000
    expect(await pruneWebhookDeliveries(1)).toBe(1)
  })

  test('retentionDays: false keeps everything unless days are given', async () => {
    await finishedAttemptAt(1_800_000_000_000 - 400 * 86_400_000)
    clock = 1_800_000_000_000
    configureWebhooks({ retentionDays: false })
    expect(await pruneWebhookDeliveries()).toBe(0)
    expect(await pruneWebhookDeliveries(30)).toBe(1)
  })

  test('a negative retention is refused', async () => {
    await expect(pruneWebhookDeliveries(-1)).rejects.toThrow(/zero or more days/)
  })
})

describe('endpoint management', () => {
  test('lists an owner\'s endpoints oldest first, and finds one by id', async () => {
    const first = await createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/one', events: ['*'] })
    clock += 1000
    const second = await createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/two', events: ['*'] })
    await createWebhookEndpoint({ type: 'team', id: 8 }, { url: 'http://127.0.0.1:9/other', events: ['*'] })
    expect((await webhookEndpoints(team)).map(endpoint => endpoint.id)).toEqual([first.endpoint.id, second.endpoint.id])
    expect((await findWebhookEndpoint(second.endpoint.id))?.url).toBe('http://127.0.0.1:9/two')
    expect(await findWebhookEndpoint('00000000-0000-0000-0000-000000000000')).toBeNull()
  })

  test('changes the URL and events, keeping the secret', async () => {
    configureWebhooks({ events: catalogue })
    const { endpoint, secret } = await createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/one', events: ['batch.completed'] })
    const updated = await updateWebhookEndpoint(endpoint.id, { url: 'http://127.0.0.1:9/moved', events: ['usage.threshold'] })
    expect(updated.url).toBe('http://127.0.0.1:9/moved')
    expect(updated.events).toEqual(['usage.threshold'])
    expect((await findWebhookEndpoint(endpoint.id))?.secret).toBe(secret)
    await expect(updateWebhookEndpoint(endpoint.id, { events: ['nope'] })).rejects.toThrow(/not in notification\.webhooks\.events/)
  })

  test('a new URL is checked like a registration: private addresses are refused', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: 'http://127.0.0.1:9/one', events: ['*'] })
    configureWebhooks({ outbound: {} })
    await expect(updateWebhookEndpoint(endpoint.id, { url: 'https://127.0.0.1/hook' })).rejects.toThrow()
    expect((await findWebhookEndpoint(endpoint.id))?.url).toBe('http://127.0.0.1:9/one')
  })

  test('updating an endpoint that does not exist is a not-found error', async () => {
    const error = await updateWebhookEndpoint('00000000-0000-0000-0000-000000000000', { events: ['*'] }).catch(caught => caught)
    expect((error as WebhookError).code).toBe('not-found')
  })
})
