import { describe, expect, it } from 'bun:test'
import { Http } from '@stacksjs/http'
import { notify } from '@stacksjs/notifications'
import { Bus, getFakeQueue, job } from '@stacksjs/queue'
import { Storage } from '@stacksjs/storage'
import {
  busFake,
  httpFake,
  notificationFake,
  queueFake,
  restoreBus,
  restoreHttp,
  restoreNotifications,
  restoreStorage,
  storageFake,
  storagePersistentFake,
} from '../src/fakes'

describe('httpFake', () => {
  it('stubs URLs, records requests, and runs assertions', async () => {
    const fake = httpFake({
      'https://api.example.com/users*': Http.response({ users: [{ id: 1 }] }, 200),
      'https://api.example.com/orders': Http.response({ id: 99 }, 201),
    })

    const res1 = await Http.get('https://api.example.com/users?page=1')
    const res2 = await Http.post('https://api.example.com/orders', { total: 42 })

    expect(res1.status()).toBe(200)
    expect(res1.json()).toEqual({ users: [{ id: 1 }] })
    expect(res2.status()).toBe(201)

    fake.assertSentCount(2)
    fake.assertSent(req => req.url().includes('/users') && req.method() === 'GET')
    fake.assertSent(req => req.url().endsWith('/orders') && req.method() === 'POST')
    fake.assertNotSent(req => req.url().includes('/admin'))
    fake.assertSentInOrder([
      req => req.url().includes('/users'),
      req => req.url().includes('/orders'),
    ])
    expect(fake.recorded()).toHaveLength(2)
  })

  it('supports fakeSequence, response helper, and preventStrayRequests', async () => {
    const fake = httpFake()
    fake.fakeSequence('https://seq.example.com/*')
      .push({ step: 1 }, 200)
      .push({ step: 2 }, 201)

    const first = await Http.get('https://seq.example.com/item')
    const second = await Http.get('https://seq.example.com/item')
    expect(first.json()).toEqual({ step: 1 })
    expect(second.status()).toBe(201)

    const custom = fake.response({ ok: true }, 202, { 'X-Test': '1' })
    expect(custom.status()).toBe(202)
    expect(custom.header('x-test')).toBe('1')

    fake.restore()
    const strict = httpFake({ 'https://allowed.example.com/*': Http.response({ ok: true }) })
      .preventStrayRequests()

    await expect(Http.get('https://stray.example.com/nope')).rejects.toThrow()
    strict.allowStrayRequests(['https://also-ok.example.com/*'])
    expect(() => strict.assertNothingSent()).not.toThrow()
  })

  it('auto-restores via afterEach so prior stubs do not leak', () => {
    expect(Http.recorded()).toHaveLength(0)
    expect(() => restoreHttp()).not.toThrow()
  })
})

describe('storageFake', () => {
  it('swaps default and named disks with isolated FakeStorageDisk instances', async () => {
    const avatars = storageFake('avatars')
    await Storage.disk('avatars').write('u1.png', 'png-bytes')

    await avatars.assertExists('u1.png')
    await avatars.assertMissing('u2.png')
    expect(await Storage.disk('avatars').readToString('u1.png')).toBe('png-bytes')

    // Calling storageFake again resets to a clean disk
    const fresh = storageFake('avatars')
    await fresh.assertMissing('u1.png')
  })

  it('supports storagePersistentFake sharing state across repeated calls until restored', async () => {
    const disk1 = storagePersistentFake('uploads')
    await disk1.write('doc.txt', 'hello')

    const disk2 = storagePersistentFake('uploads')
    await disk2.assertExists('doc.txt')
    expect(disk2).toBe(disk1)

    restoreStorage('uploads')
    const disk3 = storagePersistentFake('uploads')
    await disk3.assertMissing('doc.txt')
  })

  it('auto-restores via afterEach', () => {
    expect(() => restoreStorage()).not.toThrow()
  })
})

describe('notificationFake', () => {
  it('captures notifications and supports all Notification assertions', async () => {
    const fake = notificationFake()
    fake.assertNothingSent()

    await notify(
      { userId: 7, email: 'ada@example.com' },
      { subject: 'Welcome', body: 'Hello Ada' },
      ['email'],
    )
    await notify.queue(
      { email: 'guest@example.com' },
      { subject: 'Receipt', body: 'Paid' },
      ['email'],
    )

    fake.assertCount(2)
    fake.assertSentTo({ userId: 7 }, n => n.payload.subject === 'Welcome')
    fake.assertSentToTimes('ada@example.com', 1)
    fake.assertNotSentTo('other@example.com')
    fake.assertSentOnDemand(n => n.queued && n.recipient.email === 'guest@example.com')
    expect(fake.sentNotifications()).toHaveLength(2)

    expect(() => fake.assertNothingSent()).toThrow()
    fake.restore()
  })

  it('auto-restores safely', () => {
    expect(() => restoreNotifications()).not.toThrow()
  })
})

describe('busFake / queueFake', () => {
  it('captures dispatched jobs and supports assertions including predicates', async () => {
    const bus = busFake()
    bus.assertNothingDispatched()
    bus.assertNothingChained()
    bus.assertNothingBatched()

    await job('SendWelcomeEmail', { userId: 1 }).onQueue('emails').dispatch()
    await job('SendWelcomeEmail', { userId: 2 }).onQueue('emails').dispatch()

    bus.assertDispatched('SendWelcomeEmail')
    bus.assertDispatched('SendWelcomeEmail', j => j.data.userId === 2)
    bus.assertDispatchedTimes('SendWelcomeEmail', 2)
    bus.assertNotDispatched('DeleteAccount')
    bus.assertNotDispatched('SendWelcomeEmail', j => j.data.userId === 999)
    expect(() => bus.assertNotDispatched('SendWelcomeEmail', j => j.data.userId === 1)).toThrow()
    expect(bus.dispatched('SendWelcomeEmail')).toHaveLength(2)
  })

  it('captures job chains and batches via queueFake()', async () => {
    const q = queueFake()

    await Bus.chain([
      { job: 'DownloadReport', payload: { id: 10 } },
      { job: 'UploadReport', payload: { id: 10 } },
    ]).dispatch()

    q.assertChained(['DownloadReport', 'UploadReport'])
    expect(() => q.assertNothingChained()).toThrow()
    expect(q.chained()).toHaveLength(1)

    const raw = getFakeQueue()!
    raw.recordBatch(
      [{ name: 'ImportChunk', payload: { chunk: 1 } }, { name: 'ImportChunk', payload: { chunk: 2 } }],
      { name: 'csv-import', queue: 'imports' },
    )

    q.assertBatched(b => b.name === 'csv-import' && b.jobs.length === 2)
    q.assertBatchCount(1)
    expect(() => q.assertNothingBatched()).toThrow()
    expect(q.batched()).toHaveLength(1)

    restoreBus()
    expect(getFakeQueue()).toBeNull()
  })
})
