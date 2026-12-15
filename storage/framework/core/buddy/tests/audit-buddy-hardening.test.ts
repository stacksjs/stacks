import { describe, expect, it } from 'bun:test'
import { matchesProjectCommand } from '../src/commands/dev'
import { DEFAULT_SERVE_READY_TIMEOUT_MS, serveReadyTimeoutMs, servingPort } from '../src/serve-session'

describe('Buddy CLI hardening: serve port 0, stale dev boundary matching, and config', () => {
  it('honors explicit --port 0 for ephemeral port binding and respects config ports otherwise', async () => {
    expect(await servingPort(0, true)).toBe(0)
    expect(await servingPort('0', true)).toBe(0)
    expect(await servingPort(0, false)).toBe(0)
    expect(await servingPort('4123', true)).toBe(4123)
    const defaultWeb = await servingPort(undefined, true)
    expect(defaultWeb).toBeGreaterThan(0)
  })

  it('scales serve readiness timeout for explicit overrides and STX page warmup budgets', () => {
    expect(serveReadyTimeoutMs({})).toBe(DEFAULT_SERVE_READY_TIMEOUT_MS)
    expect(serveReadyTimeoutMs({ STACKS_SERVE_READY_TIMEOUT_MS: '660000' })).toBe(660_000)
    expect(serveReadyTimeoutMs({}, 600_000)).toBe(660_000)
    expect(serveReadyTimeoutMs({}, 10_000)).toBe(DEFAULT_SERVE_READY_TIMEOUT_MS)
    expect(serveReadyTimeoutMs({ STACKS_SERVE_READY_TIMEOUT_MS: '120000' }, 600_000)).toBe(120_000)
  })

  it('matchesProjectCommand enforces path boundaries so sibling directories sharing a prefix are never killed', () => {
    expect(matchesProjectCommand('bun /Users/chris/Code/stacks/storage/framework/core/buddy/src/cli.ts dev', '/Users/chris/Code/stacks')).toBe(true)
    expect(matchesProjectCommand('bun /Users/chris/Code/stacks/node_modules/@stacksjs/buddy/dist/cli.js dev', '/Users/chris/Code/stacks')).toBe(true)
    expect(matchesProjectCommand('bun /Users/chris/Code/stacks-other/storage/framework/core/buddy/src/cli.ts dev', '/Users/chris/Code/stacks')).toBe(false)
    expect(matchesProjectCommand('bun /Users/chris/Code/stacks2/node_modules/@stacksjs/buddy/dist/cli.js dev', '/Users/chris/Code/stacks')).toBe(false)
  })
})
