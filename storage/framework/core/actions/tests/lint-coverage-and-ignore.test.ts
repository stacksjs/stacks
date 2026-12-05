/**
 * Honest coverage reporting and explicit `--no-ignore` control for `buddy lint`
 * (stacksjs/stacks#3292, pickier/pickier#1418).
 *
 * When a caller names explicit paths, Pickier's structured `LintScanCoverage`
 * decides whether those paths were actually scanned:
 * - If every requested target is excluded by ignore rules (`coverage.scanned === 0`),
 *   `lintProject` fails closed and never prints `Linted`.
 * - If a mix of covered and ignored targets is passed, the covered targets run
 *   and the excluded targets are reported honestly.
 * - Passing `noIgnore: true` (or `--no-ignore` via Buddy CLI) explicitly opts
 *   ignored targets into linting/fixing while preserving `#2953` bounded scope.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const lintAction = new URL('../src/lint/lint.ts', import.meta.url).pathname
const buddyCli = new URL('../../buddy/src/cli.ts', import.meta.url).pathname

let repo: string

function write(relative: string, contents: string): void {
  const full = join(repo, relative)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, contents)
}

function runActionSnippet(snippet: string): { exitCode: number, output: string } {
  const proc = Bun.spawnSync([process.execPath, '-e', snippet], {
    cwd: repo,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: proc.exitCode,
    output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
  }
}

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-lint-coverage-')))
  execSync('git init -q', { cwd: repo, stdio: 'ignore' })
  execSync('git config user.email test@example.com', { cwd: repo, stdio: 'ignore' })
  execSync('git config user.name test', { cwd: repo, stdio: 'ignore' })
  write('package.json', JSON.stringify({ name: 'lint-coverage-fixture', type: 'module', private: true }))
  write('bunfig.toml', '')
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

describe('lintProject coverage and noIgnore', () => {
  test('explicit ignored target fails closed without printing Linted', () => {
    write('src/example.test.ts', 'export const ok = 1\n')

    const res = runActionSnippet(`
      import { lintProject } from ${JSON.stringify(lintAction)};
      const result = await lintProject({ cwd: ${JSON.stringify(repo)}, paths: ['src/example.test.ts'] });
      console.log('RESULT=' + JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    `)

    expect(res.exitCode).toBe(1)
    expect(res.output).toContain('No requested lint target was scanned')
    expect(res.output).toContain('src/example.test.ts')
    expect(res.output).toContain('--no-ignore')
    expect(res.output).not.toMatch(/\bLinted\b/)

    const match = res.output.match(/RESULT=(\{.*\})/)
    expect(match).not.toBeNull()
    const parsed = JSON.parse(match![1]!)
    expect(parsed.ok).toBe(false)
    expect(parsed.coverage.scanned).toBe(0)
    expect(parsed.coverage.ignoredExplicitTargets).toEqual([join(repo, 'src/example.test.ts')])
  })

  test('noIgnore scans clean ignored targets and catches violations in violating ignored targets', () => {
    write('src/clean.test.ts', 'export const clean = 1\n')
    write('src/bad.test.ts', 'let bad = 1\nexport const out = bad\n')

    const cleanRes = runActionSnippet(`
      import { lintProject } from ${JSON.stringify(lintAction)};
      const result = await lintProject({ cwd: ${JSON.stringify(repo)}, paths: ['src/clean.test.ts'], noIgnore: true });
      console.log('RESULT=' + JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    `)

    expect(cleanRes.exitCode).toBe(0)
    expect(cleanRes.output).toContain('Scanned 1 files')
    const cleanParsed = JSON.parse(cleanRes.output.match(/RESULT=(\{.*\})/)![1]!)
    expect(cleanParsed.ok).toBe(true)
    expect(cleanParsed.coverage.scanned).toBe(1)
    expect(cleanParsed.coverage.ignoredExplicitTargets).toEqual([])

    const badRes = runActionSnippet(`
      import { lintProject } from ${JSON.stringify(lintAction)};
      const result = await lintProject({ cwd: ${JSON.stringify(repo)}, paths: ['src/bad.test.ts'], noIgnore: true });
      console.log('RESULT=' + JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    `)

    expect(badRes.exitCode).toBe(1)
    expect(badRes.output).toContain('Scanned 1 files')
    expect(badRes.output).toContain('prefer-const')
    expect(badRes.output).not.toMatch(/\bLinted\b/)
    const badParsed = JSON.parse(badRes.output.match(/RESULT=(\{.*\})/)![1]!)
    expect(badParsed.ok).toBe(false)
    expect(badParsed.coverage.scanned).toBe(1)
  })

  test('lintFix with noIgnore fixes only the explicitly requested ignored file', () => {
    const untouchedBefore = 'let other = 2\nexport const otherOut = other\n'
    write('src/target.test.ts', 'let target = 1\nexport const targetOut = target\n')
    write('src/other.test.ts', untouchedBefore)

    const fixRes = runActionSnippet(`
      import { lintFix } from ${JSON.stringify(lintAction)};
      const result = await lintFix({ cwd: ${JSON.stringify(repo)}, paths: ['src/target.test.ts'], noIgnore: true });
      console.log('RESULT=' + JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    `)

    expect(fixRes.exitCode).toBe(0)
    expect(readFileSync(join(repo, 'src/target.test.ts'), 'utf8')).toBe('const target = 1\nexport const targetOut = target\n')
    expect(readFileSync(join(repo, 'src/other.test.ts'), 'utf8')).toBe(untouchedBefore)
  })

  test('mixed explicit scope scans covered targets and reports excluded ones honestly', () => {
    write('src/covered.ts', 'export const covered = 1\n')
    write('src/ignored.test.ts', 'let ignored = 1\nexport const out = ignored\n')

    const res = runActionSnippet(`
      import { lintProject } from ${JSON.stringify(lintAction)};
      const result = await lintProject({ cwd: ${JSON.stringify(repo)}, paths: ['src/covered.ts', 'src/ignored.test.ts'] });
      console.log('RESULT=' + JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    `)

    expect(res.exitCode).toBe(0)
    expect(res.output).toContain('src/ignored.test.ts')
    expect(res.output).toContain('--no-ignore')
    const parsed = JSON.parse(res.output.match(/RESULT=(\{.*\})/)![1]!)
    expect(parsed.coverage.scanned).toBe(1)
    expect(parsed.coverage.ignoredExplicitTargets).toEqual([join(repo, 'src/ignored.test.ts')])
  })

  test('empty project returns ok cleanly without errors', () => {
    const empty = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-lint-empty-')))
    try {
      const res = Bun.spawnSync([process.execPath, '-e', `
        import { lintProject } from ${JSON.stringify(lintAction)};
        const result = await lintProject({ cwd: ${JSON.stringify(empty)} });
        console.log('RESULT=' + JSON.stringify(result));
        process.exit(result.ok ? 0 : 1);
      `], { cwd: empty, stdout: 'pipe', stderr: 'pipe' })
      expect(res.exitCode).toBe(0)
      const parsed = JSON.parse(res.stdout.toString().match(/RESULT=(\{.*\})/)![1]!)
      expect(parsed).toEqual({ ok: true })
    }
    finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  test('buddy CLI wires --no-ignore through lint and lint:fix while failing closed by default', () => {
    write('src/cli-check.test.ts', 'let value = 1\nexport const out = value\n')

    const withoutFlag = Bun.spawnSync([process.execPath, buddyCli, 'lint', 'src/cli-check.test.ts'], {
      cwd: repo,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const withoutOutput = `${withoutFlag.stdout.toString()}${withoutFlag.stderr.toString()}`
    expect(withoutFlag.exitCode).not.toBe(0)
    expect(withoutOutput).toContain('No requested lint target was scanned')
    expect(withoutOutput).not.toContain('Linted src/cli-check.test.ts')

    const withFixFlag = Bun.spawnSync([process.execPath, buddyCli, 'lint:fix', '--no-ignore', 'src/cli-check.test.ts'], {
      cwd: repo,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(withFixFlag.exitCode).toBe(0)
    expect(readFileSync(join(repo, 'src/cli-check.test.ts'), 'utf8')).toBe('const value = 1\nexport const out = value\n')

    const withLintFlag = Bun.spawnSync([process.execPath, buddyCli, 'lint', '--no-ignore', 'src/cli-check.test.ts'], {
      cwd: repo,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const withLintOutput = `${withLintFlag.stdout.toString()}${withLintFlag.stderr.toString()}`
    expect(withLintFlag.exitCode).toBe(0)
    expect(withLintOutput).toContain('Scanned 1 files')
    expect(withLintOutput).toContain('Linted src/cli-check.test.ts')
  })
})
