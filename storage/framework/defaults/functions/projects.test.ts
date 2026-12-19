import type { SwitcherProject } from './projects'
import { describe, expect, it } from 'bun:test'
import { filterProjects, keepAlive, projectLocation } from './projects'

function project(name: string, path: string): SwitcherProject {
  return { id: name, name, path, current: false, running: false, url: null }
}

const projects = [
  project('shop', '~/Code/clients/acme/shop'),
  project('shop-admin', '~/Code/clients/acme/shop-admin'),
  project('blog', '~/Code/personal/blog'),
]

describe('finding a project in the switcher', () => {
  it('shows everything until something is typed', () => {
    expect(filterProjects(projects, '')).toEqual(projects)
    expect(filterProjects(projects, '   ')).toEqual(projects)
  })

  it('matches the name or the folder, in any case', () => {
    expect(filterProjects(projects, 'BLOG').map(match => match.name)).toEqual(['blog'])
    expect(filterProjects(projects, 'acme').map(match => match.name)).toEqual(['shop', 'shop-admin'])
  })

  it('narrows with every word typed', () => {
    expect(filterProjects(projects, 'acme admin').map(match => match.name)).toEqual(['shop-admin'])
    expect(filterProjects(projects, 'acme blog')).toEqual([])
  })
})

describe('where a project lives', () => {
  it('is the folder that holds it', () => {
    expect(projectLocation('~/Code/clients/acme/shop')).toBe('~/Code/clients/acme')
    expect(projectLocation('/srv/shop')).toBe('/srv')
    expect(projectLocation('shop')).toBe('shop')
  })
})

async function withHeartbeat(run: (ping: () => void, events: string[], stop: () => void) => Promise<void>) {
  const original = globalThis.fetch
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const page = Object.assign(new EventTarget(), { hidden: false })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page })
  const events: string[] = []
  const stop = keepAlive(60_000, {
    failureThreshold: 1,
    onOffline: count => events.push('offline ' + count),
    onOnline: () => events.push('online'),
  })
  try {
    await run(() => page.dispatchEvent(new Event('visibilitychange')), events, stop)
  }
  finally {
    stop()
    globalThis.fetch = original
    if (descriptor)
      Object.defineProperty(globalThis, 'document', descriptor)
    else
      Reflect.deleteProperty(globalThis, 'document')
  }
}

it('ignores stale failures after a newer successful heartbeat and cancels outstanding work on stop', () => withHeartbeat(async (ping, events, stop) => {
  const pending = Promise.withResolvers<Response>()
  let signal: AbortSignal | null | undefined
  globalThis.fetch = ((input: RequestInfo | URL, options?: RequestInit) => {
    expect(input).toBe('/__buddy/alive')
    signal = options?.signal
    return pending.promise
  }) as unknown as typeof fetch
  ping()
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch
  ping()
  await Bun.sleep(0)
  pending.reject(new Error('late failure'))
  await Bun.sleep(0)
  expect(events).toEqual([])
  expect(signal?.aborted).toBe(true)
  globalThis.fetch = ((input: RequestInfo | URL, options?: RequestInit) => {
    expect(input).toBe('/__buddy/alive')
    signal = options?.signal
    return new Promise<Response>(() => {})
  }) as unknown as typeof fetch
  ping()
  stop()
  expect(signal?.aborted).toBe(true)
}))

it('reports each outage only once and rearms after a successful ping', () => withHeartbeat(async (ping, events) => {
  for (const status of [503, 503, 204, 204, 503]) {
    globalThis.fetch = (async () => new Response(null, { status })) as unknown as typeof fetch
    ping()
    await Bun.sleep(0)
  }
  expect(events).toEqual(['offline 1', 'online', 'offline 1'])
}))

it('shows only the parent directory for root-level and Windows checkouts', () => {
  expect(projectLocation('/shop')).toBe('/')
  expect(projectLocation('/work/shop/')).toBe('/work')
  expect(projectLocation('C:\\shop')).toBe('C:\\')
  expect(projectLocation('C:\\work\\shop')).toBe('C:\\work')
})

it('finds Windows projects with a slash-separated folder query', () => {
  const shop = project('shop', 'C:\\work\\clients\\shop')
  expect(filterProjects([shop], 'WORK/clients shop')).toEqual([shop])
})
