/**
 * Reusable Pantry-powered GitHub Release workflow generator and conventional
 * changelog section formatter.
 *
 * Aligns Stacks apps with the Pantry GitHub Release pattern:
 * `pantry-pm/pantry/packages/action` with `release: 'true'`, `release-files`,
 * `release-checksums: 'true'`, `release-changelog: auto`, and
 * `release-attach-changelog: section`, plus binary/installer attachment.
 */

export const PANTRY_RELEASE_ACTION_SHA = 'e9b3c9baf80a75c2650f0bb5dbf509158d874811'
export const PANTRY_RELEASE_ACTION_VERSION = '0.11.240'
export const PANTRY_RELEASE_ACTION_REF = `pantry-pm/pantry/packages/action@${PANTRY_RELEASE_ACTION_SHA}`

export const DEFAULT_RELEASE_BINARY_GLOBS: readonly string[] = [
  '*.dmg',
  '*.exe',
  '*.msi',
  '*.pkg',
  '*.AppImage',
  '*.deb',
  '*.rpm',
  '*.tar.gz',
  '*.zip',
  '*.ipa',
  '*.apk',
  '*.aab',
  'update.json',
]

export interface PantryReleaseArtifactJob {
  /** Workflow job id (for example `macos` or `windows`). */
  id: string
  /** Display name in GitHub Actions UI. */
  name: string
  /** Runner label (for example `macos-15`, `windows-latest`, `ubuntu-latest`). */
  runsOn: string
  /** Build command that outputs release binaries/installers. */
  buildCommand: string
  /** Artifact paths uploaded by this job for attachment in the final Pantry release job. */
  artifactPaths: string[]
  /** Uploaded artifact name (defaults to `release-${id}`). */
  artifactName?: string
  /** Optional `timeout-minutes` override (default 30). */
  timeoutMinutes?: number
}

export interface PantryReleaseWorkflowOptions {
  /** Workflow name (default `Release`). */
  name?: string
  /** Tag glob trigger (default `v*`). */
  tagPattern?: string
  /** Pinned Pantry version (default `0.11.240`). */
  pantryVersion?: string
  /** Pinned Pantry action ref (default pinned commit SHA). */
  pantryActionRef?: string
  /** Optional upstream build jobs whose artifacts are downloaded and attached to the GitHub Release. */
  buildJobs?: PantryReleaseArtifactJob[]
  /** Explicit `release-files` glob when no `buildJobs` are declared (default `release/*` when buildJobs exist, else `none`). */
  releaseFiles?: string
  /** Whether Pantry generates and attaches SHA-256 checksums (default `true` whenever files are attached). */
  checksums?: boolean
  /** Pantry changelog mode (default `'auto'`). */
  changelog?: 'auto' | 'none'
  /** Pantry changelog attachment mode (default `'section'`). */
  attachChangelog?: 'section' | 'full' | 'none'
  /** Optional prerequisite job ids for the publish job. */
  needs?: string[]
}

/**
 * Render a clean, pinned Pantry GitHub Release workflow YAML matching the
 * Harness gold-standard release layout.
 */
export function renderPantryReleaseWorkflow(options: PantryReleaseWorkflowOptions = {}): string {
  const name = options.name?.trim() || 'Release'
  const tagPattern = options.tagPattern?.trim() || 'v*'
  const pantryVersion = options.pantryVersion?.trim() || PANTRY_RELEASE_ACTION_VERSION
  const pantryActionRef = options.pantryActionRef?.trim() || PANTRY_RELEASE_ACTION_REF
  const buildJobs = options.buildJobs ?? []
  const hasFiles = buildJobs.length > 0 || (options.releaseFiles !== undefined && options.releaseFiles !== 'none')
  const releaseFiles = options.releaseFiles ?? (buildJobs.length > 0 ? 'release/*' : 'none')
  const checksums = options.checksums ?? hasFiles
  const changelog = options.changelog ?? 'auto'
  const attachChangelog = options.attachChangelog ?? 'section'

  const jobs: Record<string, unknown> = {}

  for (const job of buildJobs) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(job.id))
      throw new Error(`Invalid release build job id: ${JSON.stringify(job.id)}`)

    const artifactName = job.artifactName ?? `release-${job.id}`
    jobs[job.id] = {
      name: job.name,
      'runs-on': job.runsOn,
      'timeout-minutes': job.timeoutMinutes ?? 30,
      steps: [
        { name: 'Checkout Code', uses: 'actions/checkout@v7' },
        {
          name: 'Setup Pantry',
          uses: pantryActionRef,
          with: {
            version: pantryVersion,
            install: 'false',
          },
        },
        { name: 'Install Dependencies', run: 'bun install --frozen-lockfile' },
        { name: `Build ${job.name}`, run: job.buildCommand },
        {
          name: 'Upload Release Artifacts',
          uses: 'actions/upload-artifact@v7',
          with: {
            name: artifactName,
            path: job.artifactPaths.join('\n'),
            'if-no-files-found': 'error',
            'retention-days': 7,
          },
        },
      ],
    }
  }

  const publishNeeds = [...new Set([...(options.needs ?? []), ...buildJobs.map(job => job.id)])]
  const publishSteps: Array<Record<string, unknown>> = [
    {
      name: 'Checkout Code',
      uses: 'actions/checkout@v7',
      with: { 'fetch-depth': 0 },
    },
    ...buildJobs.map(job => ({
      name: `Download ${job.name} Artifacts`,
      uses: 'actions/download-artifact@v8',
      with: {
        name: job.artifactName ?? `release-${job.id}`,
        path: 'release',
      },
    })),
    {
      name: 'Publish GitHub Release with Pantry',
      uses: pantryActionRef,
      with: {
        version: pantryVersion,
        install: 'false',
        release: 'true',
        'release-tag': '${{ github.ref_name }}',
        'release-files': releaseFiles,
        'release-checksums': checksums ? 'true' : 'false',
        'release-changelog': changelog,
        ...(attachChangelog !== 'none' ? { 'release-attach-changelog': attachChangelog } : {}),
        'release-token': '${{ secrets.GITHUB_TOKEN }}',
      },
    },
  ]

  jobs.publish = {
    name: 'GitHub release',
    ...(publishNeeds.length ? { needs: publishNeeds } : {}),
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': 15,
    permissions: { contents: 'write' },
    steps: publishSteps,
  }

  const doc = {
    name,
    on: {
      push: { tags: [tagPattern] },
      workflow_dispatch: {},
    },
    permissions: { contents: 'read' },
    concurrency: {
      group: 'release-${{ github.ref_name }}',
      'cancel-in-progress': false,
    },
    jobs,
  }

  return `${Bun.YAML.stringify(doc, null, 2)}`
}

export interface ChangelogCommitEntry {
  sha: string
  subject: string
}

export interface FormatChangelogSectionOptions {
  tag: string
  previousTag?: string
  repository?: string
  date?: string
  commits: readonly ChangelogCommitEntry[]
}

const SECTION_ORDER: ReadonlyArray<{ types: readonly string[], heading: string }> = [
  { types: ['feat'], heading: 'Features' },
  { types: ['fix'], heading: 'Bug Fixes' },
  { types: ['perf'], heading: 'Performance' },
  { types: ['refactor'], heading: 'Refactors' },
  { types: ['docs'], heading: 'Documentation' },
  { types: ['build', 'ci', 'chore', 'test', 'style'], heading: 'Maintenance' },
]

/**
 * Format a standalone release changelog section aligned with Pantry's
 * `release-changelog: auto` / `release-attach-changelog: section` output.
 */
export function formatPantryChangelogSection(options: FormatChangelogSectionOptions): string {
  const repoUrl = options.repository
    ? (options.repository.startsWith('http') ? options.repository.replace(/\/+$/, '') : `https://github.com/${options.repository.replace(/^\/+|\/+$/g, '')}`)
    : undefined
  const heading = options.date ? `## ${options.tag} (${options.date})` : `## ${options.tag}`
  const grouped = new Map<string, string[]>()

  for (const commit of options.commits) {
    const subject = commit.subject.trim()
    if (!subject || /^chore(?:\(release\))?:\s*release\b/i.test(subject)) continue

    const match = subject.match(/^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i)
    const type = match?.[1]?.toLowerCase() ?? 'chore'
    const scope = match?.[2]?.trim()
    const breaking = match?.[3] === '!'
    const summary = (match?.[4] ?? subject).trim()
    const shortSha = commit.sha.slice(0, 7)
    const shaRef = repoUrl ? `([${shortSha}](${repoUrl}/commit/${commit.sha}))` : `(${shortSha})`
    const prefix = scope ? `**${scope}**: ` : ''
    const breakingTag = breaking ? 'BREAKING: ' : ''
    const line = `- ${breakingTag}${prefix}${summary} ${shaRef}`

    const bucket = SECTION_ORDER.find(entry => entry.types.includes(type))?.heading ?? 'Other Changes'
    const list = grouped.get(bucket) ?? []
    list.push(line)
    grouped.set(bucket, list)
  }

  const parts: string[] = [heading]
  if (repoUrl && options.previousTag)
    parts.push(`[Compare changes](${repoUrl}/compare/${options.previousTag}...${options.tag})`)

  const orderedHeadings = [...SECTION_ORDER.map(s => s.heading), 'Other Changes']
  let anyItems = false

  for (const title of orderedHeadings) {
    const lines = grouped.get(title)
    if (!lines?.length) continue

    anyItems = true
    parts.push(`### ${title}\n\n${lines.join('\n')}`)
  }

  if (!anyItems)
    parts.push(options.previousTag ? `No user-facing changes since ${options.previousTag}.` : 'Initial release.')

  return `${parts.join('\n\n')}\n`
}
