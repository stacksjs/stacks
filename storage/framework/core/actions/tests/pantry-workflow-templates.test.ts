import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// `buddy new` copies these workflows into every app. The release and install
// guards (`resolvePantryToolchain`) refuse a workflow whose Pantry action step
// has no exact `version`, so an unpinned template made every new app's first
// `pantry install` fail before it changed a file.
const root = resolve(import.meta.dir, '../../../../..')
const templates = join(root, 'storage/framework/defaults/vcs/github/workflows')
const declared = (JSON.parse(readFileSync(join(root, 'storage/framework/core/buddy/package.json'), 'utf8')) as {
  dependencies: Record<string, string>
}).dependencies['ts-pantry']

interface Step { uses?: string, with?: { version?: unknown } }

function pantrySteps(): Array<{ file: string, job: string, uses: string, version: string, tag?: string }> {
  const found: Array<{ file: string, job: string, uses: string, version: string, tag?: string }> = []
  for (const file of readdirSync(templates).filter(f => f.endsWith('.yml'))) {
    const text = readFileSync(join(templates, file), 'utf8')
    const workflow = Bun.YAML.parse(text) as { jobs?: Record<string, { steps?: Step[] }> }
    for (const [job, config] of Object.entries(workflow.jobs ?? {})) {
      for (const step of config.steps ?? []) {
        if (!step.uses?.startsWith('pantry-pm/pantry/packages/action@'))
          continue
        const line = text.split('\n').find(l => l.includes(step.uses!))
        found.push({ file, job, uses: step.uses, version: String(step.with?.version ?? ''), tag: line?.match(/#\s*v(\d+\.\d+\.\d+)/)?.[1] })
      }
    }
  }
  return found
}

describe('Pantry pins in the app workflow templates', () => {
  const steps = pantrySteps()

  it('finds the Pantry steps', () => {
    expect(declared).toBeTruthy()
    expect(steps.length).toBeGreaterThan(0)
  })

  it('pins an exact version on every Pantry step, satisfying the declared ts-pantry range', () => {
    const bad = steps.filter(s => !/^\d+\.\d+\.\d+$/.test(s.version) || !Bun.semver.satisfies(s.version, declared!))
    expect(bad.map(s => `${s.file} (${s.job}): ${s.version || 'missing version'}`)).toEqual([])
  })

  it('pins the same version the action ref is tagged with', () => {
    const drift = steps.filter(s => s.tag && s.tag !== s.version)
    expect(drift.map(s => `${s.file} (${s.job}): ref tagged v${s.tag}, version ${s.version}`)).toEqual([])
  })

  it('pins Pantry >= 0.11.234 in ci.yml so cross-platform pantry.lock checks succeed', () => {
    const ciSteps = steps.filter(s => s.file === 'ci.yml')
    expect(ciSteps.length).toBeGreaterThan(0)
    const tooOld = ciSteps.filter(s => !Bun.semver.satisfies(s.version, '>=0.11.234'))
    expect(tooOld.map(s => `${s.file} (${s.job}): ${s.version}`)).toEqual([])
  })
})
