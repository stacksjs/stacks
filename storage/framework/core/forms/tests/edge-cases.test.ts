import { describe, expect, test } from 'bun:test'
import {
  checkSubmissionSpam,
  checkUpload,
  extensionOf,
  isOwnedUploadPath,
  malwareUploadRefusal,
} from '../src'

describe('@stacksjs/forms spam, upload path & validation edge cases', () => {
  test('checkSubmissionSpam detects honeypot, sub-threshold submit times, negative elapsed times, and respects disabled policy', () => {
    expect(checkSubmissionSpam({ honeypot: 'bot-filled' })).toBe('honeypot')
    expect(checkSubmissionSpam({ honeypot: '   ' })).toBeNull()
    expect(checkSubmissionSpam({ honeypot: 'bot-filled' }, { honeypot: false })).toBeNull()
    expect(checkSubmissionSpam({ renderedAtMs: 500 })).toBe('too_fast')
    expect(checkSubmissionSpam({ renderedAtMs: -100 })).toBe('too_fast')
    expect(checkSubmissionSpam({ renderedAtMs: '1200' })).toBe('too_fast')
    expect(checkSubmissionSpam({ renderedAtMs: 5000 })).toBeNull()
    expect(checkSubmissionSpam({ renderedAtMs: 100 }, { minSubmitSeconds: 0 })).toBeNull()
  })

  test('isOwnedUploadPath blocks directory traversal, backslashes, URLs, control bytes, and cross-form references', () => {
    const form = { uuid: 'form-abc-123' }
    expect(isOwnedUploadPath(form, 'forms/form-abc-123/resume.pdf')).toBe(true)

    for (const bad of [
      '',
      'forms/form-abc-123/',
      'forms/other-form/resume.pdf',
      'forms/form-abc-123/../other/secret.pdf',
      '/forms/form-abc-123/resume.pdf',
      'forms/form-abc-123\\..\\secret.pdf',
      'https://evil.com/forms/form-abc-123/x.pdf',
      'forms/form-abc-123/file\u0000.pdf',
      `forms/form-abc-123/${'a'.repeat(1020)}.pdf`,
      null,
      123,
    ]) {
      expect(isOwnedUploadPath(form, bad)).toBe(false)
    }
  })

  test('checkUpload enforces size before type, handles empty/NaN sizes, denyAll, and extension extraction', () => {
    const field = {
      name: 'resume',
      label: 'Resume',
      type: 'file' as const,
      required: true,
    }
    const limits = { maxBytes: 1024 * 1024, allowedTypes: ['pdf', 'png'] }

    expect(checkUpload(field, { name: 'cv.PDF', size: 1000 }, limits)).toBeNull()
    expect(checkUpload(field, { name: 'cv.pdf', size: 0 }, limits)?.status).toBe(422)
    expect(checkUpload(field, { name: 'cv.pdf', size: Number.NaN }, limits)?.status).toBe(422)
    // Oversized disallowed file still reports 413 first
    expect(checkUpload(field, { name: 'payload.exe', size: 5 * 1024 * 1024 }, limits)?.status).toBe(413)
    expect(checkUpload(field, { name: 'payload.exe', size: 100 }, limits)?.status).toBe(422)
    expect(checkUpload(field, { name: 'cv.pdf', size: 100 }, { maxBytes: 1024, allowedTypes: [], denyAll: true })?.status).toBe(422)

    expect(extensionOf('.gitignore')).toBe('')
    expect(extensionOf('dir/sub/photo.JPEG')).toBe('jpeg')
    expect(extensionOf('no-ext')).toBe('')

    expect(malwareUploadRefusal({ code: 'MALWARE_DETECTED' }, field)?.status).toBe(422)
    expect(malwareUploadRefusal({ code: 'MALWARE_SCAN_FAILED' }, field)?.status).toBe(503)
    expect(malwareUploadRefusal(new Error('unrelated'), field)).toBeNull()
  })
})
