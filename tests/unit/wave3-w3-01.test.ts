import { describe, expect, it } from 'bun:test'
import { redactAuditPayload } from '../../storage/framework/defaults/app/Actions/Dashboard/Operations/AppAuditIndexAction'

describe('Wave 3 W3-01 regressions', () => {
  it('redacts sensitive keys and enforces depth limit without leaking nested secrets', () => {
    const deep: Record<string, unknown> = { secret_key: 'top-secret' }
    let cursor: Record<string, unknown> = deep
    for (let i = 0; i < 10; i++) {
      const next: Record<string, unknown> = { api_token: `leak-${i}` }
      cursor.nested = next
      cursor = next
    }

    const result = redactAuditPayload(deep) as Record<string, unknown>
    expect(result.secret_key).toBe('[REDACTED]')
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('top-secret')
    expect(serialized).not.toContain('leak-9')
    expect(serialized).toContain('[REDACTED_DEPTH_LIMIT]')
  })
})
