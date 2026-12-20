import { describe, expect, it } from 'bun:test'
import { reportUnmanagedRecords } from '../src/dns-unmanaged'

/** A logger that writes down what it was told. */
function recorder(): { lines: string[], success: (text: string) => void, warn: (text: string) => void } {
  const lines: string[] = []
  return { lines, success: text => void lines.push(`ok ${text}`), warn: text => void lines.push(`warn ${text}`) }
}

describe('reportUnmanagedRecords', () => {
  const answers: Record<string, string[]> = {
    'example.com': ['203.0.113.7'],
    'www.example.com': ['203.0.113.7', '198.51.100.1'],
    'old.example.com': ['198.51.100.1'],
  }
  const resolve = async (fqdn: string): Promise<string[]> => answers[fqdn] ?? []

  it('says a record that already points at the box is correct, and asks for the rest', async () => {
    const logger = recorder()
    const left = await reportUnmanagedRecords(['example.com', 'www.example.com', 'old.example.com', 'new.example.com'], '203.0.113.7', 'no DNS provider credentials are set', logger, resolve)
    expect(left).toBe(2)
    expect(logger.lines).toEqual([
      'ok   DNS: example.com → 203.0.113.7 (externally managed, already correct)',
      'ok   DNS: www.example.com → 203.0.113.7 (externally managed, already correct)',
      'warn   DNS: old.example.com resolves to 198.51.100.1 but this deploy targets 203.0.113.7, and no DNS provider credentials are set - update it manually: A old.example.com → 203.0.113.7',
      'warn   DNS: new.example.com does not resolve and no DNS provider credentials are set - create it manually: A new.example.com → 203.0.113.7',
    ])
  })

  it('has nothing to ask when every record is already right', async () => {
    const logger = recorder()
    expect(await reportUnmanagedRecords(['example.com'], '203.0.113.7', 'no DNS provider credentials are set', logger, resolve)).toBe(0)
    expect(logger.lines.every(line => line.startsWith('ok '))).toBe(true)
  })

  it('treats a lookup that fails as a name that does not resolve', async () => {
    const logger = recorder()
    const left = await reportUnmanagedRecords(['broken.example.com'], '203.0.113.7', 'no DNS provider credentials are set', logger, async () => {
      throw new Error('SERVFAIL')
    })
    expect(left).toBe(1)
    expect(logger.lines[0]).toContain('does not resolve')
  })
})
