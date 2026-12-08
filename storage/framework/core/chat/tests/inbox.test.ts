import type { Fetch, InboxEvent } from '../src/inbox'
import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInboxDriver, DiscordInboxDriver, formatJid, IMessageDriver, SlackInboxDriver, snowflakeTime, WhatsAppDriver } from '../src/inbox'
import { ALICE, BOB, FakeChatDb } from './fixtures/chat-db'
import { CLIMBERS, DANA, EMEKA, FakeChatStorage } from './fixtures/chat-storage'

describe('iMessage inbox driver', () => {
  function setup() {
    const chat = new FakeChatDb()
    const opened: string[] = []
    const driver = new IMessageDriver({
      databasePath: chat.path,
      addressBookDir: false,
      openUrl: url => opened.push(url),
    })
    return { chat, driver, opened }
  }

  it('lists conversations merged across services, with a cursor that moves on new messages', async () => {
    const { chat, driver } = setup()
    const imessage = chat.direct(ALICE)
    chat.add(imessage, { text: 'hi' })
    chat.add(chat.direct(ALICE, 'SMS'), { text: 'over sms', read: false })

    const [first] = await driver.conversations()
    expect(first!.id).toBe(`direct:${ALICE}`)
    expect(first!.provider).toBe('imessage')
    expect(first!.preview).toBe('over sms')
    expect(first!.unread).toBe(1)
    expect(first!.archive.mode).toBe('confirm')
    expect(first!.url).toBe(`sms:${ALICE}`)

    const before = first!.cursor
    chat.add(imessage, { text: 'again' })
    expect((await driver.conversations())[0]!.cursor).not.toBe(before)
  })

  it('reads messages after a cursor, with reactions as their emoji', async () => {
    const { chat, driver } = setup()
    const alice = chat.direct(ALICE)
    const first = chat.add(alice, { text: 'look' })
    chat.add(alice, { text: 'Loved “look”', reaction: { type: 2000, target: first }, fromMe: true })
    chat.add(alice, { text: 'Removed a heart', reaction: { type: 3000, target: first }, fromMe: true })

    const all = await driver.messages(`direct:${ALICE}`)
    expect(all.map(m => m.kind)).toEqual(['message', 'reaction', 'reaction'])
    expect(all[1]).toMatchObject({ reaction: '❤️', targetId: first, reactionRemoved: false, fromMe: true })
    expect(all[2]).toMatchObject({ reaction: '❤️', reactionRemoved: true })

    const later = await driver.messages(`direct:${ALICE}`, { after: all[0]!.cursor })
    expect(later).toHaveLength(2)
  })

  it('treats only an inline reply as a reply, not the message before it', async () => {
    const { chat, driver } = setup()
    const alice = chat.direct(ALICE)
    const question = chat.add(alice, { text: 'dinner at 7?' })
    chat.add(alice, { text: 'running late', fromMe: true })
    chat.add(alice, { text: 'yes!', fromMe: true, replyTo: question })

    const messages = await driver.messages(`direct:${ALICE}`)
    expect(messages.map(m => m.replyToId)).toEqual([null, null, question])
  })

  it('sends through Messages to the chat that last had a message', async () => {
    const chat = new FakeChatDb()
    const calls: string[][] = []
    const driver = new IMessageDriver({
      databasePath: chat.path,
      addressBookDir: false,
      runScript: async (_script, args) => {
        calls.push(args)
        return { ok: true, output: '' }
      },
    })
    chat.add(chat.direct(ALICE), { text: 'over imessage' })
    chat.add(chat.direct(ALICE, 'SMS'), { text: 'then sms' })

    const outcome = await driver.send(`direct:${ALICE}`, { text: 'hello', files: [{ path: '/tmp/photo.jpg' }] })
    expect(outcome.sentAt).toBeGreaterThan(0)
    // The chat that last had a message, and the person and service to fall back on.
    expect(calls).toEqual([[`SMS;-;${ALICE}`, ALICE, 'SMS', 'hello', '/tmp/photo.jpg']])
    expect(driver.capabilities()).toMatchObject({ send: true, attachments: true, reactions: false })
  })

  it('reports what Messages said when a send fails', async () => {
    const chat = new FakeChatDb()
    const driver = new IMessageDriver({
      databasePath: chat.path,
      addressBookDir: false,
      runScript: async () => ({ ok: false, output: 'Not authorized to send Apple events to Messages.' }),
    })
    chat.add(chat.direct(ALICE), { text: 'hi' })
    await expect(driver.send(`direct:${ALICE}`, { text: 'x' })).rejects.toThrow('Not authorized to send Apple events to Messages.')
    await expect(driver.send(`direct:${ALICE}`, { text: '  ' })).rejects.toThrow('Nothing to send.')
  })

  it('says which service carried each message, for the bubble colour', async () => {
    const { chat, driver } = setup()
    chat.add(chat.direct(ALICE), { text: 'blue' })
    chat.add(chat.direct(ALICE, 'SMS'), { text: 'green', fromMe: true })

    const messages = await driver.messages(`direct:${ALICE}`)
    expect(messages.map(m => [m.text, m.service])).toEqual([['blue', 'iMessage'], ['green', 'SMS']])
  })

  it('returns the most recent messages for a bare limit, oldest first', async () => {
    const { chat, driver } = setup()
    const alice = chat.direct(ALICE)
    for (const text of ['one', 'two', 'three', 'four'])
      chat.add(alice, { text })
    expect((await driver.messages(`direct:${ALICE}`, { limit: 2 })).map(m => m.text)).toEqual(['three', 'four'])
    expect((await driver.messages(`direct:${ALICE}`, { after: '0', limit: 2 })).map(m => m.text)).toEqual(['one', 'two'])
  })

  it('without a controller only opens Messages, and notices when it has gone', async () => {
    const { chat, driver, opened } = setup()
    const group = chat.group('chat9', [ALICE, BOB], { name: 'Trip', groupId: 'G-9' })
    chat.add(group, { text: 'packing list?' })

    const outcome = await driver.archive('group:G-9')
    expect(outcome).toMatchObject({ mode: 'confirm', removed: false })
    expect(opened).toEqual(['sms://open?groupid=G-9'])
    expect(outcome.detail).toContain('Conversation > Delete Conversation')

    chat.deleteChat(group)
    const [after] = await driver.conversations()
    expect(after!.visible).toBe(false)
    expect((await driver.archive('group:G-9')).removed).toBe(true)
  })

  it('hands a controller the row names Messages shows, and recovers through it', async () => {
    const chat = new FakeChatDb()
    const alice = chat.direct(ALICE)
    chat.add(alice, { text: 'hi' })
    const calls: string[] = []
    const driver = new IMessageDriver({
      databasePath: chat.path,
      addressBookDir: false,
      confirmDeletes: true,
      controller: {
        remove: async (names, url, confirm) => {
          calls.push(`remove ${names.join('|')} ${url} ${confirm}`)
          return { ok: true, detail: '' }
        },
        recover: async (names) => {
          calls.push(`recover ${names.join('|')}`)
          return { ok: true, detail: '' }
        },
      },
    })
    expect((await driver.archive(`direct:${ALICE}`)).detail).toBe('Deleted in Messages.')
    chat.deleteChat(alice)
    await driver.unarchive(`direct:${ALICE}`)
    expect(calls).toEqual([
      `remove +1 (555) 000-2222|${ALICE} sms:${ALICE} true`,
      `recover +1 (555) 000-2222|${ALICE}`,
    ])
  })

  // The platform is pinned: CI runs on Linux, where the honest answer is
  // "not a Mac" before the database is ever looked for.
  it('reads a conversation sitting in Recently Deleted when asked to', async () => {
    const { chat, driver } = setup()
    const alice = chat.direct(ALICE)
    chat.add(alice, { text: 'one' })
    chat.add(alice, { text: 'two', fromMe: true })
    chat.deleteChat(alice)

    const [conversation] = await driver.conversations()
    expect(conversation).toMatchObject({ visible: false, deleted: 2 })
    expect(await driver.messages(`direct:${ALICE}`)).toEqual([])
    expect((await driver.messages(`direct:${ALICE}`, { includeDeleted: true })).map(m => m.text)).toEqual(['one', 'two'])
  })

  it('gives a photo sent on its own no text, not the invisible placeholder', async () => {
    const { chat, driver } = setup()
    const alice = chat.direct(ALICE)
    chat.add(alice, { text: '\uFFFC', attachment: { name: 'IMG_1.HEIC', mime: 'image/heic' } })
    chat.add(alice, { text: 'look \uFFFC', attachment: { name: 'IMG_2.HEIC', mime: 'image/heic' } })
    const [photo, captioned] = await driver.messages(`direct:${ALICE}`)
    expect(photo!.text).toBeNull()
    expect(photo!.attachments).toHaveLength(1)
    expect(captioned!.text).toBe('look')
    expect((await driver.conversations())[0]!.preview).toBe('look')
  })

  it.skipIf(process.platform !== 'darwin')('gives a group the photo it set, from chat.properties', async () => {
    const { chat, driver } = setup()
    const climbers = chat.group('chat900', [ALICE, BOB], { name: 'Climbers' })
    chat.add(climbers, { text: 'rope?', sender: ALICE })
    const quiet = chat.group('chat901', [ALICE], { name: 'No photo' })
    chat.add(quiet, { text: 'hi', sender: ALICE })
    // The property list Messages writes, made by Apple's own encoder.
    const dir = mkdtempSync(join(tmpdir(), 'chat-props-'))
    const plist = join(dir, 'p.plist')
    writeFileSync(plist, '<?xml version="1.0"?><plist version="1.0"><dict><key>groupPhotoGuid</key><string>at_0_GROUPPHOTO</string><key>pv</key><integer>3</integer></dict></plist>')
    execFileSync('/usr/bin/plutil', ['-convert', 'binary1', plist])
    const jpeg = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 4, 2])
    chat.groupPhoto(climbers, new Uint8Array(readFileSync(plist)), 'at_0_GROUPPHOTO', jpeg)

    const conversations = await driver.conversations()
    expect(conversations.find(c => c.title === 'Climbers')!.avatar).toBe('group:at_0_GROUPPHOTO')
    expect(conversations.find(c => c.title === 'No photo')!.avatar).toBeNull()
    const photo = await driver.avatar('group:at_0_GROUPPHOTO')
    expect(photo.headers.get('content-type')).toBe('image/jpeg')
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(jpeg)
    expect((await driver.avatar('group:at_0_MISSING')).status).toBe(404)
  })

  it('gives contacts their photo from Contacts, inline or kept as an external file', async () => {
    const book = mkdtempSync(join(tmpdir(), 'attic-contacts-'))
    const store = join(book, 'Sources', 'ICLOUD')
    mkdirSync(join(store, '.AddressBook-v22_SUPPORT', '_EXTERNAL_DATA'), { recursive: true })
    const db = new Database(join(store, 'AddressBook-v22.abcddb'))
    db.exec(`
      CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZNICKNAME TEXT, ZORGANIZATION TEXT, ZTHUMBNAILIMAGEDATA BLOB, ZIMAGEDATA BLOB);
      CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);
      CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT);
    `)
    const inline = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 9])
    const external = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 7])
    const uuid = '0A1B2C3D-0000-4000-8000-00000000ABCD'
    writeFileSync(join(store, '.AddressBook-v22_SUPPORT', '_EXTERNAL_DATA', uuid), external)
    db.query('INSERT INTO ZABCDRECORD (Z_PK, ZFIRSTNAME, ZLASTNAME, ZTHUMBNAILIMAGEDATA) VALUES (1, ?, ?, ?)').run('Alice', 'Ng', new Uint8Array([1, ...inline]))
    db.query('INSERT INTO ZABCDRECORD (Z_PK, ZFIRSTNAME, ZIMAGEDATA) VALUES (2, ?, ?)').run('Bob', new Uint8Array([2, ...new TextEncoder().encode(uuid), 0]))
    db.query('INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER) VALUES (1, ?)').run('(555) 000-2222')
    db.query('INSERT INTO ZABCDEMAILADDRESS (ZOWNER, ZADDRESS) VALUES (2, ?)').run(BOB)
    db.close()

    const chat = new FakeChatDb()
    chat.add(chat.direct(ALICE), { text: 'hi' })
    chat.add(chat.direct(BOB), { text: 'yo' })
    const driver = new IMessageDriver({ databasePath: chat.path, addressBookDir: book, openUrl: () => {} })
    const people = (await driver.conversations()).map(c => c.participants[0]!)
    expect(people.find(p => p.id === ALICE)).toEqual({ id: ALICE, name: 'Alice Ng', avatar: ALICE })
    expect(people.find(p => p.id === BOB)!.avatar).toBe(BOB)

    const alice = await driver.avatar(ALICE)
    expect(alice.headers.get('content-type')).toBe('image/jpeg')
    expect(new Uint8Array(await alice.arrayBuffer())).toEqual(inline)
    expect(new Uint8Array(await (await driver.avatar(BOB)).arrayBuffer())).toEqual(external)
    expect((await driver.avatar('+15550009999')).status).toBe(404)
  })

  it('reports a missing database as Messages not set up', async () => {
    const driver = new IMessageDriver({ databasePath: '/nonexistent/chat.db', addressBookDir: false, platform: 'darwin' })
    expect(await driver.status()).toMatchObject({ connected: false, needs: 'messages-signed-out' })
  })

  it('reports any other OS as unsupported, whatever the database', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      const driver = new IMessageDriver({ databasePath: '/nonexistent/chat.db', addressBookDir: false, platform })
      expect(await driver.status()).toMatchObject({ connected: false, needs: 'unsupported-platform' })
    }
  })
})

/** A fake Slack Web API: answers by method name, records every call. */
function slackApi(handlers: Record<string, (params: URLSearchParams) => unknown>) {
  const calls: Array<{ method: string, params: URLSearchParams }> = []
  const fetch: Fetch = async (input, init) => {
    const url = new URL(input)
    const method = url.pathname.split('/').pop()!
    const params = init?.method === 'POST' ? new URLSearchParams(String(init.body)) : url.searchParams
    calls.push({ method, params })
    const handler = handlers[method]
    return Response.json(handler ? { ok: true, ...handler(params) as object } : { ok: false, error: 'unknown_method' })
  }
  return { fetch, calls }
}

describe('Slack inbox driver', () => {
  const base = {
    'auth.test': () => ({ user_id: 'UME', team: 'Acme', team_id: 'T1' }),
    'users.info': (p: URLSearchParams) => ({ user: { profile: p.get('user') === 'UANN' ? { display_name: 'Ann', image_72: 'https://avatars.slack-edge.com/ann_72.png' } : { display_name: 'Ben' } } }),
    'users.conversations': () => ({ channels: [
      { id: 'D1', is_im: true, user: 'UANN' },
      { id: 'C1', is_channel: true, name: 'general' },
      { id: 'G1', is_group: true, is_private: true, name: 'leads' },
    ] }),
    'conversations.info': (p: URLSearchParams) => ({ channel: p.get('channel') === 'D1' ? { id: 'D1', is_im: true, is_open: true, user: 'UANN', unread_count_display: 2 } : { id: p.get('channel') } }),
    'conversations.history': (p: URLSearchParams) => p.get('limit') === '1'
      ? { messages: [{ ts: p.get('channel') === 'D1' ? '1700000300.000200' : '1700000100.000100', user: 'UANN', text: 'latest' }] }
      : { messages: [
          { ts: '1700000300.000200', user: 'UME', text: 'sure', reactions: [{ name: '+1', users: ['UANN'] }] },
          { ts: '1700000200.000100', user: 'UANN', text: 'lunch?', files: [{ id: 'F1', name: 'menu.pdf', mimetype: 'application/pdf', size: 10, url_private: 'https://files.slack.com/menu.pdf' }] },
        ] },
  }

  it('lists DMs and channels with what archiving does for each', async () => {
    const { fetch } = slackApi(base)
    const driver = new SlackInboxDriver({ token: 'xoxp-test', fetch })
    const conversations = await driver.conversations()
    const dm = conversations.find(c => c.id === 'D1')!
    expect(dm).toMatchObject({ kind: 'direct', workspace: 'Acme', unread: 2, visible: true, url: 'slack://channel?team=T1&id=D1' })
    expect(dm.participants).toEqual([{ id: 'UANN', name: 'Ann', avatar: 'https://avatars.slack-edge.com/ann_72.png' }])
    // Pictures come only from Slack's image hosts, never an arbitrary URL.
    expect((await driver.avatar('https://evil.example/ann.png')).status).toBe(404)
    expect(dm.archive.mode).toBe('native')
    expect(conversations.find(c => c.id === 'C1')!.archive.mode).toBe('native')
    expect(conversations.find(c => c.id === 'G1')!.archive.mode).toBe('unsupported')
    expect(conversations[0]!.id).toBe('D1')
  })

  it('reads history oldest first, with files and reactions', async () => {
    const { fetch, calls } = slackApi(base)
    const driver = new SlackInboxDriver({ token: 'xoxp-test', fetch })
    const messages = await driver.messages('D1', { after: '1700000000.000000' })
    expect(messages.map(m => m.text ?? m.reaction)).toEqual(['lunch?', 'sure', '👍'])
    expect(messages[0]!.attachments[0]).toMatchObject({ name: 'menu.pdf', url: 'https://files.slack.com/menu.pdf' })
    expect(messages[1]!.fromMe).toBe(true)
    expect(messages[2]).toMatchObject({ kind: 'reaction', targetId: '1700000300.000200', sender: { id: 'UANN', name: 'Ann' } })
    const history = calls.find(c => c.method === 'conversations.history')!
    expect(history.params.get('oldest')).toBe('1700000000.000000')
  })

  it('sends as the person, replies in the thread, reacts and marks read', async () => {
    const { fetch, calls } = slackApi({
      ...base,
      'chat.postMessage': () => ({ ts: '1700000400.000100' }),
      'reactions.add': () => ({}),
      'conversations.mark': () => ({}),
    })
    const driver = new SlackInboxDriver({ token: 'xoxp-test', fetch })
    expect((await driver.send('D1', { text: 'on my way' })).id).toBe('1700000400.000100')
    await driver.send('D1', { text: 'yes', replyToId: '1700000300.000200' })
    await driver.react('D1', '1700000300.000200', '👍')
    await driver.markRead('D1')

    const posts = calls.filter(c => c.method === 'chat.postMessage').map(c => [c.params.get('text'), c.params.get('thread_ts')])
    expect(posts).toEqual([['on my way', null], ['yes', '1700000300.000200']])
    const reaction = calls.find(c => c.method === 'reactions.add')!.params
    expect([reaction.get('name'), reaction.get('timestamp')]).toEqual(['+1', '1700000300.000200'])
    expect(calls.find(c => c.method === 'conversations.mark')!.params.get('ts')).toBe('1700000300.000200')
    await expect(driver.react('D1', '1700000300.000200', '🦖')).rejects.toThrow('no name')
  })

  it('hears new messages over Socket Mode and acknowledges each envelope', async () => {
    const { fetch } = slackApi({ ...base, 'apps.connections.open': () => ({ url: 'wss://wss-primary.slack.com/link' }) })
    const sockets: FakeSocket[] = []
    class FakeSocket {
      sent: string[] = []
      onmessage: ((event: { data: string }) => void) | null = null
      onclose: (() => void) | null = null
      constructor(public url: string) { sockets.push(this) }
      send(data: string) { this.sent.push(data) }
      close() { this.onclose?.() }
    }
    const driver = new SlackInboxDriver({ token: 'xoxp-test', appToken: 'xapp-test', fetch, WebSocket: FakeSocket as never })
    expect(driver.capabilities().live).toBe(true)
    const events: InboxEvent[] = []
    const stop = driver.watch(event => events.push(event))
    await Bun.sleep(10)
    expect(sockets[0]!.url).toBe('wss://wss-primary.slack.com/link')

    sockets[0]!.onmessage!({ data: JSON.stringify({ type: 'events_api', envelope_id: 'E1', payload: { event: { type: 'message', channel: 'D1', user: 'UANN', text: 'you there?', ts: '1700000500.000100' } } }) })
    sockets[0]!.onmessage!({ data: JSON.stringify({ type: 'events_api', envelope_id: 'E2', payload: { event: { type: 'reaction_added', item: { channel: 'D1', ts: '1700000500.000100' } } } }) })
    await Bun.sleep(10)
    expect(sockets[0]!.sent).toEqual([JSON.stringify({ envelope_id: 'E1' }), JSON.stringify({ envelope_id: 'E2' })])
    expect(events[0]).toMatchObject({ type: 'message', conversationId: 'D1', message: { text: 'you there?', fromMe: false, sender: { name: 'Ann' } } })
    expect(events[1]).toEqual({ type: 'changed', conversationId: 'D1' })
    stop()
  })

  it('closes a DM, leaves a public channel, and leaves a private one alone', async () => {
    const { fetch, calls } = slackApi({
      ...base,
      'conversations.info': (p: URLSearchParams) => ({ channel: { D1: { id: 'D1', is_im: true }, C1: { id: 'C1', name: 'general' }, G1: { id: 'G1', is_private: true } }[p.get('channel')!] }),
      'conversations.close': () => ({}),
      'conversations.leave': () => ({}),
      'conversations.open': () => ({}),
      'conversations.join': () => ({}),
    })
    const driver = new SlackInboxDriver({ token: 'xoxp-test', fetch })
    expect(await driver.archive('D1')).toMatchObject({ mode: 'native', removed: true })
    expect(await driver.archive('C1')).toMatchObject({ mode: 'native', removed: true })
    expect(await driver.archive('G1')).toMatchObject({ mode: 'unsupported', removed: false })
    await driver.unarchive('D1')
    await driver.unarchive('C1')
    expect(calls.map(c => c.method).filter(m => /close|leave|open|join/.test(m))).toEqual(['conversations.close', 'conversations.leave', 'conversations.open', 'conversations.join'])
  })

  it('reports a bad token instead of throwing', async () => {
    const fetch: Fetch = async () => Response.json({ ok: false, error: 'invalid_auth' })
    const driver = new SlackInboxDriver({ token: 'xoxp-bad', fetch })
    expect(await driver.status()).toMatchObject({ connected: false, needs: 'token' })
  })

  it('fetches private files with the token', async () => {
    let auth = ''
    const fetch: Fetch = async (_input, init) => {
      auth = new Headers(init?.headers).get('authorization') ?? ''
      return new Response('pdf')
    }
    const driver = new SlackInboxDriver({ token: 'xoxp-test', fetch })
    await driver.attachment({ id: 'F1', name: 'menu.pdf', mimeType: null, bytes: 3, path: null, url: 'https://files.slack.com/menu.pdf' })
    expect(auth).toBe('Bearer xoxp-test')
  })
})

describe('Discord inbox driver', () => {
  const now = Date.UTC(2026, 9, 1)
  // A snowflake for a given time.
  const flake = (ms: number) => String((BigInt(ms) - 1_420_070_400_000n) << 22n)

  function discordApi() {
    const calls: Array<{ method: string, path: string, body?: string }> = []
    const fetch: Fetch = async (input, init) => {
      const path = new URL(input).pathname.replace('/api/v10', '') + new URL(input).search
      calls.push({ method: init?.method ?? 'GET', path, body: init?.body as string | undefined })
      if (path === '/users/@me')
        return Response.json({ username: 'attic-bot' })
      if (path === '/users/@me/guilds')
        return Response.json([{ id: 'G1', name: 'Climbers', icon: 'gicon' }])
      if (path === '/guilds/G1/channels')
        return Response.json([{ id: 'C1', type: 0, name: 'general', last_message_id: flake(now) }, { id: 'V1', type: 2, name: 'voice' }])
      if (path === '/guilds/G1/threads/active')
        return Response.json({ threads: [{ id: 'T1', type: 11, name: 'Trip planning', parent_id: 'C1', last_message_id: flake(now - 1000), thread_metadata: { archived: false } }] })
      if (path.startsWith('/channels/C1/messages?limit=1'))
        return Response.json([{ id: flake(now), type: 0, content: 'hello', timestamp: new Date(now).toISOString(), edited_timestamp: null, author: { id: 'U2', username: 'ann' } }])
      if (path.startsWith('/channels/T1/messages?limit=100'))
        return Response.json([
          { id: flake(now - 1000), type: 0, content: 'second', timestamp: new Date(now - 1000).toISOString(), edited_timestamp: null, author: { id: 'UME', username: 'me' }, reactions: [{ count: 2, emoji: { id: null, name: '🔥' } }] },
          { id: flake(now - 2000), type: 0, content: 'first', timestamp: new Date(now - 2000).toISOString(), edited_timestamp: null, author: { id: 'U2', username: 'ann', global_name: 'Ann', avatar: 'h1' }, attachments: [{ id: 'A1', filename: 'map.png', content_type: 'image/png', size: 5, url: 'https://cdn.discordapp.com/map.png' }] },
        ])
      if (path.startsWith('/channels/T1/messages'))
        return Response.json([{ id: flake(now - 1000), type: 0, content: 'second', timestamp: new Date(now - 1000).toISOString(), edited_timestamp: null, author: { id: 'UME', username: 'me' } }])
      if (path === '/channels/T1' && init?.method === 'PATCH')
        return Response.json({ id: 'T1' })
      return new Response('{}', { status: 404 })
    }
    return { fetch, calls }
  }

  it('lists text channels and active threads, not voice, without DMs', async () => {
    const { fetch } = discordApi()
    const driver = new DiscordInboxDriver({ token: 'bot', userId: 'UME', fetch })
    const conversations = await driver.conversations()
    expect(conversations.map(c => c.id)).toEqual(['C1', 'T1'])
    expect(conversations[0]).toMatchObject({ kind: 'channel', title: '#general', workspace: 'Climbers', preview: 'hello', url: 'https://discord.com/channels/G1/C1' })
    expect(conversations[0]!.archive.mode).toBe('unsupported')
    expect(conversations[1]).toMatchObject({ kind: 'thread', title: 'Trip planning', visible: true })
    expect(conversations[1]!.archive.mode).toBe('native')
    expect((await driver.conversations()).every(c => c.avatar === 'https://cdn.discordapp.com/icons/G1/gicon.png?size=128')).toBe(true)
  })

  it('reads messages oldest first, with attachments and reaction counts', async () => {
    const { fetch } = discordApi()
    const driver = new DiscordInboxDriver({ token: 'bot', userId: 'UME', fetch })
    const messages = await driver.messages('T1')
    expect(messages.map(m => m.text ?? m.reaction)).toEqual(['first', 'second', '2'])
    expect(messages[0]!.sender).toEqual({ id: 'U2', name: 'Ann', avatar: 'https://cdn.discordapp.com/avatars/U2/h1.png?size=128' })
    expect((await driver.avatar('https://evil.example/a.png')).status).toBe(404)
    expect(messages[1]!.fromMe).toBe(true)
    expect(messages[2]).toMatchObject({ kind: 'reaction', reaction: '🔥' })
  })

  it('archives a thread in Discord and refuses a channel', async () => {
    const { fetch, calls } = discordApi()
    const driver = new DiscordInboxDriver({ token: 'bot', fetch })
    await driver.conversations()
    expect(await driver.archive('T1')).toMatchObject({ mode: 'native', removed: true })
    expect(calls.find(c => c.method === 'PATCH')).toMatchObject({ path: '/channels/T1', body: '{"archived":true}' })
    expect(await driver.archive('C1')).toMatchObject({ mode: 'unsupported', removed: false })
  })

  it('reads a snowflake as a time', () => {
    expect(snowflakeTime(flake(now))).toBe(now)
    expect(snowflakeTime(null)).toBeNull()
  })
})

describe('WhatsApp inbox driver', () => {
  function setup(controller?: { archive?: boolean, unarchive?: boolean }) {
    const store = new FakeChatStorage()
    const opened: string[] = []
    const asked: Array<{ verb: string, names: string[] }> = []
    const driver = new WhatsAppDriver({
      databasePath: store.path,
      platform: 'darwin',
      openUrl: url => opened.push(url),
      settleMs: 500,
      controller: controller && {
        archive: async (names) => {
          asked.push({ verb: 'archive', names })
          if (controller.archive)
            store.setArchived(DANA, true)
          return { ok: true, detail: 'pressed' }
        },
        unarchive: async (names) => {
          asked.push({ verb: 'unarchive', names })
          if (controller.unarchive)
            store.setArchived(DANA, false)
          return { ok: true, detail: 'pressed' }
        },
      },
    })
    return { store, driver, opened, asked }
  }

  it('lists direct chats and groups, not status updates, archived ones as not visible', async () => {
    const { store, driver } = setup()
    const dana = store.chat(DANA, 'Dana Reyes')
    store.add(dana, { text: 'see you at 6' })
    const group = store.chat(CLIMBERS, 'Weekend Climbers', 1)
    store.member(group, EMEKA, 'Emeka')
    store.add(group, { text: 'rope check', member: EMEKA })
    store.add(store.chat('status@broadcast', 'Status', 3), { text: 'story' })
    store.setArchived(CLIMBERS, true)

    const conversations = await driver.conversations()
    expect(conversations.map(c => c.id).sort()).toEqual([CLIMBERS, DANA].sort())
    const direct = conversations.find(c => c.id === DANA)!
    expect(direct).toMatchObject({ provider: 'whatsapp', kind: 'direct', title: null, preview: 'see you at 6', visible: true, url: 'whatsapp://send?phone=15550004444' })
    expect(direct.participants).toEqual([{ id: DANA, name: 'Dana Reyes', avatar: null }])
    expect(direct.archive.mode).toBe('confirm')
    const climbers = conversations.find(c => c.id === CLIMBERS)!
    expect(climbers).toMatchObject({ kind: 'group', title: 'Weekend Climbers', visible: false, url: null })
    expect(climbers.archive.mode).toBe('unsupported')
    expect(climbers.participants).toEqual([{ id: EMEKA, name: 'Emeka', avatar: null }])
  })

  it('reads every kind of message the way WhatsApp shows it', async () => {
    const { store, driver } = setup()
    const group = store.chat(CLIMBERS, 'Weekend Climbers', 1)
    store.member(group, EMEKA, null, 'emeka.o')
    store.add(group, { text: 'hello\uFFFC', member: EMEKA })
    store.add(group, { type: 1, fromMe: true, media: { path: 'Media/120363000000000001@g.us/a/b/photo.jpg', mime: 'image/jpeg', title: 'the crag', bytes: 4, file: 'jpeg' } })
    store.add(group, { type: 3, member: EMEKA, media: { path: 'Media/120363000000000001@g.us/c/d/voice.opus', mime: 'audio/ogg; codecs=opus', bytes: 2 } })
    store.add(group, { type: 8, member: EMEKA, text: 'topo.pdf', media: { path: 'Media/120363000000000001@g.us/e/f/x1.pdf', mime: 'application/pdf', title: 'Topo guide' } })
    store.add(group, { type: 4, member: EMEKA, media: { vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Lena Brandt\nEND:VCARD' } })
    store.add(group, { type: 5, member: EMEKA, media: { lat: 37.75, lon: -119.59, title: 'Half Dome' } })
    store.add(group, { type: 6, text: 'Emeka changed the group name' })
    store.add(group, { type: 14, member: EMEKA })
    store.add(group, { type: 66, member: EMEKA, media: {} })
    store.add(group, { type: 1, member: EMEKA, media: { mime: 'image/jpeg', bytes: 900 } })

    const messages = await driver.messages(CLIMBERS)
    expect(messages.map(m => [m.kind, m.text])).toEqual([
      ['message', 'hello'],
      ['message', 'the crag'],
      ['message', null],
      ['message', null],
      ['message', 'Contact card: Lena Brandt'],
      ['message', 'Half Dome https://maps.apple.com/?ll=37.75,-119.59'],
      ['event', 'Emeka changed the group name'],
      ['message', null],
      ['event', null],
      ['message', null],
    ])
    expect(messages[0]!.sender).toEqual({ id: EMEKA, name: 'emeka.o', avatar: null })
    expect(messages[1]).toMatchObject({ fromMe: true, sender: null })
    expect(messages[1]!.attachments[0]).toMatchObject({ name: 'photo.jpg', mimeType: 'image/jpeg', bytes: 4 })
    expect(messages[1]!.attachments[0]!.path).toBe(`${store.dir}/Message/Media/120363000000000001@g.us/a/b/photo.jpg`)
    expect(messages[2]!.attachments[0]).toMatchObject({ mimeType: 'audio/ogg', path: null })
    expect(messages[3]!.attachments[0]!.name).toBe('Topo guide')
    expect(messages[7]!.unsent).toBe(true)
    // A photo WhatsApp never downloaded is still a photo, not an empty bubble.
    expect(messages[9]!.attachments).toEqual([{ id: expect.any(String), name: 'Photo', mimeType: 'image/jpeg', bytes: 900, path: null, url: null }])
    expect(await (await driver.attachment(messages[1]!.attachments[0]!)).text()).toBe('jpeg')
  })

  it('reads forward from a cursor, and the newest for a bare limit, oldest first', async () => {
    const { store, driver } = setup()
    const dana = store.chat(DANA, 'Dana Reyes')
    for (const text of ['one', 'two', 'three', 'four'])
      store.add(dana, { text })
    const all = await driver.messages(DANA)
    expect((await driver.messages(DANA, { after: all[1]!.cursor })).map(m => m.text)).toEqual(['three', 'four'])
    expect((await driver.messages(DANA, { limit: 2 })).map(m => m.text)).toEqual(['three', 'four'])
    expect(all[0]!.sender).toEqual({ id: DANA, name: 'Dana Reyes', avatar: null })
  })

  it('archives through WhatsApp and only reports it removed once WhatsApp has recorded it', async () => {
    const { store, driver, asked } = setup({ archive: true, unarchive: true })
    store.add(store.chat(DANA, 'Dana Reyes'), { text: 'hi' })

    expect((await driver.conversations())[0]!.archive.mode).toBe('native')
    expect(await driver.archive(DANA)).toMatchObject({ mode: 'native', removed: true })
    expect(asked[0]).toEqual({ verb: 'archive', names: ['Dana Reyes', '+15550004444'] })
    expect((await driver.conversations())[0]!.visible).toBe(false)

    await driver.unarchive(DANA)
    expect(asked[1]!.verb).toBe('unarchive')
    expect((await driver.conversations())[0]!.visible).toBe(true)
  })

  it('gives people the profile pictures WhatsApp has on this Mac, and none it never fetched', async () => {
    const { store, driver } = setup()
    const jpeg = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3])
    store.add(store.chat(DANA, 'Dana Reyes'), { text: 'hi' })
    const group = store.chat(CLIMBERS, 'Weekend Climbers', 1)
    store.member(group, EMEKA, 'Emeka')
    store.add(group, { text: 'rope check', member: EMEKA })
    store.picture(DANA, jpeg)
    store.picture(EMEKA, null)
    store.picture(CLIMBERS, jpeg)

    const conversations = await driver.conversations()
    expect(conversations.find(c => c.id === DANA)!.participants[0]!.avatar).toBe(DANA)
    const climbers = conversations.find(c => c.id === CLIMBERS)!
    expect(climbers.avatar).toBe(CLIMBERS)
    expect(climbers.participants[0]!.avatar).toBeNull()
    expect((await driver.messages(CLIMBERS))[0]!.sender!.avatar).toBeNull()

    const response = await driver.avatar(DANA)
    expect(response.headers.get('content-type')).toBe('image/jpeg')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(jpeg)
    expect((await driver.avatar(EMEKA)).status).toBe(404)
  })

  it('reads reactions and quoted replies out of WhatsApp\'s protobuf blobs', async () => {
    const { store, driver } = setup()
    const group = store.chat(CLIMBERS, 'Weekend Climbers', 1)
    store.member(group, EMEKA, 'Emeka')
    const question = store.add(group, { text: 'rope check?', member: EMEKA })
    const answer = store.add(group, { text: 'packed', fromMe: true })
    store.quote(answer, question)
    store.react(question, [{ emoji: '👍', fromMe: true, at: Date.UTC(2026, 0, 2) }, { emoji: '🔥', jid: EMEKA, at: Date.UTC(2026, 0, 3) }, { emoji: '', jid: EMEKA, at: Date.UTC(2026, 0, 4) }])

    const messages = await driver.messages(CLIMBERS)
    const reactions = messages.filter(m => m.kind === 'reaction')
    expect(reactions.map(r => [r.reaction, r.fromMe, r.sender?.name ?? null, r.targetId])).toEqual([
      ['👍', true, null, store.stanzaOf(question)],
      ['🔥', false, 'Emeka', store.stanzaOf(question)],
    ])
    expect(reactions[1]!.sentAt).toBe(Date.UTC(2026, 0, 3))
    const reply = messages.find(m => m.text === 'packed')!
    expect(reply.replyToId).toBe(store.stanzaOf(question))
    expect(messages.find(m => m.text === 'rope check?')!.replyToId).toBeNull()
  })

  it('does not claim an archive WhatsApp never recorded', async () => {
    const { store, driver } = setup({ archive: false })
    store.add(store.chat(DANA, 'Dana Reyes'), { text: 'hi' })
    expect(await driver.archive(DANA)).toMatchObject({ mode: 'native', removed: false, detail: 'WhatsApp did not record the archive.' })
  })

  it('without a controller opens the chat for the person to archive', async () => {
    const { store, driver, opened } = setup()
    store.add(store.chat(DANA, 'Dana Reyes'), { text: 'hi' })
    expect(await driver.archive(DANA)).toMatchObject({ mode: 'confirm', removed: false })
    expect(opened).toEqual(['whatsapp://send?phone=15550004444'])
  })

  it('reports what is missing instead of throwing', async () => {
    expect((await new WhatsAppDriver({ databasePath: '/nonexistent/ChatStorage.sqlite', platform: 'darwin' }).status()).needs).toBe('signed-out')
    expect((await new WhatsAppDriver({ platform: 'linux' }).status()).needs).toBe('unsupported-platform')
    expect(formatJid(DANA)).toBe('+15550004444')
    expect(formatJid(CLIMBERS)).toBe('120363000000000001')
  })
})

describe('createInboxDriver', () => {
  it('builds each driver by name', () => {
    expect(createInboxDriver('imessage', { addressBookDir: false }).label).toBe('iMessage')
    expect(createInboxDriver('slack', { token: 'x' }).provider).toBe('slack')
    expect(createInboxDriver('discord', { token: 'x' }).provider).toBe('discord')
    expect(createInboxDriver('whatsapp', {}).label).toBe('WhatsApp')
  })
})

describe('Discord inbox driver, signed in as the person', () => {
  class FakeGatewaySocket {
    static last: FakeGatewaySocket | null = null
    sent: any[] = []
    onmessage: ((event: { data: string }) => void) | null = null
    onclose: ((event: { code: number, reason: string }) => void) | null = null
    constructor(public url: string) { FakeGatewaySocket.last = this }
    send(data: string) { this.sent.push(JSON.parse(data)) }
    close() { this.onclose?.({ code: 1000, reason: '' }) }
    deliver(packet: unknown) { this.onmessage?.({ data: JSON.stringify(packet) }) }
  }

  const ME = { id: '100', username: 'chris', global_name: 'Chris', avatar: null }
  const ANN = { id: '200', username: 'ann', global_name: 'Ann', avatar: 'a1' }
  const READY = {
    session_id: 's1',
    resume_gateway_url: 'wss://resume.discord.test',
    user: ME,
    private_channels: [
      { id: '300', type: 1, last_message_id: '9000', recipients: [ANN] },
      { id: '301', type: 3, name: 'climbers', last_message_id: '8000', recipients: [ANN] },
    ],
    guilds: [{
      id: '500',
      name: 'Gym',
      roles: [{ id: '500', permissions: String((1n << 10n) | (1n << 16n)) }, { id: '501', permissions: '0' }],
      members: [{ user: ME, roles: [] }],
      channels: [
        { id: '600', type: 0, name: 'general', last_message_id: '7000', permission_overwrites: [] },
        { id: '601', type: 0, name: 'staff', last_message_id: '7100', permission_overwrites: [{ id: '500', type: 0, allow: '0', deny: String(1n << 10n) }] },
        { id: '602', type: 2, name: 'voice' },
      ],
    }],
    read_state: [{ id: '300', last_message_id: '8999', mention_count: 0 }, { id: '600', last_message_id: '7000', mention_count: 0 }],
    user_guild_settings: [],
  }

  function setup() {
    const calls: Array<{ method: string, path: string, body: any, headers: any }> = []
    const fetch: Fetch = async (input, init) => {
      const path = new URL(input).pathname.replace('/api/v9', '')
      calls.push({ method: init?.method ?? 'GET', path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body, headers: init?.headers })
      if (path.endsWith('/messages') && init?.method === 'POST')
        return Response.json({ id: '9100', type: 0, content: 'x', timestamp: new Date(1_700_000_000_000).toISOString(), edited_timestamp: null, author: ME })
      if (path.startsWith('/channels/300/messages'))
        return Response.json([{ id: '9000', type: 0, content: 'climb tonight?', timestamp: new Date(1_700_000_000_000).toISOString(), edited_timestamp: null, author: ANN }])
      if (path.includes('/messages'))
        return Response.json([])
      return new Response(null, { status: 204 })
    }
    const driver = new DiscordInboxDriver({ token: 'user-token', account: 'user', fetch, WebSocket: FakeGatewaySocket as never })
    return { driver, calls }
  }

  async function connect(driver: DiscordInboxDriver) {
    const listing = driver.conversations()
    await Bun.sleep(5)
    const socket = FakeGatewaySocket.last!
    socket.deliver({ op: 10, d: { heartbeat_interval: 60_000 } })
    socket.deliver({ op: 0, t: 'READY', s: 1, d: READY })
    return { socket, conversations: await listing }
  }

  it('identifies as the client and lists DMs, group DMs and the channels the person can read', async () => {
    const { driver, calls } = setup()
    const { socket, conversations } = await connect(driver)
    expect(socket.sent[0]).toMatchObject({ op: 2, d: { token: 'user-token', properties: { browser: 'Attic' } } })
    expect(conversations.map(c => [c.id, c.kind, c.title])).toEqual([
      ['300', 'direct', 'Ann'],
      ['301', 'group', 'climbers'],
      ['600', 'channel', '#general'],
    ])
    // The DM has a newer message than the person has read; the channel does not.
    expect(conversations.find(c => c.id === '300')).toMatchObject({ unread: 1, preview: 'climb tonight?', archive: { mode: 'native' } })
    expect(conversations.find(c => c.id === '600')).toMatchObject({ unread: 0, workspace: 'Gym', archive: { mode: 'unsupported' } })
    expect(conversations.find(c => c.id === '301')!.archive.mode).toBe('unsupported')
    // The user token goes as-is, never as a bot's.
    expect(calls[0]!.headers.authorization).toBe('user-token')
    driver.close()
  })

  it('hears new DMs over the gateway, but not traffic in channels it does not list', async () => {
    const { driver } = setup()
    const events: InboxEvent[] = []
    driver.watch(event => events.push(event))
    const { socket } = await connect(driver)
    events.length = 0
    socket.deliver({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: '9200', channel_id: '300', type: 0, content: 'you up?', timestamp: new Date().toISOString(), edited_timestamp: null, author: ANN } })
    socket.deliver({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { id: '7200', channel_id: '601', guild_id: '500', type: 0, content: 'staff only', timestamp: new Date().toISOString(), edited_timestamp: null, author: ANN } })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'message', conversationId: '300', message: { text: 'you up?', sender: { name: 'Ann' } } })
    driver.close()
  })

  it('fetches a DM preview once, and takes newer ones from the gateway', async () => {
    const { driver, calls } = setup()
    const { socket } = await connect(driver)
    await driver.conversations()
    const previewReads = () => calls.filter(c => c.method === 'GET' && c.path === '/channels/300/messages').length
    expect(previewReads()).toBe(1)
    socket.deliver({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: '9300', channel_id: '300', type: 0, content: 'running late', timestamp: new Date().toISOString(), edited_timestamp: null, author: ANN } })
    const listed = await driver.conversations()
    expect(previewReads()).toBe(1)
    expect(listed.find(c => c.id === '300')!.preview).toBe('running late')
    driver.close()
  })

  it('keeps a muted server quiet unless the person is mentioned', async () => {
    const { driver } = setup()
    const events: InboxEvent[] = []
    driver.watch(event => events.push(event))
    const listing = driver.conversations()
    await Bun.sleep(5)
    const socket = FakeGatewaySocket.last!
    socket.deliver({ op: 10, d: { heartbeat_interval: 60_000 } })
    socket.deliver({ op: 0, t: 'READY', s: 1, d: { ...READY, user_guild_settings: [{ guild_id: '500', muted: true, channel_overrides: [] }] } })
    await listing
    events.length = 0
    const post = (id: string, mentions: unknown[]) => socket.deliver({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id, channel_id: '600', guild_id: '500', type: 0, content: 'hey', mentions, timestamp: new Date().toISOString(), edited_timestamp: null, author: ANN } })
    post('7300', [])
    post('7301', [ME])
    expect(events.map(e => e.type)).toEqual(['changed', 'message'])
    driver.close()
  })

  it('sends with a reply reference, reacts, marks read and closes a DM', async () => {
    const { driver, calls } = setup()
    await connect(driver)
    await driver.send('300', { text: 'yes!', replyToId: '9000' })
    await driver.react('300', '9000', '👍')
    await driver.markRead('300')
    await driver.archive('300')
    const writes = calls.filter(c => c.method !== 'GET').map(c => [c.method, c.path])
    expect(writes).toEqual([
      ['POST', '/channels/300/messages'],
      ['PUT', `/channels/300/messages/9000/reactions/${encodeURIComponent('👍')}/@me`],
      ['POST', '/channels/300/messages/9100/ack'],
      ['DELETE', '/channels/300'],
    ])
    expect(calls.find(c => c.method === 'POST')!.body).toMatchObject({ content: 'yes!', message_reference: { message_id: '9000' } })
    driver.close()
  })
})
