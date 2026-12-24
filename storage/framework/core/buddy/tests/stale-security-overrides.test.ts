import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { checkStaleSecurityOverrides } from '../src/doctor-checks'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stacks-doctor-security-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('checkStaleSecurityOverrides', () => {
  test('passes when no stale overrides exist', () => {
    const result = checkStaleSecurityOverrides({ cwd: root })
    expect(result.status).toBe('pass')
  })

  test('warns on stale Auth.ts, unguarded routes/buddy.ts, and starter Gates.ts', () => {
    mkdirSync(join(root, 'app/Middleware'), { recursive: true })
    mkdirSync(join(root, 'routes'), { recursive: true })
    writeFileSync(join(root, 'app/Middleware/Auth.ts'), 'const token = request.bearerToken()\n')
    writeFileSync(join(root, 'routes/buddy.ts'), 'route.post(\'/jobs/{id}/retry\', \'Actions/Buddy/JobRetryAction\')\n')
    writeFileSync(join(root, 'app/Gates.ts'), 'const ok = user?.email?.endsWith(\'@stacksjs.com\')\n')

    const result = checkStaleSecurityOverrides({ cwd: root })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('app/Middleware/Auth.ts')
    expect(result.message).toContain('routes/buddy.ts')
    expect(result.message).toContain('app/Gates.ts')
  })

  test('passes when hardened replacements are in place', () => {
    mkdirSync(join(root, 'app/Middleware'), { recursive: true })
    mkdirSync(join(root, 'routes'), { recursive: true })
    writeFileSync(join(root, 'app/Middleware/Auth.ts'), 'const token = parseBearerToken(header)\n')
    writeFileSync(join(root, 'routes/buddy.ts'), 'route.group({ middleware: [\'auth\', \'role:admin\'] }, () => { route.post(\'/jobs/{id}/retry\', \'Actions/Buddy/JobRetryAction\') })\n')
    writeFileSync(join(root, 'app/Gates.ts'), 'export default { gates: { \'access-admin\': () => false } }\n')

    const result = checkStaleSecurityOverrides({ cwd: root })
    expect(result.status).toBe('pass')
  })
})
