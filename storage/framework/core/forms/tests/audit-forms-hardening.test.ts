import { describe, expect, it } from 'bun:test'
import { checkUpload } from '../src/uploads'

describe('forms upload magic-byte hardening', () => {
  const field = {
    name: 'resume',
    label: 'Resume',
    type: 'file' as const,
  }
  const limits = {
    maxBytes: 5 * 1024 * 1024,
    allowedTypes: ['pdf', 'png', 'docx'],
  }

  it('rejects spoofed .pdf and .docx uploads when leading bytes do not match magic signature', () => {
    const htmlBytes = new TextEncoder().encode('<!DOCTYPE html><script>alert(1)</script>')

    const badPdf = checkUpload(field, { name: 'resume.pdf', size: htmlBytes.length, bytes: htmlBytes }, limits)
    expect(badPdf?.status).toBe(422)
    expect(badPdf?.message).toContain('.pdf')

    const badDocx = checkUpload(field, { name: 'cv.docx', size: htmlBytes.length, bytes: htmlBytes }, limits)
    expect(badDocx?.status).toBe(422)
    expect(badDocx?.message).toContain('.docx')
  })

  it('accepts genuine .pdf, .png, and .docx uploads matching their magic signatures', () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj')
    expect(checkUpload(field, { name: 'resume.pdf', size: 1024, bytes: pdfBytes }, limits)).toBeNull()

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00])
    expect(checkUpload(field, { name: 'photo.png', size: 1024, bytes: pngBytes }, limits)).toBeNull()

    const docxBytes = new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00])
    expect(checkUpload(field, { name: 'cv.docx', size: 1024, bytes: docxBytes }, limits)).toBeNull()
  })
})
