import { describe, expect, it } from 'bun:test'
import { FileValidator } from '../src/file-validator'

class FakeUpload {
  originalName: string
  mimetype: string
  size: number
  file: Blob

  constructor(originalName: string, mimetype: string, file: Blob) {
    this.originalName = originalName
    this.mimetype = mimetype
    this.size = file.size
    this.file = file
  }
}

describe('FileValidator Office & container magic-byte enforcement', () => {
  it('rejects plain text or HTML masquerading as .docx, .xlsx, .epub, or .mov', async () => {
    const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    const validator = new FileValidator().mime([docxMime, 'application/epub+zip', 'video/quicktime'])

    const fakeDocxBlob = new File(['<script>alert(1)</script>'], 'payload.docx', { type: docxMime })
    const fakeDocx = new FakeUpload('payload.docx', docxMime, fakeDocxBlob)
    const resFake = await validator.validateAsync!(fakeDocx)
    expect(resFake.valid).toBe(false)
    expect(resFake.errors?.[0]?.message).toContain('does not look like')

    // Real ZIP container header (PK\x03\x04) passes for .docx
    const realDocxBlob = new File([new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00])], 'report.docx', { type: docxMime })
    const realDocx = new FakeUpload('report.docx', docxMime, realDocxBlob)
    const resReal = await validator.validateAsync!(realDocx)
    expect(resReal.valid).toBe(true)

    // Fake .epub (plain text claiming application/epub+zip) is rejected
    const fakeEpubBlob = new File(['<html>not an epub</html>'], 'book.epub', { type: 'application/epub+zip' })
    const fakeEpub = new FakeUpload('book.epub', 'application/epub+zip', fakeEpubBlob)
    const resFakeEpub = await validator.validateAsync!(fakeEpub)
    expect(resFakeEpub.valid).toBe(false)
    expect(resFakeEpub.errors?.[0]?.message).toContain('does not look like')

    // Fake .mov (plain text claiming video/quicktime) is rejected
    const fakeMovBlob = new File(['not a quicktime file'], 'clip.mov', { type: 'video/quicktime' })
    const fakeMov = new FakeUpload('clip.mov', 'video/quicktime', fakeMovBlob)
    const resFakeMov = await validator.validateAsync!(fakeMov)
    expect(resFakeMov.valid).toBe(false)
    expect(resFakeMov.errors?.[0]?.message).toContain('does not look like')
  })
})
