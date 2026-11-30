import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'

/**
 * Every GitHub Actions job in this repository runs on a GitHub-hosted runner.
 * Owned ReviewOS runners serve `.reviewos/workflows/` on the ReviewOS forge and
 * are never wired into `.github/workflows/`, neither as a `runs-on` target nor
 * as a step that waits on their execution.
 */
const hosted = /^(?:ubuntu|macos|windows)-(?:latest|\d+(?:\.\d+)?)(?:-(?:arm|arm64|intel|xlarge|large))?$/
const directory = new URL('../workflows/', import.meta.url)
const workflows = readdirSync(directory).filter(name => /\.ya?ml$/.test(name))

function labels(job: any): unknown[] {
  const target = job['runs-on']
  if (typeof target !== 'string') return [target]
  const matrix = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(target)
  if (!matrix) return [target]
  const key = matrix[1]
  const axis = job.strategy?.matrix?.[key] ?? []
  const included = (job.strategy?.matrix?.include ?? []).map((entry: any) => entry[key]).filter((value: unknown) => value !== undefined)
  return [...axis, ...included]
}

test('every GitHub Actions job targets a GitHub-hosted runner', () => {
  expect(workflows.length).toBeGreaterThan(0)
  for (const name of workflows) {
    const source = readFileSync(new URL(name, directory), 'utf8')
    const jobs: Record<string, any> = Bun.YAML.parse(source).jobs ?? {}
    for (const [id, job] of Object.entries(jobs)) {
      if (job.uses) continue
      const targets = labels(job)
      expect(targets.length, `${name} ${id} declares no runner`).toBeGreaterThan(0)
      for (const target of targets)
        expect(typeof target === 'string' && hosted.test(target), `${name} ${id} runs on ${JSON.stringify(target)}`).toBe(true)
    }
  }
})

test('no GitHub Actions workflow waits on an owned ReviewOS runner', () => {
  for (const name of workflows) {
    const source = readFileSync(new URL(name, directory), 'utf8')
    expect(/self-hosted|reviewos/i.test(source.replace(/^\s*#.*$/gm, '')), `${name} references an owned runner`).toBe(false)
  }
})
