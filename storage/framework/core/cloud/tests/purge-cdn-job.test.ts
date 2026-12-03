import { afterEach, describe, expect, it } from 'bun:test'
import { useCdnPurger } from '../src/cdn-purge'
import PurgeCdn from '../../../defaults/app/Jobs/PurgeCdnJob'

// The queueable purge (stacksjs/stacks#3567): `job('PurgeCdn', request)`.
afterEach(() => useCdnPurger(null))

const handle = (request: object): Promise<unknown> => (PurgeCdn as unknown as { handle: (payload: object) => Promise<unknown> }).handle(request)

describe('PurgeCdn job', () => {
  it('purges through the configured CDN', async () => {
    const seen: object[] = []
    useCdnPurger({ name: 'fake', purge: async (request) => { seen.push(request); return [{ kind: 'tag', items: request.tags ?? [], ok: true }] } })
    await handle({ tags: ['suggest'] })
    expect(seen).toEqual([{ tags: ['suggest'] }])
  })

  it('fails, to be retried, when the provider refuses a batch', async () => {
    useCdnPurger({ name: 'fake', purge: async () => [{ kind: 'url', items: ['https://a.test/x'], ok: false, error: 'rate limited' }] })
    await expect(handle({ urls: ['https://a.test/x'] })).rejects.toThrow('rate limited')
  })

})
