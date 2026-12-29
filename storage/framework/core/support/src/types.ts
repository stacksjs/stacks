export type SupportErrorCode = 'configuration' | 'validation' | 'unauthorized' | 'forbidden' | 'not_found' | 'conflict' | 'quota_exceeded' | 'unavailable' | 'timeout' | 'network' | 'bad_response'

export type SupportErrorSource = 'local' | 'upstream'

export type SupportVisibility = 'public' | 'internal'

export type SupportAttributeValue = string | number | boolean | null

export type SupportAttributes = Readonly<Record<string, SupportAttributeValue>>

export type SupportExposedField = 'email' | 'name'

export type SupportFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface SupportIdentity {
  externalId: string
  email?: string
  name?: string
  company?: { id: string, name?: string }
  attributes?: SupportAttributes
}

export interface CustomerSession {
  token: string
  expiresAt: string
  contact: { id: string, externalId?: string, name?: string, email?: string }
}

export interface ConversationSummary {
  id: string
  subject: string
  status: string
  customer_id: string
  updated_at: string
  unread_count: number
}

export interface ConversationPage {
  conversations: ConversationSummary[]
  nextCursor: string | null
}

export interface ConversationQuery {
  cursor?: string
  status?: string
  limit?: number
}

export interface CreateConversation {
  externalId: string
  subject: string
  body: string
  idempotencyKey: string
}

export interface ReplyInput {
  body: string
  visibility: SupportVisibility
  idempotencyKey: string
}

export interface SupportMessage {
  id: string
  conversation_id: string
  body: string
  visibility: SupportVisibility
  created_at: string
}

export interface MessageQuery {
  cursor?: string
  limit?: number
}

export interface MessagePage {
  messages: SupportMessage[]
  nextCursor: string | null
}

export interface CloseConversationInput {
  idempotencyKey: string
  reason?: string
}

export interface SupportEvent {
  externalId: string
  event: string
  attributes?: SupportAttributes
  idempotencyKey: string
}

export interface SupportTrackResult {
  id: string
  accepted: true
}

export interface SupportConversationResponse {
  conversation: ConversationSummary
}

export interface SupportMessageResponse {
  message: SupportMessage
}

export interface SupportClientOptions {
  url?: string
  key: string
  readKey?: string
  project: string
  timeoutMs?: number
  /** Maximum response body size in bytes. Defaults to 1 MiB (1_048_576). */
  maxResponseBytes?: number
  /** Allow private/internal/loopback network hostnames (disabled by default to prevent SSRF). */
  allowPrivateHosts?: boolean
  /** Optional DNS resolver override for deterministic SSRF/rebinding verification. */
  resolve?: (hostname: string) => Promise<readonly string[]>
  fetch?: SupportFetch
}

export interface SupportClient {
  createSession: (identity: SupportIdentity) => Promise<CustomerSession>
  track: (event: SupportEvent) => Promise<SupportTrackResult>
  conversations: {
    create: (input: CreateConversation) => Promise<SupportConversationResponse>
    get: (id: string) => Promise<SupportConversationResponse>
    reply: (id: string, input: ReplyInput) => Promise<SupportMessageResponse>
    sendMessage: (id: string, input: ReplyInput) => Promise<SupportMessageResponse>
    listMessages: (id: string, query?: MessageQuery) => Promise<MessagePage>
    close: (id: string, input: CloseConversationInput) => Promise<SupportConversationResponse>
    list: (query?: ConversationQuery) => Promise<ConversationPage>
  }
}
