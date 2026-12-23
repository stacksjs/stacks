import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { processDirectives } from '@stacksjs/stx'

/**
 * Auth cards bind their colours to semantic `--stx-*` theme roles with
 * blue/neutral defaults (stacksjs/stacks#3653) and expose `--stx-auth-card-bg`
 * for slotted content.
 */

const components = resolve('storage/framework/defaults/resources/components/Dashboard')

async function renderRaw(markup: string): Promise<string> {
  const page = resolve(components, 'auth-theme-roles-test.stx')
  return await processDirectives(
    `<html><body><main>${markup}</main></body></html>`,
    {},
    page,
    { componentsDir: components, root: resolve('.'), buildMode: 'serve', debug: false } as never,
    new Set(),
  )
}

describe('auth card semantic theme roles (stacksjs/stacks#3653)', () => {
  it.each([
    ['LoginDashboard', '<LoginDashboard passkeys="true"></LoginDashboard>'],
    ['RegisterDashboard', '<RegisterDashboard></RegisterDashboard>'],
    ['ForgotPasswordDashboard', '<ForgotPasswordDashboard></ForgotPasswordDashboard>'],
    ['ResetPasswordDashboard', '<ResetPasswordDashboard></ResetPasswordDashboard>'],
    ['TwoFactorLogin', '<TwoFactorLogin></TwoFactorLogin>'],
    ['ConfirmPassword', '<ConfirmPassword></ConfirmPassword>'],
  ])('%s exposes data-stx-auth-card, surface role and theme role variables with defaults', async (_name, markup) => {
    const html = await renderRaw(markup)
    expect(html).toContain('data-stx-auth-card')
    expect(html).toContain('data-auth-mark')
    expect(html).toContain('data-auth-surface')
    expect(html).toContain('--stx-auth-card-bg: var(--stx-panel, #ffffff)')
    expect(html).toContain('--stx-accent-solid, var(--stx-accent, #2563eb)')
    expect(html).toContain('--stx-accent-ink, #ffffff')
    expect(html).toContain('[data-dashboard-button="primary"]')
  }, 60_000)

  // The line under the card sits on the page background. neutral-500 is
  // 4.45:1 on an off-white page (#f6f8fa), under WCAG AA's 4.5:1, so it takes
  // the card's muted role, which an app sets to a colour that passes.
  it.each([
    ['LoginDashboard', '<LoginDashboard registration-disabled="false"></LoginDashboard>'],
    ['RegisterDashboard', '<RegisterDashboard></RegisterDashboard>'],
    ['ForgotPasswordDashboard', '<ForgotPasswordDashboard></ForgotPasswordDashboard>'],
    ['ResetPasswordDashboard', '<ResetPasswordDashboard></ResetPasswordDashboard>'],
  ])('%s colours the footer line under the card with the muted role', async (_name, markup) => {
    const html = await renderRaw(markup)
    const footer = html.match(/<p\b[^>]*\bdata-auth-footer\b[^>]*>/)?.[0]
    expect(footer).toBeDefined()
    expect(footer).not.toContain('text-neutral-500')
    expect(html).toMatch(/\[data-stx-auth-card\] \[data-auth-footer\][^{]*\{\s*color: var\(--stx-auth-fg-muted\);/)
  }, 60_000)
})
