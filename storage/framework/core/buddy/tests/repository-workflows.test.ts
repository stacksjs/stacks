import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'

interface Job { 'uses'?: string, 'timeout-minutes'?: number, 'steps'?: Array<{ uses?: string }> }
interface Workflow { on?: Record<string, { inputs?: Record<string, unknown> } | null>, jobs: Record<string, Job> }

const directory = join(import.meta.dir, '../../../../../.github/workflows')
const workflows = readdirSync(directory).filter(name => /\.ya?ml$/.test(name)).map((name) => {
  const source = readFileSync(join(directory, name), 'utf8')
  return { name, source, workflow: Bun.YAML.parse(source) as Workflow }
})

describe('the workflows of this repository', () => {
  test('are read, not silently skipped', () => {
    expect(workflows.length).toBeGreaterThan(15)
    expect(workflows.flatMap(({ workflow }) => Object.keys(workflow.jobs)).length).toBeGreaterThan(30)
  })

  // An action runs its own code in the job, beside whatever secrets the job
  // holds, and a tag can be moved to other code. Only a commit is what was
  // read. GitHub's own `actions/*` are trusted as the runner itself is.
  test('run every third-party action from a pinned commit', () => {
    const unpinned = workflows.flatMap(({ name, workflow }) => Object.values(workflow.jobs)
      .flatMap(job => [job.uses, ...(job.steps ?? []).map(step => step.uses)])
      .filter((ref): ref is string => !!ref && !/^(?:\.\/|actions\/|github\/)/.test(ref) && !/@[0-9a-f]{40}$/.test(ref))
      .map(ref => `${name}: ${ref}`))
    expect(unpinned).toEqual([])
  })

  // The default is six hours, which is how long a hung browser held a runner.
  test('bound every job', () => {
    const unbounded = workflows.flatMap(({ name, workflow }) => Object.entries(workflow.jobs)
      .filter(([, job]) => job.steps && !job['timeout-minutes'])
      .map(([job]) => `${name}: ${job}`))
    expect(unbounded).toEqual([])
  })

  // GitHub reads an input nobody declared as empty, without a warning.
  test('read only the inputs they declare', () => {
    const undeclared = workflows.flatMap(({ name, source, workflow }) => {
      const declared = new Set(Object.values(workflow.on ?? {}).flatMap(event => Object.keys(event?.inputs ?? {})))
      const read = [...source.matchAll(/\$\{\{[^}]*?\binputs\.([\w-]+)/g)].map(match => match[1]!)
      return [...new Set(read)].filter(input => !declared.has(input)).map(input => `${name}: ${input}`)
    })
    expect(undeclared).toEqual([])
  })
})
