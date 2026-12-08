import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { uploadAccepts } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/model-upload'
import { isSafeUploadUrl, prepareModelFields } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/model-write'
import { serializeNotificationDelivery } from '../../storage/framework/defaults/app/Actions/Dashboard/Notifications/notification-delivery'

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('Round 4 Phase 1a: P0 upload XSS, active-content bypass, impersonation stop, and notification redaction', () => {
  it('blocks javascript:, data:, and protocol-relative URLs in isSafeUploadUrl and prepareModelFields', () => {
    expect(isSafeUploadUrl('https://cdn.example.com/a.png')).toBe(true)
    expect(isSafeUploadUrl('http://localhost:3000/uploads/a.pdf')).toBe(true)
    expect(isSafeUploadUrl('/storage/uploads/posts/cover/abc.png')).toBe(true)

    expect(isSafeUploadUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeUploadUrl('JAVASCRIPT:alert(1)//.png')).toBe(false)
    expect(isSafeUploadUrl('data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(isSafeUploadUrl('//evil.example.com/x.png')).toBe(false)
    expect(isSafeUploadUrl('/\\evil.example.com/x.png')).toBe(false)
    expect(isSafeUploadUrl('vbscript:msgbox(1)')).toBe(false)

    const FakeModel = {
      name: 'Post',
      attributes: {
        coverUrl: { fillable: true, dashboard: { input: 'upload' } },
      },
      dashboard: {
        fields: {
          coverUrl: { input: 'upload' },
        },
      },
    }
    const rejected = prepareModelFields(FakeModel, { coverUrl: 'javascript:alert(1)' })
    expect(rejected.errors.coverUrl?.[0]).toContain('http(s) URL or a relative upload path')
    expect(rejected.data.coverUrl).toBeUndefined()

    const accepted = prepareModelFields(FakeModel, { coverUrl: '/storage/uploads/posts/cover/safe.png' })
    expect(accepted.errors).toEqual({})
    expect(accepted.data.coverUrl).toBe('/storage/uploads/posts/cover/safe.png')

    const uploadInput = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelUploadInput.stx')
    expect(uploadInput).toContain('safeHttpUrl')
    expect(uploadInput).toContain(':href="safeValue()"')
    expect(uploadInput).toContain(':src="safeValue()"')
    expect(uploadInput).toContain('file.size > MAX_UPLOAD_BYTES')
    expect(uploadInput).toContain(':aria-describedby="describedBy()"')
  })

  it('enforces active-content blocklist on wildcard accept families and validates PDF magic bytes', () => {
    const TEXT = new TextEncoder().encode('hello world')
    const HTML = new TextEncoder().encode('<html><script>alert(1)</script></html>')
    const PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n')

    expect(uploadAccepts('text/*', { type: 'text/plain', name: 'notes.txt', bytes: TEXT })).toBe(true)
    expect(uploadAccepts('text/*', { type: 'text/html', name: 'evil.html', bytes: HTML })).toBe(false)
    expect(uploadAccepts('text/*', { type: 'text/plain', name: 'evil.html', bytes: HTML })).toBe(false)
    expect(uploadAccepts('text/*', { type: 'text/javascript', name: 'evil.js', bytes: TEXT })).toBe(false)
    expect(uploadAccepts('text/*', { type: 'text/xml', name: 'feed.xml', bytes: TEXT })).toBe(false)

    expect(uploadAccepts('application/*', { type: 'application/json', name: 'data.json', bytes: TEXT })).toBe(true)
    expect(uploadAccepts('application/*', { type: 'application/xhtml+xml', name: 'evil.xhtml', bytes: HTML })).toBe(false)
    expect(uploadAccepts('application/*', { type: 'application/javascript', name: 'evil.mjs', bytes: TEXT })).toBe(false)
    expect(uploadAccepts('application/*', { type: 'application/x-httpd-php', name: 'shell.php', bytes: TEXT })).toBe(false)

    expect(uploadAccepts('.pdf', { type: 'application/pdf', name: 'invoice.pdf', bytes: PDF })).toBe(true)
    expect(uploadAccepts('.pdf', { type: 'application/pdf', name: 'fake.pdf', bytes: HTML })).toBe(false)
    expect(uploadAccepts('.pdf', { type: 'text/html', name: 'fake.pdf', bytes: HTML })).toBe(false)

    // Explicit SVG opt-in remains supported when explicitly named
    expect(uploadAccepts('image/svg+xml', { type: 'image/svg+xml', name: 'logo.svg', bytes: TEXT })).toBe(true)
    expect(uploadAccepts('image/*', { type: 'image/svg+xml', name: 'logo.svg', bytes: TEXT })).toBe(false)

    const uploadAction = read('storage/framework/defaults/app/Actions/Dashboard/Models/ModelUploadAction.ts')
    expect(uploadAction).toContain('does not allow active web files')
  })

  it('redacts tokens/OTPs and catches malformed metadata in serializeNotificationDelivery, and gates Overview/History as admin-only', () => {
    const serialized = serializeNotificationDelivery({
      id: 7,
      user_id: 1,
      channel: 'email',
      recipient: 'admin@example.com',
      subject: 'Password reset',
      body: 'Reset here: https://app.test/reset?token=secret123&code=999999. Your verification code is 482910.',
      status: 'sent',
      error: null,
      metadata: '{corrupt-json',
      sent_at: '2026-12-08 12:00:00',
      created_at: '2026-12-08 12:00:00',
      updated_at: null,
    })
    expect(serialized.body).not.toContain('secret123')
    expect(serialized.body).not.toContain('999999')
    expect(serialized.body).not.toContain('482910')
    expect(serialized.body).toContain('[REDACTED]')
    expect(serialized.metadata).toEqual({})

    const overview = read('storage/framework/defaults/app/Actions/Dashboard/Notifications/NotificationDeliveryOverviewAction.ts')
    expect(overview).toContain('requireDashboardAdmin(request)')
    expect(overview).toContain("'Cache-Control': 'private, no-store'")

    const history = read('storage/framework/defaults/app/Actions/Dashboard/Notifications/NotificationDeliveryHistoryAction.ts')
    expect(history).toContain('requireDashboardAdmin(request)')
    expect(history).toContain("'Cache-Control': 'private, no-store'")

    const historyQuery = read('storage/framework/defaults/app/Actions/Dashboard/Notifications/notification-delivery-history.ts')
    // The escaped LIKE is built by lowerLike, which carries the ESCAPE clause.
    expect(historyQuery).toContain('lowerLike(')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Content/content-list.ts')).toContain("ESCAPE '!'")
    expect(historyQuery).toContain('effectivePage')

    const apiRoutes = read('storage/framework/defaults/routes/dashboard-api.ts')
    expect(apiRoutes).not.toContain("['/api/dashboard/notification-deliveries', '/api/notifications']")
  })

  it('authorizes StopImpersonationAction via verified requestImpersonation().actorId and enforces hasFullAccountAccess + Secure cookie', () => {
    const stop = read('storage/framework/defaults/app/Actions/Auth/StopImpersonationAction.ts')
    expect(stop).toContain('hasFullAccountAccess(request)')
    expect(stop).toContain('const verifiedImpersonation = requestImpersonation()')
    expect(stop).toContain('const actorId = verifiedImpersonation ? verifiedImpersonation.actorId : Number(user.id)')
    expect(stop).toContain("isHttpsRequest(request) ? '; Secure' : ''")

    const status = read('storage/framework/defaults/app/Actions/Auth/ImpersonationStatusAction.ts')
    expect(status).toContain('hasFullAccountAccess(request)')
  })
})
