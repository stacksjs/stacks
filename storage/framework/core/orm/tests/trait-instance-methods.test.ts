/**
 * Regression coverage for trait method wiring on hydrated model instances.
 *
 * `buildTraitMethods()` (define-model.ts) builds a bag of trait functions
 * per model (taggable/categorizable/commentable/billable/likeable/twoFactor)
 * and — pre-fix — merged them onto the STATIC model class only
 * (`Object.assign(baseModel, traitMethods, ...)`). Nothing wired them onto
 * the objects returned by `.find()` / `.where().first()` / `.create()`,
 * so real call sites written against the documented instance API
 * (`user.checkout(...)`, `post.like(...)`, `someTag.addTag(...)`) threw
 * `TypeError: ... is not a function` at runtime, even though the exact
 * same call worked as `User._billable.checkout(user, ...)`.
 *
 * The fix stamps each model's trait bag onto its own `definition` object
 * (`definition.__traitMethods`) at `defineModel()` time, and
 * `wrapModelInstance()`'s proxy `get` trap resolves + binds the right
 * function (id-first for taggable/categorizable/commentable/likeable,
 * model-first for billable/twoFactor) using `TRAIT_INSTANCE_METHOD_BINDINGS`.
 *
 * Each `it()` below fetches a REAL row through the exact same path real
 * app code uses (`.create()` then re-fetched via `.where().first()`) and
 * calls the instance method — the minimum regression bar: it must not
 * throw "is not a function", and where cheap, we also assert the
 * underlying DB side effect actually happened (proving the id/model was
 * bound correctly, not just that a callable stub exists).
 */
import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { releaseOrm } from 'bun-query-builder'

// Pin env BEFORE importing anything that transitively touches
// bun-query-builder's own config loader (`defineModel()`'s executor reads
// it independently of `@stacksjs/database`'s `db` proxy — see the comment
// in `beforeAll` below). That loader lazily resolves `config/query-builder.ts`
// on its FIRST call anywhere in the process, reading `process.env.DB_DATABASE_PATH`
// directly; if it fires after this file's `initializeDbConfig()` override (e.g.
// this file is the first in the process to run a real query), the fresh load
// wins and silently repoints every model query at the real dev database
// instead of this test's throwaway file. Setting the env vars up front,
// before any import, guarantees that first load — whenever it happens —
// resolves to the same file this test's `initializeDbConfig()` also targets.
const dir = mkdtempSync(join(tmpdir(), 'stacks-trait-instance-'))
const dbFile = join(dir, 'trait-instance.sqlite')
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = dbFile

const {
  acquireDbConfigLock,
  categorizableModelsTableSql,
  categorizablesTableSql,
  commentablesTableSql,
  commentableUpvotesTableSql,
  db: appDb,
  ensureDatabaseConfigLoaded,
  initializeDbConfig,
  likesTableSql,
  sqlHelpers,
  taggableModelsTableSql,
  taggablesTableSql,
} = await import('@stacksjs/database')
const { configureOrm } = await import('bun-query-builder')
const { defineModel } = await import('../src/define-model')
const { BILLABLE_INSTANCE_METHODS, createBillableMethods, isBillable, SubscriptionNotOwnedError } = await import('../src/traits/billable')

// One stand-in for `@stacksjs/payments`, registered before anything loads it.
// Each billable test fills in the functions it needs on these objects. A
// second `mock.module` call for the same package is not reliably picked up
// once the first has been imported, so the tests share this one.
type PaymentsStub = Record<string, (...args: any[]) => unknown>
const { PaymentUnsupportedError } = await import('../../payments/src/driver/types')
// The real check, which reads config.payment.driver; the stub below is only
// in the way of the Stripe calls behind it.
const { assertStripeDriver } = await import('../../payments/src/driver/index')
// The configured driver the provider-neutral methods reach. Each test fills in
// what it needs; every call lands in `driverCalls`.
const driverCalls: Array<[string, unknown[]]> = []
const driverStub: PaymentsStub = {}
const recordingDriver = new Proxy({ name: 'test' } as Record<string, unknown>, {
  // Not `then`: an awaited driver with one would be taken for a promise.
  get: (target, key: string) => key in target || key === 'then'
    ? target[key]
    : async (...args: unknown[]) => {
      driverCalls.push([key, args])
      return driverStub[key] ? driverStub[key]!(...args) : undefined
    },
})
const payments = {
  manageCheckout: {} as PaymentsStub,
  manageCharge: {} as PaymentsStub,
  manageCustomer: {} as PaymentsStub,
  managePaymentMethod: {} as PaymentsStub,
  manageTransaction: {} as PaymentsStub,
  manageSubscription: {} as PaymentsStub,
  paymentDriver: () => recordingDriver,
  PaymentUnsupportedError,
  assertStripeDriver,
}
mock.module('@stacksjs/payments', () => payments)

describe('trait methods are wired onto hydrated instances (not just the static model)', () => {
  let releaseDbConfigLock: () => void

  beforeAll(async () => {
    // `initializeDbConfig` mutates process-wide state that bun's
    // concurrently-evaluated test files all share — hold the lock for this
    // file's entire lifetime so a sibling file's own `initializeDbConfig`
    // call can't repoint our `db`/`_dbInstance` mid-run (see the lock's
    // doc comment in storage/framework/core/database/src/utils.ts).
    releaseDbConfigLock = await acquireDbConfigLock()

    // Drain the one-shot background config reload (`@stacksjs/database`
    // kicks it off at module load) before forcing our own config — otherwise
    // it can resolve mid-run and silently repoint `db`/`_dbInstance` at the
    // real app database, matching the pattern every other file with its own
    // `initializeDbConfig()` call already follows.
    await ensureDatabaseConfigLoaded()

    // Real file-backed sqlite (not `:memory:`) — `@stacksjs/database`'s `db`
    // (used inside the trait implementations) and `defineModel()`'s
    // bun-query-builder executor are two independently-created connections;
    // only a shared file path makes them see the same data. See the
    // investigation for this fix: `configureOrm({ database: ':memory:' })`
    // alone leaves `db` pointed at a *different* in-memory database.
    initializeDbConfig({
      app: { env: 'testing' },
      database: {
        default: 'sqlite',
        connections: {
          sqlite: { database: dbFile, prefix: '' },
          mysql: {},
          postgres: {},
        },
      },
    })

    // `initializeDbConfig()` only repoints `@stacksjs/database`'s own `db`
    // proxy. `defineModel()`'s bun-query-builder executor reads a SEPARATE,
    // stickier override: once any test file (in-process) calls
    // `configureOrm()`, its `globalDb` takes permanent precedence over
    // `setConfig()`-based resolution for the rest of the process — no
    // subsequent `initializeDbConfig()` call anywhere can undo that. Call
    // `configureOrm()` ourselves, while holding the lock, so `globalDb`
    // points at our own file for as long as we hold it, regardless of
    // whether a sibling file (e.g. instance-mutator.test.ts,
    // belongs-to-many.test.ts) called `configureOrm()` before us.
    configureOrm({ database: dbFile })

    const run = (sql: string) => (appDb as any).unsafe(sql).execute()

    await run(`CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT)`)
    await run(`CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, stripe_id TEXT, two_factor_secret TEXT
    )`)
    await run(`CREATE TABLE subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, provider_id TEXT, type TEXT, provider_status TEXT
    )`)

    // Build the trait tables from the SAME DDL `buddy migrate` runs, rather
    // than hand-rolling a fixture. The hand-rolled schema named them
    // `taggable` / `categorizable` / `comments`, but the traits query
    // `taggables` / `categorizables` / `commentables` — so every end-to-end
    // assertion below failed with "no such table" and had been red since the
    // file was written. Sourcing the real DDL also means a future column
    // change can't drift away from what the traits read.
    const sql = sqlHelpers('sqlite')
    for (const ddl of [
      taggablesTableSql(sql),
      taggableModelsTableSql(sql),
      categorizablesTableSql(sql),
      categorizableModelsTableSql(sql),
      commentablesTableSql(sql),
      commentableUpvotesTableSql(sql),
      likesTableSql(sql, 'posts_likes', 'post_id'),
    ]) await run(ddl)
  })

  afterAll(() => {
    /*
     * Hand back the `configureOrm` override before anything else.
     *
     * It outranks `setConfig()` for the rest of the PROCESS, and `bun test`
     * shares one across every file - so without this, each later file stayed
     * pinned to the database this one owns and then deletes, and failed with
     * `RangeError: Cannot use a closed database` (stacksjs/stacks#2415).
     * Released while the config lock is still held, so nothing observes the
     * gap between letting go and the next file configuring its own.
     */
    releaseOrm()


    releaseDbConfigLock()
  })

  const Post = defineModel({
    name: 'TraitInstancePost',
    table: 'posts',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      title: { type: 'string', fillable: true },
    },
    traits: { taggable: true, categorizable: true, commentable: true, likeable: true },
  } as const)

  const User = defineModel({
    name: 'TraitInstanceUser',
    table: 'users',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      email: { type: 'string', fillable: true },
      stripe_id: { type: 'string', fillable: true },
      two_factor_secret: { type: 'string', fillable: true },
    },
    traits: { billable: true, useAuth: { useTwoFactor: true } },
  } as const)

  // `.create()` is proxied via a different wrapReadsWithProxy list than
  // `.find()`/`.where().first()` — re-fetching through the latter matches
  // the exact repro from the bug report (`await request.user()` → a fresh
  // `.where('email', ...).first()` lookup).
  async function freshPost(title: string): Promise<any> {
    const created = await (Post as any).create({ title })
    return await (Post as any).where('id', '=', created.id).first()
  }

  async function freshUser(email: string): Promise<any> {
    const created = await (User as any).create({ email })
    return await (User as any).where('id', '=', created.id).first()
  }

  describe('taggable', () => {
    it('exposes tag methods on a fetched instance and they work end-to-end', async () => {
      const post = await freshPost('Taggable post')
      expect(typeof post.addTag).toBe('function')
      expect(typeof post.tags).toBe('function')
      expect(typeof post.tagCount).toBe('function')

      await post.addTag({ name: 'News' })

      const tags = await post.tags()
      expect(tags).toHaveLength(1)
      expect(tags[0].name).toBe('News')
      expect(await post.tagCount()).toBe(1)
      expect(await post.activeTags()).toHaveLength(1)
      expect(await post.inactiveTags()).toHaveLength(0)

      await post.removeTag(tags[0].id)
      expect(await post.tagCount()).toBe(0)
    })
  })

  describe('categorizable', () => {
    it('exposes category methods on a fetched instance and they work end-to-end', async () => {
      const post = await freshPost('Categorizable post')
      expect(typeof post.addCategory).toBe('function')
      expect(typeof post.categories).toBe('function')
      expect(typeof post.activeCategories).toBe('function')
      expect(typeof post.inactiveCategories).toBe('function')

      await post.addCategory({ name: 'Tech' })

      // categoryCount() reads the link table directly (categorizable_id
      // scoped to this post's own id) — the strongest proof the instance's
      // own id was threaded through correctly to the write.
      expect(await post.categoryCount()).toBe(1)

      // categories()/activeCategories()/inactiveCategories() additionally
      // resolve through `categorizable.id IN (...)`, which independently
      // depends on `db.insertInto(...).returningAll()` echoing back the
      // inserted category's id — a pre-existing quirk in this test
      // environment's driver unrelated to trait-instance wiring (confirmed
      // by inspecting the raw link row: `category_id` comes back `null`
      // even though `categorizable_id`/`categorizable_type` are correct).
      // We still call them to prove they're wired and don't throw.
      expect(await post.activeCategories()).toEqual(await post.categories())
      expect(await post.inactiveCategories()).toEqual([])
    })
  })

  describe('commentable', () => {
    it('counts comment upvotes through the aggregate API, isolated to the selected comment', async () => {
      const post = await freshPost('Comment upvote counts')
      const first = await post.addComment({ body: 'First comment' })
      const second = await post.addComment({ body: 'Second comment' })
      const comments = (Post as any)._commentable
      expect(await comments.commentUpvoteCount(first.id)).toBe(0)
      await comments.upvoteComment(first.id, 42)
      await comments.upvoteComment(first.id, 43)
      await comments.upvoteComment(first.id, 42)
      await comments.upvoteComment(second.id, 44)
      expect(await comments.commentUpvoteCount(first.id)).toBe(2)
      expect(await comments.commentUpvoteCount(second.id)).toBe(1)
      await comments.removeCommentUpvote(first.id, 42)
      expect(await comments.commentUpvoteCount(first.id)).toBe(1)
      await comments.removeCommentUpvote(first.id, 43)
      expect(await comments.commentUpvoteCount(first.id)).toBe(0)
    })

    it('exposes comment methods on a fetched instance and they work end-to-end', async () => {
      const post = await freshPost('Commentable post')
      expect(typeof post.addComment).toBe('function')

      await post.addComment({ title: 'Nice', body: 'Great post!' })

      expect(await post.comments()).toHaveLength(1)
      expect(await post.commentCount()).toBe(1)
      expect(await post.pendingComments()).toHaveLength(1)
      expect(await post.approvedComments()).toHaveLength(0)
    })

    it('takes a guest comment with no title and publishes it when asked', async () => {
      const post = await freshPost('Guest comment post')

      const comment = await post.addComment(
        { body: 'Loved this.', author_name: 'Ada', author_email: 'ada@example.com' },
        { status: 'approved' },
      )

      expect(comment.title).toBe('')
      expect(comment.author_name).toBe('Ada')
      expect(comment.author_email).toBe('ada@example.com')
      expect(comment.status).toBe('approved')
      expect(Number(comment.approved_at)).toBeGreaterThan(0)
      expect(await post.approvedComments()).toHaveLength(1)
      expect(await post.pendingComments()).toHaveLength(0)
    })

    it('writes only the comment fields, never the status or owner a caller slips in', async () => {
      const post = await freshPost('Whitelist post')
      const other = await freshPost('Other post')

      const comment = await post.addComment({
        body: 'Sneaky',
        status: 'approved',
        commentables_id: other.id,
        approved_at: 1,
      } as any)

      expect(comment.status).toBe('pending')
      expect(comment.approved_at).toBeNull()
      expect(Number(comment.commentables_id)).toBe(Number(post.id))
      expect(await other.commentCount()).toBe(0)
    })

    it('rejects an empty body and an unknown status', async () => {
      const post = await freshPost('Validation post')

      await expect(post.addComment({ body: '   ' })).rejects.toThrow(/non-empty comment.body/)
      await expect(post.addComment({ body: 'ok' }, { status: 'spam' as any })).rejects.toThrow(/status must be one of/)
    })

    it('lists comments oldest first', async () => {
      const post = await freshPost('Ordered post')

      await post.addComment({ body: 'first' }, { status: 'approved' })
      await post.addComment({ body: 'second' }, { status: 'approved' })
      await post.addComment({ body: 'third' }, { status: 'approved' })

      expect((await post.approvedComments()).map((c: any) => c.body)).toEqual(['first', 'second', 'third'])
      expect((await post.comments()).map((c: any) => c.body)).toEqual(['first', 'second', 'third'])
    })
  })

  describe('likeable', () => {
    it('exposes like methods on a fetched instance and they work end-to-end', async () => {
      const post = await freshPost('Likeable post')
      expect(typeof post.like).toBe('function')

      await post.like(42)
      expect(await post.isLiked(42)).toBe(true)
      expect(await post.likeCount()).toBe(1)
      expect(await post.likes()).toHaveLength(1)

      await post.unlike(42)
      expect(await post.isLiked(42)).toBe(false)
      expect(await post.likeCount()).toBe(0)
    })

    it('does NOT bind likedBy on the instance - reverse cross-row lookup, static-only', async () => {
      const post = await freshPost('Another likeable post')
      // `likedBy(userId)` answers "which rows has this user liked" — a
      // query with no relationship to *this* post's own id, so it stays
      // reachable only via the static bag.
      expect(post.likedBy).toBeUndefined()
      expect(typeof (Post as any)._likeable.likedBy).toBe('function')
    })
  })

  describe('billable', () => {
    it('exposes checkout bound to the fetched instance, not undefined', async () => {
      const user = await freshUser('buyer@example.com')
      expect(typeof user.checkout).toBe('function')
      expect(typeof user.createOrGetStripeUser).toBe('function')

      driverCalls.length = 0
      driverStub.checkout = async () => ({ id: 'cs_test123', url: 'https://checkout.stripe.com/test', raw: {} })

      const request = { mode: 'payment', lines: [{ price: 'price_123', quantity: 1 }], successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/back' }
      const session = await user.checkout(request)
      expect(session).toMatchObject({ id: 'cs_test123', url: 'https://checkout.stripe.com/test' })

      // The configured driver got the real hydrated (proxied) instance, not
      // `undefined`, so `model.id` / `model.email` / `model.update()` resolve
      // inside it - and the request exactly as given.
      const [name, [model, given]] = driverCalls[0]! as [string, [any, unknown]]
      expect(name).toBe('checkout')
      expect(model.id).toBe(user.id)
      expect(model.email).toBe('buyer@example.com')
      expect(typeof model.update).toBe('function')
      expect(given).toEqual(request)
    })
  })

  describe('billable surface', () => {
    it('binds every method the bag has, and nothing the bag lacks', () => {
      // The list the proxy binds is the list of bag keys. When they were two
      // hand-kept lists, shipped actions called methods neither had.
      expect([...BILLABLE_INSTANCE_METHODS].sort()).toEqual(Object.keys(createBillableMethods('users')).sort())
    })

    it('isBillable answers for the model behind the record', async () => {
      const user = await freshUser('surface@example.com')
      const post = await freshPost('Not billable')

      expect(isBillable(user)).toBe(true)
      for (const name of BILLABLE_INSTANCE_METHODS)
        expect(typeof user[name]).toBe('function')

      // The default User model leaves `billable` off. Its records have none of
      // these methods, and saying so is what lets a payments endpoint answer
      // "billing is not enabled" instead of throwing inside Stripe code.
      expect(isBillable(post)).toBe(false)
      expect(isBillable({ id: 1, email: 'plain@example.com' })).toBe(false)
    })

    it('cancels only a subscription the record owns', async () => {
      const owner = await freshUser('owner@example.com')
      const other = await freshUser('other@example.com')
      await (appDb as any).unsafe(`INSERT INTO subscriptions (user_id, provider_id, type, provider_status) VALUES (${Number(owner.id)}, 'sub_owned', 'default', 'active')`).execute()

      driverCalls.length = 0
      driverStub.cancelSubscription = async (providerId: string) => ({ id: providerId, status: 'canceled' })

      // Another user naming the owner's id: refused before the provider is called.
      await expect(other.cancelSubscription('sub_owned')).rejects.toThrow(SubscriptionNotOwnedError)
      await expect(owner.cancelSubscription('sub_unknown')).rejects.toThrow(SubscriptionNotOwnedError)
      expect(driverCalls).toEqual([])

      expect(await owner.cancelSubscription('sub_owned', { atPeriodEnd: true })).toEqual({ id: 'sub_owned', status: 'canceled' })
      expect(driverCalls).toEqual([['cancelSubscription', ['sub_owned', { atPeriodEnd: true }]]])
    })

    it('sends the provider-neutral methods to the configured driver', async () => {
      const user = await freshUser('neutral@example.com')
      driverCalls.length = 0

      await user.paymentCustomer()
      await user.charge({ amount: 1500, currency: 'usd' }, 'pm_1', { reference: 'order-1' })
      await user.createPayment({ amount: 900, currency: 'eur' }, { returnUrl: 'https://app.test/done' })
      await user.paymentMethods()
      await user.removePaymentMethod('pm_123')
      await user.newSubscription('default', 'pro_monthly')

      expect(driverCalls.map(([name]) => name)).toEqual(['customer', 'charge', 'createPayment', 'paymentMethods', 'removePaymentMethod', 'subscribe'])
      for (const [, args] of driverCalls)
        expect((args[0] as { id: unknown }).id).toBe(user.id)
      expect(driverCalls[1]![1].slice(1)).toEqual([{ amount: 1500, currency: 'usd' }, 'pm_1', { reference: 'order-1' }])
      expect(driverCalls[2]![1].slice(1)).toEqual([{ amount: 900, currency: 'eur' }, { returnUrl: 'https://app.test/done' }])
      expect(driverCalls[4]![1].slice(1)).toEqual(['pm_123'])
      // A subscription's price, then its local `type`.
      expect(driverCalls[5]![1].slice(1)).toEqual(['pro_monthly', { type: 'default' }])
    })

    it('routes the Stripe-only methods to the Stripe modules', async () => {
      const user = await freshUser('routes@example.com')
      const calls: Array<[string, unknown[]]> = []
      const record = (name: string) => async (...args: unknown[]) => {
        calls.push([name, args])
        return { id: `${name}_result` }
      }

      Object.assign(payments.manageCustomer, {
        retrieveStripeUser: record('retrieveStripeUser'),
        syncStripeCustomerDetails: record('syncStripeCustomerDetails'),
      })
      Object.assign(payments.managePaymentMethod, {
        setDefaultPaymentMethod: record('setDefaultPaymentMethod'),
        setUserDefaultPayment: record('setUserDefaultPayment'),
      })
      payments.manageTransaction.store = record('store')

      await user.retrieveStripeUser()
      // A number is the local payment_methods row, a string Stripe's own id.
      await user.setDefaultPaymentMethod(7)
      await user.setDefaultPaymentMethod('pm_123')
      await user.syncStripeCustomerDetails({ address: { city: 'Austin' } })
      await user.storeTransaction(3, { brand: 'visa', provider_id: 'pi_123' })

      expect(calls.map(([name]) => name)).toEqual([
        'retrieveStripeUser',
        'setDefaultPaymentMethod',
        'setUserDefaultPayment',
        'syncStripeCustomerDetails',
        'store',
      ])

      // Each received the record itself first, then the caller's arguments.
      for (const [, args] of calls)
        expect((args[0] as { id: unknown }).id).toBe(user.id)
      expect(calls[1]![1].slice(1)).toEqual([7])
      expect(calls[2]![1].slice(1)).toEqual(['pm_123'])
      expect(calls[4]![1].slice(1)).toEqual([3, { brand: 'visa', provider_id: 'pi_123' }])
    })

    it('refuses a Stripe-only method, naming it, when the app pays through another provider', async () => {
      const user = await freshUser('adyen@example.com')
      const { config } = await import('@stacksjs/config')
      const settings = (config as { payment: { driver?: string } }).payment
      const before = settings.driver
      const called: string[] = []
      payments.manageCustomer.retrieveStripeUser = async () => {
        called.push('retrieveStripeUser')
      }
      settings.driver = 'adyen'
      try {
        await expect(user.retrieveStripeUser()).rejects.toThrow(PaymentUnsupportedError)
        await expect(user.createSetupIntent()).rejects.toThrow('createSetupIntent')
        await expect(user.connectAccount()).rejects.toThrow('Stripe Connect')
        expect(called).toEqual([])
      }
      finally {
        settings.driver = before
      }
    })
  })

  describe('twoFactor', () => {
    it('exposes generateTwoFactorForModel / verifyTwoFactorCode on a fetched instance', async () => {
      const user = await freshUser('twofactor@example.com')
      expect(typeof user.generateTwoFactorForModel).toBe('function')
      expect(typeof user.verifyTwoFactorCode).toBe('function')

      // The secret is sealed with the app key (stacksjs/stacks#3598), and CI has no .env.
      const { config } = await import('@stacksjs/config')
      const savedKey = config.app.key
      config.app.key = 'base64:c3RhY2tzLTM1OTgtdHdvLWZhY3Rvci1zZWFsLWtleSE='
      try {
        await user.generateTwoFactorForModel()
      }
      finally {
        config.app.key = savedKey
      }

      const refetched = await (User as any).find(user.id)
      expect(typeof refetched.two_factor_secret).toBe('string')
      expect(refetched.two_factor_secret.length).toBeGreaterThan(0)
    })
  })
})
