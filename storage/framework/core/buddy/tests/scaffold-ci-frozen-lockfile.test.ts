import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

/**
 * The CI workflow a new app is scaffolded with installs from its lockfiles.
 *
 * A plain `bun install` quietly rewrites a lockfile that no longer matches
 * package.json and passes. The app's deploy then runs a frozen install, so the
 * first place the mismatch surfaced was a failed production deploy after a
 * green CI run (marioadrion, 2026-09-24, after `buddy upgrade` rewrote the
 * framework manifests under storage/framework).
 *
 * Likewise, when an app opts into a committed `pantry.lock`, CI verifies it
 * with `pantry install --frozen-lockfile --ignore-scripts` using Pantry >=
 * 0.11.234 (which records cross-platform closures per pantry-pm/pantry#287),
 * while skipping the step for apps that have no committed `pantry.lock`
 * (stacksjs/stacks#3062).
 */
interface WorkflowStep {
  name?: string
  if?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
}

interface WorkflowJob {
  needs?: string | string[]
  steps?: WorkflowStep[]
}

const template = readFileSync(new URL('../../../defaults/vcs/github/workflows/ci.yml', import.meta.url), 'utf8')
const workflow = Bun.YAML.parse(template) as { jobs: Record<string, WorkflowJob> }

test('every install step in the scaffolded CI is frozen', () => {
  const installs = Object.values(workflow.jobs)
    .flatMap(job => job.steps ?? [])
    .map(step => step.run?.trim())
    .filter((run): run is string => Boolean(run && /^(?:bun|pantry) install\b/.test(run)))

  expect(installs.length).toBeGreaterThan(0)
  for (const run of installs)
    expect(run).toContain('--frozen-lockfile')
})

test('checks a committed pantry.lock with pantry install --frozen-lockfile and skips apps without one', () => {
  const checkedJobs = Object.entries(workflow.jobs)
    .map(([id, job]) => ({
      id,
      job,
      steps: job.steps ?? [],
      pantryCheckIndex: (job.steps ?? []).findIndex(step => Boolean(step.run && /\bpantry install\b/.test(step.run))),
    }))
    .filter(entry => entry.pantryCheckIndex >= 0)

  expect(checkedJobs.length).toBeGreaterThan(0)

  for (const { id, steps, pantryCheckIndex } of checkedJobs) {
    const step = steps[pantryCheckIndex]!
    expect(step.run, `${id} runs frozen pantry install without project hooks`).toMatch(/\bpantry install\b.*--frozen-lockfile\b/)
    expect(step.run, `${id} passes --ignore-scripts so lock verification does not re-run hooks`).toContain('--ignore-scripts')
    expect(step.if, `${id} only runs when pantry.lock is committed`).toContain("hashFiles('pantry.lock') != ''")

    const setupIndex = steps.findIndex(s => s.uses?.startsWith('pantry-pm/pantry/packages/action@'))
    expect(setupIndex, `${id} sets up Pantry before verifying pantry.lock`).toBeGreaterThanOrEqual(0)
    expect(setupIndex, `${id} sets up Pantry before verifying pantry.lock`).toBeLessThan(pantryCheckIndex)

    const setup = steps[setupIndex]!
    expect(String(setup.with?.install), `${id} keeps Setup Pantry CLI-only`).toBe('false')
    const version = String(setup.with?.version ?? '')
    expect(
      Bun.semver.satisfies(version, '>=0.11.234'),
      `${id} pins Pantry >= 0.11.234 for cross-platform pantry.lock closures (got ${version})`,
    ).toBe(true)

    // Starting with an empty pantry/ ensures Pantry verifies declared ranges
    // against pantry.lock rather than taking the pre-populated fast path
    // (pantry-pm/pantry#288).
    const cachesPantry = steps.some(s =>
      s.uses?.startsWith('actions/cache@') && String(s.with?.path ?? '').split(/\s+/).some(p => p === 'pantry' || p.startsWith('pantry/')),
    )
    expect(cachesPantry, `${id} does not pre-populate pantry/ from cache`).toBe(false)
  }

  // At least one job gating the test job runs the check so a stale pantry.lock
  // fails CI fast before tests execute.
  const testNeeds = Array.isArray(workflow.jobs.test?.needs)
    ? workflow.jobs.test.needs
    : workflow.jobs.test?.needs
      ? [workflow.jobs.test.needs]
      : []
  expect(checkedJobs.some(entry => testNeeds.includes(entry.id))).toBe(true)
})
