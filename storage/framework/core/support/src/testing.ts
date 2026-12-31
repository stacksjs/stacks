import type { ConversationSummary, SupportFetch, SupportMessage } from './types'

export interface FakeSupportOptions {
  project?: string
  key?: string
  readKey?: string
  now?: () => Date
}

export interface FakeSupportService {
  project: string
  key: string
  readKey: string
  fetch: SupportFetch
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`

  if (value !== null && typeof value === 'object') {
    const row = value as Record<string, unknown>
    return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${canonical(row[key])}`).join(',')}}`
  }

  return JSON.stringify(value) ?? 'null'
}

/** Test-only HTTP adapter. No port, database or global fetch replacement. */
export function createFakeSupportService(options: FakeSupportOptions = {}): FakeSupportService {
  const project = options.project ?? 'test-project'
  const key = options.key ?? 'test-server-key'
  const readKey = options.readKey ?? 'test-read-key'
  const now = options.now ?? (() => new Date())
  const contacts = new Map<string, { id: string, externalId: string }>()
  const conversations = new Map<string, { order: number, summary: ConversationSummary, messages: SupportMessage[] }>()
  const retry = new Map<string, { body: string, status: number, answer: unknown }>()
  let sequence = 0
  const next = (kind: string): string => `${kind}-${++sequence}`

  const fetch: SupportFetch = async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const prefix = `/api/v1/projects/${encodeURIComponent(project)}`
    if (!url.pathname.startsWith(`${prefix}/`)) return Response.json({ code: 'not_found' }, { status: 404 })

    const auth = request.headers.get('Authorization')
    const read = request.method === 'GET'
    if (auth !== `Bearer ${key}` && !(read && auth === `Bearer ${readKey}`))
      return Response.json({ code: 'unauthorized' }, { status: 401 })

    const path = url.pathname.slice(prefix.length)

    if (read && path === '/conversations') {
      const status = url.searchParams.get('status')
      const cursor = url.searchParams.get('cursor')
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 100) || 100))
      const before = cursor ? conversations.get(cursor)?.order : Infinity
      if (before === undefined) return Response.json({ code: 'validation' }, { status: 422 })

      const sliced = [...conversations.values()]
        .filter(item => item.order < before && (!status || item.summary.status === status))
        .sort((a, b) => b.order - a.order)
      const page = sliced.slice(0, limit)
      return Response.json({
        conversations: page.map(item => item.summary),
        nextCursor: sliced.length > limit ? page[page.length - 1]!.summary.id : null,
      })
    }

    if (read) {
      const getMatch = path.match(/^\/conversations\/([^/]+)$/)

      if (getMatch) {
        const entry = conversations.get(decodeURIComponent(getMatch[1]!))
        return entry ? Response.json({ conversation: entry.summary }) : Response.json({ code: 'not_found' }, { status: 404 })
      }

      const msgMatch = path.match(/^\/conversations\/([^/]+)\/messages$/)

      if (msgMatch) {
        const entry = conversations.get(decodeURIComponent(msgMatch[1]!))
        if (!entry) return Response.json({ code: 'not_found' }, { status: 404 })

        const cursor = url.searchParams.get('cursor')
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 100) || 100))
        const startIdx = cursor ? entry.messages.findIndex(m => m.id === cursor) + 1 : 0
        if (cursor && startIdx === 0) return Response.json({ code: 'validation' }, { status: 422 })

        const sliced = entry.messages.slice(startIdx)
        const page = sliced.slice(0, limit)
        return Response.json({
          messages: page,
          nextCursor: sliced.length > limit ? page[page.length - 1]!.id : null,
        })
      }

      return Response.json({ code: 'not_found' }, { status: 404 })
    }

    if (request.method !== 'POST') return Response.json({ code: 'not_found' }, { status: 404 })

    let body: Record<string, unknown>
    try { body = await request.json() }
    catch { return Response.json({ code: 'validation' }, { status: 422 }) }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return Response.json({ code: 'validation' }, { status: 422 })

    if (path === '/sessions') {
      if (typeof body.externalId !== 'string' || !body.externalId.trim()) return Response.json({ code: 'validation' }, { status: 422 })

      let contact = contacts.get(body.externalId)
      if (!contact) { contact = { id: next('contact'), externalId: body.externalId }; contacts.set(body.externalId, contact) }
      return Response.json({ token: next('session'), expiresAt: new Date(now().getTime() + 900000).toISOString(), contact })
    }

    const retryKey = request.headers.get('Idempotency-Key')
    if (!retryKey) return Response.json({ code: 'validation' }, { status: 422 })

    const scopedKey = `${path}:${retryKey}`
    const fingerprint = canonical(body)
    const prior = retry.get(scopedKey)
    if (prior) return prior.body === fingerprint ? Response.json(prior.answer, { status: prior.status }) : Response.json({ code: 'conflict' }, { status: 409 })

    let answer: unknown
    let status = 201

    if (path === '/events') {
      if (typeof body.externalId !== 'string' || !body.externalId.trim() || typeof body.event !== 'string' || !body.event.trim()) return Response.json({ code: 'validation' }, { status: 422 })

      answer = { id: next('event'), accepted: true }
      status = 200
    }
    else if (path === '/conversations') {
      if (typeof body.externalId !== 'string' || !body.externalId.trim() || typeof body.subject !== 'string' || !body.subject.trim() || typeof body.body !== 'string' || !body.body.trim()) return Response.json({ code: 'validation' }, { status: 422 })

      let contact = contacts.get(body.externalId)
      if (!contact) { contact = { id: next('contact'), externalId: body.externalId }; contacts.set(body.externalId, contact) }
      const order = ++sequence
      const createdAt = now().toISOString()
      const conversation: ConversationSummary = { id: `conversation-${order}`, subject: body.subject, status: 'open', customer_id: contact.id, updated_at: createdAt, unread_count: 1 }
      const initialMessage: SupportMessage = { id: next('message'), conversation_id: conversation.id, body: body.body, visibility: 'public', created_at: createdAt }
      conversations.set(conversation.id, { order, summary: conversation, messages: [initialMessage] })
      answer = { conversation }
    }
    else {
      const closeMatch = path.match(/^\/conversations\/([^/]+)\/close$/)

      if (closeMatch) {
        const entry = conversations.get(decodeURIComponent(closeMatch[1]!))
        if (!entry) return Response.json({ code: 'not_found' }, { status: 404 })

        entry.summary = { ...entry.summary, status: 'closed', updated_at: now().toISOString() }
        answer = { conversation: entry.summary }
        status = 200
      }
      else {
        const match = path.match(/^\/conversations\/([^/]+)\/messages$/)
        if (!match) return Response.json({ code: 'not_found' }, { status: 404 })

        const entry = conversations.get(decodeURIComponent(match[1]!))
        if (!entry) return Response.json({ code: 'not_found' }, { status: 404 })
        if (typeof body.body !== 'string' || !body.body.trim() || !['public', 'internal'].includes(String(body.visibility))) return Response.json({ code: 'validation' }, { status: 422 })

        const message: SupportMessage = { id: next('message'), conversation_id: entry.summary.id, body: body.body, visibility: body.visibility as 'public' | 'internal', created_at: now().toISOString() }
        entry.messages.push(message)
        answer = { message }
      }
    }

    retry.set(scopedKey, { body: fingerprint, status, answer })
    return Response.json(answer, { status })
  }
  return { project, key, readKey, fetch }
}
