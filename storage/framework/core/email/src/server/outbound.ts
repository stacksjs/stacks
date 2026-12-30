import { verifyEmailAttachments, type AttachmentVerifyInput } from '../attachment-verify'
import { extractControlHeaders } from '../compat-sendgrid'
import { signDkimMulti, type DkimSigningOptions } from '../dkim'
import { evaluateEmailFirewall, screenMessageContent, type FirewallPolicy } from '../firewall'
import { renderHostedEmailTemplate } from '../liquid'

/**
 * Composable outbound email preparation pipeline for Stacks apps and CommsHQ.
 * Replaces the legacy commented-out AWS v2 Lambda stub with pure Bun/TypeScript
 * pre-send checks: control header extraction, pre-send firewall, content screening,
 * Liquid + Global CSS rendering, attachment magic-byte verification, and dual RSA+Ed25519 DKIM signing.
 */

export interface OutboundPipelineInput {
  from: string
  fromName?: string
  to: string[]
  subject: string
  html?: string
  text?: string
  globalCss?: string
  variables?: Record<string, unknown>
  headers?: Record<string, string>
  attachments?: readonly AttachmentVerifyInput[]
  firewall?: FirewallPolicy
  dkimKeys?: readonly DkimSigningOptions[]
}

export interface OutboundPipelineResult {
  ok: boolean
  error?: string
  blockedRecipients: Array<{ email: string, rule: string }>
  allowedRecipients: string[]
  uniqueArgs: Record<string, string | number | boolean | null>
  ipPool?: string
  ip?: string
  subject: string
  html?: string
  text?: string
  rawSignedMessage?: string
}

export async function prepareOutboundEmail(input: OutboundPipelineInput): Promise<OutboundPipelineResult> {
  const control = extractControlHeaders(input.headers)
  const blockedRecipients: Array<{ email: string, rule: string }> = []
  const allowedRecipients: string[] = []

  for (const rcpt of input.to) {
    if (input.firewall) {
      const verdict = await evaluateEmailFirewall(rcpt, input.firewall)

      if (!verdict.allowed) {
        blockedRecipients.push({ email: rcpt, rule: verdict.matchedRule || 'firewall' })
        continue
      }
    }

    allowedRecipients.push(rcpt)
  }

  const contentVerdict = screenMessageContent({
    fromName: input.fromName,
    fromAddress: input.from,
    html: input.html,
    text: input.text,
  })

  if (!contentVerdict.ok) {
    return {
      ok: false,
      error: contentVerdict.reason || 'Message blocked by content screening',
      blockedRecipients,
      allowedRecipients,
      uniqueArgs: control.uniqueArgs,
      ipPool: control.ipPool,
      ip: control.ip,
      subject: input.subject,
    }
  }

  const attCheck = verifyEmailAttachments(input.attachments)

  if (!attCheck.ok) {
    return {
      ok: false,
      error: attCheck.message,
      blockedRecipients,
      allowedRecipients,
      uniqueArgs: control.uniqueArgs,
      ipPool: control.ipPool,
      ip: control.ip,
      subject: input.subject,
    }
  }

  const rendered = input.variables || input.globalCss
    ? renderHostedEmailTemplate({
        subject: input.subject,
        html: input.html,
        text: input.text,
        globalCss: input.globalCss,
        variables: input.variables,
      })
    : { subject: input.subject, html: input.html, text: input.text }

  const headerLines = [
    `From: ${input.from}`,
    `To: ${allowedRecipients.join(', ')}`,
    `Subject: ${rendered.subject}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    ...Object.entries(control.cleanedHeaders).map(([k, v]) => `${k}: ${v}`),
  ]
  const rawMessage = `${headerLines.join('\r\n')}\r\n\r\n${rendered.text ?? rendered.html ?? ''}`
  const rawSignedMessage = input.dkimKeys && input.dkimKeys.length > 0
    ? signDkimMulti(rawMessage, input.dkimKeys)
    : rawMessage

  return {
    ok: allowedRecipients.length > 0,
    ...(allowedRecipients.length === 0 ? { error: 'All recipients were blocked by email firewall' } : {}),
    blockedRecipients,
    allowedRecipients,
    uniqueArgs: control.uniqueArgs,
    ipPool: control.ipPool,
    ip: control.ip,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    rawSignedMessage,
  }
}
