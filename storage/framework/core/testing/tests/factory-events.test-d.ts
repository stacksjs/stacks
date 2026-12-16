import type { KnownDisks } from '@stacksjs/storage'
import { Storage } from '@stacksjs/storage'
import { assertEventDispatched, factory, getDispatchedEvents } from '@stacksjs/testing'

type Assert<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

export async function typedTestingAndStorage(): Promise<void> {
  const user = await factory('User').make()
  const email: string = user.email
  // @ts-expect-error User row has no `emial` column
  void user.emial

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

  void [email, disk, pub]
}
