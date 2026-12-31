import { describe, expect, test } from 'bun:test'
import { scanWorkflow } from '@stacksjs/security/scan'
import {
  formatPantryChangelogSection,
  PANTRY_RELEASE_ACTION_REF,
  PANTRY_RELEASE_ACTION_VERSION,
  renderPantryReleaseWorkflow,
} from '../src/pantry-release-workflow'

interface WorkflowStep {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
}

interface WorkflowJob {
  name?: string
  needs?: string[]
  permissions?: Record<string, string>
  steps?: WorkflowStep[]
}

describe('renderPantryReleaseWorkflow', () => {
  test('renders a clean Pantry GitHub Release workflow with automatic changelog section and pinned SHA', () => {
    const yaml = renderPantryReleaseWorkflow()
    expect(scanWorkflow('.github/workflows/release.yml', yaml)).toEqual([])

    const parsed = Bun.YAML.parse(yaml) as { permissions: Record<string, string>, jobs: Record<string, WorkflowJob> }
    expect(parsed.permissions).toEqual({ contents: 'read' })
    expect(parsed.jobs.publish?.permissions).toEqual({ contents: 'write' })

    const releaseStep = parsed.jobs.publish?.steps?.find(step => step.uses === PANTRY_RELEASE_ACTION_REF)
    expect(releaseStep?.with).toMatchObject({
      version: PANTRY_RELEASE_ACTION_VERSION,
      install: 'false',
      release: 'true',
      'release-tag': '${{ github.ref_name }}',
      'release-files': 'none',
      'release-checksums': 'false',
      'release-changelog': 'auto',
      'release-attach-changelog': 'section',
      'release-token': '${{ secrets.GITHUB_TOKEN }}',
    })
  })

  test('wires macOS, Windows (.exe), and Linux binary build jobs into Pantry checksums and release attachment', () => {
    const yaml = renderPantryReleaseWorkflow({
      buildJobs: [
        {
          id: 'macos',
          name: 'Mac installer',
          runsOn: 'macos-15',
          buildCommand: 'bun buddy build:desktop --package',
          artifactPaths: ['storage/framework/desktop-dmg/*.dmg', 'storage/framework/desktop-dmg/update.json'],
        },
        {
          id: 'windows',
          name: 'Windows installer',
          runsOn: 'windows-latest',
          buildCommand: 'bun buddy build:desktop --target win32-x64 --package',
          artifactPaths: ['storage/framework/desktop/webview/win32-x64/*.exe'],
        },
      ],
    })
    expect(scanWorkflow('.github/workflows/release.yml', yaml)).toEqual([])

    const parsed = Bun.YAML.parse(yaml) as { jobs: Record<string, WorkflowJob> }
    expect(parsed.jobs.publish?.needs).toEqual(['macos', 'windows'])

    const downloads = parsed.jobs.publish?.steps?.filter(step => step.uses?.startsWith('actions/download-artifact@')) ?? []
    expect(downloads.map(step => step.with?.name)).toEqual(['release-macos', 'release-windows'])

    const releaseStep = parsed.jobs.publish?.steps?.find(step => step.uses === PANTRY_RELEASE_ACTION_REF)
    expect(releaseStep?.with).toMatchObject({
      release: 'true',
      'release-files': 'release/*',
      'release-checksums': 'true',
      'release-changelog': 'auto',
      'release-attach-changelog': 'section',
    })
  })
})

describe('formatPantryChangelogSection', () => {
  test('groups conventional commits into release sections, links commits, skips release commits, and avoids em-dashes', () => {
    const section = formatPantryChangelogSection({
      tag: 'v1.2.0',
      previousTag: 'v1.1.0',
      repository: 'stacksjs/example',
      date: '2026-12-31',
      commits: [
        { sha: 'abcdef1234567890', subject: 'feat(desktop): infer app icon and bundle id defaults' },
        { sha: '1234567890abcdef', subject: 'fix(mobile): default remoteSiteSelection to iOS 17' },
        { sha: '9999999999aaaaaa', subject: 'perf(router): cache compiled route matchers' },
        { sha: '8888888888bbbbbb', subject: 'chore: release v1.2.0' },
      ],
    })

    expect(section).toContain('## v1.2.0 (2026-12-31)')
    expect(section).toContain('[Compare changes](https://github.com/stacksjs/example/compare/v1.1.0...v1.2.0)')
    expect(section).toContain('### Features')
    expect(section).toContain('- **desktop**: infer app icon and bundle id defaults ([abcdef1](https://github.com/stacksjs/example/commit/abcdef1234567890))')
    expect(section).toContain('### Bug Fixes')
    expect(section).toContain('### Performance')
    expect(section).not.toContain('release v1.2.0')
    expect(section).not.toContain('\u2014')
  })
})
