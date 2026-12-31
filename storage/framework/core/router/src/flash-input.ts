import { log } from '@stacksjs/logging/runtime'

/**
 * The most a flash cookie's value may weigh. A browser keeps about 4096 bytes
 * for a cookie with its name and attributes, and drops a bigger one whole.
 */
const MAX_VALUE_LENGTH = 3600

let config: typeof import('@stacksjs/config') | undefined

/** The rule a refused form follows: no password, token, card detail or `dontFlash` field. */
function flashableField(name: string): boolean {
  // eslint-disable-next-line ts/no-require-imports
  config ??= require('@stacksjs/config') as typeof import('@stacksjs/config')
  return config.flashableField(name)
}

function clean(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(clean)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
    return withoutSecrets(value as Record<string, unknown>)

  return value
}

/** Input less every field that must not be written into a cookie, at any depth. */
export function withoutSecrets(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input)
    .filter(([name]) => flashableField(name))
    .map(([name, value]) => [name, clean(value)]))
}

function encode(payload: unknown): string {
  return encodeURIComponent(JSON.stringify(payload))
}

/**
 * Old input as a cookie value. Past what a browser keeps, the longest answers
 * are left out, so the form still gets the others back.
 */
export function encodeFlashInput(input: Record<string, unknown>): string {
  const kept = { ...input }
  const dropped: string[] = []
  let value = encode(kept)

  while (value.length > MAX_VALUE_LENGTH) {
    const weights = Object.keys(kept).map(name => [name, encode(kept[name] ?? null).length] as const)
    const [longest] = weights.reduce((a, b) => b[1] > a[1] ? b : a)
    delete kept[longest]
    dropped.push(longest)
    value = encode(kept)
  }

  if (dropped.length)
    log.warn(`[Router] Flashed input is too long for a cookie, so request.old() will not have: ${dropped.join(', ')}`)
  return value
}

/** Any other flash payload as a cookie value, with a warning when a browser would drop it. */
export function encodeFlash(name: string, payload: unknown): string {
  const value = encode(payload)
  if (value.length > MAX_VALUE_LENGTH)
    log.warn(`[Router] The ${name} flash cookie is ${value.length} bytes, and browsers drop a cookie over about 4096. Flash less, or keep it in the session.`)
  return value
}
