import type { DtmfDigit } from './media.ts'
import type { WebhookHttpMethod } from './types.ts'
import { invalid, phone, secureUrl } from './validation.ts'

export type GatherInputMode = 'dtmf' | 'speech'
export type GatherSpeechTimeout = number | 'auto'
export type DtmfFinishKey = '' | DtmfDigit
export type RecordTrimMode = 'trim-silence' | 'do-not-trim'
export type DialStatusCallbackEvent = 'initiated' | 'ringing' | 'answered' | 'completed'
export type RejectReason = 'busy' | 'rejected'

export interface PlayStep {
  type: 'play'
  url: string
  loop?: number
  digits?: string
}

export interface GatherStep {
  type: 'gather'
  input?: GatherInputMode | 'dtmf speech' | ReadonlyArray<GatherInputMode>
  action?: string
  method?: WebhookHttpMethod
  numDigits?: number
  timeout?: number
  finishOnKey?: DtmfFinishKey
  language?: string
  hints?: string
  speechTimeout?: GatherSpeechTimeout
  say?: string
  play?: string
  steps?: ReadonlyArray<{ type: 'say', text: string } | PlayStep>
}

export interface RecordStep {
  type: 'record'
  action?: string
  method?: WebhookHttpMethod
  timeout?: number
  finishOnKey?: string
  maxLength?: number
  playBeep?: boolean
  trim?: RecordTrimMode
  transcribe?: boolean
  transcribeCallback?: string
  recordingStatusCallback?: string
  recordingStatusCallbackMethod?: WebhookHttpMethod
}

export interface PauseStep {
  type: 'pause'
  length?: number
}

export interface DialClientStep {
  type: 'dial-client'
  identity: string
  callerId?: string
  timeout?: number
  action?: string
  method?: WebhookHttpMethod
  statusCallback?: string
  statusCallbackMethod?: WebhookHttpMethod
  statusCallbackEvent?: ReadonlyArray<DialStatusCallbackEvent>
  parameters?: Readonly<Record<string, string>>
}

export type VoiceStep = { type: 'say', text: string }
  | { type: 'hangup' }
  | { type: 'reject', reason?: RejectReason }
  | { type: 'dial', number: string }
  | { type: 'stream', url: string, parameters?: Readonly<Record<string, string>> }
  | PlayStep
  | GatherStep
  | RecordStep
  | PauseStep
  | DialClientStep

function xml(value: string): string {
  if (typeof value !== 'string' || value.length > 4000) invalid('TwiML content must contain at most 4000 characters.')

  for (const character of value) {
    const code = character.codePointAt(0)!
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 0xD800 && code <= 0xDFFF) || code === 0xFFFE || code === 0xFFFF) invalid('TwiML contains an invalid XML character.')
  }

  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;')
}

function renderAttrs(attrs: ReadonlyArray<[string, string | undefined]>): string {
  const parts: string[] = []

  for (const [name, value] of attrs) {
    if (value !== undefined)
      parts.push(` ${name}="${xml(value)}"`)
  }

  return parts.join('')
}

function validateMethod(method: 'GET' | 'POST' | undefined): 'GET' | 'POST' | undefined {
  if (method === undefined) return undefined

  if (method !== 'GET' && method !== 'POST') invalid('TwiML HTTP method must be GET or POST.')
  return method
}

function validateIntegerRange(value: number | undefined, min: number, max: number, label: string): string | undefined {
  if (value === undefined) return undefined

  if (!Number.isSafeInteger(value) || value < min || value > max)
    invalid(`${label} must be an integer between ${min} and ${max}.`)
  return String(value)
}

/** Build an XML-escaped `<Play>` TwiML element. */
export function playTwiml(options: Omit<PlayStep, 'type'>): string {
  const url = secureUrl(options.url, 'https:')
  const loop = validateIntegerRange(options.loop, 0, 100, 'Play loop')
  if (options.digits !== undefined && !/^[0-9*#w]{1,64}$/.test(options.digits))
    invalid('Play digits must contain only 0-9, *, #, or w.')
  const attrs = renderAttrs([
    ['loop', loop],
    ['digits', options.digits],
  ])
  return `<Play${attrs}>${xml(url)}</Play>`
}

/** Build an XML-escaped `<Gather>` TwiML element with optional nested `<Say>` / `<Play>` prompts. */
export function gatherTwiml(options: Omit<GatherStep, 'type'>): string {
  let inputValue: string | undefined

  if (options.input !== undefined) {
    const raw = typeof options.input === 'string' ? options.input : options.input.join(' ')
    const tokens = raw.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0 || tokens.some((t: string) => t !== 'dtmf' && t !== 'speech'))
      invalid('Gather input must be dtmf, speech, or both.')
    inputValue = [...new Set(tokens)].join(' ')
  }

  const action = options.action !== undefined ? secureUrl(options.action, 'https:') : undefined
  const method = validateMethod(options.method)
  const numDigits = validateIntegerRange(options.numDigits, 1, 100, 'Gather numDigits')
  const timeout = validateIntegerRange(options.timeout, 1, 300, 'Gather timeout')

  if (options.finishOnKey !== undefined && !/^[0-9*#]?$/.test(options.finishOnKey))
    invalid('Gather finishOnKey must be empty or a single digit, *, or #.')

  let speechTimeout: string | undefined

  if (options.speechTimeout !== undefined) {
    speechTimeout = options.speechTimeout === 'auto'
      ? 'auto'
      : validateIntegerRange(options.speechTimeout, 1, 60, 'Gather speechTimeout')
  }

  const attrs = renderAttrs([
    ['input', inputValue],
    ['action', action],
    ['method', method],
    ['numDigits', numDigits],
    ['timeout', timeout],
    ['finishOnKey', options.finishOnKey],
    ['language', options.language],
    ['hints', options.hints],
    ['speechTimeout', speechTimeout],
  ])

  const children: string[] = []
  if (options.say !== undefined)
    children.push(`<Say>${xml(options.say)}</Say>`)
  if (options.play !== undefined)
    children.push(playTwiml({ url: options.play }))

  if (options.steps) {
    if (options.steps.length > 20)
      invalid('Gather has too many nested instructions.')

    for (const child of options.steps) {
      if (child.type === 'say') children.push(`<Say>${xml(child.text)}</Say>`)
      else if (child.type === 'play') children.push(playTwiml(child))
      else invalid('Unsupported nested Gather TwiML instruction.')
    }
  }

  return children.length > 0
    ? `<Gather${attrs}>${children.join('')}</Gather>`
    : `<Gather${attrs}/>`
}

/** Build an XML-escaped `<Record>` TwiML element. */
export function recordTwiml(options: Omit<RecordStep, 'type'> = {}): string {
  const action = options.action !== undefined ? secureUrl(options.action, 'https:') : undefined
  const method = validateMethod(options.method)
  const timeout = validateIntegerRange(options.timeout, 0, 600, 'Record timeout')
  const maxLength = validateIntegerRange(options.maxLength, 1, 14400, 'Record maxLength')

  if (options.finishOnKey !== undefined && !/^[0-9*#]{1,12}$/.test(options.finishOnKey))
    invalid('Record finishOnKey must contain only digits, *, or #.')
  if (options.trim !== undefined && options.trim !== 'trim-silence' && options.trim !== 'do-not-trim')
    invalid('Record trim must be trim-silence or do-not-trim.')

  const transcribeCallback = options.transcribeCallback !== undefined
    ? secureUrl(options.transcribeCallback, 'https:')
    : undefined
  const recordingStatusCallback = options.recordingStatusCallback !== undefined
    ? secureUrl(options.recordingStatusCallback, 'https:')
    : undefined
  const recordingStatusCallbackMethod = validateMethod(options.recordingStatusCallbackMethod)

  const attrs = renderAttrs([
    ['action', action],
    ['method', method],
    ['timeout', timeout],
    ['finishOnKey', options.finishOnKey],
    ['maxLength', maxLength],
    ['playBeep', options.playBeep !== undefined ? String(options.playBeep) : undefined],
    ['trim', options.trim],
    ['transcribe', options.transcribe !== undefined ? String(options.transcribe) : undefined],
    ['transcribeCallback', transcribeCallback],
    ['recordingStatusCallback', recordingStatusCallback],
    ['recordingStatusCallbackMethod', recordingStatusCallbackMethod],
  ])

  return `<Record${attrs}/>`
}

/** Convenience builders for use inside `voiceResponse([...])`. */
export function playStep(options: Omit<PlayStep, 'type'>): PlayStep {
  return { type: 'play', ...options }
}

export function gatherStep(options: Omit<GatherStep, 'type'>): GatherStep {
  return { type: 'gather', ...options }
}

export function pauseTwiml(options: Omit<PauseStep, 'type'> = {}): string {
  const length = validateIntegerRange(options.length, 1, 3600, 'Pause length')
  const attrs = renderAttrs([['length', length]])
  return `<Pause${attrs}/>`
}

export function dialClientTwiml(options: Omit<DialClientStep, 'type'>): string {
  if (!options.identity || options.identity.length > 121 || !/^[\w.:@-]+$/.test(options.identity))
    invalid('Dial client identity must be 1..121 safe identifier characters.')
  const callerId = options.callerId !== undefined ? phone(options.callerId) : undefined
  const timeout = validateIntegerRange(options.timeout, 5, 600, 'Dial timeout')
  const action = options.action !== undefined ? secureUrl(options.action, 'https:') : undefined
  const method = validateMethod(options.method)
  const dialAttrs = renderAttrs([
    ['callerId', callerId],
    ['timeout', timeout],
    ['action', action],
    ['method', method],
  ])
  const statusCallback = options.statusCallback !== undefined ? secureUrl(options.statusCallback, 'https:') : undefined
  const statusCallbackMethod = validateMethod(options.statusCallbackMethod)
  const statusCallbackEvent = options.statusCallbackEvent?.length
    ? options.statusCallbackEvent.join(' ')
    : undefined
  const clientAttrs = renderAttrs([
    ['statusCallback', statusCallback],
    ['statusCallbackMethod', statusCallbackMethod],
    ['statusCallbackEvent', statusCallbackEvent],
  ])
  const params = Object.entries(options.parameters ?? {})
  if (params.length > 20) invalid('Too many Dial Client parameters.')

  if (params.length === 0) {
    return `<Dial${dialAttrs}><Client${clientAttrs}>${xml(options.identity)}</Client></Dial>`
  }

  const paramNodes = params.map(([name, value]) => `<Parameter name="${xml(name)}" value="${xml(value)}"/>`).join('')
  return `<Dial${dialAttrs}><Client${clientAttrs}><Identity>${xml(options.identity)}</Identity>${paramNodes}</Client></Dial>`
}

export function recordStep(options: Omit<RecordStep, 'type'> = {}): RecordStep {
  return { type: 'record', ...options }
}

export function pauseStep(options: Omit<PauseStep, 'type'> = {}): PauseStep {
  return { type: 'pause', ...options }
}

export function dialClientStep(options: Omit<DialClientStep, 'type'>): DialClientStep {
  return { type: 'dial-client', ...options }
}

/** Small safe vocabulary for incoming-call responses. Raw TwiML passed to call APIs must already be trusted. */
export function voiceResponse(steps: readonly VoiceStep[]): string {
  if (steps.length > 50) invalid('TwiML has too many instructions.')
  const content = steps.map((step) => {
    if (step.type === 'say') return `<Say>${xml(step.text)}</Say>`
    if (step.type === 'hangup') return '<Hangup/>'

    if (step.type === 'reject') {
      const reason = step.reason ?? 'rejected'
      if (reason !== 'busy' && reason !== 'rejected') invalid('Invalid rejection reason.')
      return `<Reject reason="${reason}"/>`
    }

    if (step.type === 'dial') return `<Dial><Number>${phone(step.number)}</Number></Dial>`
    if (step.type === 'play') return playTwiml(step)
    if (step.type === 'gather') return gatherTwiml(step)
    if (step.type === 'record') return recordTwiml(step)
    if (step.type === 'pause') return pauseTwiml(step)
    if (step.type === 'dial-client') return dialClientTwiml(step)

    if (step.type === 'stream') {
      const url = secureUrl(step.url, 'wss:')
      if (new URL(url).search || url.includes('?')) invalid('Media Stream URLs cannot contain query parameters.')
      const parameters = Object.entries(step.parameters ?? {})
      if (parameters.length > 20) invalid('Too many Media Stream custom parameters.')
      const children = parameters.map(([name, value]) => {
        if (!name || name.length + value.length >= 500) invalid('Stream parameter names and values must total fewer than 500 characters.')
        return `<Parameter name="${xml(name)}" value="${xml(value)}"/>`
      }).join('')
      return `<Connect><Stream url="${xml(url)}">${children}</Stream></Connect>`
    }

    return invalid('Unsupported TwiML instruction.')
  }).join('')
  const result = `<?xml version="1.0" encoding="UTF-8"?><Response>${content}</Response>`
  if (result.length > 4000) invalid('TwiML exceeds the 4000 character call API limit.')
  return result
}
