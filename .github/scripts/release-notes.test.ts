import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { previousReleaseTag, releaseNotes, stepOutput } from './release-notes'

const repo = mkdtempSync(join(tmpdir(), 'release-notes-'))
afterAll(() => rmSync(repo, { recursive: true, force: true }))

function git(...args: string[]): void {
  const result = Bun.spawnSync(['git', '-c', 'user.name=Sam', '-c', 'user.email=sam@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

git('init', '-q')
git('remote', 'add', 'origin', 'https://github.com/example/project.git')
mkdirSync(join(repo, 'config'))
writeFileSync(join(repo, 'config/changelog.ts'), `export default { authors: [{ name: 'Sam Example', github: 'sam-example', aliases: ['Sam'] }] }`)
git('add', '.')
git('commit', '-q', '-m', 'feat: first feature')
git('tag', 'v1.0.0')
git('commit', '-q', '--allow-empty', '-m', 'fix: second fix')
git('tag', 'v1.1.0')

test('covers one release and links its authors from config/changelog.ts', async () => {
  const notes = await releaseNotes(repo, 'v1.1.0')
  expect(notes).toContain('second fix')
  expect(notes).not.toContain('first feature')
  expect(notes).toContain('[Sam Example](https://github.com/sam-example)')
})

test('starts at the previous release tag, and at the beginning for the first', () => {
  expect(previousReleaseTag(repo, 'v1.1.0')).toBe('v1.0.0')
  expect(previousReleaseTag(repo, 'v1.0.0')).toBeUndefined()
})

test('writes a multi-line step output', () => {
  const [first, ...rest] = stepOutput('notes', 'one\ntwo').trimEnd().split('\n')
  expect(first).toStartWith('notes<<END_')
  expect(rest).toEqual(['one', 'two', first!.slice('notes<<'.length)])
})

test('the Releaser stages the draft with these notes', () => {
  const workflow = Bun.YAML.parse(readFileSync(new URL('../workflows/release.yml', import.meta.url), 'utf8')) as any
  const steps = workflow.jobs['build-buddy-binaries'].steps as Array<{ id?: string, run?: string, with?: Record<string, string> }>
  const notes = steps.findIndex(step => step.id === 'notes')
  const draft = steps.findIndex(step => step.with?.['release-draft'] === 'true')
  expect(steps[notes]!.run).toContain('.github/scripts/release-notes.ts')
  expect(notes).toBeLessThan(draft)
  expect(steps[draft]!.with).toMatchObject({ 'release-changelog': 'none', 'release-notes': '${{ steps.notes.outputs.notes }}' })
})
