import type { TunnelClient } from 'localtunnels'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import * as relay from 'localtunnels'
import { closeLocalTunnel, createLocalTunnel, createLocalTunnelHandle } from '../src/index'

function fakeClient(url = 'https://example.test') {
  return {
    getTunnelUrl: () => url,
    getSubdomain: () => 'example',
    disconnect: mock(async () => {}),
  }
}

let restoreRelay: (() => void) | undefined

function mockRelay(...clients: ReturnType<typeof fakeClient>[]) {
  const start = spyOn(relay, 'startLocalTunnel').mockImplementation(async () => {
    const client = clients.shift()
    if (!client)
      throw new Error('Unexpected tunnel start')
    return client as unknown as TunnelClient
  })
  restoreRelay = () => start.mockRestore()
}

afterEach(async () => {
  try {
    await closeLocalTunnel()
  }
  finally {
    restoreRelay?.()
    restoreRelay = undefined
  }
})

test('a URL-only tunnel remains closeable after a disconnect error', async () => {
  const client = fakeClient()
  client.disconnect.mockRejectedValueOnce(new Error('busy'))
  mockRelay(client)
  const url = await createLocalTunnel(3000)
  await expect(closeLocalTunnel(url)).rejects.toThrow('busy')
  await closeLocalTunnel(url)
  expect(client.disconnect).toHaveBeenCalledTimes(2)
})

test('a failed replacement disconnect can still be retried along with the new tunnel', async () => {
  const first = fakeClient()
  const second = fakeClient()
  first.disconnect.mockRejectedValueOnce(new Error('busy'))
  mockRelay(first, second)
  const url = await createLocalTunnel(3000)
  await createLocalTunnel(3001)
  await closeLocalTunnel(url)
  expect(first.disconnect).toHaveBeenCalledTimes(2)
  expect(second.disconnect).toHaveBeenCalledTimes(1)
})

test('closing all while starting cancels registration and releases the late client', async () => {
  const client = fakeClient()
  mockRelay(client)
  const pending = createLocalTunnelHandle(3000)
  const cleanup = closeLocalTunnel()
  await expect(pending).rejects.toThrow(/cancel/i)
  await cleanup
  expect(client.disconnect).toHaveBeenCalledTimes(1)
})
