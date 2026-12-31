import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { config } from '@stacksjs/config'
import { processDirectives } from '@stacksjs/stx'

/**
 * The signed-out auth pages paint whole from the server's HTML.
 *
 * Their containers are client components, and stx cloaks what only the client
 * can work out until it mounts. The heading, the field labels, the button's
 * words and the optional links were all left to the client, and the sign-in
 * form sat in a conditional template the browser does not render: the page
 * painted empty or half drawn, then everything moved when it hydrated (a
 * layout shift of 0.92 on a phone for /login). What the server knows is now
 * rendered, and stays bound for the client.
 */

const components = resolve('storage/framework/defaults/resources/components/Dashboard')

async function render(markup: string): Promise<string> {
  const page = resolve(components, 'first-paint.stx')
  const html = await processDirectives(`<html><body><main>${markup}</main></body></html>`, {}, page, { componentsDir: components, root: resolve('.'), buildMode: 'serve', debug: false } as never, new Set())
  // The markup only: scripts carry the same words as data.
  return html.slice(html.indexOf('<main'), html.indexOf('</main>')).replace(/<script\b[\s\S]*?<\/script>/g, '')
}

/** The opening tag of the first element whose text is `text`. */
function tagAround(html: string, text: string): string {
  const at = html.indexOf(`>${text}<`)
  expect(at, text).toBeGreaterThan(-1)
  return html.slice(html.lastIndexOf('<', at), at + 1)
}

describe('auth pages, first paint', () => {
  it('sign in: the form, its heading, labels and links, outside any template', async () => {
    const html = await render('<LoginDashboard registration-disabled="false" passkeys="true" icon="i-hugeicons-location-01" eyebrow="Acme"></LoginDashboard>')

    expect(tagAround(html, 'Welcome back')).toMatch(/<h1\s+:text="title\(\)"/)
    expect(tagAround(html, 'Sign in to your account')).toContain(':text="subtitle()"')
    expect(tagAround(html, 'Acme')).toContain('x-no-cloak')
    expect(html).toContain('i-hugeicons-location-01')
    expect(tagAround(html, 'Email address')).toContain(':text="liveLabel()"')
    expect(tagAround(html, 'Sign in')).toContain(':text=')
    // The form is shown, not a conditional template.
    expect(html).toMatch(/<div\s+:show="!challengeToken\(\)"\s+x-no-cloak\s*>/)
    const form = html.indexOf('<form')
    expect(html.lastIndexOf('<template', form)).toBe(-1)
    // A field has its size before the client styles it.
    const emailClasses = /<input[^>]*name="email"[^>]*\sclass="([^"]+)"/.exec(html)?.[1]
    expect(emailClasses?.split(/\s+/).sort()).toEqual(['block', 'border', 'h-8', 'px-3', 'py-1.5', 'rounded-lg', 'text-[13px]', 'w-full'])
    // The optional links show, and so does the passkey button the app turned on.
    expect(html).toMatch(/<a\s+:show="showForgotPassword\(\)"\s+x-no-cloak/)
    expect(html).toMatch(/<p\s+:show="showSignUp\(\)"\s+x-no-cloak/)
    expect(html).toMatch(/<button\s+:show="showPasskey\(\)"\s+x-no-cloak/)
  }, 60_000)

  it('sign in: a link the page turned off stays hidden until the client says otherwise', async () => {
    const html = await render('<Login show-sign-up="false"></Login>')
    expect(html).toMatch(/<p\s+:show="showSignUp\(\)"[^>]*\sx-cloak\s*>/)
    // No passkey button without the container saying passkeys are on.
    expect(html).toMatch(/<button\s+:show="showPasskey\(\)"\s+type="button"[^>]*\sx-cloak\s*>/)
  }, 60_000)

  it('register: the heading, the labels, the button and the configured legal links', async () => {
    const html = await render('<RegisterDashboard terms-url="https://acme.test/terms" privacy-url="" terms-version="3" icon="i-hugeicons-location-01" eyebrow="Acme"></RegisterDashboard>')

    expect(tagAround(html, 'Create an account')).toMatch(/<h1\s+:text="title\(\)"/)
    expect(tagAround(html, 'Full name')).toContain(':text="liveLabel()"')
    expect(tagAround(html, 'Create account')).toContain(':text=')
    // Agreement is asked for at once, and privacy is part of terms with no page for it.
    expect(html).toMatch(/<div\s+:show="termsUrl\(\)"\s+x-no-cloak/)
    expect(html.match(/<a\s+href="https:\/\/acme\.test\/terms"/g)).toHaveLength(2)
    expect(html).toMatch(/<p\s+:show="showLogin\(\)"\s+x-no-cloak/)
  }, 60_000)

  it('register: asks for no agreement when the app has no terms', async () => {
    // It linked /terms and /privacy, which only the dashboard's server has.
    const html = await render('<RegisterDashboard terms-url="" privacy-url="" terms-version=""></RegisterDashboard>')
    expect(html).toMatch(/<div\s+:show="termsUrl\(\)"[^>]*\sx-cloak\s*>/)
    expect(html).not.toContain('href="/terms"')
    expect(html).not.toContain('href="/privacy"')
  }, 60_000)

  it('change password: the form with its three fields, not the changed message', async () => {
    const html = await render('<ChangePasswordDashboard></ChangePasswordDashboard>')
    expect(tagAround(html, 'Choose a new password')).toMatch(/<h1\s+:text="title\(\)"/)
    for (const name of ['current_password', 'password', 'password_confirmation'])
      expect(html).toMatch(new RegExp(`<input[^>]*name="${name}"`))
    expect(html).toMatch(/<form\s+:show="!done\(\)"\s+x-no-cloak/)
    expect(html).toContain('At least 8 characters.')
    expect(tagAround(html, 'Save new password')).toContain(':text=')
  }, 60_000)

  it('forgot password: the form, not the sent message', async () => {
    const html = await render('<ForgotPasswordDashboard icon="i-hugeicons-location-01"></ForgotPasswordDashboard>')

    expect(tagAround(html, 'Forgot password?')).toMatch(/<h1\s+:text="title\(\)"/)
    expect(html).toMatch(/<div\s+:show="!success\(\)"\s+x-no-cloak\s*>/)
    expect(tagAround(html, 'Send reset link')).toContain(':text=')
  }, 60_000)

  it('register and reset: the password field asks for the policy\'s minimum (stacksjs/stacks#3604)', async () => {
    const auth = config.auth as { passwordPolicy?: unknown }
    const before = auth.passwordPolicy
    const asked = (html: string): string[] => [...html.matchAll(/<input[^>]*type="password"[^>]*>/g)]
      .map(input => /placeholder="([^"]*)"/.exec(input[0])?.[1] ?? '')
      .filter(placeholder => placeholder.startsWith('At least'))

    try {
      for (const minLength of [14, 10]) {
        auth.passwordPolicy = { minLength }
        const wanted = `At least ${minLength} characters`
        expect(asked(await render('<RegisterDashboard></RegisterDashboard>'))).toEqual([wanted])
        expect(asked(await render('<ResetPasswordDashboard></ResetPasswordDashboard>'))).toEqual([wanted])
      }

      // A form no container told keeps the framework's floor.
      expect(asked(await render('<Register></Register>'))).toEqual(['At least 8 characters'])
    }
    finally {
      auth.passwordPolicy = before
    }
  }, 60_000)
})
