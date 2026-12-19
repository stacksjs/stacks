import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { configureOrm, getDatabase, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock, contextHasWritten, withRoutingContext } from '@stacksjs/database'
import { listen, off } from '@stacksjs/events'
import {
  clearMorphMap,
  defineModel,
  enumCast,
  handleDiscardedAttributeViolationUsing,
  handleLazyLoadingViolationUsing,
  handleMissingAttributeViolationUsing,
  InvalidEnumCastError,
  LazyLoadingViolationError,
  loadMissingRelations,
  loadRelations,
  massPrunable,
  MassAssignmentDiscardError,
  MissingAttributeError,
  Model,
  prunable,
  pruneAllModels,
  registerMorphMap,
  type CastsAttributes,
} from '../src'

enum OrderStatus {
  Pending = 'pending',
  Paid = 'paid',
  Cancelled = 'cancelled',
}

class AddressVO {
  constructor(public readonly street: string, public readonly city: string) {}
  toString() {
    return `${this.street}, ${this.city}`
  }
}

const AddressCast: CastsAttributes<AddressVO | null, AddressVO | null> = {
  get(_model, _key, _value, attributes) {
    if (!attributes.street && !attributes.city) return null
    return new AddressVO(String(attributes.street ?? ''), String(attributes.city ?? ''))
  },
  set(_model, _key, value) {
    if (!value) return { street: null, city: null }
    return { street: value.street, city: value.city }
  },
}

describe('ORM Eloquent parity suite', () => {
  let db: Database
  let releaseDbConfigLock: () => void

  const Author = defineModel({
    name: 'EpAuthor',
    table: 'ep_authors',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      firstName: { type: 'string', fillable: true },
      lastName: { type: 'string', fillable: true },
      email: { type: 'string', fillable: true },
      role: { type: 'string', fillable: true, default: 'member' },
      active: { type: 'number', fillable: true, default: 1 },
      secretNote: { type: 'string', guarded: true },
      street: { type: 'string', fillable: true },
      city: { type: 'string', fillable: true },
    },
    casts: {
      address: AddressCast,
    },
    get: {
      fullName: (m: any) => `${m.firstName} ${m.lastName}`,
      email: (m: any) => String(m.email ?? '').toUpperCase(),
    },
    scopes: {
      activeOnly: (q: any) => q.where('active', 1),
      withRole: (q: any, role: string) => q.where('role', role),
    },
    hasMany: { posts: 'EpPost', orders: 'EpOrder' },
    hasOne: { profile: 'EpProfile' },
    hasOneOfMany: {
      largestOrder: { model: 'EpOrder', aggregate: 'max', column: 'amount', foreignKey: 'author_id' },
    },
    latestOfMany: {
      latestOrder: { model: 'EpOrder', column: 'id', foreignKey: 'author_id' },
    },
    oldestOfMany: {
      firstOrder: { model: 'EpOrder', column: 'id', foreignKey: 'author_id' },
    },
    traits: { useTimestamps: true },
  } as const) as any

  const Profile = defineModel({
    name: 'EpProfile',
    table: 'ep_profiles',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      authorId: { type: 'number', fillable: true },
      bio: { type: 'string', fillable: true },
    },
    belongsTo: { author: { model: 'EpAuthor', foreignKey: 'author_id' } },
  } as const) as any

  const Post = defineModel({
    name: 'EpPost',
    table: 'ep_posts',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      authorId: { type: 'number', fillable: true },
      title: { type: 'string', fillable: true },
      status: { type: 'string', fillable: true, default: 'draft' },
      views: { type: 'number', fillable: true, default: 0 },
      reviewedAt: { type: 'string', fillable: true },
    },
    scopes: {
      published: (q: any) => q.where('status', 'published'),
      minViews: (q: any, n: number) => q.where('views', '>=', n),
    },
    belongsTo: { author: { model: 'EpAuthor', foreignKey: 'author_id' } },
    hasMany: { comments: { model: 'EpComment', foreignKey: 'post_id' } },
    morphToMany: { tags: { model: 'EpTag', name: 'taggable', table: 'ep_taggables' } },
    traits: { useTimestamps: true },
  } as const) as any

  const Video = defineModel({
    name: 'EpVideo',
    table: 'ep_videos',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      title: { type: 'string', fillable: true },
    },
    morphToMany: { tags: { model: 'EpTag', name: 'taggable', table: 'ep_taggables' } },
    traits: { useTimestamps: true },
  } as const) as any

  const Tag = defineModel({
    name: 'EpTag',
    table: 'ep_tags',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      name: { type: 'string', fillable: true },
    },
    morphedByMany: {
      posts: { model: 'EpPost', name: 'taggable', table: 'ep_taggables' },
      videos: { model: 'EpVideo', name: 'taggable', table: 'ep_taggables' },
    },
  } as const) as any

  const Comment = defineModel({
    name: 'EpComment',
    table: 'ep_comments',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      postId: { type: 'number', fillable: true },
      authorId: { type: 'number', fillable: true },
      body: { type: 'string', fillable: true },
      approved: { type: 'number', fillable: true, default: 1 },
    },
    belongsTo: {
      post: { model: 'EpPost', foreignKey: 'post_id' },
      author: { model: 'EpAuthor', foreignKey: 'author_id' },
    },
    touches: ['post'],
    traits: { useTimestamps: true },
  } as const) as any

  const MorphComment = defineModel({
    name: 'EpMorphComment',
    table: 'ep_morph_comments',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      commentableType: { type: 'string', fillable: true },
      commentableId: { type: 'number', fillable: true },
      body: { type: 'string', fillable: true },
    },
    morphTo: ['commentable'],
    touches: ['commentable'],
    traits: { useTimestamps: true },
  } as const) as any

  const Order = defineModel({
    name: 'EpOrder',
    table: 'ep_orders',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      authorId: { type: 'number', fillable: true },
      amount: { type: 'number', fillable: true },
      status: { type: 'string', fillable: true },
    },
    casts: {
      status: { type: 'enum', values: OrderStatus },
    },
    belongsTo: { author: { model: 'EpAuthor', foreignKey: 'author_id' } },
  } as const) as any

  const PruneItem = defineModel({
    name: 'EpPruneItem',
    table: 'ep_prune_items',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      label: { type: 'string', fillable: true },
      createdAt: { type: 'string', fillable: true },
    },
    traits: {
      observe: true,
      prunable: { olderThanDays: 30, column: 'created_at' },
    },
  } as const) as any

  beforeAll(async () => {
    releaseDbConfigLock = await acquireDbConfigLock()
    configureOrm({ database: ':memory:' })
    db = getDatabase()

    db.run(`CREATE TABLE ep_authors (
      uuid TEXT,
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      first_name TEXT,
      last_name TEXT,
      email TEXT UNIQUE,
      role TEXT,
      active INTEGER DEFAULT 1,
      secret_note TEXT,
      street TEXT,
      city TEXT DEFAULT 'Unknown',
      created_at TEXT,
      updated_at TEXT
    )`)
    db.run(`CREATE TABLE ep_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      author_id INTEGER,
      bio TEXT
    )`)
    db.run(`CREATE TABLE ep_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      author_id INTEGER,
      title TEXT,
      status TEXT,
      views INTEGER DEFAULT 0,
      reviewed_at TEXT,
      created_at TEXT,
      updated_at TEXT
    )`)
    db.run(`CREATE TABLE ep_videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      created_at TEXT,
      updated_at TEXT
    )`)
    db.run(`CREATE TABLE ep_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT
    )`)
    db.run(`CREATE TABLE ep_taggables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ep_tag_id INTEGER,
      taggable_id INTEGER,
      taggable_type TEXT
    )`)
    db.run(`CREATE TABLE ep_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER,
      author_id INTEGER,
      body TEXT,
      approved INTEGER DEFAULT 1,
      created_at TEXT,
      updated_at TEXT
    )`)
    db.run(`CREATE TABLE ep_morph_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      commentable_type TEXT,
      commentable_id INTEGER,
      body TEXT,
      created_at TEXT,
      updated_at TEXT
    )`)
    db.run(`CREATE TABLE ep_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      author_id INTEGER,
      amount INTEGER,
      status TEXT
    )`)
    db.run(`CREATE TABLE ep_prune_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT,
      created_at TEXT
    )`)
  })

  beforeEach(() => {
    for (const table of [
      'ep_authors', 'ep_profiles', 'ep_posts', 'ep_videos', 'ep_tags',
      'ep_taggables', 'ep_comments', 'ep_morph_comments', 'ep_orders', 'ep_prune_items',
    ]) {
      db.run(`DELETE FROM ${table}`)
    }
    Author.removeGlobalScope('active')
    Author.removeGlobalScope('admins')
    Model.shouldBeStrict(false)
    handleLazyLoadingViolationUsing(null)
    handleMissingAttributeViolationUsing(null)
    handleDiscardedAttributeViolationUsing(null)
    clearMorphMap()
  })

  afterEach(() => {
    Model.shouldBeStrict(false)
    handleLazyLoadingViolationUsing(null)
    handleMissingAttributeViolationUsing(null)
    handleDiscardedAttributeViolationUsing(null)
  })

  afterAll(() => {
    releaseOrm()
    releaseDbConfigLock()
  })

  async function seedGraph() {
    const ada = await Author.create({ firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', role: 'admin', active: 1 })
    const grace = await Author.create({ firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com', role: 'member', active: 1 })
    const inactive = await Author.create({ firstName: 'Idle', lastName: 'User', email: 'idle@example.com', role: 'member', active: 0 })

    await Profile.create({ authorId: ada.id, bio: 'First programmer' })

    const p1 = await Post.create({ authorId: ada.id, title: 'Notes on Engine', status: 'published', views: 100 })
    const p2 = await Post.create({ authorId: ada.id, title: 'Draft Spec', status: 'draft', views: 10 })
    const p3 = await Post.create({ authorId: grace.id, title: 'Compilers 101', status: 'published', views: 250 })

    const c1 = await Comment.create({ postId: p1.id, authorId: grace.id, body: 'Brilliant!', approved: 1 })
    const c2 = await Comment.create({ postId: p1.id, authorId: ada.id, body: 'Pending moderation', approved: 0 })
    const c3 = await Comment.create({ postId: p3.id, authorId: ada.id, body: 'Love COBOL', approved: 1 })

    return { ada, grace, inactive, p1, p2, p3, c1, c2, c3 }
  }

  describe('local scopes', () => {
    it('supports Model.scope(name, ...args), dynamic Model.<scope>(), and chained builder scopes', async () => {
      await seedGraph()

      const viaScope = await Post.scope('published').get()
      expect(viaScope.map((p: any) => p.title).sort()).toEqual(['Compilers 101', 'Notes on Engine'])

      const viaDynamic = await Post.published().minViews(150).get()
      expect(viaDynamic.map((p: any) => p.title)).toEqual(['Compilers 101'])

      const chainedFromWhere = await Author.where('active', 1).withRole('admin').get()
      expect(chainedFromWhere.map((a: any) => a.firstName)).toEqual(['Ada'])
    })
  })

  describe('global scopes', () => {
    it('applies global scopes automatically and supports withoutGlobalScope / withoutGlobalScopes', async () => {
      await seedGraph()

      Author.addGlobalScope('active', (q: any) => q.where('active', 1))
      expect(Object.keys(Author.getGlobalScopes())).toEqual(['active'])

      expect((await Author.all()).length).toBe(2)
      expect(await Author.count()).toBe(2)

      Author.addGlobalScope('admins', (q: any) => q.where('role', 'admin'))
      expect((await Author.all()).map((a: any) => a.firstName)).toEqual(['Ada'])

      // Exclude one global scope
      expect((await Author.withoutGlobalScope('admins').get()).length).toBe(2)

      // Exclude a list of global scopes
      expect((await Author.withoutGlobalScopes(['active', 'admins']).get()).length).toBe(3)

      // Exclude all global scopes
      expect((await Author.withoutGlobalScopes().get()).length).toBe(3)
    })
  })

  describe('constrained & nested dot-path with()', () => {
    it('loads nested dot paths and constrained eager loads in batches', async () => {
      const { ada } = await seedGraph()

      // Nested dot path: User -> posts -> comments -> author
      const users = await Author.where('id', ada.id).with(['posts.comments.author', 'profile']).get()
      expect(users).toHaveLength(1)
      expect(users[0].profile.bio).toBe('First programmer')
      expect(users[0].posts).toHaveLength(2)
      const p1 = users[0].posts.find((p: any) => p.title === 'Notes on Engine')
      expect(p1.comments).toHaveLength(2)
      const graceComment = p1.comments.find((c: any) => c.body === 'Brilliant!')
      expect(graceComment.author.firstName).toBe('Grace')

      // Constrained eager load
      const withPublishedOnly = await Author.where('id', ada.id).with({
        posts: (q: any) => q.where('status', 'published').orderBy('id', 'desc'),
      }).get()
      expect(withPublishedOnly[0].posts).toHaveLength(1)
      expect(withPublishedOnly[0].posts[0].title).toBe('Notes on Engine')

      // Nested constrained eager load
      const withApprovedComments = await Author.where('id', ada.id).with({
        'posts.comments': (q: any) => q.where('approved', 1),
      }).get()
      const constrainedP1 = withApprovedComments[0].posts.find((p: any) => p.title === 'Notes on Engine')
      expect(constrainedP1.comments).toHaveLength(1)
      expect(constrainedP1.comments[0].body).toBe('Brilliant!')
    })
  })

  describe('relation aggregates (withCount, withSum, withAvg, withMin, withMax, withExists)', () => {
    it('computes all relation aggregates and attaches properties to instances', async () => {
      await seedGraph()

      const authors = await Author
        .withCount('posts')
        .withCount({ 'posts as published_posts_count': (q: any) => q.where('status', 'published') })
        .withSum('posts', 'views')
        .withAvg('posts', 'views')
        .withMin('posts', 'views')
        .withMax('posts', 'views')
        .withExists('posts')
        .withExists({ 'posts as has_viral_post': (q: any) => q.where('views', '>=', 200) })
        .orderBy('id', 'asc')
        .get()

      const [ada, grace, inactive] = authors
      expect(ada.posts_count).toBe(2)
      expect(ada.published_posts_count).toBe(1)
      expect(ada.posts_sum_views).toBe(110)
      expect(ada.posts_avg_views).toBe(55)
      expect(ada.posts_min_views).toBe(10)
      expect(ada.posts_max_views).toBe(100)
      expect(ada.posts_exists).toBe(true)
      expect(ada.has_viral_post).toBe(false)

      expect(grace.posts_count).toBe(1)
      expect(grace.has_viral_post).toBe(true)

      expect(inactive.posts_count).toBe(0)
      expect(inactive.posts_sum_views).toBeNull()
      expect(inactive.posts_exists).toBe(false)
    })
  })

  describe('relationship existence queries', () => {
    it('supports has, doesntHave, whereHas, whereDoesntHave, orWhereHas, orWhereDoesntHave', async () => {
      await seedGraph()

      expect((await Author.has('posts').get()).map((a: any) => a.firstName).sort()).toEqual(['Ada', 'Grace'])
      expect((await Author.has('posts', '>=', 2).get()).map((a: any) => a.firstName)).toEqual(['Ada'])
      expect((await Author.doesntHave('posts').get()).map((a: any) => a.firstName)).toEqual(['Idle'])

      expect((await Author.whereHas('posts', (q: any) => q.where('views', '>', 200)).get()).map((a: any) => a.firstName)).toEqual(['Grace'])
      expect((await Author.whereDoesntHave('posts', (q: any) => q.where('status', 'draft')).get()).map((a: any) => a.firstName).sort()).toEqual(['Grace', 'Idle'])

      const orRes = await Author
        .whereHas('posts', (q: any) => q.where('views', '>', 200))
        .orWhereHas('profile')
        .get()
      expect(orRes.map((a: any) => a.firstName).sort()).toEqual(['Ada', 'Grace'])

      const orDoesnt = await Author
        .where('role', 'admin')
        .orWhereDoesntHave('posts')
        .get()
      expect(orDoesnt.map((a: any) => a.firstName).sort()).toEqual(['Ada', 'Idle'])

      // Nested dot-path whereHas
      const withApproved = await Author.whereHas('posts.comments', (q: any) => q.where('body', 'Love COBOL')).get()
      expect(withApproved.map((a: any) => a.firstName)).toEqual(['Grace'])
    })
  })

  describe('lazy eager loading (load, loadMissing, loadRelations, loadMissingRelations)', () => {
    it('loads missing relations without clobbering already-loaded relations', async () => {
      const { ada } = await seedGraph()

      const loaded = await Author.find(ada.id)
      await loaded.load({ posts: (q: any) => q.where('status', 'published') })
      expect(loaded.posts).toHaveLength(1)

      // loadMissing must NOT overwrite `posts`, but MUST load nested `posts.comments` and `profile`
      await loaded.loadMissing(['posts.comments', 'profile'])
      expect(loaded.posts).toHaveLength(1)
      expect(loaded.posts[0].comments).toHaveLength(2)
      expect(loaded.profile.bio).toBe('First programmer')

      // Batch helpers on array of instances
      const allAuthors = await Author.orderBy('id', 'asc').get()
      await loadRelations(allAuthors, 'posts')
      expect(allAuthors[0].posts).toHaveLength(2)
      expect(allAuthors[1].posts).toHaveLength(1)
      await loadMissingRelations(allAuthors, ['posts', 'profile'])
      expect(allAuthors[0].profile.bio).toBe('First programmer')
      expect(allAuthors[1].profile).toBeNull()
    })
  })

  describe('polymorphic relations & hasOneOfMany / latestOfMany / oldestOfMany', () => {
    it('batch-loads morphTo across mixed target models and supports morphMap', async () => {
      const { p1 } = await seedGraph()
      const video = await Video.create({ title: 'Intro to Bun' })

      registerMorphMap({ video: 'EpVideo' })
      await MorphComment.create({ commentableType: 'EpPost', commentableId: p1.id, body: 'On post' })
      await MorphComment.create({ commentableType: 'video', commentableId: video.id, body: 'On video' })

      const comments = await MorphComment.with('commentable').orderBy('id', 'asc').get()
      expect(comments).toHaveLength(2)
      expect(comments[0].commentable.title).toBe('Notes on Engine')
      expect(comments[1].commentable.title).toBe('Intro to Bun')
    })

    it('eager-loads morphToMany and morphedByMany and supports whereHas/withCount', async () => {
      const { p1, p2 } = await seedGraph()
      const video = await Video.create({ title: 'TypeScript Tips' })
      const tsTag = await Tag.create({ name: 'typescript' })
      const dbTag = await Tag.create({ name: 'database' })

      db.run('INSERT INTO ep_taggables (ep_tag_id, taggable_id, taggable_type) VALUES (?, ?, ?)', [tsTag.id, p1.id, 'EpPost'])
      db.run('INSERT INTO ep_taggables (ep_tag_id, taggable_id, taggable_type) VALUES (?, ?, ?)', [dbTag.id, p1.id, 'EpPost'])
      db.run('INSERT INTO ep_taggables (ep_tag_id, taggable_id, taggable_type) VALUES (?, ?, ?)', [tsTag.id, video.id, 'EpVideo'])

      const postsWithTags = await Post.whereIn('id', [p1.id, p2.id]).with('tags').withCount('tags').orderBy('id', 'asc').get()
      expect(postsWithTags[0].tags.map((t: any) => t.name).sort()).toEqual(['database', 'typescript'])
      expect(postsWithTags[0].tags_count).toBe(2)
      expect(postsWithTags[1].tags).toEqual([])
      expect(postsWithTags[1].tags_count).toBe(0)

      const tagWithTargets = await Tag.where('id', tsTag.id).with(['posts', 'videos']).first()
      expect(tagWithTargets.posts.map((p: any) => p.title)).toEqual(['Notes on Engine'])
      expect(tagWithTargets.videos.map((v: any) => v.title)).toEqual(['TypeScript Tips'])

      const taggedPosts = await Post.whereHas('tags', (q: any) => q.where('name', 'typescript')).get()
      expect(taggedPosts.map((p: any) => p.id)).toEqual([p1.id])
    })

    it('eager-loads hasOneOfMany, latestOfMany, and oldestOfMany via SQL aggregate subqueries', async () => {
      const { ada, grace } = await seedGraph()
      const o1 = await Order.create({ authorId: ada.id, amount: 50, status: OrderStatus.Paid })
      const o2 = await Order.create({ authorId: ada.id, amount: 500, status: OrderStatus.Paid })
      const o3 = await Order.create({ authorId: ada.id, amount: 120, status: OrderStatus.Pending })

      const authors = await Author.whereIn('id', [ada.id, grace.id]).with(['latestOrder', 'firstOrder', 'largestOrder']).orderBy('id', 'asc').get()
      expect(authors[0].firstOrder.id).toBe(o1.id)
      expect(authors[0].latestOrder.id).toBe(o3.id)
      expect(authors[0].largestOrder.id).toBe(o2.id)
      expect(authors[0].largestOrder.amount).toBe(500)

      expect(authors[1].latestOrder).toBeNull()
      expect(authors[1].firstOrder).toBeNull()
      expect(authors[1].largestOrder).toBeNull()
    })
  })

  describe('chunkById, lazy, lazyById, and upsert', () => {
    const BareAuthor = defineModel({
      name: 'EpBareAuthor',
      table: 'ep_authors',
      attributes: { email: { fillable: true }, city: { fillable: true } },
    } as const)

    it('inserts consecutive default-only rows and distinguishes undefined from null', async () => {
      const rows = [{ city: 'Bonn' }, {}, {}, { city: undefined }, { city: null }]
      expect(await BareAuthor.insertOrIgnore(rows)).toBe(5)
      expect(BareAuthor.orderBy('id', 'asc').pluck('city')).toEqual(['Bonn', 'Unknown', 'Unknown', 'Unknown', null])
    })

    it('upserts default-only rows without overwriting a conflicting city with undefined', async () => {
      await BareAuthor.upsert([{ email: 'a@test.dev', city: 'Bonn' }], 'email')
      await BareAuthor.upsert([{ email: 'a@test.dev', city: undefined }, {}, { city: undefined }, { city: null }], 'email')
      expect(BareAuthor.orderBy('id', 'asc').pluck('city')).toEqual(['Bonn', 'Unknown', 'Unknown', null])
    })

    it('uses database defaults for omitted columns in mixed insertOrIgnore rows', async () => {
      await Author.insertOrIgnore([{ email: 'a@test.dev', city: 'Bonn' }, { email: 'b@test.dev' }])
      expect(Author.where('email', 'b@test.dev').first().city).toBe('Unknown')
    })

    it('retains the existing UUID on a natural-key conflict', async () => {
      const Writer = defineModel({
        name: 'EpWriter',
        table: 'ep_authors',
        traits: { useUuid: true },
        attributes: { email: { fillable: true }, city: { fillable: true } },
      } as const)
      await Writer.upsert([{ email: 'writer@test.dev', city: 'Rome' }], 'email')
      const original = Writer.first()?.uuid
      expect(original).toBeTruthy()
      await Writer.upsert([{ email: 'writer@test.dev', city: 'Milan' }], 'email')
      expect(Writer.first()?.uuid).toBe(original)
    })

    it('distinguishes omitted columns from explicit nulls in a mixed upsert', async () => {
      const one = await Author.create({ email: 'one@test.dev', city: 'London' })
      const two = await Author.create({ email: 'two@test.dev', city: 'Paris' })
      await Author.upsert([{ email: 'one@test.dev', firstName: 'New' }, { email: 'two@test.dev', city: null }], 'email')
      expect(Author.find(one.id).city).toBe('London')
      expect(Author.find(two.id).city).toBeNull()
    })

    it('keeps stored attributes when an upsert omits columns with declared defaults', async () => {
      const author = await Author.create({ email: 'existing@test.dev', role: 'editor', active: 0 })
      await Author.upsert([{ email: 'existing@test.dev', firstName: 'Revised' }], 'email')
      const updated = Author.find(author.id)
      expect(updated.firstName).toBe('Revised')
      expect(updated.role).toBe('editor')
      expect(updated.active).toBe(0)
    })

    it('rolls back earlier upsert chunks when a later row fails', async () => {
      db.run("CREATE TRIGGER reject_bad_author BEFORE INSERT ON ep_authors WHEN NEW.email = 'bad' BEGIN SELECT RAISE(ABORT, 'invalid author'); END")
      try {
        const rows = Array.from({ length: 300 }, (_, index) => ({ email: String(index) }))
        await expect(Author.upsert([...rows, { email: 'bad' }], 'email')).rejects.toThrow(/invalid author/)
        expect(Author.count()).toBe(0)
      }
      finally {
        db.run('DROP TRIGGER reject_bad_author')
      }
    })

    it('iterates with chunkById (including early stop), lazy, and lazyById', async () => {
      for (let i = 1; i <= 5; i++) {
        await Author.create({ firstName: `User${i}`, lastName: 'Test', email: `u${i}@example.com`, active: 1 })
      }

      const chunks: number[][] = []
      const completed = await Author.chunkById(2, (rows: any[]) => {
        chunks.push(rows.map(r => r.id))
      })
      expect(completed).toBe(true)
      expect(chunks.map(c => c.length)).toEqual([2, 2, 1])

      let stoppedAfter = 0
      const halted = await Author.chunkById(2, () => {
        stoppedAfter++
        return false
      })
      expect(halted).toBe(false)
      expect(stoppedAfter).toBe(1)

      const viaLazy: string[] = []
      for await (const row of Author.orderBy('id', 'desc').lazy(2)) {
        viaLazy.push(row.firstName)
      }
      expect(viaLazy).toEqual(['User5', 'User4', 'User3', 'User2', 'User1'])

      const viaLazyById: string[] = []
      for await (const row of Author.where('active', 1).lazyById(2)) {
        viaLazyById.push(row.firstName)
      }
      expect(viaLazyById).toEqual(['User1', 'User2', 'User3', 'User4', 'User5'])
    })

    it('upserts rows on unique conflict with default and explicit updateColumns', async () => {
      await Author.upsert(
        [
          { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', role: 'member' },
          { firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com', role: 'member' },
        ],
        'email',
      )
      expect(await Author.count()).toBe(2)

      // Update role on existing email + insert a third row
      await Author.upsert(
        [
          { firstName: 'Ada', lastName: 'Byron', email: 'ada@example.com', role: 'admin' },
          { firstName: 'Alan', lastName: 'Turing', email: 'alan@example.com', role: 'admin' },
        ],
        ['email'],
        ['role'],
      )
      expect(await Author.count()).toBe(3)
      const ada = await Author.where('email', 'ada@example.com').first()
      expect(ada.role).toBe('admin')
      // lastName was NOT in updateColumns, so it remains 'Lovelace'
      expect(ada.lastName).toBe('Lovelace')
    })
  })

  describe('touch() & parent timestamp touching (touches)', () => {
    it('touches own timestamp column and cascades to parent belongsTo & morphTo models', async () => {
      const { ada, p1 } = await seedGraph()
      db.run('UPDATE ep_posts SET updated_at = ? WHERE id = ?', ['2020-01-01 00:00:00', p1.id])

      // Direct touch() on custom attribute + updated_at
      const post = await Post.find(p1.id)
      await post.touch('reviewed_at')
      expect(post.reviewedAt).toBeTruthy()
      const freshPost = db.query('SELECT reviewed_at FROM ep_posts WHERE id = ?').get(p1.id) as any
      expect(freshPost.reviewed_at).toBe(post.reviewedAt)

      // Reset updated_at and create a child Comment with touches: ['post']
      db.run('UPDATE ep_posts SET updated_at = ? WHERE id = ?', ['2020-01-01 00:00:00', p1.id])
      const comment = await Comment.create({ postId: p1.id, authorId: ada.id, body: 'Triggers parent touch' })
      const afterCreate = db.query('SELECT updated_at FROM ep_posts WHERE id = ?').get(p1.id) as any
      expect(afterCreate.updated_at).not.toBe('2020-01-01 00:00:00')

      // Reset again and update child -> touches parent
      db.run('UPDATE ep_posts SET updated_at = ? WHERE id = ?', ['2020-01-01 00:00:00', p1.id])
      await Comment.update(comment.id, { body: 'Edited' })
      const afterUpdate = db.query('SELECT updated_at FROM ep_posts WHERE id = ?').get(p1.id) as any
      expect(afterUpdate.updated_at).not.toBe('2020-01-01 00:00:00')

      // Reset again and delete child -> touches parent
      db.run('UPDATE ep_posts SET updated_at = ? WHERE id = ?', ['2020-01-01 00:00:00', p1.id])
      await Comment.delete(comment.id)
      const afterDelete = db.query('SELECT updated_at FROM ep_posts WHERE id = ?').get(p1.id) as any
      expect(afterDelete.updated_at).not.toBe('2020-01-01 00:00:00')

      // MorphTo parent touching
      const video = await Video.create({ title: 'Demo' })
      db.run('UPDATE ep_videos SET updated_at = ? WHERE id = ?', ['2020-01-01 00:00:00', video.id])
      await MorphComment.create({ commentableType: 'EpVideo', commentableId: video.id, body: 'Nice video' })
      const videoAfter = db.query('SELECT updated_at FROM ep_videos WHERE id = ?').get(video.id) as any
      expect(videoAfter.updated_at).not.toBe('2020-01-01 00:00:00')
    })
  })

  describe('direct property access for get: accessors', () => {
    it('invokes definition.get accessors on direct property access without breaking serialization', async () => {
      const { ada } = await seedGraph()
      const fresh = await Author.find(ada.id)

      expect(fresh.fullName).toBe('Ada Lovelace')
      // Self-transforming accessor does not infinitely recurse
      expect(fresh.email).toBe('ADA@EXAMPLE.COM')
      expect('fullName' in fresh).toBe(true)
      // Serialization stays on real DB columns
      expect(Object.keys(fresh)).not.toContain('fullName')
      expect(Object.keys({ ...fresh })).not.toContain('fullName')
    })
  })

  describe('dirty & persisted change tracking (getDirty, wasChanged, getChanges)', () => {
    it('distinguishes unpersisted getDirty() from post-save wasChanged() / getChanges()', async () => {
      const { ada } = await seedGraph()
      const user = await Author.find(ada.id)

      expect(user.getDirty()).toEqual({})
      expect(user.wasChanged()).toBe(false)
      expect(user.getChanges()).toEqual({})

      user.firstName = 'Augusta'
      expect(user.getDirty()).toEqual({ first_name: 'Augusta' })
      expect(user.wasChanged()).toBe(false)

      await user.save()
      expect(user.getDirty()).toEqual({})
      expect(user.wasChanged()).toBe(true)
      expect(user.wasChanged('firstName')).toBe(true)
      expect(user.wasChanged('first_name')).toBe(true)
      expect(user.wasChanged('lastName')).toBe(false)
      expect(user.wasChanged(['lastName', 'firstName'])).toBe(true)
      expect(user.getChanges()).toEqual({ first_name: 'Augusta' })

      // Subsequent update overwrites persisted changes snapshot
      await user.update({ role: 'owner' })
      expect(user.wasChanged('role')).toBe(true)
      expect(user.wasChanged('firstName')).toBe(false)
    })
  })

  describe('multi-attribute value object casts & enum casts', () => {
    it('reads and writes multi-attribute CastsAttributes value objects', async () => {
      const created = await Author.create({
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'vo@example.com',
        address: new AddressVO('10 Downing St', 'London'),
      })
      const loaded = await Author.find(created.id)
      expect(loaded.address).toBeInstanceOf(AddressVO)
      expect(loaded.address.street).toBe('10 Downing St')
      expect(loaded.address.city).toBe('London')

      loaded.address = new AddressVO('221B Baker St', 'London')
      await loaded.save()

      const raw = db.query('SELECT street, city FROM ep_authors WHERE id = ?').get(created.id) as any
      expect(raw).toEqual({ street: '221B Baker St', city: 'London' })
    })

    it('validates enum casts on write and read', async () => {
      const { ada } = await seedGraph()
      const order = await Order.create({ authorId: ada.id, amount: 99, status: OrderStatus.Paid })
      expect(order.status).toBe(OrderStatus.Paid)

      expect(() => Order.create({ authorId: ada.id, amount: 10, status: 'bogus' })).toThrow(InvalidEnumCastError)

      const loaded = await Order.find(order.id)
      expect(() => { loaded.status = 'invalid_status' }).toThrow(InvalidEnumCastError)

      // Helper enumCast() produces valid enum cast definition
      const def = enumCast(['draft', 'published'] as const)
      expect(def.type).toBe('enum')
      expect(def.values).toEqual(['draft', 'published'])
    })
  })

  describe('strict mode toggles', () => {
    it('prevents lazy loading, missing attribute access, and silently discarding attributes', async () => {
      const { ada } = await seedGraph()
      const user = await Author.find(ada.id)

      Model.shouldBeStrict(true)

      // 1. Lazy loading violation on unloaded relation
      expect(() => user.posts).toThrow(LazyLoadingViolationError)

      // Once eager-loaded, access succeeds cleanly
      await user.load('posts')
      expect(user.posts).toHaveLength(2)

      // Custom lazy loading violation handler
      const lazyViolations: string[] = []
      handleLazyLoadingViolationUsing((_m, rel) => lazyViolations.push(rel))
      expect(user.profile).toBeUndefined()
      expect(lazyViolations).toEqual(['profile'])

      // 2. Missing attribute violation
      expect(() => user.nonExistentColumn).toThrow(MissingAttributeError)

      const missingViolations: string[] = []
      handleMissingAttributeViolationUsing((_m, key) => missingViolations.push(key))
      expect(user.totallyMissing).toBeUndefined()
      expect(missingViolations).toEqual(['totallyMissing'])

      // 3. Silently discarding attributes on fill()
      expect(() => user.fill({ firstName: 'Ok', secretNote: 'guarded!' })).toThrow(MassAssignmentDiscardError)
    })
  })

  describe('prunable, massPrunable, and pruneAllModels', () => {
    it('prunable() chunks and fires pruning() + model events while massPrunable() skips them', async () => {
      const now = new Date().toISOString()
      for (const [label, createdAt] of [
        ['old-1', '2020-01-01T00:00:00.000Z'],
        ['old-2', '2020-01-02T00:00:00.000Z'],
        ['old-3', '2020-01-03T00:00:00.000Z'],
        ['fresh', now],
      ]) {
        await PruneItem.create({ label, createdAt })
      }

      const prunedLabels: string[] = []
      const deletingEvents: string[] = []
      const deletedEvents: string[] = []
      const onDeleting = (m: any) => { deletingEvents.push(String(m?.label ?? m?._attributes?.label ?? '')) }
      const onDeleted = (m: any) => { deletedEvents.push(String(m?.label ?? '')) }
      listen('eppruneitem:deleting' as never, onDeleting as never)
      listen('eppruneitem:deleted' as never, onDeleted as never)

      try {
        // Pretend mode counts without deleting
        const preview = await pruneAllModels({ models: [PruneItem], pretend: true })
        expect(preview.totalPruned).toBe(3)
        expect(await PruneItem.count()).toBe(4)

        // Real prunable() in chunks of 2 fires callback & events
        const deleted = await prunable(PruneItem, {
          olderThanDays: 30,
          chunkSize: 2,
          pruning: (record: any) => { prunedLabels.push(record.label) },
        })
        expect(deleted).toBe(3)
        expect(prunedLabels.sort()).toEqual(['old-1', 'old-2', 'old-3'])
        expect(deletingEvents).toHaveLength(3)
        expect(deletedEvents).toHaveLength(3)
        expect(await PruneItem.count()).toBe(1)

        // Seed again and verify massPrunable() skips events
        prunedLabels.length = 0
        deletingEvents.length = 0
        deletedEvents.length = 0
        await PruneItem.create({ label: 'mass-1', createdAt: '2020-01-01T00:00:00.000Z' })
        await PruneItem.create({ label: 'mass-2', createdAt: '2020-01-02T00:00:00.000Z' })

        const massResult = await pruneAllModels({ models: [PruneItem], mass: true })
        expect(massResult.totalPruned).toBe(2)
        expect(massResult.results[0]!.mass).toBe(true)
        expect(deletingEvents).toHaveLength(0)
        expect(deletedEvents).toHaveLength(0)
        expect(await massPrunable(PruneItem, { olderThanDays: 30 })).toBe(0)
      }
      finally {
        off('eppruneitem:deleting' as never, onDeleting as never)
        off('eppruneitem:deleted' as never, onDeleted as never)
      }
    })
  })

  describe('read-replica & write-connection routing helpers', () => {
    it('exposes onWriteConnection / useReadReplica and marks sticky-write context on ORM writes', async () => {
      const { ada } = await seedGraph()

      const primaryRow = await Author.onWriteConnection().where('id', ada.id).first()
      expect(primaryRow.firstName).toBe('Ada')

      const replicaRow = await Author.useReadReplica().where('id', ada.id).first()
      expect(replicaRow.firstName).toBe('Ada')

      await withRoutingContext(async () => {
        expect(contextHasWritten()).toBe(false)
        await Author.create({ firstName: 'Write', lastName: 'Pin', email: 'pin@example.com' })
        expect(contextHasWritten()).toBe(true)
      })
    })
  })
})
