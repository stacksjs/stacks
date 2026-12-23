import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAction } from '../src/helpers/utils'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-broken-action-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'app/Actions'), { recursive: true })
  for (const [name, source] of Object.entries(files))
    writeFileSync(join(dir, 'app/Actions', name), source)
  return dir
}

test('an action that cannot be loaded is named, with the reason, instead of only "not found"', async () => {
  const cwd = project({ 'SendInvoices.ts': `import './missing-helper'\nexport default { name: 'send-invoices', handle: () => 1 }` })
  const result = await runAction('send-invoices' as any, { cwd } as any) as any
  const message = String(result.error?.message)
  expect(message).toContain('SendInvoices.ts')
  expect(message).toContain('missing-helper')
})

test('what an action throws reaches the caller', async () => {
  const cwd = project({ 'Report.ts': `export default { name: 'nightly-report', handle() { throw new Error('no such printer') } }` })
  expect(Promise.resolve().then(() => runAction('nightly-report' as any, { cwd } as any))).rejects.toThrow('no such printer')
})
