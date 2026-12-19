import { expect, test } from 'bun:test'
import { createSupportClient } from '../src/server'
import { createFakeSupportService } from '../src/testing'

test('the same public client exercises session, event and idempotent conversation flows against the fake', async () => {
  const fake = createFakeSupportService()
  const support = createSupportClient({ key: fake.key, readKey: fake.readKey, project: fake.project, fetch: fake.fetch })
  const session = await support.createSession({ externalId: 'customer-1', name: 'Alex' })
  expect(session.contact.externalId).toBe('customer-1')
  const input = { externalId: 'customer-1', subject: 'Delivery question', body: 'Where is order 5?', idempotencyKey: 'new-thread' }
  const first = await support.conversations.create(input)
  expect(await support.conversations.create(input)).toEqual(first)
  await expect(support.conversations.create({ ...input, body: 'Different question' })).rejects.toMatchObject({ code: 'conflict' })
  expect((await support.conversations.list()).conversations).toHaveLength(1)
  const autoContact = await support.conversations.create({ externalId: 'new-customer-2', subject: 'Second thread', body: 'Hello!', idempotencyKey: 'new-thread-2' })
  expect(autoContact.conversation.subject).toBe('Second thread')
  const page1 = await support.conversations.list({ limit: 1 })
  expect(page1.conversations).toHaveLength(1)
  expect(page1.conversations[0]!.id).toBe(autoContact.conversation.id)
  expect(page1.nextCursor).toBe(autoContact.conversation.id)
  const page2 = await support.conversations.list({ limit: 1, cursor: page1.nextCursor! })
  expect(page2.conversations.map(item => item.id)).toEqual([first.conversation.id])
  expect(page2.nextCursor).toBeNull()
  const reply = await support.conversations.reply(first.conversation.id, { body: 'Investigating', visibility: 'internal', idempotencyKey: 'reply-1' })
  expect(reply.message.visibility).toBe('internal')
  const event = { externalId: 'customer-1', event: 'order.viewed', idempotencyKey: 'event-1' }
  expect(await support.track(event)).toEqual(await support.track(event))
})

test('read credentials cannot write and foreign projects cannot read', async () => {
  const fake = createFakeSupportService()
  const reader = createSupportClient({ key: fake.readKey, project: fake.project, fetch: fake.fetch })
  await expect(reader.createSession({ externalId: 'forged' })).rejects.toMatchObject({ code: 'unauthorized' })
  const other = createSupportClient({ key: fake.key, project: 'foreign-project', fetch: fake.fetch })
  await expect(other.conversations.list()).rejects.toMatchObject({ code: 'not_found' })
})

test('closing the cursor conversation between pages preserves the original ordering of open tickets', async () => {
  const support = createSupportClient(createFakeSupportService())
  for (let index = 1; index <= 6; index++)
    await support.conversations.create({ externalId: 'customer', subject: String(index), body: 'Hi', idempotencyKey: String(index) })
  const page = await support.conversations.list({ limit: 2, status: 'open' })
  await support.conversations.close(page.nextCursor!, { idempotencyKey: 'close' })
  const next = await support.conversations.list({ cursor: page.nextCursor!, status: 'open' })
  expect(next.conversations.map(item => item.subject)).toEqual(['4', '3', '2', '1'])
})

test('using a cursor from another transcript fails instead of replaying page one', async () => {
  const support = createSupportClient(createFakeSupportService())
  const create = async (key: string) => (await support.conversations.create({ externalId: 'customer', subject: key, body: 'Hi', idempotencyKey: key })).conversation.id
  const first = await create('first')
  const second = await create('second')
  const cursor = (await support.conversations.listMessages(first)).messages[0]!.id
  await expect(support.conversations.listMessages(second, { cursor })).rejects.toMatchObject({ code: 'validation' })
})
