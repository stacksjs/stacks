import { describe, expect, test } from 'bun:test'
import { scanWorkflow } from '@stacksjs/security/scan'
import {
  formatPantryChangelogSection,
  inferPantryRegistryDomain,
  PANTRY_RELEASE_ACTION_REF,
  PANTRY_RELEASE_ACTION_SHA,
  PANTRY_RELEASE_ACTION_VERSION,
  renderPantryReleaseWorkflow,
} from '../src/pantry-release-workflow'

interface WorkflowStep {
  id?: string
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
}

interface WorkflowJob {
  name?: string
  needs?: string[]
  permissions?: Record<string, string>
  steps?: WorkflowStep[]
}

describe('renderPantryReleaseWorkflow', () => {
  test('renders a clean Pantry GitHub Release workflow with automatic changelog section and pinned v0.11.240 SHA', () => {
    expect(PANTRY_RELEASE_ACTION_VERSION).toBe('0.11.240')
    expect(PANTRY_RELEASE_ACTION_SHA).toBe('e9b3c9baf80a75c2650f0bb5dbf509158d874811')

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
    expect(releaseStep?.with?.['release-pantry']).toBeUndefined()
  })

  test('wires macOS, Windows (.exe), and Linux binary build jobs into Pantry Marketplace publishing, checksums, and release attachment', () => {
    const yaml = renderPantryReleaseWorkflow({
      appUrl: 'https://www.querybird.org/',
      releaseNotes: 'QueryBird desktop release for macOS and Windows.',
      buildJobs: [
        {
          id: 'macos',
          name: 'Mac installer',
          runsOn: 'macos-15',
          appleSigning: 'auto',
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

    const macSetup = parsed.jobs.macos?.steps?.find(step => step.uses === PANTRY_RELEASE_ACTION_REF)
    expect(macSetup?.id).toBe('signing')
    expect(macSetup?.with?.['apple-signing']).toBe('auto')
    expect(macSetup?.env).toEqual({
      APPLE_APPLICATION_CERTIFICATE: '${{ secrets.APPLE_APPLICATION_CERTIFICATE }}',
      APPLE_CERTIFICATE_PASSWORD: '${{ secrets.APPLE_CERTIFICATE_PASSWORD }}',
    })

    const downloads = parsed.jobs.publish?.steps?.filter(step => step.uses?.startsWith('actions/download-artifact@')) ?? []
    expect(downloads.map(step => step.with?.name)).toEqual(['release-macos', 'release-windows'])

    const releaseStep = parsed.jobs.publish?.steps?.find(step => step.uses === PANTRY_RELEASE_ACTION_REF)
    expect(releaseStep?.with).toMatchObject({
      version: '0.11.240',
      token: '${{ secrets.PANTRY_TOKEN }}',
      release: 'true',
      'release-files': 'release/*',
      'release-checksums': 'true',
      'release-changelog': 'auto',
      'release-attach-changelog': 'section',
      'release-pantry': 'true',
      'release-pantry-domain': 'querybird.org',
      'release-notes': 'QueryBird desktop release for macOS and Windows.',
      'release-source-revision': '${{ github.sha }}',
    })
  })

  test('supports opting out of Pantry Marketplace publishing and infers Pantry registry domains safely', () => {
    expect(inferPantryRegistryDomain('https://www.bughq.org/dashboard')).toBe('bughq.org')
    expect(inferPantryRegistryDomain('querybird.org')).toBe('querybird.org')
    expect(inferPantryRegistryDomain('http://bughq.localhost:3000')).toBeUndefined()
    expect(inferPantryRegistryDomain('https://127.0.0.1:8080')).toBeUndefined()
    expect(inferPantryRegistryDomain('')).toBeUndefined()

    const optedOut = renderPantryReleaseWorkflow({
      releaseFiles: 'dist/*.tar.gz',
      publishToPantry: false,
    })
    expect(scanWorkflow('.github/workflows/release.yml', optedOut)).toEqual([])
    const parsedOut = Bun.YAML.parse(optedOut) as { jobs: Record<string, WorkflowJob> }
    const outStep = parsedOut.jobs.publish?.steps?.find(step => step.uses === PANTRY_RELEASE_ACTION_REF)
    expect(outStep?.with?.['release-pantry']).toBeUndefined()
    expect(outStep?.with?.token).toBeUndefined()

    // Explicit Pantry Marketplace publishing without domain leaves release-pantry-domain unset (defaults to github.com/{owner}/{repo}).
    const defaultDomain = renderPantryReleaseWorkflow({
      releaseFiles: 'release/*',
      pantryPlatform: ['darwin-arm64', 'linux-x64', 'win32-x64'],
    })
    expect(scanWorkflow('.github/workflows/release.yml', defaultDomain)).toEqual([])
    const parsedDefault = Bun.YAML.parse(defaultDomain) as { jobs: Record<string, WorkflowJob> }
    const defaultStep = parsedDefault.jobs.publish?.steps?.find(step => step.uses === PANTRY_RELEASE_ACTION_REF)
    expect(defaultStep?.with?.['release-pantry']).toBe('true')
    expect(defaultStep?.with?.['release-pantry-domain']).toBeUndefined()
    expect(defaultStep?.with?.['release-pantry-platform']).toBe('darwin-arm64, linux-x64, win32-x64')

    expect(() => renderPantryReleaseWorkflow({
      releaseFiles: 'release/*',
      pantryTokenSecret: 'bad-secret-name',
    })).toThrow('Invalid Pantry token secret name')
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
