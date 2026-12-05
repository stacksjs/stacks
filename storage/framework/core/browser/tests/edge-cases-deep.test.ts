import { afterEach, describe, expect, it } from 'bun:test'
import { CSRF_COOKIE_NAME, readCsrfToken, withCsrfHeader } from '../src/composables/csrf'
import { describeResponseError, describeThrownError } from '../src/composables/request-error'
import { createModelGeometry, modelTransform, multiplyModelMatrices, parseBinaryModelStl, transformModelPoint } from '../src/model-viewer'
import { resolveApiBaseUrl, resolveApiUrl } from '../src/utils/api-url'
import { loop } from '../src/utils/base'
import { debounce } from '../src/utils/debounce'
import { batchInvoke, tap } from '../src/utils/function'
import { isTruthy, noNull, notNullish, notUndefined } from '../src/utils/guards'
import { lazy } from '../src/utils/lazy'
import { clamp, rand } from '../src/utils/math'
import { createControlledPromise, createPromiseLock, createSingletonPromise } from '../src/utils/promise'
import { customAlphabet, random, randomNonSecure } from '../src/utils/random'
import { calculateDelay, retry } from '../src/utils/retry'
import { throttle } from '../src/utils/throttle'
import { uploadInParts } from '../src/utils/uploads'

const originalApiUrl = (globalThis as Record<string, unknown>).__STACKS_API_URL__
const originalWindow = globalThis.window
const originalDocument = globalThis.document

afterEach(() => {
  if (originalApiUrl === undefined) delete (globalThis as Record<string, unknown>).__STACKS_API_URL__
  else (globalThis as Record<string, unknown>).__STACKS_API_URL__ = originalApiUrl
  if (originalWindow === undefined) delete (globalThis as Record<string, unknown>).window
  else globalThis.window = originalWindow
  if (originalDocument === undefined) delete (globalThis as Record<string, unknown>).document
  else globalThis.document = originalDocument
})

describe('@stacksjs/browser deep edge cases', () => {
  describe('CSRF cookie parsing and header injection', () => {
    it('returns raw token instead of throwing URIError on malformed percent-encoding', () => {
      expect(readCsrfToken('a=1; X-CSRF-Token=100%ZZ; b=2')).toBe('100%ZZ')
      expect(readCsrfToken('X-CSRF-Token=%E0%A4%A')).toBe('%E0%A4%A')
      expect(readCsrfToken('X-CSRF-Token=')).toBeNull()
      expect(readCsrfToken('X-CSRF-Token=hello%20world')).toBe('hello world')
    })

    it('preserves caller-supplied CSRF headers case-insensitively without duplicating', () => {
      const headers = withCsrfHeader({ 'x-csrf-token': 'caller-token' }, 'X-CSRF-Token=cookie-token')
      expect(headers).toEqual({ 'x-csrf-token': 'caller-token' })
      expect(headers[CSRF_COOKIE_NAME]).toBeUndefined()

      const injected = withCsrfHeader({ Accept: 'application/json' }, 'X-CSRF-Token=cookie-token')
      expect(injected).toEqual({ Accept: 'application/json', 'X-CSRF-Token': 'cookie-token' })
    })

    it('is SSR-safe when document is undefined', () => {
      delete (globalThis as Record<string, unknown>).document
      expect(readCsrfToken()).toBeNull()
      expect(withCsrfHeader({ A: '1' })).toEqual({ A: '1' })
    })
  })

  describe('random ID generation bounds and WebCrypto chunking', () => {
    it('returns empty string for zero, negative, and non-finite sizes without hanging or throwing', () => {
      for (const size of [0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(random(size)).toBe('')
        expect(randomNonSecure(size)).toBe('')
        expect(customAlphabet('abc', 5)(size)).toBe('')
      }
    })

    it('rejects empty alphabet in customAlphabet instead of infinite looping', () => {
      expect(() => customAlphabet('', 10)).toThrow(RangeError)
    })

    it('handles customAlphabet defaultSize=0 without infinite looping when given positive runtime size', () => {
      const gen = customAlphabet('ab', 0)
      expect(gen()).toBe('')
      const out = gen(8)
      expect(out).toHaveLength(8)
      expect(/^[ab]{8}$/.test(out)).toBe(true)
    })

    it('chunks WebCrypto getRandomValues above 65536 bytes without QuotaExceededError', () => {
      // Previously 600 * 128 = 76800 > 65536 threw QuotaExceededError
      const medium = random(600)
      expect(medium).toHaveLength(600)
      const large = random(70000)
      expect(large).toHaveLength(70000)
    })
  })

  describe('promise utilities (lock, singleton, controlled) and async loop', () => {
    it('createPromiseLock serializes work and wait() resolves cleanly even after rejected tasks', async () => {
      const lock = createPromiseLock()
      const order: string[] = []

      const first = lock.run(async () => {
        order.push('1-start')
        await Bun.sleep(10)
        order.push('1-fail')
        throw new Error('task 1 failed')
      })

      const second = lock.run(async () => {
        order.push('2-start')
        await Bun.sleep(5)
        order.push('2-done')
        return 'ok'
      })

      expect(lock.isWaiting()).toBe(true)
      await expect(first).rejects.toThrow('task 1 failed')
      await expect(second).resolves.toBe('ok')
      await lock.wait()
      expect(lock.isWaiting()).toBe(false)
      expect(order).toEqual(['1-start', '1-fail', '2-start', '2-done'])
    })

    it('createSingletonPromise clears cache on sync throw or async rejection and supports reset', async () => {
      let calls = 0
      const singleton = createSingletonPromise(async () => {
        calls++
        if (calls === 1) throw new Error('first fails')
        return `ok-${calls}`
      })

      await expect(singleton()).rejects.toThrow('first fails')
      expect(await singleton()).toBe('ok-2')
      expect(await singleton()).toBe('ok-2')
      expect(calls).toBe(2)

      await singleton.reset()
      expect(await singleton()).toBe('ok-3')
      expect(calls).toBe(3)
    })

    it('createControlledPromise resolves and rejects externally', async () => {
      const p1 = createControlledPromise<number>()
      p1.resolve(42)
      expect(await p1).toBe(42)

      const p2 = createControlledPromise<number>()
      p2.reject(new Error('nope'))
      await expect(p2).rejects.toThrow('nope')
    })

    it('loop awaits async callbacks sequentially and handles non-positive/non-finite counts', async () => {
      const seen: number[] = []
      await loop(3, async (i) => {
        await Bun.sleep(5)
        seen.push(i)
      })
      expect(seen).toEqual([0, 1, 2])

      await loop(-5, () => { seen.push(99) })
      await loop(Number.NaN, () => { seen.push(99) })
      expect(seen).toEqual([0, 1, 2])
    })
  })

  describe('debounce, throttle, retry, api-url, request-error, and uploads', () => {
    it('debounce flush and cancel settle pending promises cleanly', async () => {
      let count = 0
      const fn = debounce(async (x: number) => {
        count++
        return x * 2
      }, 50)

      const p1 = fn(3)
      const p2 = fn(5)
      const flushed = await fn.flush()
      expect(flushed).toBe(10)
      expect(await p1).toBe(10)
      expect(await p2).toBe(10)
      expect(count).toBe(1)

      const p3 = fn(7)
      fn.cancel()
      expect(await p3).toBe(10)
      expect(count).toBe(1)
    })

    it('throttle invokes leading, coalesces trailing, and cancel clears pending trailing call', async () => {
      const calls: number[] = []
      const fn = throttle((n: number) => calls.push(n), 25)
      fn(1)
      fn(2)
      fn(3)
      expect(calls).toEqual([1])
      await Bun.sleep(65)
      expect(calls).toEqual([1, 3])

      fn(4)
      fn(5)
      fn.cancel()
      await Bun.sleep(40)
      expect(calls).toEqual([1, 3, 4])
    })

    it('retry and calculateDelay reject invalid options and cap overflow delays', async () => {
      expect(() => calculateDelay(-1, 100, 2)).toThrow(RangeError)
      expect(() => calculateDelay(0, Number.NaN, 2)).toThrow(RangeError)
      expect(() => calculateDelay(0, 100, -1)).toThrow(RangeError)
      expect(calculateDelay(1000, 1000, 2, true)).toBe(2147483647)
      expect(calculateDelay(0, 0, 2, false)).toBe(0)

      await expect(retry(async () => 1, { retries: -1 })).rejects.toThrow(RangeError)
      await expect(retry(async () => 1, { retries: 1.5 })).rejects.toThrow(RangeError)
    })

    it('resolveApiBaseUrl and resolveApiUrl deduplicate /api and handle SSR without window', () => {
      delete (globalThis as Record<string, unknown>).__STACKS_API_URL__
      delete (globalThis as Record<string, unknown>).window
      expect(resolveApiBaseUrl()).toBe('/api')
      expect(resolveApiUrl('/api/users', '/api')).toBe('/api/users')
      expect(resolveApiUrl('/api', '/api')).toBe('/api/')
      expect(resolveApiUrl('posts', 'https://api.example.com/api///')).toBe('https://api.example.com/api/posts')
      expect(resolveApiUrl('https://other.test/x', '/api')).toBe('https://other.test/x')
    })

    it('describeResponseError and describeThrownError mask runtime defects and unhelpful labels', () => {
      const csrf = describeResponseError(403, { error: 'CSRF token mismatch' })
      expect(csrf.message).toContain('Refresh the page')
      expect(csrf.unexpected).toBe(false)

      const singleField = describeResponseError(422, { message: 'Validation failed', errors: { email: ['Email is invalid'] } })
      expect(singleField.message).toBe('Email is invalid')
      expect(singleField.fields).toEqual({ email: 'Email is invalid' })

      const defect = describeThrownError(new ReferenceError('auth is not defined'))
      expect(defect.unexpected).toBe(true)
      expect(defect.message).not.toContain('auth')

      const network = describeThrownError(new TypeError('Failed to fetch'))
      expect(network.unexpected).toBe(false)
      expect(network.message).toContain('Could not reach the server')
    })

    it('uploadInParts handles NaN concurrency/retries/retryDelay and out-of-range received indices safely', async () => {
      const uploadedParts: number[] = []
      const payload = new Blob(['abcdefghij']) // 10 bytes

      const session = await uploadInParts(payload, {
        endpoint: '/uploads/',
        concurrency: Number.NaN,
        retries: Number.NaN,
        retryDelay: Number.NaN,
        storage: null,
        transport: async (path, init) => {
          if (init.method === 'POST') {
            return Response.json({
              upload: {
                id: '0123456789abcdef0123456789abcdef',
                size: 10,
                partBytes: 5,
                parts: 2,
                received: [-1, 99], // bogus out-of-range indices from server
              },
            })
          }
          const match = /\/parts\/(\d+)$/.exec(path)
          if (match) uploadedParts.push(Number(match[1]))
          return new Response(null, { status: 204 })
        },
      })

      expect(uploadedParts.sort()).toEqual([0, 1])
      expect(session.received).toEqual([0, 1])
    })
  })

  describe('model-viewer geometry/STL validation and misc helpers', () => {
    it('validates STL headers, NaN coordinates, inline meshes, boxes, tubes, and cylinders', () => {
      expect(() => parseBinaryModelStl(new ArrayBuffer(10))).toThrow(/empty, truncated/)

      const buf = new ArrayBuffer(84 + 50)
      const view = new DataView(buf)
      view.setUint32(80, 1, true)
      view.setFloat32(84 + 12, Number.NaN, true)
      expect(() => parseBinaryModelStl(buf)).toThrow(/invalid coordinate/)

      expect(() => createModelGeometry({ kind: 'box', size: [1, 0, 1] })).toThrow(/positive/)
      expect(() => createModelGeometry({ kind: 'tube', outer: 5, inner: 5, length: 10 })).toThrow(/incompatible/)
      expect(() => createModelGeometry({ kind: 'cylinder', radius: 5, length: 10, segments: 4 })).toThrow(/incompatible/)
      expect(() => createModelGeometry({ kind: 'mesh', vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], triangles: [[0, 0, 1]] })).toThrow(/invalid triangle index/)

      const m = modelTransform([1, 2, 3], [0, 0, 90])
      const pt = transformModelPoint([1, 0, 0], m)
      expect(pt[0]).toBeCloseTo(1, 5)
      expect(pt[1]).toBeCloseTo(3, 5)
      expect(pt[2]).toBeCloseTo(3, 5)
      const identity = modelTransform()
      expect(multiplyModelMatrices(identity, m)).toEqual(m)
    })

    it('handles guards, lazy, clamp, rand, tap, and batchInvoke cleanly', () => {
      expect([1, null, undefined, 0, ''].filter(notNullish)).toEqual([1, 0, ''])
      expect([1, null, undefined].filter(noNull)).toEqual([1, undefined])
      expect([1, null, undefined].filter(notUndefined)).toEqual([1, null])
      expect([1, 0, '', 'x', false, null].filter(isTruthy)).toEqual([1, 'x'])

      let evals = 0
      const l = lazy(() => ++evals)
      expect(l.value).toBe(1)
      expect(l.value).toBe(1)
      expect(evals).toBe(1)

      expect(clamp(-5, 0, 10)).toBe(0)
      expect(clamp(50, 0, 10)).toBe(10)
      const r = rand(3, 3)
      expect(r).toBe(3)

      const ran: number[] = []
      batchInvoke([() => ran.push(1), null, undefined, () => ran.push(2)])
      expect(ran).toEqual([1, 2])
      expect(tap({ x: 1 }, obj => { obj.x = 2 })).toEqual({ x: 2 })
    })
  })
})
