// A compliance platform's GitHub tests look for named CI checks on merged pull
// requests, SAST in CI and dependency alerts (stacksjs/stacks#3628). These hold
// the app CI template (`defaults/vcs/github`, what `buddy new` installs as
// `.github/`) and this repository's own CI to that, and prove on a real run
// that the scan they gate on fails a build.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { scanWorkflow } from '@stacksjs/security/scan'

const APP_WORKFLOWS = resolve(import.meta.dir, '../../../defaults/vcs/github/workflows')
const OWN_CI = resolve(import.meta.dir, '../../../../../.github/workflows/ci.yml')
const CLI = resolve(import.meta.dir, '../src/cli.ts')

/** Code security on a private repository needs GitHub Code Security; public ones get it free. */
const CODE_SECURITY_GATE = '${{ !github.event.repository.private || vars.STACKS_CODE_SECURITY == \'true\' }}'

interface Step { name?: string, uses?: string, run?: string, with?: Record<string, unknown> }
interface Job { 'if'?: string, 'runs-on'?: string, 'needs'?: string | string[], 'permissions'?: Record<string, string> | string, 'steps'?: Step[] }
interface Workflow { on: string | string[] | Record<string, unknown>, jobs: Record<string, Job> }

const read = (file: string): Workflow => Bun.YAML.parse(readFileSync(file, 'utf8')) as Workflow
const appWorkflow = (name: string) => read(join(APP_WORKFLOWS, name))
const stepsOf = (workflow: Workflow) => Object.values(workflow.jobs).flatMap(job => job.steps ?? [])
const triggers = (workflow: Workflow) => typeof workflow.on === 'string' ? [workflow.on] : Array.isArray(workflow.on) ? workflow.on : Object.keys(workflow.on)

describe('the app CI template', () => {
  const files = readdirSync(APP_WORKFLOWS).filter(file => file.endsWith('.yml'))

  test('every workflow parses and every job is something a runner can execute', () => {
    expect(files).toEqual(expect.arrayContaining(['ci.yml', 'codeql.yml', 'dependency-review.yml']))
    for (const file of files) {
      const workflow = appWorkflow(file)
      expect(triggers(workflow).length, file).toBeGreaterThan(0)
      for (const [id, job] of Object.entries(workflow.jobs)) {
        expect(typeof job['runs-on'], `${file}: ${id}`).toBe('string')
        expect(job.steps?.length, `${file}: ${id}`).toBeGreaterThan(0)
        for (const step of job.steps!)
          expect(Boolean(step.uses) !== Boolean(step.run), `${file}: ${id}: ${step.name}`).toBe(true)
      }
    }
  })

  test('passes the workflow audit that security:scan runs on it', () => {
    for (const file of files) {
      const findings = scanWorkflow(`.github/workflows/${file}`, readFileSync(join(APP_WORKFLOWS, file), 'utf8'))
      expect(findings.map(finding => `${finding.rule} at line ${finding.line}`), file).toEqual([])
    }
  })

  test('CI runs the security scan and fails on high or critical findings', () => {
    const scan = stepsOf(appWorkflow('ci.yml')).find(step => step.run?.includes('buddy security:scan'))
    expect(scan?.run).toContain('--fail-on high')
  })

  test('CodeQL analyzes TypeScript on pushes and pull requests', () => {
    const codeql = appWorkflow('codeql.yml')
    expect(triggers(codeql)).toEqual(expect.arrayContaining(['push', 'pull_request']))
    const [job] = Object.values(codeql.jobs)
    expect(job!.permissions).toMatchObject({ 'security-events': 'write' })
    const steps = job!.steps!
    expect(steps.find(step => step.uses?.startsWith('github/codeql-action/init@'))?.with).toMatchObject({ languages: 'javascript-typescript', 'build-mode': 'none' })
    expect(steps.some(step => step.uses?.startsWith('github/codeql-action/analyze@'))).toBe(true)
  })

  test('dependency review blocks a pull request that adds a high-severity vulnerability', () => {
    const review = appWorkflow('dependency-review.yml')
    expect(triggers(review)).toEqual(['pull_request'])
    const step = stepsOf(review).find(step => step.uses?.startsWith('actions/dependency-review-action@'))
    expect(step?.with).toMatchObject({ 'fail-on-severity': 'high' })
  })

  test('code security jobs run on public repositories and wait for an opt-in on private ones', () => {
    for (const file of ['codeql.yml', 'dependency-review.yml']) {
      for (const job of Object.values(appWorkflow(file).jobs))
        expect(job.if, file).toBe(CODE_SECURITY_GATE)
    }
  })
})

describe('the framework\'s own CI', () => {
  test('runs security:scan in a job that every deploy waits for', () => {
    const ci = read(OWN_CI)
    const scanning = Object.entries(ci.jobs).find(([, job]) => job.steps?.some(step => step.run?.includes('buddy security:scan')))?.[0]
    expect(scanning).toBeDefined()
    expect([ci.jobs.deploy?.needs].flat()).toContain(scanning)
  })
})

describe('buddy security:scan', () => {
  const roots: string[] = []
  afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

  function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'stacks-security-scan-'))
    roots.push(root)
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    return root
  }

  async function scan(root: string) {
    const child = Bun.spawn([process.execPath, '--conditions=development', CLI, 'security:scan', '--path', root, '--offline', '--json'], { stdout: 'pipe', stderr: 'pipe' })
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
    return { code, report: JSON.parse(stdout.slice(stdout.indexOf('{'))) as { passed: boolean, findings: { rule: string, severity: string }[] } }
  }

  // The exit code is what a CI step gates on, so it is asserted on a real run.
  test('exits non-zero on a planted high finding and zero on the same project without it', async () => {
    const clean = { 'app/a.ts': 'export const a = 1\n', '.gitignore': '.env\n', 'package.json': '{}', 'bun.lock': '' }

    const passing = await scan(project(clean))
    expect(passing.report.passed).toBe(true)
    expect(passing.code).toBe(0)

    const failing = await scan(project({ ...clean, 'app/formula.ts': 'export const run = (input: string) => eval(input)\n' }))
    expect(failing.report.findings.map(finding => `${finding.rule} ${finding.severity}`)).toContain('code/eval high')
    expect(failing.report.passed).toBe(false)
    expect(failing.code).not.toBe(0)
  })
})
