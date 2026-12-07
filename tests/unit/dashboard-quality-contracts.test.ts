import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { escapeDashboardCsvCell } from '../../storage/framework/defaults/functions/dashboard-browser-utils'
import { isGeneralError } from '../../storage/framework/defaults/types/dashboard'

const DASHBOARD_COMPONENTS_ROOT = resolve('storage/framework/defaults/resources/components/Dashboard')
const DASHBOARD_VIEWS_ROOT = resolve('storage/framework/defaults/views/dashboard')
const DASHBOARD_FUNCTIONS_ROOT = resolve('storage/framework/defaults/resources/functions/dashboard')

function walkFiles(dir: string, predicate: (name: string) => boolean): string[] {
  if (!existsSync(dir))
    return []

  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    if (statSync(full).isDirectory())
      return walkFiles(full, predicate)
    return predicate(entry) ? [full] : []
  })
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}

describe('dashboard quality contracts', () => {
  test('every re-exported component in Dashboard/index.ts exists on disk', () => {
    const barrelPath = join(DASHBOARD_COMPONENTS_ROOT, 'index.ts')
    const barrel = readFileSync(barrelPath, 'utf8')
    const exports = [...barrel.matchAll(/export\s+\{[^}]+\}\s+from\s+['"](\.[^'"]+)['"]/g)]
      .map(match => match[1]!)

    expect(exports.length).toBeGreaterThan(20)

    const missing = exports.filter(specifier => !existsSync(resolve(DASHBOARD_COMPONENTS_ROOT, specifier)))
    expect(missing).toEqual([])
  })

  test('dashboard views, components, and stores avoid direct fetch() outside allowlisted public uploads', () => {
    const allowedRelative = new Set([
      // Public unauthenticated feedback form submitting multipart FormData to /api/feedback/:token
      'storage/framework/defaults/resources/components/Dashboard/Feedback/FeedbackForm.stx',
    ])

    const roots = [DASHBOARD_COMPONENTS_ROOT, DASHBOARD_VIEWS_ROOT, DASHBOARD_FUNCTIONS_ROOT]
    const offenders: string[] = []

    for (const root of roots) {
      for (const file of walkFiles(root, name => /\.(?:stx|ts)$/.test(name))) {
        const rel = relative(process.cwd(), file).replaceAll('\\', '/')
        if (allowedRelative.has(rel))
          continue

        const cleaned = stripComments(readFileSync(file, 'utf8'))
        if (/(?<![.\w])fetch\s*\(/.test(cleaned))
          offenders.push(rel)
      }
    }

    expect(offenders).toEqual([])
  })

  test('webhooks and quarantine views are wired into sidebar and availability, with no duplicate /monitoring/errors view', () => {
    expect(existsSync(join(DASHBOARD_VIEWS_ROOT, 'webhooks/index.stx'))).toBe(true)
    expect(existsSync(join(DASHBOARD_VIEWS_ROOT, 'security/quarantine.stx'))).toBe(true)
    expect(existsSync(join(DASHBOARD_VIEWS_ROOT, 'monitoring/errors/index.stx'))).toBe(false)

    const sidebar = readFileSync(join(DASHBOARD_FUNCTIONS_ROOT, 'sidebar.ts'), 'utf8')
    const availability = readFileSync(join(DASHBOARD_FUNCTIONS_ROOT, 'page-availability.ts'), 'utf8')

    expect(sidebar).toContain("to: '/webhooks'")
    expect(sidebar).toContain("to: '/security/quarantine'")
    expect(availability).toContain("'/webhooks'")
    expect(availability).toContain("'/security/quarantine'")
  })

  test('escapeDashboardCsvCell neutralizes spreadsheet formula prefixes and quotes RFC 4180 delimiters', () => {
    expect(escapeDashboardCsvCell('=CMD()')).toBe("'=CMD()")
    expect(escapeDashboardCsvCell('+1-555-0100')).toBe("'+1-555-0100")
    expect(escapeDashboardCsvCell('-2+3')).toBe("'-2+3")
    expect(escapeDashboardCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)")
    expect(escapeDashboardCsvCell('  =1+1')).toBe("'  =1+1")
    expect(escapeDashboardCsvCell('\t=1+1')).toBe("'\t=1+1")
    expect(escapeDashboardCsvCell('\r=1+1')).toBe(`"'\r=1+1"`)
    expect(escapeDashboardCsvCell('=1+1,2')).toBe(`"'=1+1,2"`)
    expect(escapeDashboardCsvCell('hello, "world"\r\nnext')).toBe(`"hello, ""world""\r\nnext"`)
    expect(escapeDashboardCsvCell(null)).toBe('')
    expect(escapeDashboardCsvCell(undefined)).toBe('')
    expect(escapeDashboardCsvCell('plain text')).toBe('plain text')
  })

  test('isGeneralError safely narrows string error objects and rejects null, primitives, and validation maps', () => {
    expect(isGeneralError({ error: 'Invalid credentials' })).toBe(true)
    expect(isGeneralError({ email: [{ message: 'Required' }] })).toBe(false)
    expect(isGeneralError({ error: [{ message: 'Not a string' }] })).toBe(false)
    expect(isGeneralError(null as unknown as { error: string })).toBe(false)
    expect(isGeneralError('oops' as unknown as { error: string })).toBe(false)
  })
})
