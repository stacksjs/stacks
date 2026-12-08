import { describe, expect, it } from 'bun:test'
import { buildRefundsSchemaSql } from '../src/orders/refund'

describe('commerce audit hardening', () => {
  it('generates dialect-appropriate DDL in buildRefundsSchemaSql', () => {
    expect(buildRefundsSchemaSql('sqlite')).toContain('id INTEGER PRIMARY KEY AUTOINCREMENT')
    expect(buildRefundsSchemaSql('postgres')).toContain('id BIGSERIAL PRIMARY KEY')
    expect(buildRefundsSchemaSql('mysql')).toContain('id BIGINT AUTO_INCREMENT PRIMARY KEY')
  })
})
