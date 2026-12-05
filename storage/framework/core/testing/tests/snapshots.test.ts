import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'bun:test'
import { assertMatchesSnapshot, normalizeSnapshot } from '../src'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-snapshots-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
  delete process.env.UPDATE_SNAPSHOTS
})

describe('normalizeSnapshot', () => {
  it('masks UUIDs, ISO timestamps, redacted keys, and sorts object keys deterministically', () => {
    const input = {
      z_last: 1,
      token: 'super-secret-token',
      apiSecret: 'xyz',
      id: '550e8400-e293-41d4-a716-446655440000',
      createdAt: '2026-04-12T15:23:45.123Z',
      updatedAt: new Date('2026-04-12T16:00:00Z'),
      nested: {
        b: 'https://example.com/items/123e4567-e89b-12d3-a456-426614174000',
        a: 'first',
        password: 'hunter2',
      },
    }

    const normalized = normalizeSnapshot(input, {
      redactKeys: ['token', 'password', /secret/i],
    }) as Record<string, unknown>

    expect(Object.keys(normalized)).toEqual([
      'apiSecret',
      'createdAt',
      'id',
      'nested',
      'token',
      'updatedAt',
      'z_last',
    ])
    expect(normalized).toEqual({
      apiSecret: '<REDACTED>',
      createdAt: '<ISO_DATE>',
      id: '<UUID>',
      nested: {
        a: 'first',
        b: 'https://example.com/items/<UUID>',
        password: '<REDACTED>',
      },
      token: '<REDACTED>',
      updatedAt: '<ISO_DATE>',
      z_last: 1,
    })
  })

  it('supports maskIds, customReplacers, and disabling individual masks', () => {
    const input = {
      id: 42,
      user_id: 99,
      teamId: 'team_123',
      name: 'Ada',
      traceId: '550e8400-e293-41d4-a716-446655440000',
      timestamp: '2026-01-01T00:00:00Z',
    }

    const masked = normalizeSnapshot(input, {
      maskIds: true,
      maskUuids: false,
      maskIsoDates: false,
      customReplacers: [
        (key, value) => (key === 'name' && typeof value === 'string' ? value.toUpperCase() : value),
      ],
    })

    expect(masked).toEqual({
      id: '<ID>',
      name: 'ADA',
      teamId: '<ID>',
      timestamp: '2026-01-01T00:00:00Z',
      traceId: '<ID>',
      user_id: '<ID>',
    })
  })

  it('handles circular references without crashing while preserving shared DAG references', () => {
    const shared = { label: 'shared' }
    const node: Record<string, unknown> = {
      name: 'root',
      first: shared,
      second: shared,
    }
    node.self = node

    const normalized = normalizeSnapshot(node)
    expect(normalized).toEqual({
      first: { label: 'shared' },
      name: 'root',
      second: { label: 'shared' },
      self: '<CIRCULAR>',
    })
  })
})

describe('assertMatchesSnapshot', () => {
  it('writes a new .snap.json file on first run and matches subsequent runs', () => {
    const snapshotDir = makeTempDir()
    const payload = {
      b: 2,
      a: 1,
      requestId: '550e8400-e293-41d4-a716-446655440000',
      createdAt: '2026-05-01T10:00:00Z',
    }

    assertMatchesSnapshot(payload, 'users/show-response', { snapshotDir })

    const filePath = join(snapshotDir, 'users', 'show-response.snap.json')
    expect(existsSync(filePath)).toBe(true)
    const persisted = JSON.parse(readFileSync(filePath, 'utf8'))
    expect(persisted).toEqual({
      a: 1,
      b: 2,
      createdAt: '<ISO_DATE>',
      requestId: '<UUID>',
    })

    // Different UUID & timestamp still match the normalized snapshot
    assertMatchesSnapshot({
      a: 1,
      b: 2,
      requestId: '123e4567-e89b-12d3-a456-426614174000',
      createdAt: '2027-09-10T23:59:59.999Z',
    }, 'users/show-response', { snapshotDir })
  })

  it('throws a readable diff on mismatch and updates when update: true or UPDATE_SNAPSHOTS=1', () => {
    const snapshotDir = makeTempDir()

    assertMatchesSnapshot({ status: 'ok', count: 1 }, 'health', { snapshotDir })

    expect(() => {
      assertMatchesSnapshot({ status: 'degraded', count: 2 }, 'health', { snapshotDir })
    }).toThrow(/Snapshot mismatch for "health"[\s\S]*-.*"count": 1[\s\S]*\+.*"count": 2/)

    // Explicit `{ update: true }` overwrites the snapshot
    assertMatchesSnapshot({ status: 'degraded', count: 2 }, 'health', { snapshotDir, update: true })
    assertMatchesSnapshot({ status: 'degraded', count: 2 }, 'health', { snapshotDir })

    // `UPDATE_SNAPSHOTS=1` also overwrites
    process.env.UPDATE_SNAPSHOTS = '1'
    assertMatchesSnapshot({ status: 'recovered', count: 3 }, 'health', { snapshotDir })
    delete process.env.UPDATE_SNAPSHOTS
    assertMatchesSnapshot({ status: 'recovered', count: 3 }, 'health', { snapshotDir })
  })
})
