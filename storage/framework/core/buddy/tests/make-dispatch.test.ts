import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** `buddy make`, run for real: the flag form works, and a failure is an exit code. */

const root = join(import.meta.dir, '..', '..', '..', '..', '..')
const component = join(root, 'resources/components/ZzDispatch.stx')
const fn = join(root, 'resources/functions/ZzDispatch.ts')
const job = join(root, 'app/Jobs/ZzDispatchJob.ts')

afterAll(() => {
  for (const path of [component, fn, job])
    rmSync(path, { force: true })
})

async function buddy(...args: string[]): Promise<{ code: number, output: string }> {
  const child = Bun.spawn([process.execPath, join(root, 'storage/framework/core/buddy/src/cli.ts'), ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, output: stdout + stderr }
}

describe('buddy make', () => {
  it('takes the kinds as flags, sharing one name', async () => {
    const { code, output } = await buddy('make', 'ZzDispatch', '--component', '--function')
    expect(output).not.toContain('Could not create')
    expect(code).toBe(0)
    expect(existsSync(component)).toBe(true)
    expect(existsSync(fn)).toBe(true)
  }, 60_000)

  it('exits non-zero and keeps the file when it cannot generate', async () => {
    writeFileSync(job, '// mine\n')
    writeFileSync(component, '<!-- mine -->\n')
    const [jobRun, componentRun] = await Promise.all([buddy('make', 'job', 'ZzDispatch'), buddy('make', '--component', 'ZzDispatch')])
    expect(jobRun.code).not.toBe(0)
    expect(jobRun.output).toContain('--force')
    expect(componentRun.code).not.toBe(0)
    expect(readFileSync(job, 'utf8')).toBe('// mine\n')
    expect(readFileSync(component, 'utf8')).toBe('<!-- mine -->\n')
  }, 60_000)

  it('refuses an unknown kind', async () => {
    const { code, output } = await buddy('make', 'zz-nothing')
    expect(code).not.toBe(0)
    expect(output).toContain('Valid kinds')
  }, 60_000)
})
