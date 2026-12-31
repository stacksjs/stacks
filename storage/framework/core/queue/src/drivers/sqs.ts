/**
 * AWS SQS Queue Driver using native Bun `fetch` + AWS Signature Version 4
 * over SQS's JSON 1.0 protocol (`X-Amz-Target: AmazonSQS.*`).
 *
 * Supports standard and FIFO queues (`MessageGroupId`,
 * `MessageDeduplicationId`), delayed delivery (`DelaySeconds`), long polling
 * (`WaitTimeSeconds`), visibility updates, and an injectable `fetch` client
 * for deterministic offline testing.
 */

import { createHash, createHmac } from 'node:crypto'
import { log } from '@stacksjs/logging'

/** The longest per-message delay SQS accepts, in seconds. */
const SQS_MAX_DELAY_SECONDS = 900

export interface SqsQueueConfig {
  /** AWS access key ID */
  key: string
  /** AWS secret access key */
  secret: string
  /** Optional AWS STS session token */
  sessionToken?: string
  /** AWS region (e.g. 'us-east-1') */
  region: string
  /** Queue URL prefix (e.g. 'https://sqs.us-east-1.amazonaws.com/123456789012') */
  prefix?: string
  /** Optional queue name suffix (e.g. '-prod' or '.fifo') */
  suffix?: string
  /** Default queue name or full QueueUrl */
  queue?: string
  /** Optional custom endpoint override (e.g. LocalStack 'http://localhost:4566') */
  endpoint?: string
  /** Default long-polling wait time in seconds (0..20) */
  waitTimeSeconds?: number
  /** Default visibility timeout in seconds */
  visibilityTimeout?: number
  /** HTTP request timeout in milliseconds (defaults to max(35_000, (waitTimeSeconds + 15) * 1000)) */
  requestTimeoutMs?: number
  /** Injectable fetch implementation for offline testing */
  fetch?: typeof fetch
  /** Optional deterministic clock for SigV4 signing tests */
  now?: () => Date
}

export interface SqsMessageAttribute {
  DataType: string
  StringValue?: string
  BinaryValue?: string
}

export interface SqsSendMessageOptions {
  /** Queue name or full QueueUrl (defaults to configured queue) */
  queue?: string
  /** Delay in seconds (0..900, clamped by SQS rules) */
  delaySeconds?: number
  /** Required for FIFO queues; auto-defaulted to 'default' if queue URL ends with '.fifo' */
  messageGroupId?: string
  /** Optional deduplication ID for FIFO queues */
  messageDeduplicationId?: string
  /** Optional SQS message attributes */
  messageAttributes?: Record<string, SqsMessageAttribute>
}

export interface SqsSendMessageResult {
  messageId: string
  md5OfMessageBody?: string
  sequenceNumber?: string
}

export interface SqsReceiveMessageOptions {
  queue?: string
  /** Max messages per request (1..10, default 1) */
  maxNumberOfMessages?: number
  /** Long-polling duration in seconds (0..20) */
  waitTimeSeconds?: number
  /** Visibility timeout in seconds */
  visibilityTimeout?: number
  attributeNames?: string[]
  messageAttributeNames?: string[]
}

export interface SqsMessage {
  messageId: string
  receiptHandle: string
  body: string
  md5OfBody?: string
  attributes?: Record<string, string>
  messageAttributes?: Record<string, SqsMessageAttribute>
}

export interface SignedAwsRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex')
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function formatAmzDate(date: Date): { amzDate: string, dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  }
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function buildCanonicalQuery(url: URL): string {
  const pairs: Array<[string, string]> = []
  url.searchParams.forEach((v, k) => {
    pairs.push([encodeRfc3986(k), encodeRfc3986(v)])
  })
  pairs.sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal))
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

/**
 * Sign an HTTP request using AWS Signature Version 4.
 */
export function signAwsV4Request(params: {
  method: string
  url: string
  region: string
  service: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  headers?: Record<string, string>
  body?: string
  date?: Date
}): SignedAwsRequest {

  const parsed = new URL(params.url)
  const method = params.method.toUpperCase()
  const body = params.body ?? ''
  const date = params.date ?? new Date()
  const { amzDate, dateStamp } = formatAmzDate(date)
  const payloadHash = sha256Hex(body)

  const normalizedHeaders = new Map<string, string>()

  for (const [key, value] of Object.entries(params.headers ?? {})) {
    normalizedHeaders.set(key.toLowerCase(), value.trim().replace(/\s+/g, ' '))
  }

  normalizedHeaders.set('host', parsed.host)
  normalizedHeaders.set('x-amz-date', amzDate)

  if (params.sessionToken) {
    normalizedHeaders.set('x-amz-security-token', params.sessionToken)
  }

  const sortedKeys = [...normalizedHeaders.keys()].sort((a, b) => a.localeCompare(b))
  const canonicalHeaders = `${sortedKeys.map(k => `${k}:${normalizedHeaders.get(k)}`).join('\n')}\n`
  const signedHeaders = sortedKeys.join(';')

  const canonicalUri = parsed.pathname
    ? parsed.pathname.split('/').map(seg => encodeRfc3986(decodeURIComponent(seg))).join('/')
    : '/'
  const canonicalQuery = buildCanonicalQuery(parsed)

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${params.region}/${params.service}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, params.region)
  const kService = hmacSha256(kRegion, params.service)
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const finalHeaders: Record<string, string> = {}

  for (const [k, v] of normalizedHeaders.entries()) {
    finalHeaders[k] = v
  }

  finalHeaders.authorization = authorization

  return {
    url: params.url,
    method,
    headers: finalHeaders,
    body,
  }
}

export class SqsError extends Error {
  readonly status: number
  readonly code: string
  readonly action: string

  constructor(action: string, status: number, code: string, message: string) {
    super(`[queue/sqs] ${action} failed (${status} ${code}): ${message}`)
    this.name = 'SqsError'
    this.action = action
    this.status = status
    this.code = code
  }
}

export class SqsQueue {
  private readonly config: SqsQueueConfig
  private readonly fetchImpl: typeof fetch

  constructor(config: SqsQueueConfig) {
    if (!config.region) {
      throw new Error('[queue/sqs] AWS region is required')
    }

    this.config = config
    this.fetchImpl = config.fetch ?? globalThis.fetch
  }

  /**
   * Resolve a queue name into a full SQS QueueUrl.
   */
  resolveQueueUrl(queue?: string): string {
    const target = queue || this.config.queue || 'default'
    if (target.startsWith('https://') || target.startsWith('http://')) {
      return target
    }

    const suffix = this.config.suffix ?? ''
    const qualifiedName = suffix && !target.endsWith(suffix) ? `${target}${suffix}` : target

    if (this.config.prefix) {
      const prefix = this.config.prefix.replace(/\/+$/, '')
      return `${prefix}/${qualifiedName}`
    }

    const base = this.config.endpoint
      ? this.config.endpoint.replace(/\/+$/, '')
      : `https://sqs.${this.config.region}.amazonaws.com`
    return `${base}/${qualifiedName}`
  }

  /**
   * Endpoint URL to POST JSON-protocol SQS requests to.
   */
  private endpointUrl(): string {
    if (this.config.endpoint) {
      return this.config.endpoint
    }

    if (this.config.prefix && (this.config.prefix.startsWith('http://') || this.config.prefix.startsWith('https://'))) {
      const parsed = new URL(this.config.prefix)
      return `${parsed.protocol}//${parsed.host}/`
    }

    return `https://sqs.${this.config.region}.amazonaws.com/`
  }

  /**
   * Invoke a raw AWS SQS JSON-protocol action (`AmazonSQS.<action>`).
   */
  private async request<T>(action: string, payload: Record<string, unknown>): Promise<T> {
    if (!this.config.key || !this.config.secret) {
      throw new Error('[queue/sqs] AWS credentials (key and secret) are required. Check config/queue.ts or AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY.')
    }

    const body = JSON.stringify(payload)
    const signed = signAwsV4Request({
      method: 'POST',
      url: this.endpointUrl(),
      region: this.config.region,
      service: 'sqs',
      accessKeyId: this.config.key,
      secretAccessKey: this.config.secret,
      sessionToken: this.config.sessionToken,
      headers: {
        'content-type': 'application/x-amz-json-1.0',
        'x-amz-target': `AmazonSQS.${action}`,
      },
      body,
      date: this.config.now?.(),
    })

    const waitSec = typeof payload.WaitTimeSeconds === 'number' && Number.isFinite(payload.WaitTimeSeconds)
      ? payload.WaitTimeSeconds
      : (this.config.waitTimeSeconds ?? 0)
    const configuredTimeout = this.config.requestTimeoutMs
    const timeoutMs = typeof configuredTimeout === 'number' && Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : Math.max(35_000, (waitSec + 15) * 1000)
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined

    const response = await this.fetchImpl(signed.url, {
      method: signed.method,
      headers: signed.headers,
      body: signed.body,
      signal,
    })

    const text = await response.text()
    let data: Record<string, unknown> = {}

    if (text) {
      try {
        data = JSON.parse(text) as Record<string, unknown>
      }
      catch {
        data = { message: text }
      }
    }

    if (!response.ok) {
      const rawType = String(data.__type ?? data.code ?? 'SqsRequestError')
      const code = rawType.includes('#') ? rawType.slice(rawType.indexOf('#') + 1) : rawType
      const message = String(data.message ?? data.Message ?? response.statusText ?? 'Unknown SQS error')
      throw new SqsError(action, response.status, code, message)
    }

    return data as T
  }

  /**
   * Send a message to SQS (`AmazonSQS.SendMessage`).
   */
  async sendMessage(body: string, options: SqsSendMessageOptions = {}): Promise<SqsSendMessageResult> {
    const queueUrl = this.resolveQueueUrl(options.queue)
    const isFifo = queueUrl.endsWith('.fifo')

    const payload: Record<string, unknown> = {
      QueueUrl: queueUrl,
      MessageBody: body,
    }

    if (options.delaySeconds !== undefined && options.delaySeconds > 0) {
      // SQS caps a message delay at 15 minutes and FIFO queues take none per
      // message. Both used to be silent: delay(3600) ran 45 minutes early and
      // a FIFO delay ran at once. Say so, since the job will run early.
      if (isFifo) {
        void log.warn(`[queue/sqs] FIFO queues do not support per-message delays; the ${options.delaySeconds}s delay was dropped and the job will run immediately`)
      }
      else {
        if (options.delaySeconds > SQS_MAX_DELAY_SECONDS)
          void log.warn(`[queue/sqs] SQS delays are capped at ${SQS_MAX_DELAY_SECONDS}s; the ${options.delaySeconds}s delay was shortened and the job will run early`)
        payload.DelaySeconds = Math.min(Math.floor(options.delaySeconds), SQS_MAX_DELAY_SECONDS)
      }
    }

    if (isFifo) {
      payload.MessageGroupId = options.messageGroupId || 'default'
      payload.MessageDeduplicationId = options.messageDeduplicationId || sha256Hex(`${body}:${crypto.randomUUID()}`)
    }
    else {
      if (options.messageGroupId) payload.MessageGroupId = options.messageGroupId
      if (options.messageDeduplicationId) payload.MessageDeduplicationId = options.messageDeduplicationId
    }

    if (options.messageAttributes && Object.keys(options.messageAttributes).length > 0) {
      payload.MessageAttributes = options.messageAttributes
    }

    const res = await this.request<{
      MessageId?: string
      MD5OfMessageBody?: string
      SequenceNumber?: string
    }>('SendMessage', payload)

    return {
      messageId: String(res.MessageId ?? ''),
      md5OfMessageBody: res.MD5OfMessageBody,
      sequenceNumber: res.SequenceNumber,
    }
  }

  /**
   * Receive one or more messages from SQS (`AmazonSQS.ReceiveMessage`).
   */
  async receiveMessage(options: SqsReceiveMessageOptions = {}): Promise<SqsMessage[]> {
    const queueUrl = this.resolveQueueUrl(options.queue)
    const maxMessages = Math.min(Math.max(options.maxNumberOfMessages ?? 1, 1), 10)
    const waitTimeSeconds = options.waitTimeSeconds ?? this.config.waitTimeSeconds
    const visibilityTimeout = options.visibilityTimeout ?? this.config.visibilityTimeout

    const payload: Record<string, unknown> = {
      QueueUrl: queueUrl,
      MaxNumberOfMessages: maxMessages,
      AttributeNames: options.attributeNames ?? ['All'],
    }

    if (waitTimeSeconds !== undefined && waitTimeSeconds >= 0) {
      payload.WaitTimeSeconds = Math.min(Math.floor(waitTimeSeconds), 20)
    }

    if (visibilityTimeout !== undefined && visibilityTimeout >= 0) {
      payload.VisibilityTimeout = Math.floor(visibilityTimeout)
    }

    if (options.messageAttributeNames && options.messageAttributeNames.length > 0) {
      payload.MessageAttributeNames = options.messageAttributeNames
    }

    const res = await this.request<{
      Messages?: Array<{
        MessageId?: string
        ReceiptHandle?: string
        Body?: string
        MD5OfBody?: string
        Attributes?: Record<string, string>
        MessageAttributes?: Record<string, SqsMessageAttribute>
      }>
    }>('ReceiveMessage', payload)

    return (res.Messages ?? []).map(msg => ({
      messageId: String(msg.MessageId ?? ''),
      receiptHandle: String(msg.ReceiptHandle ?? ''),
      body: String(msg.Body ?? ''),
      md5OfBody: msg.MD5OfBody,
      attributes: msg.Attributes,
      messageAttributes: msg.MessageAttributes,
    }))
  }

  /**
   * Delete a processed message from SQS (`AmazonSQS.DeleteMessage`).
   */
  async deleteMessage(receiptHandle: string, queue?: string): Promise<void> {
    await this.request('DeleteMessage', {
      QueueUrl: this.resolveQueueUrl(queue),
      ReceiptHandle: receiptHandle,
    })
  }

  /**
   * Change visibility timeout of an in-flight message (`AmazonSQS.ChangeMessageVisibility`).
   * Used for releasing a message back to the queue with a retry delay or extending its lease.
   */
  async changeMessageVisibility(receiptHandle: string, visibilityTimeout: number, queue?: string): Promise<void> {
    const clamped = Math.min(Math.max(Math.floor(visibilityTimeout), 0), 43_200)
    await this.request('ChangeMessageVisibility', {
      QueueUrl: this.resolveQueueUrl(queue),
      ReceiptHandle: receiptHandle,
      VisibilityTimeout: clamped,
    })
  }

  /**
   * Fetch queue attributes (`AmazonSQS.GetQueueAttributes`).
   */
  async getQueueAttributes(attributeNames: string[] = ['All'], queue?: string): Promise<Record<string, string>> {
    const res = await this.request<{ Attributes?: Record<string, string> }>('GetQueueAttributes', {
      QueueUrl: this.resolveQueueUrl(queue),
      AttributeNames: attributeNames,
    })
    return res.Attributes ?? {}
  }

  /**
   * Convenience: push a JSON-serializable envelope or string onto the queue.
   */
  async push(envelope: unknown, options: SqsSendMessageOptions = {}): Promise<SqsSendMessageResult> {
    const body = typeof envelope === 'string' ? envelope : JSON.stringify(envelope)
    return await this.sendMessage(body, options)
  }

  /**
   * Convenience: pop the next available message, or `null` if none available.
   */
  async pop(options: Omit<SqsReceiveMessageOptions, 'maxNumberOfMessages'> = {}): Promise<SqsMessage | null> {
    const messages = await this.receiveMessage({ ...options, maxNumberOfMessages: 1 })
    return messages[0] ?? null
  }

  /**
   * Convenience: acknowledge (delete) a message by receipt handle.
   */
  async ack(receiptHandle: string, queue?: string): Promise<void> {
    await this.deleteMessage(receiptHandle, queue)
  }

  /**
   * Convenience: release a message back onto the queue after `delaySeconds`.
   */
  async release(receiptHandle: string, delaySeconds = 0, queue?: string): Promise<void> {
    await this.changeMessageVisibility(receiptHandle, delaySeconds, queue)
  }

  /**
   * Convenience: approximate visible + delayed message count from SQS attributes.
   */
  async size(queue?: string): Promise<number> {
    const attrs = await this.getQueueAttributes(
      ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesDelayed'],
      queue,
    )
    const visible = Number(attrs.ApproximateNumberOfMessages ?? 0)
    const delayed = Number(attrs.ApproximateNumberOfMessagesDelayed ?? 0)
    return (Number.isFinite(visible) ? visible : 0) + (Number.isFinite(delayed) ? delayed : 0)
  }
}

export function createSqsQueue(config: SqsQueueConfig): SqsQueue {
  return new SqsQueue(config)
}

/**
 * Build an `SqsQueue` from `config/queue.ts` + environment variables.
 */
export async function getConfiguredSqsQueue(queueName?: string): Promise<SqsQueue> {
  const { queue: queueConfig } = await import('@stacksjs/config')
  const sqs = queueConfig?.connections?.sqs as Partial<SqsQueueConfig> | undefined
  const key = sqs?.key || process.env.AWS_ACCESS_KEY_ID || ''
  const secret = sqs?.secret || process.env.AWS_SECRET_ACCESS_KEY || ''
  const region = sqs?.region || process.env.AWS_REGION || 'us-east-1'
  const prefix = sqs?.prefix || process.env.SQS_PREFIX || ''
  const suffix = sqs?.suffix || process.env.SQS_SUFFIX || ''
  const endpoint = sqs?.endpoint || process.env.SQS_ENDPOINT || undefined

  return new SqsQueue({
    key,
    secret,
    sessionToken: sqs?.sessionToken || process.env.AWS_SESSION_TOKEN || undefined,
    region,
    prefix,
    suffix,
    queue: queueName || sqs?.queue || 'default',
    endpoint,
    waitTimeSeconds: sqs?.waitTimeSeconds,
    visibilityTimeout: sqs?.visibilityTimeout,
  })
}
