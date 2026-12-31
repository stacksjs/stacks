import { TelephonyError } from './errors.ts'
import { MemoryOperationJournal } from './journal.ts'
import type { OperationJournal } from './journal.ts'
import { TwilioTelephony } from './twilio.ts'
import type { AvailableNumber, Call, CallStatus, PhoneNumber } from './types.ts'
import { callStatuses, phone } from './validation.ts'

export interface FakeTelephonyOptions { availableNumbers?: AvailableNumber[], journal?: OperationJournal }
interface FakeState {
  available: AvailableNumber[]
  numbers: Map<string, PhoneNumber>
  calls: Map<string, Call>
  sequence: number
  failure?: 'before-request' | 'after-write' | 'rejected'
}
function nextSid(state: FakeState, prefix: string): string { return `${prefix}${(++state.sequence).toString(16).padStart(32, '0')}` }

function formatPriceMicros(micros: number): string {
  const sign = micros < 0 ? '-' : ''
  const abs = Math.abs(micros)
  return `${sign}${Math.floor(abs / 1_000_000)}.${String(abs % 1_000_000).padStart(6, '0')}`
}

function callJson(call: Call): Record<string, unknown> {
  return {
    ...call,
    sid: call.sid,
    parent_call_sid: call.parentSid ?? null,
    duration: call.durationSeconds == null ? null : String(call.durationSeconds),
    price: call.priceMicros == null ? null : formatPriceMicros(call.priceMicros),
    price_unit: call.priceCurrency ?? null,
    time_limit: call.timeLimitSeconds ?? null,
  }
}

function spawnDialedChildren(state: FakeState, parent: Call, twiml: string | null): void {
  if (!twiml)
    return

  const matches = twiml.matchAll(/<Dial\b[^>]*>[\s\S]*?<Number\b[^>]*>([^<]+)<\/Number>[\s\S]*?<\/Dial>/gi)

  for (const match of matches) {
    const dialed = match[1]?.trim()
    if (!dialed)
      continue

    const child: Call = {
      sid: nextSid(state, 'CA'),
      from: parent.direction === 'inbound' ? parent.to : parent.from,
      to: dialed,
      status: 'queued',
      direction: 'outbound-dial',
      parentSid: parent.sid,
      durationSeconds: null,
      priceMicros: null,
      priceCurrency: null,
      timeLimitSeconds: null,
    }
    state.calls.set(child.sid, child)
  }
}

function numberJson(number: PhoneNumber): Record<string, string | null> { return { sid: number.sid, phone_number: number.phoneNumber, voice_url: number.voiceUrl, sms_url: number.smsUrl ?? null, voice_method: number.voiceMethod ?? null, sms_method: number.smsMethod ?? null } }
function notFound(): Response { return Response.json({ code: 20404 }, { status: 404 }) }

function respond(state: FakeState, url: URL, method: string, params: URLSearchParams): Response {
  const path = url.pathname.split('/').slice(4).join('/')

  if (method === 'GET' && path.startsWith('AvailablePhoneNumbers/')) {
    const country = path.split('/')[1]
    const available = state.available.filter(number => number.voice && number.country === country && ![...state.numbers.values()].some(owned => owned.phoneNumber === number.phoneNumber) && (!url.searchParams.has('AreaCode') || number.phoneNumber.slice(2, 5) === url.searchParams.get('AreaCode'))).slice(0, Number(url.searchParams.get('PageSize') ?? 20))
    return Response.json({ available_phone_numbers: available.map(number => ({ phone_number: number.phoneNumber, iso_country: number.country, locality: number.locality, region: number.region, capabilities: { voice: number.voice, SMS: number.sms } })) })
  }

  if (path === 'IncomingPhoneNumbers.json') {
    if (method === 'GET') return Response.json({ incoming_phone_numbers: [...state.numbers.values()].filter(number => !url.searchParams.has('PhoneNumber') || number.phoneNumber === url.searchParams.get('PhoneNumber')).slice(0, 50).map(numberJson) })

    const selected = params.get('PhoneNumber')!
    if (!state.available.some(number => number.phoneNumber === selected) || [...state.numbers.values()].some(number => number.phoneNumber === selected)) return Response.json({}, { status: 400 })

    const number = { sid: nextSid(state, 'PN'), phoneNumber: selected, voiceUrl: params.get('VoiceUrl'), voiceMethod: 'POST' as const }
    state.numbers.set(number.sid, number)
    return Response.json(numberJson(number), { status: 201 })
  }

  if (path.startsWith('IncomingPhoneNumbers/')) {
    const numberSid = path.split('/')[1]!.replace('.json', '')
    const number = state.numbers.get(numberSid)
    if (!number) return notFound()

    if (method === 'DELETE') { state.numbers.delete(numberSid); return new Response(null, { status: 204 }) }
    if (params.has('VoiceUrl')) { number.voiceUrl = params.get('VoiceUrl'); number.voiceMethod = 'POST' }
    if (params.has('SmsUrl')) { number.smsUrl = params.get('SmsUrl'); number.smsMethod = 'POST' }
    return Response.json(numberJson(number))
  }

  if (path === 'Calls.json') {
    if (method === 'GET') {
      const to = url.searchParams.get('To')
      const from = url.searchParams.get('From')
      const parentSid = url.searchParams.get('ParentCallSid')
      const calls = [...state.calls.values()].filter(call =>
        (to === null || call.to === to)
        && (from === null || call.from === from)
        && (parentSid === null || call.parentSid === parentSid),
      )
      return Response.json({ calls: calls.slice(0, 50).map(callJson) })
    }
    // Simulate the verified caller-ID requirement rather than accepting arbitrary outbound sources.
    if (![...state.numbers.values()].some(number => number.phoneNumber === params.get('From'))) return Response.json({}, { status: 400 })

    const call: Call = { sid: nextSid(state, 'CA'), from: params.get('From')!, to: params.get('To')!, status: 'queued', direction: 'outbound-api', parentSid: null, timeLimitSeconds: params.has('TimeLimit') ? Number(params.get('TimeLimit')) : null }
    state.calls.set(call.sid, call)
    spawnDialedChildren(state, call, params.get('Twiml'))
    return Response.json(callJson(call), { status: 201 })
  }

  if (path.startsWith('Calls/')) {
    const callSid = path.split('/')[1]!.replace('.json', '')
    const call = state.calls.get(callSid)
    if (!call) return notFound()

    if (method === 'POST') {
      if (['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(call.status)) return Response.json({}, { status: 400 })

      if (params.has('Status')) call.status = params.get('Status') as CallStatus
      else if (params.has('Twiml') || params.has('Url')) {
        call.status = 'in-progress'
        spawnDialedChildren(state, call, params.get('Twiml'))
      }

      if (params.has('TimeLimit')) call.timeLimitSeconds = Number(params.get('TimeLimit'))
    }

    return Response.json(callJson(call))
  }

  return notFound()
}

/** Deterministic in-memory provider, routed through the real adapter's validation/journal/HTTP contracts. Never uses the network. */
export class FakeTelephony extends TwilioTelephony {
  readonly mode: 'fake' = 'fake'
  private readonly state: FakeState
  constructor(options: FakeTelephonyOptions = {}) {
    const state: FakeState = {
      available: structuredClone(options.availableNumbers ?? [
        { phoneNumber: '+14155550100', country: 'US', voice: true, sms: true },
        { phoneNumber: '+16135550100', country: 'CA', voice: true, sms: true },
      ]),
      numbers: new Map(),
      calls: new Map(),
      sequence: 0,
    }
    super({
      accountSid: `AC${'0'.repeat(32)}`,
      authToken: 'fake-only',
      journal: options.journal ?? new MemoryOperationJournal(),
      fetch: async (url, init) => {
        const failure = state.failure
        if (failure !== 'after-write') state.failure = undefined
        if (failure === 'before-request') throw new Error('Simulated transport loss')
        if (failure === 'rejected') return Response.json({}, { status: 400 })

        const method = init?.method ?? 'GET'
        const response = respond(state, new URL(url), method, new URLSearchParams(String(init?.body ?? '')))

        if (failure === 'after-write' && method !== 'GET' && response.ok) {
          state.failure = undefined
          throw new Error('Simulated lost response after commit')
        }

        return response
      },
    })
    this.state = state
  }

  failNext(mode: 'before-request' | 'after-write' | 'rejected'): void { this.state.failure = mode }
  receiveCall(input: { from: string, to: string, parentSid?: string | null }): Call {
    phone(input.from)
    phone(input.to)
    if (![...this.state.numbers.values()].some(number => number.phoneNumber === input.to)) throw new TelephonyError('not_found', 'The fake destination number has not been provisioned.')

    const call: Call = { sid: nextSid(this.state, 'CA'), from: input.from, to: input.to, status: 'ringing', direction: 'inbound', parentSid: input.parentSid ?? null }
    this.state.calls.set(call.sid, call)
    return structuredClone(call)
  }

  /** Create a simulated dialed child call linked to an existing parent call. */
  createChildCall(parentSid: string, to: string): Call {
    phone(to)
    const parent = this.state.calls.get(parentSid)
    if (!parent) throw new TelephonyError('not_found', 'Fake parent call was not found.')

    const child: Call = {
      sid: nextSid(this.state, 'CA'),
      from: parent.direction === 'inbound' ? parent.to : parent.from,
      to,
      status: 'queued',
      direction: 'outbound-dial',
      parentSid: parent.sid,
    }
    this.state.calls.set(child.sid, child)
    return structuredClone(child)
  }

  /** Explicit simulated billing, never a live provider price. */
  setCallBilling(callSid: string, input: { durationSeconds: number, priceMicros: number, currency: string }): void {
    const call = this.state.calls.get(callSid)
    if (!call) throw new TelephonyError('not_found', 'Fake call was not found.')
    if (!Number.isSafeInteger(input.durationSeconds) || input.durationSeconds < 0 || !Number.isSafeInteger(input.priceMicros) || !/^[A-Z]{3}$/.test(input.currency)) throw new TelephonyError('validation', 'Invalid simulated billing.')

    Object.assign(call, { durationSeconds: input.durationSeconds, priceMicros: input.priceMicros, priceCurrency: input.currency })
  }

  /** Explicit simulation only; a fake does not advance the call lifecycle on a timer. */
  setCallStatus(callSid: string, status: CallStatus): void {
    const call = this.state.calls.get(callSid)
    if (!call) throw new TelephonyError('not_found', 'Fake call was not found.')
    if (!callStatuses.includes(status)) throw new TelephonyError('validation', 'Invalid fake call status.')

    call.status = status
  }
}
