import { describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import { buildMimeMessage, encodeRfc2047Folded } from '../src/mime'

function decodeWords(header: string): string {
  return header.split(/\r\n /).map(word => Buffer.from(word.replace(/^=\?UTF-8\?B\?|\?=$/g, ''), 'base64').toString('utf-8')).join('')
}

describe('Subject encoding', () => {
  it('leaves an ASCII subject alone', () => {
    expect(encodeRfc2047Folded('Your invoice')).toBe('Your invoice')
  })

  it('splits a long non-ASCII subject into folded words within RFC limits', () => {
    const subject = `Récapitulatif ${'é'.repeat(200)} 你好 😀`
    const encoded = encodeRfc2047Folded(subject)
    for (const word of encoded.split('\r\n '))
      expect(word.length).toBeLessThanOrEqual(75)
    expect(decodeWords(encoded)).toBe(subject)
  })

  it('no line of the built message is longer than 998 characters', () => {
    const message = buildMimeMessage({ from: 'a@example.com', to: 'b@example.com', subject: 'é'.repeat(400), text: 'hi' })
    for (const line of message.split('\r\n'))
      expect(line.length).toBeLessThanOrEqual(998)
  })
})
