import { describe, expect, test } from 'bun:test'
import { checkSubmissionSpam, nameContainsLink } from '../src/spam'

describe('checkSubmissionSpam', () => {
  test('a filled honeypot is a bot, an empty one is not', () => {
    expect(checkSubmissionSpam({ honeypot: 'https://spam.example' })).toBe('honeypot')
    expect(checkSubmissionSpam({ honeypot: '   ' })).toBeNull()
    expect(checkSubmissionSpam({ honeypot: 'x' }, { honeypot: false })).toBeNull()
  })

  test('a form sent faster than a person could fill it is too fast', () => {
    expect(checkSubmissionSpam({ renderedAtMs: 800 })).toBe('too_fast')
    expect(checkSubmissionSpam({ renderedAtMs: '1200' })).toBe('too_fast')
    expect(checkSubmissionSpam({ renderedAtMs: 4000 })).toBeNull()
    expect(checkSubmissionSpam({ renderedAtMs: 800 }, { minSubmitSeconds: 0 })).toBeNull()
  })

  test('no timing and nothing in the honeypot passes', () => {
    expect(checkSubmissionSpam({})).toBeNull()
    expect(checkSubmissionSpam({ renderedAtMs: 'soon' })).toBeNull()
  })
})

describe('links in names', () => {
  // Real signups from a live app: the name carries the link, the email is a
  // victim's, and the app's welcome email delivers it.
  const spam = [
    '💰Rekor 70.000 TL bonus! Ucretsiz hesabini ac ve parayi aninda katla! https://bit.ly/4gqgm1l 💰',
    'Claim your prize at www.example-prize.ru',
    'Free money example.ru/claim now',
    'bit.ly/abc',
  ]
  const people = ['Ada Lovelace', 'J.R.R. Tolkien', 'Dr. Mary-Jane O\'Neil', 'Zoë Saldaña', 'ACME Inc.', 'li.wei', 'eqelyvrpgs']

  test('a link in a name is spam', () => {
    for (const name of spam) expect(nameContainsLink(name)).toBe(true)
    expect(checkSubmissionSpam({ names: [spam[0]] })).toBe('link_in_name')
  })

  test('real names, with dots and accents, are not', () => {
    for (const name of people) expect(nameContainsLink(name)).toBe(false)
    expect(checkSubmissionSpam({ names: people })).toBeNull()
  })

  test('can be turned off', () => {
    expect(checkSubmissionSpam({ names: [spam[0]] }, { rejectLinksInNames: false })).toBeNull()
  })
})

describe('requireFields', () => {
  test('a submission without the honeypot fields did not come from the page', () => {
    expect(checkSubmissionSpam({}, { requireFields: true })).toBe('missing_fields')
    expect(checkSubmissionSpam({ honeypot: '' }, { requireFields: true })).toBe('missing_fields')
    expect(checkSubmissionSpam({ honeypot: '', renderedAtMs: 9000 }, { requireFields: true })).toBeNull()
  })

  test('is off unless asked for', () => {
    expect(checkSubmissionSpam({})).toBeNull()
  })
})
