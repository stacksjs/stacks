import { expect, test } from 'bun:test'
import { S3StorageAdapter } from '../src/adapters/s3'

function disk(prefix = '') {
  const keys = new Set(['photos/a.jpg', 'photos/deep/b.jpg', 'notes.txt', 'other/file.txt'])
  const client = {
    async listAllObjects(options: { prefix?: string }) {
      return [...keys].filter(key => key.startsWith(options.prefix ?? '')).map(Key => ({ Key }))
    },
    async deleteObjects(bucket: string, paths: string[]) {
      expect(bucket).toBe('assets')
      for (const path of paths) keys.delete(path)
    },
  }
  return { keys, adapter: new S3StorageAdapter(client as unknown as ConstructorParameters<typeof S3StorageAdapter>[0], { bucket: 'assets', prefix }) }
}

test('deleting the unprefixed S3 root removes every root object', async () => {
  const { keys, adapter } = disk()
  await adapter.deleteDirectory('')
  expect([...keys]).toEqual([])
})

test('deleting a prefixed S3 root preserves objects outside that directory', async () => {
  const { keys, adapter } = disk('photos/')
  await adapter.deleteDirectory('')
  expect([...keys].sort()).toEqual(['notes.txt', 'other/file.txt'])
})

test('a directory of more files than one request may name goes in several requests', async () => {
  const stored = Array.from({ length: 2001 }, (_, i) => ({ Key: `photos/${i}.jpg` }))
  const requests: string[][] = []
  const client = {
    listAllObjects: async () => stored,
    deleteObjects: async (_bucket: string, keys: string[]) => { requests.push(keys) },
  }
  const adapter = new S3StorageAdapter(client as unknown as ConstructorParameters<typeof S3StorageAdapter>[0], { bucket: 'assets' })
  await adapter.deleteDirectory('photos')
  expect(requests.map(keys => keys.length)).toEqual([1000, 1000, 1])
  expect(requests.flat()).toEqual(stored.map(object => object.Key))
})

test('only an answer that the file is not there means it does not exist', async () => {
  let head: () => Promise<unknown> = async () => null
  const client = { headObject: () => head() }
  const adapter = new S3StorageAdapter(client as unknown as ConstructorParameters<typeof S3StorageAdapter>[0], { bucket: 'assets' })
  const failWith = (message: string, extra: object) => async () => { throw Object.assign(new Error(message), extra) }

  expect(await adapter.fileExists('a.txt')).toBe(false)
  head = async () => ({ ContentLength: 1 })
  expect(await adapter.fileExists('a.txt')).toBe(true)
  head = failWith('AWS API Error (404): ', { statusCode: 404 })
  expect(await adapter.fileExists('a.txt')).toBe(false)
  head = failWith('AWS API Error (503): SlowDown', { statusCode: 503 })
  await expect(adapter.fileExists('a.txt')).rejects.toThrow('Could not check whether a.txt exists: AWS API Error (503)')
  // A 404 in the text of another failure is not a 404.
  head = failWith('connect ECONNREFUSED 10.0.0.1:4043', { code: 'ECONNREFUSED' })
  await expect(adapter.fileExists('a.txt')).rejects.toThrow('ECONNREFUSED')
  head = failWith('AWS API Error (403): ', { statusCode: 403 })
  await expect(adapter.fileExists('a.txt')).rejects.toThrow('s3:ListBucket')
})
