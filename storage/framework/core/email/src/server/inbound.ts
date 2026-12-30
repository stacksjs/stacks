import type { ParsedInboundEmail } from '../inbound-parser'
import { parseDmarcRuaReport, type DmarcRuaReport } from '../dmarc-rua'
import {
  buildForwardedMessage,
  computeInboundThreadId,
  detectMailLoop,
  extractPlusTag,
  scanInboundMessage,
  type InboundAuthVerdict,
  type InboundScanResult,
} from '../inbound-scanner'

/**
 * Composable inbound email pipeline for Stacks apps and CommsHQ.
 * Replaces the legacy commented-out AWS v2 Lambda stub with a pure, testable
 * Bun/TypeScript pipeline covering plus-tag extraction, thread grouping,
 * spam/virus/auth scanning, loop detection, DMARC RUA parsing, and DKIM-resigned forwarding.
 */

export interface InboundPipelineInput {
  parsed: ParsedInboundEmail
  headers?: Record<string, string>
  authentication?: InboundAuthVerdict
  envelopeFrom?: string
  forwardTo?: string | null
  forwardFromAddress?: string
  spamPolicy?: 'deliver' | 'hold_suspect'
  suspectThreshold?: number
  signingDomain?: string
  signingSelector?: string
  signingPrivateKey?: string
}

export interface InboundPipelineResult {
  accepted: boolean
  heldFor: 'spam' | 'loop' | null
  plusTag: string | null
  threadId: string
  scan: InboundScanResult
  dmarcReports: DmarcRuaReport[]
  forwardedRaw?: string
}

export async function processInboundEmail(input: InboundPipelineInput): Promise<InboundPipelineResult> {
  const { parsed } = input
  const headers = input.headers ?? {}
  const toAddr = parsed.recipients[0] ?? ''
  const plusTag = extractPlusTag(toAddr)
  const threadId = computeInboundThreadId({
    messageId: headers['Message-ID'] ?? headers['message-id'],
    inReplyTo: headers['In-Reply-To'] ?? headers['in-reply-to'],
    references: (headers.References ?? headers.references)?.split(/\s+/).filter(Boolean),
    subject: parsed.subject,
  })

  const scan = await scanInboundMessage(parsed, {
    authentication: input.authentication,
    envelopeFrom: input.envelopeFrom,
    suspectThreshold: input.suspectThreshold,
  })

  const loop = detectMailLoop(headers, toAddr, input.forwardTo ?? undefined)
  const holdSpam = scan.spam.status === 'suspect' && input.spamPolicy === 'hold_suspect'
  const heldFor: 'spam' | 'loop' | null = loop.isLoop ? 'loop' : holdSpam ? 'spam' : null

  const dmarcReports: DmarcRuaReport[] = []

  for (const att of parsed.attachments ?? []) {
    if (/(?:dmarc|\.xml|\.xml\.gz)$/i.test(att.name) || /xml|gzip/.test(att.contentType)) {
      try {
        const report = parseDmarcRuaReport(att.content)
        if (report.domain && report.reportId) dmarcReports.push(report)
      }
      catch { /* non-DMARC XML attachment */ }
    }
  }

  let forwardedRaw: string | undefined

  if (!heldFor && input.forwardTo) {
    forwardedRaw = buildForwardedMessage(parsed, {
      fromAddress: input.forwardFromAddress || toAddr || 'forward@commshq.org',
      inboxAddress: toAddr,
      forwardTo: input.forwardTo,
      dkim: input.signingDomain && input.signingSelector && input.signingPrivateKey
        ? { domain: input.signingDomain, selector: input.signingSelector, privateKey: input.signingPrivateKey }
        : undefined,
    })
  }

  return {
    accepted: scan.spam.status !== 'reject' && scan.virus.status === 'clean',
    heldFor,
    plusTag,
    threadId,
    scan,
    dmarcReports,
    ...(forwardedRaw ? { forwardedRaw } : {}),
  }
}
