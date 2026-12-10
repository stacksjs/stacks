import assert from 'node:assert/strict'
import { db, ensureDatabaseConfigLoaded } from '@stacksjs/database/runtime'
import { schema } from '@stacksjs/validation'
import { defineModel } from '../../src/define-model'

await ensureDatabaseConfigLoaded()
await db.unsafe('CREATE TABLE index_builds (id INTEGER PRIMARY KEY)').execute()
await db.unsafe('CREATE TABLE source_releases (id INTEGER PRIMARY KEY)').execute()
await db.unsafe(`CREATE TABLE release_pins (
  build_id INTEGER NOT NULL REFERENCES index_builds(id),
  source_release_id INTEGER NOT NULL REFERENCES source_releases(id),
  note VARCHAR(50),
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  UNIQUE (build_id, source_release_id)
)`).execute()
await db.unsafe('INSERT INTO index_builds VALUES (1), (2)').execute()
await db.unsafe('INSERT INTO source_releases VALUES (1), (2), (3), (4)').execute()

defineModel({ name: 'SourceRelease', table: 'source_releases', attributes: {}, traits: { useTimestamps: false } })
defineModel({ name: 'ReleasePin', table: 'release_pins', attributes: { note: { validation: { rule: schema.string() } } } })
const IndexBuild = defineModel({
  name: 'IndexBuild',
  table: 'index_builds',
  attributes: {},
  traits: { useTimestamps: false },
  belongsToMany: {
    sourceReleases: {
      model: 'SourceRelease',
      through: 'ReleasePin',
      foreignKey: 'build_id',
      relatedKey: 'source_release_id',
      pivot: { timestamps: true, columns: { note: {} } },
    },
  },
})

const build = (await IndexBuild.find(1))!
const otherBuild = (await IndexBuild.find(2))!
const base = build.sourceReleases()
assert.equal(await base.attach({ 1: { note: 'first' } }), 1)
assert.equal(await base.attach([1, 1]), 0)
assert.equal(await otherBuild.sourceReleases().attach(1), 1)
assert.deepEqual((await base.syncWithoutDetaching([1, 2])).attached, [2])
const pins = await db.unsafe('SELECT * FROM release_pins WHERE build_id = 1 ORDER BY source_release_id').execute()
assert.equal(pins.length, 2)
assert.equal(pins[0]!.note, 'first')
assert.ok(pins.every(row => row.created_at && row.updated_at))

await assert.rejects(async () => base.sync([3, 999]))
const afterFailure = await db.unsafe('SELECT * FROM release_pins WHERE build_id = 1 ORDER BY source_release_id').execute()
assert.deepEqual(afterFailure, pins)
assert.throws(() => base.attach({ 4: { buildId: 2 } }), /cannot be written/)

const result = await base.sync({ 2: { note: 'updated' }, 3: {} })
assert.deepEqual(result.attached.map(Number), [3])
assert.deepEqual(result.detached.map(Number), [1])
assert.deepEqual(result.updated.map(Number), [2])
assert.deepEqual((await base.toggle([2, 4, 4])).attached.map(Number), [4])

// Eager-loaded rows preserve the collection property and expose the mutation
// handle separately. After the change the stale collection is discarded.
await build.load('sourceReleases')
assert.equal(build.getRelation('sourceReleases')?.length, 2)
assert.equal(await build.pivot('sourceReleases').detach(), 2)
assert.equal(build.getRelation('sourceReleases'), undefined)
const final = await db.unsafe('SELECT build_id, source_release_id FROM release_pins').execute()
assert.deepEqual(final.map(row => [Number(row.build_id), Number(row.source_release_id)]), [[2, 1]])

console.log('pivot writes OK')
