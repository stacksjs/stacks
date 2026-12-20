import { describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import { attachmentBase64, attachmentBytes } from '../src/attachment-content'
import { buildMimeMessage } from '../src/mime'

const pdf = '%PDF-1.4 hello'
const pdfBase64 = Buffer.from(pdf).toString('base64')

describe('attachment content', () => {
  it('decodes string content by its declared encoding', () => {
    expect(attachmentBytes({ content: pdfBase64, encoding: 'base64' }).toString()).toBe(pdf)
    expect(attachmentBytes({ content: Buffer.from(pdf).toString('hex'), encoding: 'hex' }).toString()).toBe(pdf)
    expect(attachmentBytes({ content: pdf }).toString()).toBe(pdf)
    expect(attachmentBytes({ content: new TextEncoder().encode(pdf) }).toString()).toBe(pdf)
  })

  it('passes base64 through and encodes everything else', () => {
    expect(attachmentBase64({ content: pdfBase64, encoding: 'base64' })).toBe(pdfBase64)
    expect(attachmentBase64({ content: pdf })).toBe(pdfBase64)
  })

  it('a base64 attachment reaches the MIME message as its file, not as its base64 text', () => {
    const message = buildMimeMessage({
      from: 'a@example.com',
      to: 'b@example.com',
      subject: 'Invoice',
      text: 'Attached.',
      attachments: [{ filename: 'invoice.pdf', content: pdfBase64, encoding: 'base64', contentType: 'application/pdf' }],
    })
    expect(message).toContain(pdfBase64)
    expect(message).not.toContain(Buffer.from(pdfBase64).toString('base64'))
  })
})
