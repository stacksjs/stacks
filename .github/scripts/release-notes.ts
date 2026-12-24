import { appendFile } from 'node:fs/promises'
import { generateChangelog } from '@stacksjs/logsmith'
import { loadChangelogConfig } from '../../storage/framework/core/actions/src/changelog-config'

/** The release tag before `tag`, or undefined for the first release. */
export function previousReleaseTag(dir: string, tag: string): string | undefined {
  const found = Bun.spawnSync(['git', 'describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', `${tag}^`], { cwd: dir, stdout: 'pipe', stderr: 'ignore' })
  return found.exitCode === 0 ? found.stdout.toString().trim() || undefined : undefined
}

/**
 * One release's notes, written with the settings in `config/changelog.ts`.
 *
 * The release action's own `auto` mode runs the bare logsmith CLI, which does
 * not read that file, so its notes named authors without linking them.
 */
export async function releaseNotes(dir: string, tag: string): Promise<string> {
  const config = await loadChangelogConfig(dir, { from: previousReleaseTag(dir, tag), to: tag, output: false, theme: 'github' })
  const notes = (await generateChangelog(config)).content.trim()
  if (!notes)
    throw new Error(`No release notes were generated for ${tag}`)
  return notes
}

/** A multi-line step output. The delimiter must not occur in the value. */
export function stepOutput(name: string, value: string): string {
  const delimiter = `END_${crypto.randomUUID()}`
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`
}

if (import.meta.main) {
  const tag = process.argv[2]
  if (!tag || !/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag))
    throw new Error('Expected a release tag such as v1.2.3')
  const notes = await releaseNotes(process.cwd(), tag)
  if (process.env.GITHUB_OUTPUT)
    await appendFile(process.env.GITHUB_OUTPUT, stepOutput('notes', notes))
  else
    process.stdout.write(`${notes}\n`)
}
