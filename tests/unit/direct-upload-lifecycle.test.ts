import { afterEach, beforeEach, expect, it } from 'bun:test'
import { useDirectUpload } from '../../storage/framework/defaults/functions/uploads'

const file = new File(['data'], 'sample.txt')
const options = { presignEndpoint: '/sign', authToken: '' }
const signed = { url: '/put', path: 'sample.txt', contentType: 'text/plain' }
const originalFetch = globalThis.fetch
const originalXhr = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest')
const puts: MockPut[] = []

class MockPut {
  status = 200
  upload = { onprogress: (_event: { loaded: number, total: number, lengthComputable: boolean }) => {} }
  onload = () => {}
  onabort = () => {}
  open() {}
  setRequestHeader() {}
  send() {
    puts.push(this)
  }

  abort() {
    this.onabort()
  }
}

beforeEach(() => {
  Object.assign(globalThis, { XMLHttpRequest: MockPut, fetch: async () => Response.json(signed) })
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalXhr) Object.defineProperty(globalThis, 'XMLHttpRequest', originalXhr)
  else Reflect.deleteProperty(globalThis, 'XMLHttpRequest')
  puts.length = 0
})

it('cancels immediately and never starts a PUT from a late presign response', async () => {
  const handle = useDirectUpload(options)
  const result = handle.upload(file)
  handle.abort()
  expect(handle.isUploading()).toBe(false)
  expect(handle.error()).toBe('Upload cancelled.')
  expect(await result).toBeNull()
  await Bun.sleep(0)
  expect(puts).toHaveLength(0)
})

it('settles a superseded upload even when the transport ignores cancellation', async () => {
  const handle = useDirectUpload(options)
  Object.assign(globalThis, { fetch: () => new Promise(() => {}) })
  const first = handle.upload(file)
  Object.assign(globalThis, { fetch: async () => Response.json(signed) })
  const retry = handle.upload(file)
  await Bun.sleep(0)
  expect(await Promise.race([first, 'still pending'])).toBeNull()
  expect(handle.isUploading()).toBe(true)
  expect(handle.error()).toBeNull()
  puts[0]!.onload()
  expect((await retry)?.path).toBe(signed.path)
})

it('discards a late confirmation after cancellation', async () => {
  const handle = useDirectUpload({ ...options, confirmEndpoint: '/confirm' })
  const result = handle.upload(file)
  await Bun.sleep(0)
  Object.assign(globalThis, {
    fetch: async () => {
      handle.abort()
      return Response.json({ status: 'clean', path: 'final.txt' })
    },
  })
  puts[0]!.onload()
  expect(await result).toBeNull()
  expect(handle.error()).toBe('Upload cancelled.')
})

it('discards queued PUT progress and completion after reset', async () => {
  const handle = useDirectUpload(options)
  const result = handle.upload(file)
  await Bun.sleep(0)
  const put = puts[0]!
  handle.reset()
  put.upload.onprogress({ loaded: 2, total: 4, lengthComputable: true })
  put.onload()
  expect(await result).toBeNull()
  expect(handle.progress()).toBe(0)
  expect(handle.error()).toBeNull()
  expect(handle.isUploading()).toBe(false)
})

it('rejects incomplete or malformed presign data before sending bytes', async () => {
  const handle = useDirectUpload(options)
  for (const fields of [{ path: ' ' }, { url: null }, { contentType: [] }, { key: 42 }, { pending: 'false' }, { maxBytes: '4' }]) {
    Object.assign(globalThis, { fetch: async () => Response.json({ ...signed, ...fields }) })
    const result = handle.upload(file)
    await Bun.sleep(0)
    expect(puts).toHaveLength(0)
    expect(await result).toBeNull()
    expect(handle.error()).toMatch(/presign/i)
  }
})

it('honors a zero-byte cap while still allowing an empty file', async () => {
  const handle = useDirectUpload(options)
  Object.assign(globalThis, { fetch: async () => Response.json({ ...signed, maxBytes: 0 }) })
  const tooLarge = handle.upload(file)
  await Bun.sleep(0)
  expect(puts).toHaveLength(0)
  expect(await tooLarge).toBeNull()
  expect(handle.error()).toContain('File too large')
  const retry = handle.upload(new File([], 'empty.txt'))
  await Bun.sleep(0)
  puts[0]!.onload()
  expect(await retry).not.toBeNull()
  expect(handle.error()).toBeNull()
})

it('never returns malformed confirmation fields as a successful upload', async () => {
  const handle = useDirectUpload({ ...options, confirmEndpoint: '/confirm' })
  for (const fields of [{ path: {} }, { path: '  ' }, { path: 'final.txt', url: 42 }]) {
    Object.assign(globalThis, {
      fetch: async (url: string) => Response.json(url === '/sign' ? signed : { status: 'clean', ...fields }),
    })
    const result = handle.upload(file)
    await Bun.sleep(0)
    puts.pop()!.onload()
    expect(await result).toBeNull()
    expect(handle.error()).toBeTruthy()
  }
})

it('reports only increasing, bounded progress and one completion', async () => {
  const seen: number[] = []
  const handle = useDirectUpload({ ...options, onProgress: percent => seen.push(percent) })
  const result = handle.upload(file)
  await Bun.sleep(0)
  const put = puts[0]!
  for (const loaded of [2, 1, Number.NaN, 5, 4]) {
    put.upload.onprogress({ loaded, total: 4, lengthComputable: true })
  }
  put.onload()
  await result
  put.upload.onprogress({ loaded: 1, total: 4, lengthComputable: true })
  expect(seen).toEqual([50, 100])
  expect(handle.progress()).toBe(100)
})

it('does not signal completion on a failed PUT or accept late progress', async () => {
  const handle = useDirectUpload(options)
  const result = handle.upload(file)
  await Bun.sleep(0)
  const put = puts[0]!
  put.upload.onprogress({ loaded: 4, total: 4, lengthComputable: true })
  put.status = 503
  put.onload()
  expect(await result).toBeNull()
  put.upload.onprogress({ loaded: 3, total: 4, lengthComputable: true })
  expect(handle.progress()).toBe(0)
})

it('a throwing progress observer cannot leave a successful PUT pending', async () => {
  const handle = useDirectUpload({ ...options, onProgress: () => { throw new Error('observer failed') } })
  const result = handle.upload(file)
  await Bun.sleep(0)
  puts[0]!.onload()
  expect((await result)?.path).toBe(signed.path)
  expect(handle.isUploading()).toBe(false)
})
