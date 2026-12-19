import { spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { db } from '@stacksjs/database/runtime'
import { lists, listStatusForEmail, subscribe } from '@stacksjs/newsletter'
import { EmailListSubscriber, Subscriber } from '@stacksjs/orm'
import { buildMigrationPlan, generateSql, loadModels } from 'bun-query-builder'
import Confirm from '../../../storage/framework/defaults/app/Actions/ConfirmSubscriptionAction'
import Signup from '../../../storage/framework/defaults/app/Actions/SubscriberEmailAction'
import Leave from '../../../storage/framework/defaults/app/Actions/UnsubscribeAction'
import * as invitation from '../../../storage/framework/defaults/app/Mail/SubscriptionConfirmRequest'
import * as welcome from '../../../storage/framework/defaults/app/Mail/SubscriptionConfirmation'

const plan = buildMigrationPlan(await loadModels({ modelsDir: resolve('storage/framework/defaults/app/Models') }), { dialect: 'sqlite' })
plan.tables = plan.tables.filter(table => ['email_list_subscribers', 'email_lists', 'subscribers', 'subscriber_emails'].includes(table.table))
for (const table of plan.tables) {
  for (const column of table.columns)
    delete column.references
}
for (const statement of generateSql(plan))
  await db.unsafe(statement).execute()

const invite = spyOn(invitation, 'sendSubscriptionConfirmRequest').mockResolvedValue(undefined)
const greeted = spyOn(welcome, 'sendSubscriptionConfirmation').mockResolvedValue(undefined)
const request = (body: Record<string, string>) => ({ get: (key: string) => body[key], headers: new Headers() } as any)
const email = 'reader@example.test'
const original = await subscribe(email)
const digest = await lists.create({ name: 'Digest', slug: 'digest', isPublic: true, doubleOptIn: true })
await Signup.handle(request({ email, list: 'digest' }))
const token = invite.mock.calls[0]![0].token
assert.equal(await listStatusForEmail(email, digest.id), 'pending')
const page = await (await Confirm.handle(request({ token }))).text()
assert.match(page, /You are subscribed/)
assert(!page.includes(greeted.mock.calls[0]![0].token!))
assert.equal(await listStatusForEmail(email, digest.id), 'subscribed')
await Confirm.handle(request({ token }))
assert.equal(greeted.mock.calls.length, 1)
await Leave.handle(request({ token: greeted.mock.calls[0]![0].token! }))
assert.equal(await listStatusForEmail(email, digest.id), 'unsubscribed')
assert.equal(await listStatusForEmail(email, original.listId), 'subscribed')
// A per-list opt-out must preserve delivery suppressions.
const membership = await EmailListSubscriber.where('uuid', greeted.mock.calls[0]![0].token!).first()
assert(membership)
await membership.update({ status: 'complained' })
await Leave.handle(request({ token: membership.uuid }))
assert.equal((await EmailListSubscriber.find(membership.id))?.status, 'complained')

// A synchronous failure in the welcome mail adapter cannot undo confirmation.
const secondEmail = 'another@example.test'
await Signup.handle(request({ email: secondEmail, list: 'digest' }))
greeted.mockImplementationOnce(() => { throw new Error('Welcome mail unavailable') })
const second = await Confirm.handle(request({ token: invite.mock.calls[1]![0].token }))
assert.match(await second.text(), /You are subscribed/)
assert.equal(await listStatusForEmail(secondEmail, digest.id), 'subscribed')

// A legacy global link can be retried after an earlier partial unsubscribe.
const person = await Subscriber.find(original.subscriberId)
assert(person)
await person.update({ status: 'unsubscribed' })
await Leave.handle(request({ token: person.uuid }))
assert.equal(await listStatusForEmail(email, original.listId), 'unsubscribed')
console.log('newsletter actions OK')
