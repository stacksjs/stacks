/**
 * Inbox Composable
 *
 * Reads inbound mailbox messages and exposes inbox actions for the dashboard.
 */

import { ref } from '@stacksjs/stx'
import { fetchCapturedMail, fetchCapturedMailMessage } from './captured-mail'
import { dashboardApi, dashboardDownload } from './dashboard-api'
import { pushToast } from './toasts'

export type InboxActivityRange = 'day' | 'week' | 'month' | 'year'

export interface InboxActivity {
  mailbox: string
  range: InboxActivityRange
  period: {
    start: string
    end: string
  }
  stats: {
    messages: number
    unread: number
    failed: number
    attachments: number
    message_change: number | null
    unread_rate: number
  }
  folder_counts: Record<'inbox' | 'starred' | 'sent' | 'drafts' | 'archive' | 'spam' | 'trash', number>
  mailbox_state: {
    read: number
    unread: number
  }
  delivery_statuses: {
    sent: number
    delivered: number
    failed: number
    pending: number
  }
  series: Array<{
    key: string
    label: string
    received: number
    sent: number
    failed: number
  }>
  recent: Array<{
    id: string
    direction: 'received' | 'sent'
    subject: string
    correspondent: string
    occurred_at: string
    status: string
  }>
}

export interface InboxSendInput {
  to: string
  subject: string
  body: string
}

export interface DashboardInboxEmail {
  id: string
  from: string
  email: string
  subject: string
  preview: string
  bodyHtml: string
  bodyText: string
  date: string
  read: boolean
  hasAttachments: boolean
  attachments: DashboardInboxAttachment[]
  detailsLoaded: boolean
}

export interface DashboardInboxAttachment {
  id: string
  name: string
  size: number
  lastModified?: string
  /** Refused by the malware scanner or SES; it cannot be downloaded. */
  blocked?: boolean
}

interface DashboardInboxEntry {
  messageId: string
  from: string
  fromName?: string
  subject?: string
  preview?: string
  date: string
  read?: boolean
  hasAttachments?: boolean
}

interface DashboardInboxResponse {
  mailbox?: string
  total?: number
  emails?: DashboardInboxEntry[]
  error?: string
}

interface DashboardInboxBodyResponse {
  html?: string
  text?: string
  attachments?: DashboardInboxAttachment[]
  error?: string
}

interface InboxMutationResult {
  success: boolean
  mailbox?: string
  messageId?: string
}

export interface LoadedDashboardInbox {
  mailbox: string
  emails: DashboardInboxEmail[]
  error: string
}

export function parseInboxSender(from: string, fromName = ''): { name: string; email: string } {
  const sender = from.trim()
  const match = sender.match(/^"?([^"<]*)"?\s*<([^>]+)>$/)
  const email = match?.[2]?.trim() || sender
  return { name: fromName.trim() || match?.[1]?.trim() || email, email }
}

export function normalizeInboxPreview(preview: string, maxLength = 200): string {
  let result = preview.trim().replace(/^[-=_]{2,}[^\s]*\s+/, '')

  let declared = false

  for (let pass = 0; pass < 6; pass++) {
    const next = result
      .replace(/^content-transfer-encoding:\s*\S+\s*/i, (header) => {
        declared = /quoted-printable\s*$/i.test(header)
        return ''
      })
      .replace(/^mime-version:\s*[^\s]+\s*/i, '')
      .replace(/^content-description:\s*[^\s]+\s*/i, '')
      .replace(/^content-type:\s*[^\s;]+(?:;\s*(?:charset|boundary|name)\s*=\s*(?:"[^"]*"|[^\s]+))*\s*/i, '')
    if (next === result)
      break

    result = next
  }

  // Only a MIME preamble establishes that an ordinary "=42" is encoded.
  // Legacy previews without headers may still contain escaped UTF-8 runs.
  const encoded = result.replace(/^[-=_]{4,}[^\s]*\s*/, '')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const decoded = (declared ? encoded.replace(/=\r?\n/g, '') : encoded)
    .replace(/(?:=[0-9a-f]{2})+/gi, (run) => {
      if (!declared && !/=[89a-f]/i.test(run))
        return run

      const bytes = run.slice(1).split('=').map(hex => Number.parseInt(hex, 16))

      try {
        return decoder.decode(Uint8Array.from(bytes))
      }
      catch {
        return run
      }
    })
    .replace(/<\/?[a-z][\w-]*(?:\s[^>]*)?\/?>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return Array.from(decoded).slice(0, Math.max(0, maxLength)).join('')
}

export function mapDashboardInboxEntry(item: DashboardInboxEntry): DashboardInboxEmail {
  const sender = parseInboxSender(item.from || '', item.fromName || '')
  return {
    id: item.messageId,
    from: sender.name || sender.email,
    email: sender.email,
    subject: item.subject || '(no subject)',
    preview: normalizeInboxPreview(item.preview || ''),
    bodyHtml: '',
    bodyText: '',
    date: item.date,
    read: item.read === true,
    hasAttachments: item.hasAttachments === true,
    attachments: [],
    detailsLoaded: false,
  }
}

export async function fetchDashboardInbox(mailbox?: string): Promise<LoadedDashboardInbox> {
  const query = mailbox ? `?mailbox=${encodeURIComponent(mailbox)}` : ''
  const data = await dashboardApi<DashboardInboxResponse>(`/api/dashboard/email/inbox${query}`)
  return {
    mailbox: data.mailbox || mailbox || '',
    emails: (data.emails || []).map(mapDashboardInboxEntry),
    error: data.error || '',
  }
}

export async function fetchDashboardInboxBody(messageId: string, mailbox?: string): Promise<Pick<DashboardInboxEmail, 'attachments' | 'bodyHtml' | 'bodyText' | 'detailsLoaded' | 'hasAttachments'>> {
  const query = mailbox ? `?mailbox=${encodeURIComponent(mailbox)}` : ''
  const data = await dashboardApi<DashboardInboxBodyResponse>(`/api/dashboard/email/inbox/${encodeURIComponent(messageId)}${query}`)
  if (data.error)
    throw new Error(data.error)

  return {
    bodyHtml: data.html || '',
    bodyText: data.text || '',
    attachments: data.attachments || [],
    detailsLoaded: true,
    hasAttachments: (data.attachments || []).length > 0,
  }
}

export async function downloadDashboardInboxAttachment(
  messageId: string,
  attachment: DashboardInboxAttachment,
  mailbox?: string,
): Promise<void> {
  const query = mailbox ? `?mailbox=${encodeURIComponent(mailbox)}` : ''
  const path = `/api/dashboard/email/inbox/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachment.id)}${query}`
  await dashboardDownload(path, attachment.name)
}

export async function fetchInboxActivity(range: InboxActivityRange): Promise<InboxActivity | null> {
  try {
    return await dashboardApi<InboxActivity>(`/api/dashboard/email/activity?range=${encodeURIComponent(String(range))}`)
  }
  catch (error) {
    pushToast('error', 'Could not load mail activity', { detail: String(error) })
    return null
  }
}

export async function sendInboxEmail(input: InboxSendInput): Promise<boolean> {
  try {
    await dashboardApi<InboxMutationResult>('/api/dashboard/email/send', {
      method: 'POST',
      body: input,
    })
    pushToast('success', 'Email sent', { detail: `Delivered to ${input.to}` })
    return true
  }
  catch (error) {
    pushToast('error', 'Could not send email', { detail: String(error) })
    return false
  }
}

export async function setInboxEmailReadState(messageId: string, read: boolean, mailbox?: string): Promise<boolean> {
  try {
    await dashboardApi<InboxMutationResult>(`/api/dashboard/email/${read ? 'read' : 'unread'}`, {
      method: 'POST',
      body: { messageId, ...(mailbox ? { mailbox } : {}) },
    })
    return true
  }
  catch (error) {
    pushToast('error', `Could not mark email as ${read ? 'read' : 'unread'}`, { detail: String(error) })
    return false
  }
}

export async function deleteInboxEmail(messageId: string, mailbox?: string): Promise<boolean> {
  try {
    const query = mailbox ? `?mailbox=${encodeURIComponent(mailbox)}` : ''
    await dashboardApi<InboxMutationResult>(`/api/dashboard/email/inbox/${encodeURIComponent(messageId)}${query}`, {
      method: 'DELETE',
    })
    pushToast('success', 'Email deleted')
    return true
  }
  catch (error) {
    pushToast('error', 'Could not delete email', { detail: String(error) })
    return false
  }
}

export interface InboxEntry {
  id: string
  source: 'memory' | 'disk'
  from: string
  to: string
  subject: string
  preview: string
  sent_at: string
  has_html: boolean
  has_text: boolean
  size: number
}

export interface InboxBody {
  id: string
  from: string
  to: string
  cc?: string
  bcc?: string
  subject: string
  sent_at: string
  html: string
  text: string
  error?: string
}

export function useInbox() {
  const emails = ref<InboxEntry[]>([])
  const driver = ref<string>('log')
  const total = ref(0)
  const isLoading = ref(false)
  const error = ref<string | null>(null)
  const selected = ref<InboxBody | null>(null)

  let refreshVersion = 0
  let selectionVersion = 0

  async function fetchEmails() {
    const version = ++refreshVersion
    isLoading.value = true
    error.value = null

    try {
      const data = await fetchCapturedMail()
      if (version !== refreshVersion)
        return

      emails.value = (data.messages || []).map(message => ({
        id: message.id,
        source: message.source,
        from: message.from,
        to: message.to,
        subject: message.subject,
        preview: message.preview,
        sent_at: message.sentAt,
        has_html: message.hasHtml,
        has_text: message.hasText,
        size: message.size,
      }))
      total.value = data.total || 0
      driver.value = data.activeDriver || data.captureDriver || 'log'
    }
    catch (e) {
      if (version !== refreshVersion)
        return

      error.value = 'Failed to load inbox.'
      console.error('Failed to fetch inbox:', e)
    }
    finally {
      if (version === refreshVersion)
        isLoading.value = false
    }
  }

  async function openEmail(id: string) {
    const version = ++selectionVersion
    selected.value = null
    error.value = null

    try {
      const message = await fetchCapturedMailMessage(id)
      if (version !== selectionVersion)
        return

      selected.value = {
        id: message.id,
        from: message.from,
        to: message.to,
        cc: message.cc,
        bcc: message.bcc,
        subject: message.subject,
        sent_at: message.sentAt,
        html: message.html,
        text: message.text,
      }
    }
    catch (e) {
      if (version !== selectionVersion)
        return

      error.value = 'Failed to open email.'
      selected.value = null
      console.error('Failed to fetch email:', e)
    }
  }

  function closeEmail() {
    selectionVersion++
    selected.value = null
  }

  return {
    emails,
    driver,
    total,
    isLoading,
    error,
    selected,
    fetchEmails,
    openEmail,
    closeEmail,
  }
}
