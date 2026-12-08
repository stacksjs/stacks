import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeHttpUrl } from '../../storage/framework/defaults/functions/dashboard-browser-utils'
import { modelFormattedValue } from '../../storage/framework/defaults/functions/dashboard-model-format'
import { parseTerminalEvents } from '../../storage/framework/defaults/functions/remote'

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

describe('Phase 4a: browser URL sanitization, dates, and SSE parser', () => {
  it('safeHttpUrl allows http, https, and single-slash relative paths while rejecting unsafe schemes', () => {
    expect(safeHttpUrl('https://example.com/file.png?sig=1')).toBe('https://example.com/file.png?sig=1')
    expect(safeHttpUrl('http://localhost:3002/uploads/a.png')).toBe('http://localhost:3002/uploads/a.png')
    expect(safeHttpUrl('/storage/uploads/photo.png')).toBe('/storage/uploads/photo.png')

    expect(safeHttpUrl('javascript:alert(1)')).toBe('')
    expect(safeHttpUrl('JAVASCRIPT:alert(1)')).toBe('')
    expect(safeHttpUrl('data:text/html,<script>alert(1)</script>')).toBe('')
    expect(safeHttpUrl('vbscript:msgbox(1)')).toBe('')
    expect(safeHttpUrl('//evil.example/payload.js')).toBe('')
    expect(safeHttpUrl('/\\evil.example/payload.js')).toBe('')
    expect(safeHttpUrl('https://example.com/\nfoo')).toBe('')
    expect(safeHttpUrl(null)).toBe('')
    expect(safeHttpUrl('')).toBe('')
  })

  it('modelFormattedValue does not mis-scale pre-1970 negative millisecond timestamps by 1000x', () => {
    const formatted = modelFormattedValue(-1_500_000_000_000, { format: 'date' }, {})
    expect(formatted.kind).toBe('text')
    expect(formatted.text).toContain('1922')
  })

  it('parseTerminalEvents handles CRLF framing, split CR/LF chunks, EOF flush, and skips malformed frames', async () => {
    const payload = btoa('hello world')
    const stream = streamFromChunks([
      `event: output\r\nid: 1\r\ndata: ${payload}\r`,
      '\n\r\n',
      'event: output\r\nid: 2\r\ndata: !!!not-valid-base64!!!\r\n\r\n',
      'event: exit\r\ndata: {bad json\r\n\r\n',
      'event: exit\r\ndata: {"reason":"exited","exitCode":0}',
    ])

    const events = []
    for await (const ev of parseTerminalEvents(stream))
      events.push(ev)

    expect(events.length).toBe(2)
    expect(events[0]?.type).toBe('output')
    if (events[0]?.type === 'output') {
      expect(events[0].seq).toBe(1)
      expect(new TextDecoder().decode(events[0].data)).toBe('hello world')
    }
    expect(events[1]).toEqual({ type: 'exit', reason: 'exited', exitCode: 0 })
  })
})

describe('Phase 4a: critical frontend flows, XSS, Chart.js leaks, and crash guards', () => {
  it('BlogDashboard closes editor with force on save and guards load with loadSeq; BlogPostEditorDialog preserves authorBio', () => {
    const dash = read('storage/framework/defaults/resources/components/Dashboard/Content/BlogDashboard.stx')
    expect(dash).toContain('function closeEditor(force = false)')
    expect(dash).toContain('if (isSaving() && !force)')
    expect(dash).toContain('closeEditor(true)')
    expect(dash).toContain('let loadSeq = 0')
    expect(dash).toContain('isLoading.set(true)')

    const dialog = read('storage/framework/defaults/resources/components/Dashboard/Content/BlogPostEditorDialog.stx')
    expect(dialog).toContain('authorBio?: string')
    expect(dialog).toContain('const authorBio = state(\'\')')
    expect(dialog).toContain('authorBio.set(record?.authorBio || \'\')')
    expect(dialog).toContain('authorBio: authorBio().trim()')
    expect(dialog).not.toContain('authorBio: \'\'')
    expect(dialog).toContain('if (busy() || !valid())')
  })

  it('ShippingZoneDialog and ShippingZonesTable preserve single numeric postal codes like 90001', () => {
    const dialog = read('storage/framework/defaults/resources/components/Dashboard/Commerce/Delivery/ShippingZoneDialog.stx')
    const table = read('storage/framework/defaults/resources/components/Dashboard/Commerce/Delivery/ShippingZonesTable.stx')

    expect(dialog).toContain('if (trimmed.startsWith(\'[\'))')
    expect(table).toContain('if (trimmed.startsWith(\'[\'))')
    expect(dialog).toContain('return trimmed.split(/[\\n,|;]+/)')
    expect(table).toContain('return trimmed.split(/[\\n,|;]+/)')
  })

  it('functions/billing/payments.ts imports computed and guards invalid dates; stores/payment.ts checks response.ok and uses finally', () => {
    const billing = read('storage/framework/defaults/functions/billing/payments.ts')
    expect(billing).toContain('import { computed } from \'@stacksjs/stx\'')
    expect(billing).toContain('if (!Number.isFinite(timestamp))')
    expect(billing).toContain('if (Number.isNaN(date.getTime()))')

    const paymentStore = read('storage/framework/defaults/stores/payment.ts')
    expect(paymentStore).toContain('Failed to subscribe to plan:')
    expect(paymentStore).toContain('Failed to update plan:')
    expect(paymentStore).toContain('finally {\n      removeLoadingState(\'fetchStripeCustomer\')')
    expect(paymentStore).toContain('finally {\n      removeLoadingState(\'fetchDefaultPaymentMethod\')')
    expect(paymentStore).toContain('finally {\n      removeLoadingState(\'fetchProduct\')')
    expect(paymentStore).toContain('finally {\n      removeLoadingState(\'fetchActivePlan\')')
  })

  it('KanbanCardDialog and FileDetailsDrawer sanitize URLs via safeHttpUrl and enforce noopener noreferrer', () => {
    const kanban = read('storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanCardDialog.stx')
    expect(kanban).toContain('safeHttpUrl(attachment.url)')

    const drawer = read('storage/framework/defaults/resources/components/Dashboard/Content/FileDetailsDrawer.stx')
    expect(drawer).toContain('safeHttpUrl(item()?.url)')
    expect(drawer).toContain('rel="noopener noreferrer"')
  })

  it('ContentDashboard and EmailActivityDashboard guard async Chart.js mounts against unmount leaks', () => {
    const content = read('storage/framework/defaults/resources/components/Dashboard/Content/ContentDashboard.stx')
    expect(content).toContain('let destroyed = false')
    expect(content).toContain('if (destroyed)\n    return')
    expect(content).toContain('destroyed = true')

    const email = read('storage/framework/defaults/resources/components/Dashboard/Email/EmailActivityDashboard.stx')
    expect(email).toContain('let destroyed = false')
    expect(email).toContain('if (destroyed || !chartConstructor)')
    expect(email).toContain('destroyed = true')
    expect(email).toContain('loadSeq += 1')
  })

  it('component runtime crash guards protect date, currency, byte, rating, and null string formatting', () => {
    expect(read('storage/framework/defaults/resources/components/Dashboard/Webhooks/WebhooksDashboard.stx')).toContain('Array.isArray(endpoint.events)')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Email/EmailActivityDashboard.stx')).toContain('Number.isNaN(parsed.getTime())')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Analytics/WebAnalyticsDashboard.stx')).toContain('Number.isNaN(startDate.getTime())')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Analytics/WebAnalyticsBreakdown.stx')).toContain('Number.isNaN(startDate.getTime())')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Analytics/SalesAnalytics.stx')).toContain('Number.isNaN(startDate.getTime())')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Analytics/CampaignAnalytics.stx')).toContain('Number.isNaN(startDate.getTime())')
    const events = read('storage/framework/defaults/resources/components/Dashboard/Analytics/EventAnalytics.stx')
    expect(events).toContain('Number.isNaN(startDate.getTime())')
    expect(events).toContain('style: \'currency\', currency: code')
    const quarantine = read('storage/framework/defaults/resources/components/Dashboard/Security/QuarantineDashboard.stx')
    expect(quarantine).toContain('!Number.isFinite(bytes) || bytes < 0')
    expect(quarantine).toContain('item.sha256 ? `${item.sha256.slice(0, 16)}...` : \'-\'')
    const team = read('storage/framework/defaults/resources/components/Dashboard/Teams/TeamPeopleDashboard.stx')
    expect(team).toContain('(member.name || member.email || \'?\').charAt(0).toUpperCase()')
    const requests = read('storage/framework/defaults/resources/components/Dashboard/App/RequestsOverview.stx')
    expect(requests).toContain('...EMPTY_STATS, ...(response.stats || {})')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Commerce/CommerceReviewsTable.stx')).toContain('Math.min(5, Math.max(0, Math.round(numericRating)))')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Content/FileManagerDashboard.stx')).toContain('!Number.isFinite(bytes) || bytes < 0')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Content/FileUploadDialog.stx')).toContain('!Number.isFinite(bytes) || bytes < 0')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Monitoring/ErrorDashboard.stx')).toContain('Number.isNaN(parsed.getTime())')
  })
})
