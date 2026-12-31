/**
 * Infrequently-called request helper utilities (date format parsing, wildcard
 * path/route matching, MIME shorthands, fallback signed-URL verification).
 *
 * Extracted from `stacks-router.ts` and loaded lazily on first use.
 */

import process from 'node:process'

export function parseFormattedDate(raw: string, format: string): Date | null {
  const tokens: string[] = []
  let regexStr = '^'

  for (let i = 0; i < format.length;) {
    const rest = format.slice(i)

    if (rest.startsWith('YYYY')) {
      tokens.push('YYYY')
      regexStr += '(\\d{4})'
      i += 4
    }
    else if (rest.startsWith('MM')) {
      tokens.push('MM')
      regexStr += '(\\d{2})'
      i += 2
    }
    else if (rest.startsWith('DD')) {
      tokens.push('DD')
      regexStr += '(\\d{2})'
      i += 2
    }
    else if (rest.startsWith('HH')) {
      tokens.push('HH')
      regexStr += '(\\d{2})'
      i += 2
    }
    else if (rest.startsWith('mm')) {
      tokens.push('mm')
      regexStr += '(\\d{2})'
      i += 2
    }
    else if (rest.startsWith('ss')) {
      tokens.push('ss')
      regexStr += '(\\d{2})'
      i += 2
    }
    else {
      regexStr += format[i]!.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      i += 1
    }
  }

  regexStr += '$'
  const match = new RegExp(regexStr).exec(raw.trim())
  if (!match)
    return null

  let year = 1970
  let month = 1
  let day = 1
  let hour = 0
  let minute = 0
  let second = 0

  for (let idx = 0; idx < tokens.length; idx++) {
    const val = Number.parseInt(match[idx + 1]!, 10)

    switch (tokens[idx]) {
      case 'YYYY': year = val; break
      case 'MM': month = val; break
      case 'DD': day = val; break
      case 'HH': hour = val; break
      case 'mm': minute = val; break
      case 'ss': second = val; break
    }
  }

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59)
    return null

  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))

  if (
    Number.isNaN(date.getTime())
    || date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return null
  }

  return date
}

export function wildcardMatch(pattern: string, value: string): boolean {
  if (pattern === '*')
    return true

  let pIdx = 0
  let vIdx = 0
  let starIdx = -1
  let matchIdx = 0
  const pLen = pattern.length
  const vLen = value.length

  while (vIdx < vLen) {
    if (pIdx < pLen && pattern[pIdx] === '*') {
      starIdx = pIdx
      matchIdx = vIdx
      pIdx++
    }
    else if (pIdx < pLen && pattern[pIdx] === value[vIdx]) {
      pIdx++
      vIdx++
    }
    else if (starIdx !== -1) {
      pIdx = starIdx + 1
      matchIdx++
      vIdx = matchIdx
    }
    else {
      return false
    }
  }

  while (pIdx < pLen && pattern[pIdx] === '*')
    pIdx++

  return pIdx === pLen
}

export function normalizeMimeShorthand(type: string): string {
  const lower = type.trim().toLowerCase()
  if (lower === 'json') return 'application/json'
  if (lower === 'html') return 'text/html'
  if (lower === 'xml') return 'application/xml'
  if (lower === 'text' || lower === 'txt') return 'text/plain'

  return lower
}

export function fallbackVerifySignedUrl(urlStr: string, options?: { absolute?: boolean }): boolean {
  const secret = process.env.APP_KEY || process.env.STACKS_SIGNED_URL_SECRET
  if (!secret || secret.length < 16)
    return false

  let parsed: URL

  try {
    parsed = new URL(urlStr, process.env.APP_URL || 'https://localhost')
  }
  catch {
    return false
  }

  const sigs = parsed.searchParams.getAll('signature')
  if (sigs.length !== 1 || !sigs[0])
    return false

  const presented = sigs[0].toLowerCase()
  const expVals = parsed.searchParams.getAll('expires')
  if (expVals.length > 1) return false

  if (expVals.length === 1) {
    if (!/^\d+$/.test(expVals[0]!)) return false
    if (Date.now() / 1000 > Number.parseInt(expVals[0]!, 10)) return false
  }

  const stripped = new URL(parsed.toString())
  stripped.searchParams.delete('signature')
  stripped.searchParams.sort()
  const checkPayload = (payload: string) => {
    const expected = new Bun.CryptoHasher('sha256', secret).update(payload).digest('hex').toLowerCase()
    if (expected.length !== presented.length) return false

    let diff = 0
    for (let i = 0; i < expected.length; i++)
      diff |= expected.charCodeAt(i) ^ presented.charCodeAt(i)
    return diff === 0
  }
  if (options?.absolute === false)
    return checkPayload(`${stripped.pathname}${stripped.search}`)

  return checkPayload(stripped.toString())
}
