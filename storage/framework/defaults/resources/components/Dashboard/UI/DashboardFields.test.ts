import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderTemplate } from '@stacksjs/stx'

/**
 * The server HTML of the dashboard form fields.
 *
 * Every attribute of `Input`, `Select` and `Textarea` is bound on the client,
 * so until hydration, and for good without JavaScript, the field is whatever
 * the server rendered. Bound-only, that was a password field showing what was
 * typed in plain text, a control with no name for assistive tech, and a form
 * that posted nothing under the field's name.
 */

const dir = mkdtempSync(join(tmpdir(), 'dashboard-fields-'))

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

async function field(markup: string): Promise<string> {
  const page = join(dir, `page-${Math.random().toString(36).slice(2)}.stx`)
  writeFileSync(page, `<form>${markup}</form>`)
  const html = String(await renderTemplate(page, { options: { componentsDir: import.meta.dir } as never }))
  return html.match(/<(?:input|select|textarea)\b[^>]*data-dashboard-field[^>]*>/)?.[0] ?? ''
}

describe('dashboard fields before hydration', () => {
  it('masks a password and names the field', async () => {
    const input = await field('<Input type="password" name="password" label="Password" autocomplete="current-password" placeholder="Enter your password" />')

    expect(input).toMatch(/\stype="password"/)
    expect(input).toMatch(/\sname="password"/)
    expect(input).toMatch(/\saria-label="Password"/)
    expect(input).toMatch(/\sautocomplete="current-password"/)
    expect(input).toMatch(/\splaceholder="Enter your password"/)
    // The client still owns them once mounted.
    expect(input).toContain(':type="effectiveType()"')
    expect(input).toContain(':aria-label="liveAriaLabel() || liveLabel() || null"')
  })

  it('prefers an explicit aria-label and defaults the type to text', async () => {
    const input = await field('<Input aria-label="Search issues" label="Search" />')

    expect(input).toMatch(/\saria-label="Search issues"/)
    expect(input).toMatch(/\stype="text"/)
    expect(input).not.toMatch(/\sname="/)

    // The camel-cased prop most callers write.
    expect(await field('<Input ariaLabel="Filter keys" />')).toMatch(/\saria-label="Filter keys"/)
  })

  it('names a select and a textarea', async () => {
    const select = await field('<Select name="plan" label="Plan" :options="[]" />')
    expect(select).toMatch(/\sname="plan"/)
    expect(select).toMatch(/\saria-label="Plan"/)

    const textarea = await field('<Textarea name="body" label="Message" placeholder="Say hello" />')
    expect(textarea).toMatch(/\sname="body"/)
    expect(textarea).toMatch(/\saria-label="Message"/)
    expect(textarea).toMatch(/\splaceholder="Say hello"/)
  })
})
