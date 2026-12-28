/**
 * `<AccessForm>` is the password form of a protected environment, for an
 * app's own coming soon page. The gate reads what it posts, so these pin the
 * two against each other.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { ACCESS_QUERY, ACCESS_RETURN_QUERY } from '@stacksjs/router/password-protection'
import { renderTemplate } from '@stacksjs/stx'

const components = join(import.meta.dir, '../../storage/framework/defaults/resources/components/Marketing')

async function render(markup: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'access-form-'))
  try {
    const view = join(dir, 'page.stx')
    writeFileSync(view, `<main>${markup}</main>`)
    return String(await renderTemplate(view, { options: { componentsDir: components } }))
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const action = (html: string): string => / action="([^"]*)"/.exec(html)![1]!.replaceAll('&amp;', '&')

describe('AccessForm', () => {
  test('posts the password where the gate reads it, with no script', async () => {
    const html = await render('<AccessForm />')
    expect(html).toContain('method="post"')
    expect(html).toContain('name="password"')
    expect(action(html)).toBe(`?${ACCESS_QUERY}=unlock`)
    expect(html).toContain('for="access-password"')
    expect(html).toMatch(/id="access-error"[^>]*><\/p>/)
  })

  test('keeps where the visitor was going', async () => {
    const query = new URLSearchParams(action(await render('<AccessForm to="/pricing?plan=pro&seats=2" />')))
    expect(query.get(ACCESS_RETURN_QUERY)).toBe('/pricing?plan=pro&seats=2')
  })

  test('says what went wrong, and nothing an address made up', async () => {
    expect(await render('<AccessForm outcome="wrong" />')).toContain('That password is not right.')
    expect(await render('<AccessForm outcome="wait" />')).toContain('Too many wrong passwords.')
    expect(await render('<AccessForm outcome="expired" />')).toContain('That link has expired.')
    expect(await render('<AccessForm outcome="constructor" />')).toMatch(/id="access-error"[^>]*><\/p>/)
  })
})
