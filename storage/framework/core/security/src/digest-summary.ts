/**
 * Deterministic Operational Digest Composer for weekly/daily executive emails
 * and compliance summaries (HTML-escaped, plain-text, and zero em-dashes).
 */

export interface DigestMetricItem {
  label: string
  value: string
  note?: string
}

export interface OperationalDigestInput {
  subject: string
  recipientName: string
  organizationName: string
  periodLabel: string
  metrics: readonly DigestMetricItem[]
  highlights: readonly string[]
  actionItems: readonly string[]
  dashboardUrl: string
}

export interface ComposedOperationalDigest {
  subject: string
  text: string
  html: string
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function stripDashes(value: string): string {
  return value.replace(/[\u2014\u2013]/g, '-')
}

export function composeOperationalDigest(input: OperationalDigestInput): ComposedOperationalDigest {
  const subject = stripDashes(input.subject)
  const recipient = stripDashes(input.recipientName)
  const org = stripDashes(input.organizationName)
  const period = stripDashes(input.periodLabel)

  const metricLines = input.metrics.map(m => `- ${stripDashes(m.label)}: ${stripDashes(m.value)}${m.note ? ` (${stripDashes(m.note)})` : ''}`)
  const highlightLines = input.highlights.map(h => `- ${stripDashes(h)}`)
  const actionLines = input.actionItems.map(a => `- ${stripDashes(a)}`)

  const text = [
    `${subject}`,
    `Hello ${recipient},`,
    `Operational digest for ${org} (${period}):`,
    '',
    'Key metrics:',
    ...metricLines,
    ...(highlightLines.length > 0 ? ['', 'Highlights:', ...highlightLines] : []),
    ...(actionLines.length > 0 ? ['', 'Action items:', ...actionLines] : []),
    '',
    `Open dashboard: ${input.dashboardUrl}`,
  ].join('\n')

  const metricRowsHtml = input.metrics.map(m =>
    `<tr><td style="padding:6px 10px;border-bottom:1px solid #e4e9db;"><strong>${escapeHtml(stripDashes(m.label))}</strong></td><td style="padding:6px 10px;border-bottom:1px solid #e4e9db;">${escapeHtml(stripDashes(m.value))}${m.note ? ` <span style="color:#525d4a;">(${escapeHtml(stripDashes(m.note))})</span>` : ''}</td></tr>`,
  ).join('')

  const html = [
    '<div style="font-family:system-ui,-apple-system,sans-serif;max-width:620px;margin:0 auto;color:#10160d;">',
    `<h1 style="font-size:20px;margin:0 0 8px;">${escapeHtml(subject)}</h1>`,
    `<p style="color:#4c5745;margin:0 0 16px;">Hello ${escapeHtml(recipient)}, here is your digest for <strong>${escapeHtml(org)}</strong> (${escapeHtml(period)}).</p>`,
    `<table style="width:100%;border-collapse:collapse;margin-bottom:16px;">${metricRowsHtml}</table>`,
    highlightLines.length > 0
      ? `<h2 style="font-size:15px;margin:14px 0 6px;">Highlights</h2><ul>${input.highlights.map(h => `<li>${escapeHtml(stripDashes(h))}</li>`).join('')}</ul>`
      : '',
    actionLines.length > 0
      ? `<h2 style="font-size:15px;margin:14px 0 6px;">Action items</h2><ul>${input.actionItems.map(a => `<li>${escapeHtml(stripDashes(a))}</li>`).join('')}</ul>`
      : '',
    `<p style="margin-top:18px;"><a href="${escapeHtml(input.dashboardUrl)}" style="color:#b34614;font-weight:600;">Open console</a></p>`,
    '</div>',
  ].join('')

  return { subject, text, html }
}
