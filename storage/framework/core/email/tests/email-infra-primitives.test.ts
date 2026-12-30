import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'bun:test'
import {
  buildForwardedMessage,
  canonicalizePlusAddress,
  classifyBounce,
  computeInboundThreadId,
  detectMailLoop,
  evaluateEmailFirewall,
  extractControlHeaders,
  extractPlusTag,
  formatDeliveryWebhookEvents,
  formatInboundWebhookPayload,
  generateDkimKeyPair,
  generateEd25519DkimKeyPair,
  importDkimPrivateKey,
  LiquidRenderError,
  maskSupportPii,
  parseDmarcRuaReport,
  renderHostedEmailTemplate,
  renderLiquid,
  scanInboundMessage,
  screenMessageContent,
  signDkim,
  signDkimMulti,
  verifyDkim,
  verifyEmailAttachments,
} from '../src'

describe('@stacksjs/email infrastructure primitives', () => {
  it('supports dual RSA + Ed25519 DKIM signing, multi-sig stacking, and PEM import', () => {
    const rsa = generateDkimKeyPair()
    const ed = generateEd25519DkimKeyPair()
    const raw = 'From: hello@mail.example.com\r\nTo: ada@example.com\r\nSubject: Dual sig\r\n\r\nHello world\r\n'

    const edSigned = signDkim(raw, { domain: 'mail.example.com', selector: 'ed1', privateKey: ed.privateKey })
    expect(edSigned).toContain('a=ed25519-sha256')
    expect(verifyDkim(edSigned, ed.publicKey).ok).toBe(true)
    expect(ed.record).toMatch(/^v=DKIM1; k=ed25519; p=/)

    const stacked = signDkimMulti(raw, [
      { domain: 'mail.example.com', selector: 'chq1', privateKey: rsa.privateKey },
      { domain: 'primary.example.com', selector: 'ed1', privateKey: ed.privateKey },
    ])
    expect(stacked.match(/DKIM-Signature:/g)?.length).toBe(2)

    const imported = importDkimPrivateKey(rsa.privateKey)
    expect(imported.algorithm).toBe('rsa-sha256')
    expect(imported.bits).toBe(2048)
    expect(imported.record).toBe(rsa.record)
  })

  it('classifies bounces into 7 categories and masks 4+ digit PII for support', () => {
    const hard = classifyBounce({ response: '550 5.1.1 The email account that you tried to reach does not exist. gsmtp', mxHost: 'aspmx.l.google.com' })
    expect(hard.classification).toBe('invalid_address')
    expect(hard.shouldSuppress).toBe(true)
    expect(hard.provider).toBe('gmail')
    expect(hard.explanation).toContain('Gmail says this mailbox does not exist.')

    const full = classifyBounce({ response: '452 4.2.2 Mailbox full', smtpCode: 452, enhancedCode: '4.2.2' })
    expect(full.classification).toBe('mailbox_unavailable')
    expect(full.shouldSuppress).toBe(false)

    const rate = classifyBounce({ response: '421 4.7.28 Unusual rate of unsolicited mail', mxHost: 'gmail-smtp-in.l.google.com' })
    expect(rate.classification).toBe('frequency_volume')

    const masked = maskSupportPii('550 5.1.1 rejected order 987654 for code 12345')
    expect(masked).toBe('550 5.1.1 rejected order ****** for code *****')
  })

  it('evaluates pre-send firewall rules with allow-wins precedence and screens phishing shapes', async () => {
    const parsed = canonicalizePlusAddress('Ada+promo@Example.com')
    expect(parsed?.canonical).toBe('ada@example.com')
    expect(parsed?.hasPlusTag).toBe(true)

    const blockedTemp = await evaluateEmailFirewall('user@mailinator.com', {
      enabledChecks: ['temp_providers'],
      entries: [],
    })
    expect(blockedTemp.allowed).toBe(false)
    expect(blockedTemp.matchedRule).toBe('temp_providers')

    const allowWins = await evaluateEmailFirewall('vip+tag@mailinator.com', {
      enabledChecks: ['temp_providers', 'plus_addressing'],
      entries: [{ list: 'allow', value: 'vip@mailinator.com' }],
    })
    expect(allowWins.allowed).toBe(true)
    expect(allowWins.matchedList).toBe('allow')

    expect(screenMessageContent({
      fromName: 'PayPal Security',
      ownDomain: 'evil.example',
      html: '<p>Hello</p>',
    }).code).toBe('sender_blocked')

    expect(screenMessageContent({
      fromName: 'Acme',
      ownDomain: 'acme.example',
      html: '<a href="https://phish.evil">https://bank.example/login</a>',
    }).code).toBe('phishing_shape')
  })

  it('verifies attachments strictly by magic bytes and rejects spoofed or active files', () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00])
    const ok = verifyEmailAttachments([
      { filename: 'logo.png', contentType: 'application/octet-stream', content: Buffer.from(pngBytes).toString('base64') },
      { filename: 'invite.ics', content: Buffer.from('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR').toString('base64') },
    ])
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.attachments[0]!.contentType).toBe('image/png')
      expect(ok.attachments[1]!.contentType).toBe('text/calendar')
    }

    const spoofed = verifyEmailAttachments([
      { filename: 'photo.png', content: Buffer.from('<html><script>alert(1)</script></html>').toString('base64') },
    ])
    expect(spoofed.ok).toBe(false)

    const pdfJs = verifyEmailAttachments([
      { filename: 'invoice.pdf', content: Buffer.from('%PDF-1.7\n/JavaScript (alert(1))').toString('base64') },
    ])
    expect(pdfJs.ok).toBe(false)
  })

  it('renders sandboxed Liquid templates with Global CSS inlining and DoS guardrails', () => {
    const rendered = renderHostedEmailTemplate({
      subject: 'Hi {{ name | upcase }}',
      html: '<p class="lead">Welcome {{ name }}</p>{% for item in items %}<li>{{ forloop.index }}: {{ item }}</li>{% endfor %}',
      text: 'Welcome {{ name }}',
      globalCss: '.lead { color: #111827; font-size: 16px; }',
      variables: { name: '<b>Ada</b>', items: ['One', 'Two'] },
    })
    expect(rendered.subject).toBe('Hi <B>ADA</B>')
    expect(rendered.html).toContain('&lt;b&gt;Ada&lt;/b&gt;')
    expect(rendered.html).toContain('color:#111827 !important;')
    expect(rendered.html).toContain('<li>1: One</li><li>2: Two</li>')

    const bigList = Array.from({ length: 50 }, (_, i) => i)
    expect(() => renderLiquid('{% for x in list %}{{ x }}{% endfor %}', { list: bigList }, { maxIterations: 10 })).toThrow(LiquidRenderError)
  })

  it('extracts control headers, formats SendGrid webhooks, scans inbound mail, and parses DMARC RUA XML', async () => {
    const extracted = extractControlHeaders({
      'X-SMTPAPI': JSON.stringify({ unique_args: { site: 'old', legacy: 'yes' } }),
      'X-Capsule-Unique-Args': JSON.stringify({ site: 'capsule' }),
      'X-CommsHQ-Unique-Args': JSON.stringify({ site: 'commshq', plan: 'pro' }),
      'X-Capsule-Pool': 'eu_transactional',
      'X-Custom': 'keep',
    })
    expect(extracted.uniqueArgs).toEqual({ site: 'commshq', legacy: 'yes', plan: 'pro' })
    expect(extracted.ipPool).toBe('eu_transactional')
    expect(extracted.cleanedHeaders).toEqual({ 'X-Custom': 'keep' })

    const events = formatDeliveryWebhookEvents([{
      id: 'ev1',
      event: 'delivered',
      email: 'ada@example.com',
      timestamp: 1790000000,
      messageId: 'msg1@commshq.org',
      tenantSlug: 'acme',
      uniqueArgs: { campaign_id: 'cmp_9', tenant_id: 'must_not_override' },
    }])
    expect(events[0]!.tenant_id).toBe('acme')
    expect(events[0]!.campaign_id).toBe('cmp_9')

    const scan = await scanInboundMessage({
      from: 'scammer@mailinator.com',
      fromName: 'Bot',
      recipients: ['support+tkt_42@inbound.example.com'],
      subject: 'URGENT WIRE TRANSFER NOW',
      text: 'Please send urgent wire transfer immediately',
      html: '<p style="font-size:0px">hidden</p>',
      attachments: [],
    })
    expect(scan.spam.status).toBe('suspect')
    expect(extractPlusTag('support+tkt_42@inbound.example.com')).toBe('tkt_42')
    expect(computeInboundThreadId({ plusTag: 'tkt_42', messageId: '<m1@ex>' })).toBe('tkt_42')
    expect(detectMailLoop({ 'X-CommsHQ-Forward-Loop': 'support@example.com' }, 'support@example.com').isLoop).toBe(true)

    const fwd = buildForwardedMessage({
      from: 'customer@gmail.com',
      fromName: 'Customer',
      recipients: ['support@example.com'],
      subject: 'Question',
      text: 'Help please',
      html: '',
      attachments: [],
    }, { fromAddress: 'support@mail.example.com', forwardTo: 'agent@company.com', inboxAddress: 'support@example.com' })
    expect(fwd).toContain('Reply-To: customer@gmail.com')
    expect(fwd).toContain('X-CommsHQ-Forward-Loop: support@example.com')

    const largePayload = formatInboundWebhookPayload({
      id: 'inb_1',
      inboxId: 'box_1',
      to: 'a@b.co',
      from: 'c@d.co',
      subject: 'Big',
      text: 'hi',
      html: '<p>hi</p>',
      threadId: 't1',
      headers: {},
      envelope: { mail_from: 'c@d.co', rcpt_to: 'a@b.co' },
      authentication: {},
      spam: { status: 'clean', why: null, score: 0, reasons: [] },
      virus: { status: 'clean', why: null },
      attachments: [{ filename: 'big.png', content_type: 'image/png', size: 500, content_base64: 'A'.repeat(2000) }],
    }, 'json', 500)
    expect(largePayload.attachmentsOmitted).toBe(true)
    expect(largePayload.body).not.toContain('content_base64')

    const ruaXml = `<?xml version="1.0"?><feedback><report_metadata><org_name>google.com</org_name><email>noreply@google.com</email><report_id>r1</report_id><date_range><begin>1700000000</begin><end>1700086400</end></date_range></report_metadata><policy_published><domain>example.com</domain><adkim>r</adkim><aspf>r</aspf><p>quarantine</p><sp>quarantine</sp><pct>100</pct></policy_published><record><row><source_ip>203.0.113.5</source_ip><count>42</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row><identifiers><header_from>example.com</header_from></identifiers><auth_results><dkim><domain>example.com</domain><selector>chq1</selector></dkim><spf><domain>rp.example.com</domain></spf></auth_results></record></feedback>`
    const parsedRua = parseDmarcRuaReport(gzipSync(Buffer.from(ruaXml)))
    expect(parsedRua.orgName).toBe('google.com')
    expect(parsedRua.totals.messages).toBe(42)
    expect(parsedRua.totals.aligned).toBe(42)
  })
})
