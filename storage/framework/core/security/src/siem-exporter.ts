import { createHash } from 'node:crypto'

export type SiemSeverity = 'informational' | 'low' | 'medium' | 'high' | 'critical'

export interface SiemSecurityEvent {
  id: string
  timestamp: string
  eventType: string
  title: string
  severity: SiemSeverity
  actorId?: string
  actorEmail?: string
  sourceIp?: string
  tenantId?: string | number
  outcome?: 'success' | 'failure' | 'blocked'
  details?: Record<string, unknown>
}

export interface SiemExportOptions {
  vendor?: string
  product?: string
  version?: string
  redactPii?: boolean
}

export interface SiemBatchExport {
  format: 'ocsf' | 'cef'
  count: number
  contentType: string
  payload: string
  sha256: string
}

const OCSF_SEVERITY_ID: Record<SiemSeverity, number> = {
  informational: 1,
  low: 2,
  medium: 3,
  high: 4,
  critical: 5,
}

const CEF_SEVERITY: Record<SiemSeverity, number> = {
  informational: 1,
  low: 3,
  medium: 5,
  high: 8,
  critical: 10,
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@')
  if (!local || !domain) return '[REDACTED_EMAIL]'

  return `${local.slice(0, 2)}***@${domain}`
}

function maskIp(ip: string): string {
  if (ip.includes('.')) {
    const parts = ip.split('.')
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.0.0`
  }

  if (ip.includes(':')) {
    return `${ip.split(':').slice(0, 3).join(':')}::`
  }

  return '[REDACTED_IP]'
}

function escapeCefHeader(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')
}

function escapeCefExt(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/=/g, '\\=').replace(/[\r\n]+/g, ' ')
}

export function toOcsfEvent(event: SiemSecurityEvent, options: SiemExportOptions = {}): Record<string, unknown> {
  const redact = options.redactPii ?? true
  const actorEmail = event.actorEmail ? (redact ? maskEmail(event.actorEmail) : event.actorEmail) : undefined
  const srcIp = event.sourceIp ? (redact ? maskIp(event.sourceIp) : event.sourceIp) : undefined

  return {
    class_uid: 2004,
    class_name: 'Detection Finding',
    category_uid: 2,
    category_name: 'Findings',
    severity_id: OCSF_SEVERITY_ID[event.severity],
    severity: event.severity,
    time: Date.parse(event.timestamp) || Date.now(),
    status: event.outcome ?? 'success',
    message: event.title,
    finding_info: {
      uid: event.id,
      title: event.title,
      types: [event.eventType],
    },
    metadata: {
      version: '1.1.0',
      product: {
        vendor_name: options.vendor ?? 'Stacks',
        name: options.product ?? 'StacksSecurity',
        version: options.version ?? '1.0',
      },
    },
    actor: {
      user: {
        uid: event.actorId ?? 'system',
        ...(actorEmail ? { email_addr: actorEmail } : {}),
      },
    },
    ...(srcIp ? { src_endpoint: { ip: srcIp } } : {}),
    unmapped: {
      ...(event.tenantId !== undefined ? { tenant_id: String(event.tenantId) } : {}),
      ...(event.details ?? {}),
    },
  }
}

export function toCefLine(event: SiemSecurityEvent, options: SiemExportOptions = {}): string {
  const redact = options.redactPii ?? true
  const vendor = escapeCefHeader(options.vendor ?? 'Stacks')
  const product = escapeCefHeader(options.product ?? 'StacksSecurity')
  const version = escapeCefHeader(options.version ?? '1.0')
  const eventId = escapeCefHeader(event.eventType)
  const name = escapeCefHeader(event.title)
  const severity = CEF_SEVERITY[event.severity]

  const extParts: string[] = [
    `externalId=${escapeCefExt(event.id)}`,
    `rt=${Date.parse(event.timestamp) || Date.now()}`,
    `outcome=${escapeCefExt(event.outcome ?? 'success')}`,
  ]
  if (event.actorId) extParts.push(`suser=${escapeCefExt(event.actorId)}`)
  if (event.actorEmail) extParts.push(`suid=${escapeCefExt(redact ? maskEmail(event.actorEmail) : event.actorEmail)}`)
  if (event.sourceIp) extParts.push(`src=${escapeCefExt(redact ? maskIp(event.sourceIp) : event.sourceIp)}`)
  if (event.tenantId !== undefined) extParts.push(`cs1=${escapeCefExt(String(event.tenantId))} cs1Label=tenantId`)

  return `CEF:0|${vendor}|${product}|${version}|${eventId}|${name}|${severity}|${extParts.join(' ')}`
}

export function exportSiemBatch(
  events: SiemSecurityEvent[],
  format: 'ocsf' | 'cef',
  options: SiemExportOptions = {},
): SiemBatchExport {
  const payload = format === 'ocsf'
    ? events.map(e => JSON.stringify(toOcsfEvent(e, options))).join('\n')
    : events.map(e => toCefLine(e, options)).join('\n')
  const sha256 = createHash('sha256').update(payload).digest('hex')
  return {
    format,
    count: events.length,
    contentType: format === 'ocsf' ? 'application/x-ndjson' : 'text/plain; charset=utf-8',
    payload,
    sha256,
  }
}
