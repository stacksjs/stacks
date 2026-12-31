import { describe, expect, test } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'
import { renderStx } from './fixtures/stx-page'

const components = resolve('storage/framework/defaults/resources/components/Dashboard/Auth')
const views = resolve('storage/framework/defaults/views/dashboard')

function read(path: string): string {
  return dashboardSource(path, 'utf8')
}

describe('dashboard authentication legal navigation', () => {
  test('the dashboard\'s sign-up links the legal pages the dashboard serves', async () => {
    // The page's own content, without the layout it sits in.
    const page = read(resolve(views, 'register.stx')).match(/@section\('content'\)([\s\S]*)@endsection/)![1]!
    const html = await renderStx(page, resolve(views, 'register.stx'))
    expect(html).toMatch(/<a\s+href="\/terms"/)
    expect(html).toMatch(/<a\s+href="\/privacy"/)
    expect(read(resolve(views, 'terms.stx'))).toContain('<TermsDashboard />')
    expect(read(resolve(views, 'privacy.stx'))).toContain('<PrivacyDashboard />')
  })

  test('legal pages share one reusable document shell and canonical actions', () => {
    const shell = read(resolve(components, 'LegalDocument.stx'))
    const terms = read(resolve(components, 'TermsDashboard.stx'))
    const privacy = read(resolve(components, 'PrivacyDashboard.stx'))

    expect(shell).toContain('<slot />')
    expect(shell).toContain('<Button tag="a" href="/register" variant="secondary">')
    expect(terms).toContain('<LegalDocument')
    expect(privacy).toContain('<LegalDocument')
    expect(terms).not.toContain('<button')
    expect(privacy).not.toContain('<button')
  })
})
