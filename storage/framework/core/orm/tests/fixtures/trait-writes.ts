import assert from 'node:assert/strict'

// The taggable, categorizable and likeable writes against the tables the
// framework creates for them.
const { ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } } as never)
const { db, sqlHelpers } = await import('@stacksjs/database/runtime')
const tables = await import('../../../database/src/trait-tables')
const { createCategorizableMethods } = await import('../../src/traits/categorizable')
const { createLikeableMethods } = await import('../../src/traits/likeable')
const { createTaggableMethods } = await import('../../src/traits/taggable')

const sql = sqlHelpers('sqlite')
for (const statement of [tables.taggablesTableSql(sql), tables.categorizablesTableSql(sql), tables.categorizableModelsTableSql(sql), tables.likesTableSql(sql, 'posts_likes', 'post_id')])
  await db.unsafe(statement).execute()
for (const index of ['taggables_owner_slug_unique ON taggables (taggable_type, taggable_id, slug)', 'categorizables_owner_slug_unique ON categorizables (categorizable_type, categorizable_id, slug)', 'categorizable_models_owner_unique ON categorizable_models (category_id, categorizable_id, categorizable_type)'])
  await db.unsafe(`CREATE UNIQUE INDEX ${index}`).execute()

try {
  const posts = createTaggableMethods('posts')
  assert.equal((await posts.addTag(1, { name: 'Crème brûlée' })).slug, 'creme-brulee')
  // These all used to get the slug `-`, so the second one failed.
  const slugs = []
  for (const name of ['日本語', '한국어', '🎉', '🚀', 'C++', 'C#'])
    slugs.push((await posts.addTag(1, { name })).slug)
  assert.deepEqual(slugs.slice(0, 2), ['日本語', '한국어'])
  assert.match(slugs[2], /^[0-9a-f]{8}$/)
  assert.equal(slugs[4], 'c')
  assert.match(slugs[5], /^c-[0-9a-f]{8}$/)
  assert.equal(new Set(slugs).size, 6)

  const again = await posts.addTag(1, { name: 'C#' })
  assert.equal(again.slug, slugs[5], 'adding a tag twice returns the one it has')
  assert.equal(await posts.tagCount(1), 7)
  assert.equal((await posts.addTag(2, { name: 'C#' })).slug, 'c')

  const categories = createCategorizableMethods('posts')
  const news = await categories.addCategory(1, { name: 'Новости', description: 'daily' })
  assert.equal(news.slug, 'novosti')
  assert.equal((await categories.addCategory(1, { name: 'Новости' })).id, news.id, 'the same category twice is one link')
  assert.equal(await categories.categoryCount(1), 1)
  await categories.addCategory(2, { name: 'Новости' })
  const [plus, sharp] = [await categories.addCategory(2, { name: 'C++' }), await categories.addCategory(2, { name: 'C#' })]
  assert.notEqual(plus.id, sharp.id)
  assert.equal(await categories.categoryCount(2), 3)
  await assert.rejects(async () => categories.addCategory(1, { name: ' ' }), /non-empty/)

  const likes = createLikeableMethods('posts')
  const like = await likes.like(1, 7)
  assert.equal((await likes.like(1, 7)).id, like.id)
  assert.equal(await likes.likeCount(1), 1)

  // None of it may break a transaction it is part of.
  await db.transaction(async () => {
    await likes.like(1, 7)
    await posts.addTag(1, { name: 'C#' })
    await likes.like(2, 7)
  })
  assert.equal(await likes.likeCount(2), 1)
  console.log('trait writes OK')
}
finally {
  resetDatabaseConnection()
}
