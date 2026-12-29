import type { KnownDisks } from '@stacksjs/storage'
import { Storage } from '@stacksjs/storage'
import { assertEventDispatched, busFake, defineFactoryState, factory, featureTest, getDispatchedEvents } from '@stacksjs/testing'
import {
  assertDatabaseCount,
  assertDatabaseHas,
  assertDatabaseMissing,
  assertNotSoftDeleted,
  assertSoftDeleted,
  useRefreshDatabase,
} from '@stacksjs/testing/database'

type Assert<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

export async function typedTestingAndStorage(): Promise<void> {
  const user = await factory('User').make()
  const email: string = user.email
  // @ts-expect-error User row has no `emial` column
  void user.emial

  defineFactoryState('User', 'verified', (attrs) => {
    const attrEmail: string = attrs.email
    // @ts-expect-error User row has no `emial` column
    void attrs.emial
    return { email: attrEmail }
  })
  // @ts-expect-error User row has no `emial` column in state overrides
  defineFactoryState('User', 'bad', { emial: 'x@y.com' })

  await assertDatabaseHas('users', { email: 'a@b.com', id: 1 })
  await assertDatabaseMissing('users', { email: 'missing@b.com' })
  await assertDatabaseCount('users', 2, { email: 'a@b.com' })
  await assertSoftDeleted('users', { id: 1 })
  await assertNotSoftDeleted('users', { id: 2 })
  // Ad-hoc test tables not in schema still accept arbitrary criteria
  await assertDatabaseHas('ad_hoc_widgets', { name: 'anvil' })

  // @ts-expect-error `users` has no `emial` column
  await assertDatabaseHas('users', { emial: 'typo@b.com' })
  // @ts-expect-error `users.id` is number, not string
  await assertDatabaseMissing('users', { id: 'not-a-number' })
  // @ts-expect-error `users` has no `ghost` column
  await assertDatabaseCount('users', 1, { ghost: true })

  assertEventDispatched('user:created', (payload) => {
    const createdEmail: string = payload.email
    // @ts-expect-error User row has no `emial` column
    void payload.emial
    return createdEmail.length > 0
  })

  const created = getDispatchedEvents('user:created')
  type FirstEmail = (typeof created)[number]['payload']['email']
  // eslint-disable-next-line pickier/no-unused-vars
  type EmailIsString = Assert<Equal<FirstEmail, string>>

  // eslint-disable-next-line pickier/no-unused-vars
  type LocalDiskKnown = Assert<'local' extends keyof KnownDisks ? true : false>
  // eslint-disable-next-line pickier/no-unused-vars
  type PublicDiskKnown = Assert<'public' extends keyof KnownDisks ? true : false>
  const disk = Storage.disk('local')
  const pub = Storage.disk('public')

  // RefreshDatabaseHandle.seed / truncate narrow against DatabaseSchema
  const dbHandle = useRefreshDatabase({ registerHooks: false })
  await dbHandle.seed('users', { email: 'seeded@example.com' })
  await dbHandle.truncate(['users'])
  await dbHandle.seed('ad_hoc_widgets', { label: 'Example' })
  await dbHandle.seed<{ label: string }>('ad_hoc_widgets', { label: 'Example' })
  // @ts-expect-error `users` has no `emial` column in seed()
  await dbHandle.seed('users', { emial: 'typo@example.com' })

  // BusFakeHandle narrows job names and payloads
  const bus = busFake()
  bus.assertDispatched('ExampleJob')
  bus.assertNotDispatched('ExampleJob', j => Boolean(j.name))

  // FeatureTestClient headers and assertStatus autocomplete known values while staying open
  const res = await featureTest().withHeaders({ Authorization: 'Bearer tok', 'X-Custom': '1' }).get('/health')
  res.assertStatus(200)

  void [email, disk, pub]
}
