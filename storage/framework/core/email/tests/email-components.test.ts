import { describe, expect, test } from 'bun:test'
import { defaultsResourcesPath } from '@stacksjs/path'
import { inlineCss } from '../src/css-inliner'
import { template, templateByName } from '../src/template'

// stacksjs/stacks#1901 (B1) — <EmailLayout> & co. component library.
//
// Renders the bundled stx email templates directly through stx's
// `renderEmail` with the framework's componentsDir, asserting that
// the bulletproof scaffold lands in the output. We deliberately go
// around the `template()` helper here for unit-level isolation —
// these tests pin the templates/components themselves, independent
// of path resolution. (Since stacksjs/stacks#1944, `template()`
// also resolves the `defaults/` dir as a fallback after userland
// `resources/emails/`; that resolution order is covered by
// template-resolution.test.ts.) The renderer integration with
// `template()` is exercised by the preview tests, which also wire
// through the same `componentsDir`.

async function renderBundled(name: string, vars: Record<string, unknown>): Promise<string> {
  const { renderEmail } = await import('@stacksjs/stx')
  const templatePath = defaultsResourcesPath(`emails/${name}.stx`)
  const componentsDir = defaultsResourcesPath('components/Email')
  const { html } = await renderEmail(templatePath, vars, { componentsDir })
  return html
}

const baseVars = {
  appName: 'Acme',
  appUrl: 'https://acme.test',
  userName: 'Ada',
  primaryColor: '#3451b2',
  subject: 'Test subject',
}

describe('bundled email templates use the <EmailLayout> component', () => {
  test('welcome.stx renders the layout scaffold', async () => {
    const html = await renderBundled('welcome', baseVars)
    expect(html.length).toBeGreaterThan(2000)
    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('<body')
    expect(html).toContain('max-width:600px')
    expect(html).toContain('background-color:#f4f4f5')
    // `title` flows from layout prop, taking the bound subject.
    expect(html).toContain('<title>Test subject</title>')
    // <EmailText size="heading"> renders the heading
    expect(html).toContain('Welcome to Acme!')
    expect(html).toContain('font-weight:600')
    // <EmailButton href=...>Get Started</EmailButton> renders the table CTA
    expect(html).toContain('Get Started')
    expect(html).toContain('href="https://acme.test"')
    expect(html).toContain('mso-padding-alt')
  })

  test('password-reset.stx renders the button + URL fallback', async () => {
    const html = await renderBundled('password-reset', {
      ...baseVars,
      resetUrl: 'https://acme.test/reset/abc123',
      expireMinutes: 30,
    })
    expect(html).toContain('Reset Password')
    expect(html).toContain('href="https://acme.test/reset/abc123"')
    expect(html).toContain('30 minutes')
  })

  test('password-changed.stx renders the security warning panel', async () => {
    const html = await renderBundled('password-changed', {
      ...baseVars,
      changedAt: '2026-05-26T10:00:00Z',
      supportEmail: 'support@acme.test',
    })
    expect(html).toContain("Didn't make this change?")
    expect(html).toContain('support@acme.test')
    expect(html).toContain('2026-05-26T10:00:00Z')
  })

  test('email-verification.stx renders the verify CTA', async () => {
    const html = await renderBundled('email-verification', {
      ...baseVars,
      verificationUrl: 'https://acme.test/verify/xyz',
      expiryMinutes: 15,
    })
    expect(html).toContain('Verify Email Address')
    expect(html).toContain('https://acme.test/verify/xyz')
    expect(html).toContain('15 minutes')
  })

  test('every rendered email carries the bulletproof body wrapper', async () => {
    const html = await renderBundled('welcome', baseVars)
    // <table role="presentation"> is the wrapper every email client
    // respects. Confirming both the outer page-bg row and the inner
    // content card are present.
    expect((html.match(/<table\s+role="presentation"/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect(html).toContain('cellpadding="0"')
    expect(html).toContain('cellspacing="0"')
  })

  test('EmailButton renders with overridable bg colour', async () => {
    const html = await renderBundled('welcome', { ...baseVars, primaryColor: '#ff00aa' })
    expect(html).toContain('background-color:#ff00aa')
    expect(html).toContain('mso-padding-alt:14px 32px')
  })
})

describe('the base email design', () => {
  async function renderInline(body: string, vars: Record<string, unknown> = {}): Promise<string> {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'stacks-email-design-'))
    const file = join(dir, 'probe.stx')
    writeFileSync(file, body)
    const { renderEmail } = await import('@stacksjs/stx')
    const { html } = await renderEmail(file, vars, { componentsDir: defaultsResourcesPath('components/Email') })
    return html
  }

  test('<EmailLayout> brand, preheader and footer render when given, and are absent when not', async () => {
    const html = await renderInline(`<EmailLayout title="Hi" preheader="Your key is inside" brand="Acme" brandUrl="https://acme.test" accent="#f59e0b" footer="Sent because you bought Acme."><EmailText>Body</EmailText></EmailLayout>`)
    expect(html).toContain('Your key is inside')
    expect(html).toContain('mso-hide:all')
    expect(html).toContain('>Acme</a>')
    expect(html).toContain('href="https://acme.test"')
    expect(html).toContain('background-color:#f59e0b')
    expect(html).toContain('Sent because you bought Acme.')

    const bare = await renderInline(`<EmailLayout title="Hi"><EmailText>Body</EmailText></EmailLayout>`)
    expect(bare).not.toContain('mso-hide:all')
    expect(bare).not.toContain('class="email-brand-name"')
  })

  test('the card has a border, since Gmail strips a shadow, and dark mode and phone rules ship', async () => {
    const html = await renderInline(`<EmailLayout title="Hi"><EmailText>Body</EmailText></EmailLayout>`)
    expect(html).toContain('border:1px solid #e4e4e7')
    expect(html).toContain('border-radius:12px')
    expect(html).toContain('@media (prefers-color-scheme: dark)')
    expect(html).toContain('@media only screen and (max-width: 620px)')
    // The rules are in the head, and the component's own source is not
    // appended to the email, which is what a style element in the component
    // used to cause.
    expect(html.indexOf('@media (prefers-color-scheme: dark)')).toBeLessThan(html.indexOf('</head>'))
    expect(html).not.toContain('defineProps')
  })

  test('<EmailText> hooks into dark mode unless the template chose its own colour', async () => {
    const html = await renderInline(`<EmailLayout><EmailText size="heading">Title</EmailText><EmailText>Plain</EmailText><EmailText color="#b45309">Brand</EmailText></EmailLayout>`)
    expect(html).toContain('class="email-heading"')
    expect(html).toContain('class="email-text"')
    expect(html).toMatch(/<p\s+class=""\s+style="[^"]*color:#b45309/)
  })

  test('<EmailCode> is large, monospace and selectable as one unit', async () => {
    const html = await renderInline(`<EmailLayout><EmailCode>UPLK-7RKR-Z2BJ-V6QV-4PUH</EmailCode></EmailLayout>`)
    expect(html).toContain('UPLK-7RKR-Z2BJ-V6QV-4PUH')
    expect(html).toContain('class="email-code"')
    expect(html).toContain('ui-monospace')
    expect(html).toContain('user-select:all')
    expect(html).not.toContain('break-all')
  })

  test('<EmailButton> automatically computes accessible WCAG foreground contrast for bright vs dark backgrounds', async () => {
    const bright = await renderInline(`<EmailLayout><EmailButton href="https://acme.test" bg="#fb7185">Open</EmailButton></EmailLayout>`)
    expect(bright).toContain('background-color:#fb7185')
    expect(bright).toContain('color:#111827')

    const dark = await renderInline(`<EmailLayout><EmailButton href="https://acme.test" bg="#1e3a8a">Open</EmailButton></EmailLayout>`)
    expect(dark).toContain('background-color:#1e3a8a')
    expect(dark).toContain('color:#ffffff')
  })

  test('<EmailBadge>, <EmailCallout>, <EmailDetails>, and <EmailCodeBlock> render with dark-mode hooks', async () => {
    const html = await renderInline(
      `<EmailLayout title="Alert" brand="Acme" badge="Error" badgeTone="error" accentBar="{{ true }}">
        <EmailBadge tone="warning">Degraded</EmailBadge>
        <EmailCallout tone="error" title="Action required">Check logs immediately.</EmailCallout>
        <EmailDetails :rows="rows" />
        <EmailCodeBlock label="Trace" tone="error">TypeError: invalid column</EmailCodeBlock>
      </EmailLayout>`,
      { rows: [{ label: 'Where', value: 'map (native)', mono: true }, { label: 'Environment', value: 'production' }] },
    )
    expect(html).toContain('email-badge-error')
    expect(html).toContain('email-badge-warning')
    expect(html).toContain('email-callout-error')
    expect(html).toContain('Action required')
    expect(html).toContain('email-kv-table')
    expect(html).toContain('map (native)')
    expect(html).toContain('email-codeblock-error')
    expect(html).toContain('TypeError: invalid column')
  })

  test('renders HQ brand lockup with site-root raster tile, tight wordmark, mono HQ chip, and no SVG or accent dot', async () => {
    const html = await renderInline(
      `<EmailLayout title="Weekly digest" brand="AnalyticsHQ" brandUrl="https://analyticshq.org"><EmailText>Body</EmailText></EmailLayout>`,
    )
    expect(html).toContain('class="email-brand-icon"')
    expect(html).toContain('src="https://analyticshq.org/email-mark.png"')
    expect(html).toMatch(/width="32"\s+height="32"/)
    expect(html).toContain('background-color:#ffffff;border:1px solid #e4e4e7;border-radius:9px')
    expect(html).toContain('letter-spacing:-0.04em')
    expect(html).toContain('>Analytics</span>')
    expect(html).toContain('class="email-brand-chip"')
    expect(html).toContain('ui-monospace')
    expect(html).toContain('>HQ</span>')
    expect(html).toContain('href="https://analyticshq.org"')
    expect(html).not.toContain('<svg')
    expect(html).not.toContain('width:9px;height:9px;border-radius:5px')
  })

  test('normalizes bare hosts, derives site-root icon origin from deep links, and rejects unsafe schemes or SVG icons', async () => {
    const bareHost = await renderInline(
      `<EmailLayout title="Alert" brand="AnalyticsHQ" brandUrl="analyticshq.org"><EmailText>Body</EmailText></EmailLayout>`,
    )
    expect(bareHost).toContain('href="https://analyticshq.org"')
    expect(bareHost).toContain('src="https://analyticshq.org/email-mark.png"')

    const deepLink = await renderInline(
      `<EmailLayout title="Key created" brand="MapsHQ" brandUrl="https://mapshq.org/dashboard/keys?x=1"><EmailText>Body</EmailText></EmailLayout>`,
    )
    expect(deepLink).toContain('href="https://mapshq.org/dashboard/keys?x=1"')
    expect(deepLink).toContain('src="https://mapshq.org/email-mark.png"')

    const unsafeLink = await renderInline(
      `<EmailLayout title="Safe" brand="AnalyticsHQ" brandUrl="javascript:alert(1)" brandIconUrl="data:image/svg+xml,<svg/>"><EmailText>Body</EmailText></EmailLayout>`,
    )
    expect(unsafeLink).not.toContain('javascript:')
    expect(unsafeLink).not.toContain('data:image')
    expect(unsafeLink).not.toContain('class="email-brand-icon"')
    expect(unsafeLink).toContain('>Analytics</span>')
    expect(unsafeLink).toContain('>HQ</span>')

    const svgIcon = await renderInline(
      `<EmailLayout title="Safe" brand="Acme" brandUrl="https://acme.test" brandIconUrl="/logo.svg"><EmailText>Body</EmailText></EmailLayout>`,
    )
    expect(svgIcon).not.toContain('logo.svg')
    expect(svgIcon).not.toContain('class="email-brand-icon"')
    expect(svgIcon).toContain('width:9px;height:9px;border-radius:5px')

    const protocolRelative = await renderInline(
      `<EmailLayout title="Safe" brand="Acme" brandUrl="//evil.test/phish" brandIconUrl="//evil.test/icon.png"><EmailText>Body</EmailText></EmailLayout>`,
    )
    expect(protocolRelative).not.toContain('evil.test')
    expect(protocolRelative).not.toContain('class="email-brand-icon"')
  })

  test('supports explicit raster brandIconUrl, custom brandBadge, and brandIconUrl opt-out', async () => {
    const custom = await renderInline(
      `<EmailLayout title="Hi" brand="Stacks" brandUrl="https://stacksjs.com/docs" brandIconUrl="/img/email-mark.png" brandBadge="CLOUD"><EmailText>Body</EmailText></EmailLayout>`,
    )
    expect(custom).toContain('href="https://stacksjs.com/docs"')
    expect(custom).toContain('src="https://stacksjs.com/img/email-mark.png"')
    expect(custom).toContain('>Stacks</span>')
    expect(custom).toContain('>CLOUD</span>')
    expect(custom).not.toContain('width:9px;height:9px;border-radius:5px')

    const optOut = await renderInline(
      `<EmailLayout title="Hi" brand="MapsHQ" brandUrl="https://mapshq.org" brandIconUrl="false"><EmailText>Body</EmailText></EmailLayout>`,
    )
    expect(optOut).not.toContain('class="email-brand-icon"')
    expect(optOut).not.toContain('email-mark.png')
    expect(optOut).toContain('>Maps</span>')
    expect(optOut).toContain('>HQ</span>')
  })

  test('accepts interpolated badgeTone and accentBar strings cleanly', async () => {
    const active = await renderInline(
      `<EmailLayout title="Alert" brand="MapsHQ" badge="Warning" badgeTone="{{ tone }}" accentBar="{{ showBar }}"><EmailText>Body</EmailText></EmailLayout>`,
      { tone: 'warning', showBar: 'true' },
    )
    expect(active).toContain('class="email-badge-warning"')
    expect(active).toContain('height:3px;font-size:1px;line-height:1px;')

    const fallback = await renderInline(
      `<EmailLayout title="Info" brand="MapsHQ" badge="Note" badgeTone="{{ tone }}" accentBar="{{ showBar }}"><EmailText>Body</EmailText></EmailLayout>`,
      { tone: 'custom-unknown', showBar: 'false' },
    )
    expect(fallback).toContain('class="email-badge-neutral"')
    expect(fallback).not.toContain('height:3px;font-size:1px;line-height:1px;')
  })

  test('coerces interpolated boolean props in notification, EmailLink, and EmailList (#3777)', async () => {
    const levelCases: Array<{ level: string, accent: string }> = [
      { level: 'error', accent: '#dc2626' },
      { level: 'warning', accent: '#d97706' },
      { level: 'success', accent: '#15803d' },
      { level: 'info', accent: '#2563eb' },
    ]
    for (const { level, accent } of levelCases) {
      const { html } = await template('notification', {
        variables: {
          appName: 'Acme',
          appUrl: 'https://acme.test',
          level,
          subject: 'Disk full',
          paragraphs: [[{ text: 'Root volume is at 95%.' }]],
        },
        inline: true,
      })
      expect(html).toContain(`height:3px;font-size:1px;line-height:1px;background-color:${accent};`)
    }

    const suppressed = await template('notification', {
      variables: {
        appName: 'Acme',
        appUrl: 'https://acme.test',
        level: 'error',
        accentBar: 'false',
        subject: 'Quiet alert',
        paragraphs: [[{ text: 'No top bar requested.' }]],
      },
      inline: true,
    })
    expect(suppressed.html).not.toContain('height:3px;')

    const plain = await template('notification', {
      variables: {
        appName: 'Acme',
        appUrl: 'https://acme.test',
        accentBar: 'false',
        subject: 'General update',
        paragraphs: [[{ text: 'Routine notice.' }]],
      },
      inline: true,
    })
    expect(plain.html).not.toContain('height:3px;')

    const links = await renderInline(
      `<EmailLayout title="Links">
        <EmailLink href="https://acme.test/a" underline="false">No underline literal</EmailLink>
        <EmailLink href="https://acme.test/b" underline="{{ off }}">No underline interpolated</EmailLink>
        <EmailLink href="https://acme.test/c" underline="{{ on }}">Underline interpolated</EmailLink>
        <EmailLink href="https://acme.test/d">Default underline</EmailLink>
      </EmailLayout>`,
      { off: false, on: true },
    )
    const linkMarkup = links.replace(/\s+style=/g, ' style=')
    expect(linkMarkup).toContain('href="https://acme.test/a" style="color:#3451b2;text-decoration:none;"')
    expect(linkMarkup).toContain('href="https://acme.test/b" style="color:#3451b2;text-decoration:none;"')
    expect(linkMarkup).toContain('href="https://acme.test/c" style="color:#3451b2;text-decoration:underline;"')
    expect(linkMarkup).toContain('href="https://acme.test/d" style="color:#3451b2;text-decoration:underline;"')

    const lists = await renderInline(
      `<EmailLayout title="Lists">
        <EmailList ordered="{{ off }}" :items="items" />
        <EmailList ordered="{{ on }}" :items="items" />
      </EmailLayout>`,
      { off: 'false', on: true, items: ['One', 'Two'] },
    )
    expect(lists).toMatch(/<ul\s+class="email-list"/)
    expect(lists).toMatch(/<ol\s+class="email-list"/)

    const siblings = await renderInline(
      `<EmailLayout title="Siblings" badge="Alert" badgeTone="{{ tone }}" accentBar="{{ on }}">
        <EmailBadge tone="{{ tone }}">Status</EmailBadge>
        <EmailCallout tone="{{ tone }}" title="Notice">Check status</EmailCallout>
        <EmailCodeBlock label="Output" tone="{{ codeTone }}">Error line</EmailCodeBlock>
        <EmailButton href="https://acme.test" variant="{{ variant }}" align="{{ align }}">Open</EmailButton>
        <EmailText size="{{ size }}" align="{{ align }}">Footer note</EmailText>
      </EmailLayout>`,
      { tone: 'error', on: true, codeTone: 'error', variant: 'danger', align: 'center', size: 'sm' },
    )
    expect(siblings).toContain('height:3px;font-size:1px;line-height:1px;')
    expect(siblings).toContain('class="email-badge-error"')
    expect(siblings).toContain('class="email-callout-error"')
    expect(siblings).toContain('class="email-codeblock email-codeblock-error"')
    expect(siblings).toContain('background-color:#dc2626')
    expect(siblings).toContain('text-align:center')
  })

  test('ships dark-mode hooks for HQ lockup and lists across prefers-color-scheme and Outlook data-ogsc', async () => {
    const raw = await renderInline(
      `<EmailLayout title="Dark" brand="AnalyticsHQ" brandUrl="https://analyticshq.org"><EmailList :items="items" /></EmailLayout>`,
      { items: ['First', 'Second'] },
    )
    const inlined = inlineCss(raw, { inline: true })

    for (const html of [raw, inlined]) {
      expect(html).toContain('.email-brand-icon { background-color: #ffffff !important; border-color: #27272a !important; }')
      expect(html).toContain('.email-brand-chip { background-color: #27272a !important; border-color: #3f3f46 !important; color: #f4f4f5 !important; }')
      expect(html).toContain('[data-ogsc] .email-brand-icon { background-color: #ffffff !important; border-color: #27272a !important; }')
      expect(html).toContain('[data-ogsc] .email-brand-chip { background-color: #27272a !important; border-color: #3f3f46 !important; color: #f4f4f5 !important; }')
    }

    expect(inlined).toContain('padding-left:30px !important;')
  })

  test('<EmailList> and .email-list standardize 30px bullet indentation for items, ordered lists, and slotted markup', async () => {
    const unordered = await renderInline(
      `<EmailLayout title="List"><EmailList :items="items" /></EmailLayout>`,
      { items: ['Enable 2FA', 'Rotate API keys'] },
    )
    expect(unordered).toMatch(/<ul\s+class="email-list"/)
    expect(unordered).toContain('padding:0 0 0 30px;')
    expect(unordered).toContain('padding-left:2px;')
    expect(unordered).toContain('Enable 2FA')
    expect(unordered).toContain('Rotate API keys')

    const ordered = await renderInline(
      `<EmailLayout title="Steps"><EmailList ordered="true" :items="items" /></EmailLayout>`,
      { items: ['Create key', 'Send request'] },
    )
    expect(ordered).toMatch(/<ol\s+class="email-list"/)
    expect(ordered).toContain('padding:0 0 0 30px;')

    const slotted = await renderInline(
      `<EmailLayout title="Custom"><EmailList><li>Custom bullet</li></EmailList></EmailLayout>`,
    )
    expect(slotted).toMatch(/<ul\s+class="email-list"/)
    expect(slotted).toContain('padding:0 0 0 30px;')
    expect(slotted).toContain('Custom bullet')

    const rawListInlined = inlineCss(
      await renderInline(`<EmailLayout title="Raw"><ul class="email-list"><li>Raw item</li></ul></EmailLayout>`),
      { inline: true },
    )
    expect(rawListInlined).toContain('padding-left:30px !important;')

    for (const name of ['welcome', 'password-changed'] as const) {
      const bundled = await renderBundled(name, {
        ...baseVars,
        changedAt: '2026-12-29T10:00:00Z',
        supportEmail: 'support@acme.test',
      })
      expect(bundled).toContain('class="email-list"')
      expect(bundled).toContain('padding:0 0 0 30px;')
      expect(bundled).not.toContain('padding-left:20px')
    }
  })

  test('all 10 bundled templates render the HQ lockup with zero raw braces and no SVG', async () => {
    const cases: Array<{ name: string, vars: Record<string, unknown> }> = [
      { name: 'password-changed', vars: { changedAt: '2026-12-29T10:00:00Z', supportEmail: 'support@mapshq.org' } },
      { name: 'password-reset', vars: { resetUrl: 'https://mapshq.org/reset/token', expireMinutes: 30 } },
      { name: 'email-verification', vars: { verificationUrl: 'https://mapshq.org/verify/token', expiryMinutes: 15, userName: 'Ada' } },
      { name: 'welcome', vars: { userName: 'Ada' } },
      { name: 'team-invitation', vars: { teamName: 'Cartography', role: 'admin', invitationUrl: 'https://mapshq.org/invite/1', expiresInDays: 7 } },
      {
        name: 'notification',
        vars: {
          subject: 'Quota warning',
          eyebrow: 'Billing',
          level: 'warning',
          badge: 'Warning',
          paragraphs: [[{ text: 'You reached 80% of monthly tile requests.' }]],
          details: [{ label: 'Project', value: 'MapsHQ Prod' }],
          actionUrl: 'https://mapshq.org/dashboard/billing',
          actionLabel: 'Review usage',
        },
      },
      {
        name: 'order-confirmation',
        vars: {
          customerName: 'Ada',
          orderId: 'ORD-42',
          orderUrl: 'https://mapshq.org/orders/42',
          items: [{ name: 'MapsHQ Pro', qty: 1, lineTotalLabel: '$49.00' }],
          subtotalLabel: '$49.00',
          shippingLabel: '$0.00',
          totalLabel: '$49.00',
        },
      },
      {
        name: 'license',
        vars: {
          keys: [{ name: 'Pro', key: 'MAPS-1234-5678', terms: '1 year of updates' }],
        },
      },
      { name: 'subscription-confirm', vars: { email: 'ada@mapshq.org', confirmUrl: 'https://mapshq.org/confirm/1' } },
      { name: 'subscription-confirmation', vars: { email: 'ada@mapshq.org', unsubscribeUrl: 'https://mapshq.org/unsub/1' } },
    ]

    for (const entry of cases) {
      const rendered = await renderBundled(entry.name, {
        appName: 'MapsHQ',
        appUrl: 'mapshq.org',
        primaryColor: '#2563eb',
        ...entry.vars,
      })
      const html = inlineCss(rendered, { inline: true })
      expect(html.length).toBeGreaterThan(1500)
      expect(html).toContain('class="email-brand-icon"')
      expect(html).toContain('src="https://mapshq.org/email-mark.png"')
      expect(html).toContain('href="https://mapshq.org"')
      expect(html).toContain('>Maps</span>')
      expect(html).toContain('class="email-brand-chip"')
      expect(html).toContain('>HQ</span>')
      expect(html).not.toContain('<svg')
      expect(html).not.toMatch(/&#123;|\{\{/)
    }

    // Verify template() and templateByName() normalize bare hosts, derive HQ marks, and honor opt-out
    const viaTemplate = await templateByName('notification', {
      inline: true,
      variables: {
        appName: 'MapsHQ',
        appUrl: 'mapshq.org/dashboard/keys',
        subject: 'Key rotated',
        level: 'info',
        badge: 'Security',
        paragraphs: [[{ text: 'Your API key was rotated.' }]],
      },
    })
    expect(viaTemplate.html).toContain('href="https://mapshq.org/dashboard/keys"')
    expect(viaTemplate.html).toContain('src="https://mapshq.org/email-mark.png"')
    expect(viaTemplate.html).toContain('class="email-badge-info"')
    expect(viaTemplate.html).not.toMatch(/&#123;|\{\{/)

    const optedOut = await template('welcome', {
      inline: true,
      variables: {
        appName: 'AnalyticsHQ',
        appUrl: 'analyticshq.org',
        brandIconUrl: false,
        userName: 'Ada',
      },
    })
    expect(optedOut.html).not.toContain('class="email-brand-icon"')
    expect(optedOut.html).toContain('href="https://analyticshq.org"')
    expect(optedOut.html).toContain('>Analytics</span>')
    expect(optedOut.html).toContain('>HQ</span>')
    expect(optedOut.html).toContain('padding-left:30px !important;')
    expect(optedOut.html).not.toMatch(/&#123;|\{\{/)
  })
})
