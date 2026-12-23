import type { LintRunResult } from 'pickier'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compactLintReport } from '../src/lint/report'

function result(errors: number, warnings: number): LintRunResult {
  const issue = (severity: 'error' | 'warning', index: number) => ({
    filePath: `/app/src/file${index % 3}.ts`,
    line: index + 1,
    column: 2,
    ruleId: severity === 'error' ? 'ts/broken' : `style/rule-${index % 2}`,
    message: `Finding ${index}\nwith a second line`,
    severity,
  })
  return {
    exitCode: errors > 0 ? 1 : 0,
    errors,
    warnings,
    // Warnings first, as a file order would often have them.
    issues: [
      ...Array.from({ length: warnings }, (_, index) => issue('warning', index)),
      ...Array.from({ length: errors }, (_, index) => issue('error', index)),
    ],
    coverage: { discovered: 3, scanned: 3, ignored: 0, ignoredNodeModules: 0, wrongExtension: 0, ignoredExplicitTargets: [], scannedFiles: [] },
  }
}

describe('compactLintReport', () => {
  test('lists a few findings, one line each', () => {
    expect(compactLintReport(result(1, 1), '/app').split('\n')).toEqual([
      'src/file0.ts:1:2 error ts/broken: Finding 0',
      'src/file0.ts:1:2 warning style/rule-0: Finding 0',
      'Scanned 3 files, found 1 errors and 1 warnings.',
    ])
  })

  test('keeps every error in sight of many warnings', () => {
    const report = compactLintReport(result(2, 50_000), '/app')
    const lines = report.split('\n')
    expect(lines[0]).toBe('src/file0.ts:1:2 error ts/broken: Finding 0')
    expect(lines[1]).toBe('src/file1.ts:2:2 error ts/broken: Finding 1')
    expect(report).toContain('50000 warnings (they do not fail this run), by rule:')
    expect(report).toContain('25000  style/rule-0  (3 files, first src/file0.ts:1:2)')
    expect(report.length).toBeLessThan(1000)
  })

  test('does not call warnings harmless when they broke the budget', () => {
    expect(compactLintReport(result(0, 100), '/app', { warningsFail: true })).toContain('100 warnings, by rule:')
  })

  test('says how many errors it left out', () => {
    expect(compactLintReport(result(250, 0), '/app')).toContain('... and 50 more errors')
  })
})

describe('lintProject into a pipe', () => {
  let root: string
  const action = new URL('../src/lint/lint.ts', import.meta.url).pathname
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'stacks-lint-report-'))
    writeFileSync(join(root, 'fixture.ts'), 'debugger\nexport const a = 1; export const b = 2\n')
    writeFileSync(join(root, 'pickier.config.ts'), `export default { rules: { noDebugger: 'error' } }\n`)
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'lint-fixture', type: 'module', private: true }))
    writeFileSync(join(root, 'bunfig.toml'), '')
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const run = (options: object) => Bun.spawnSync([process.execPath, '-e', `
    import { lintProject } from ${JSON.stringify(action)};
    const result = await lintProject(${JSON.stringify(options)});
    process.exit(result.ok ? 0 : 1);
  `], { cwd: root, stdout: 'pipe', stderr: 'pipe' })

  test('names the file and line, and still fails', () => {
    const { exitCode, stdout } = run({})
    expect(exitCode).toBe(1)
    expect(stdout.toString()).toMatch(/^fixture\.ts:1:\d+ error \S*debugger/m)
    expect(stdout.toString()).not.toContain('`----')
  })

  test('verbose draws the source', () => {
    const { exitCode, stdout } = run({ verbose: true })
    expect(exitCode).toBe(1)
    expect(stdout.toString()).toContain('`----')
  })
})
