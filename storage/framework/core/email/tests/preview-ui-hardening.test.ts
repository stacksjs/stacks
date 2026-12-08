import { describe, expect, it } from 'bun:test'
import { renderIndexHtml, renderPreviewHtml } from '../src/preview-ui'

describe('Email preview UI slug escaping hardening', () => {
  it('URL-encodes and HTML-escapes mailable slugs in href and iframe src attributes', () => {
    const evilSlug = 'welcome" onload="alert(1)'
    const mailable = {
      name: 'Welcome',
      slug: evilSlug,
      file: '/app/Mail/Welcome.ts',
    } as any

    const indexHtml = renderIndexHtml([mailable])
    expect(indexHtml).not.toContain('onload="alert(1)"')
    expect(indexHtml).toContain(encodeURIComponent(evilSlug))

    const previewHtml = renderPreviewHtml(mailable, {
      inspection: { subject: 'Hi', to: [{ address: 'a@b.com' }] },
      html: '<p>Hi</p>',
      text: 'Hi',
    } as any)
    expect(previewHtml).not.toContain('onload="alert(1)"')
    expect(previewHtml).toContain(encodeURIComponent(evilSlug))
  })
})
