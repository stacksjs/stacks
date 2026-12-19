import { assertIsolatedOk, disposablePostgresUrl, runIsolated, withDisposableDatabase } from '@stacksjs/testing'
import { expect, test } from 'bun:test'
import { keysetPage } from '../src/keyset-pagination'

for (const dialect of ['sqlite', 'postgres'] as const) {
  test.skipIf(dialect === 'postgres' && !disposablePostgresUrl())(`${dialect}: keyset pages keep tied, nullable and joined rows reachable`, () => withDisposableDatabase(dialect, async (database) => {
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/keyset-pagination.ts`, {
      env: { ...database.env, APP_ENV: 'test' }, envFile: false, preload: [], timeoutMs: 20_000,
    }), 'keyset pages OK')
  }), 30_000)
}

// The database facade returns values on its synchronous path.
test('keyset pages accept an in-place query result', async () => {
  const query = {
    where() { return query }, orderBy() { return query },
    orderByRaw() { return query }, limit() { return query },
    execute() { return [{ id: 3 }, { id: 2 }, { id: 1 }] },
  }
  const first = await keysetPage(query, { order: [{ column: 'id' }], perPage: 2, scope: 'sync' })
  expect(first.data).toEqual([{ id: 3 }, { id: 2 }])
  expect(first.has_more).toBe(true)
  expect(first.next_cursor).toBeString()
})

function pageQuery(id: number | string | null) {
  return {
    where() { return this },
    orderBy() { return this },
    orderByRaw() { return this },
    limit() { return this },
    execute() { return [{ id }, { id: 1 }] },
  }
}

test('joined keyset columns need distinct projected keys', async () => {
  await expect(keysetPage(pageQuery(2), {
    order: [{ column: 'posts.id' }, { column: 'comments.id' }],
    perPage: 1,
    scope: 'joined',
  })).rejects.toThrow(/distinct/i)
})

test('keyset pages never issue a cursor too large to use on the next request', async () => {
  const options = { order: [{ column: 'id' }], perPage: 1, scope: 'large' }
  await expect(keysetPage(pageQuery('x'.repeat(6400)), options)).rejects.toThrow(/cursor/i)
})

test('a nullable cursor cannot resume against a non-nullable order', async () => {
  const options = { perPage: 1, scope: 'nullable' }
  const page = await keysetPage(pageQuery(null), { ...options, order: [{ column: 'id', nullable: true }] })
  const order = [{ column: 'id', nullable: false }]
  await expect(keysetPage(pageQuery(2), { ...options, order, cursor: page.next_cursor })).rejects.toThrow(/cursor/i)
  await expect(keysetPage(pageQuery(null), { ...options, order })).rejects.toThrow(/cursor/i)
})
