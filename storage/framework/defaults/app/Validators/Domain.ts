import { defineValidator } from '@stacksjs/validation'

const MAX_DOMAIN_LENGTH = 253
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const TLD_PATTERN = /^(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/
const ALLOWED_FLAGS = new Set(['public', 'wildcard'])
const PRIVATE_TLDS = new Set(['localhost', 'local', 'internal', 'lan', 'invalid'])

function isPrivateOrLocalDomain(hostname: string, labels: string[]): boolean {
  const tld = labels[labels.length - 1] ?? ''
  if (PRIVATE_TLDS.has(tld))
    return true
  if (hostname === 'home.arpa' || hostname.endsWith('.home.arpa'))
    return true

  return false
}

/**
 * Built-in DNS domain name validator (`domain: 'Domain'`, `'domain'`,
 * `'Domain:public'`, or `'Domain:wildcard,public'`).
 *
 * Trims and lowercases input, then validates RFC 1035/1123 labels (1 to 63
 * ASCII alphanumeric/hyphen characters, max 253 total length, at least two
 * labels, and a valid alphabetic or punycode TLD). Pass `'wildcard'` to allow
 * a leading `*.` wildcard label and `'public'` to block local/internal TLDs.
 */
export default defineValidator({
  name: 'Domain',
  description: 'Fully-qualified DNS domain name',
  example: 'example.com',
  rule: schema => schema.string().required(),

  transform: value => value.trim().toLowerCase(),

  validate(value, { field, args }) {
    const flags = new Set<string>()

    for (const rawArg of args) {
      const flag = rawArg.trim().toLowerCase()
      if (!flag)
        continue
      if (!ALLOWED_FLAGS.has(flag))
        throw new Error(`[validation] Domain validator received unknown option "${rawArg}". Allowed options: public, wildcard.`)

      flags.add(flag)
    }

    if (!value || value.length > MAX_DOMAIN_LENGTH)
      return `The ${field} must be a valid domain name.`

    let candidate = value

    if (candidate.startsWith('*.')) {
      if (!flags.has('wildcard'))
        return `The ${field} must be a valid domain name.`

      candidate = candidate.slice(2)
    }

    if (!candidate || candidate.startsWith('.') || candidate.endsWith('.'))
      return `The ${field} must be a valid domain name.`

    const labels = candidate.split('.')
    if (labels.length < 2)
      return `The ${field} must be a valid domain name.`

    for (const label of labels) {
      if (!LABEL_PATTERN.test(label))
        return `The ${field} must be a valid domain name.`
    }

    const tld = labels[labels.length - 1]!
    if (!TLD_PATTERN.test(tld))
      return `The ${field} must be a valid domain name.`

    if (flags.has('public') && isPrivateOrLocalDomain(candidate, labels))
      return `The ${field} must be a public domain name.`

    return true
  },
})
