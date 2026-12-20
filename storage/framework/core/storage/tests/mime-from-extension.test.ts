import { describe, expect, it } from 'bun:test'
import { mimeFromExtension } from '../src/mime-from-extension'

describe('mimeFromExtension', () => {
  it('names the formats uploads commonly are', () => {
    // These fell back to octet-stream, so a presigned .webp upload was signed
    // for a type the browser does not send.
    expect(mimeFromExtension('avatars/me.webp')).toBe('image/webp')
    expect(mimeFromExtension('photos/IMG.AVIF')).toBe('image/avif')
    expect(mimeFromExtension('exports/report.csv')).toBe('text/csv')
    expect(mimeFromExtension('clips/a.webm')).toBe('video/webm')
    expect(mimeFromExtension('fonts/inter.woff2')).toBe('font/woff2')
  })

  it('still falls back for what it does not know', () => {
    expect(mimeFromExtension('archive.tar.gz')).toBe('application/octet-stream')
    expect(mimeFromExtension('README')).toBe('application/octet-stream')
  })
})
