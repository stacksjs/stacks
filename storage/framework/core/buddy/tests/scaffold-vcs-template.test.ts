// What a generated app inherits as its `.github/` (stacksjs/stacks#2239).
//
// `buddy new` scaffolds by downloading this repository, so without an explicit
// step the app inherits the FRAMEWORK's `.github/` — workflows that run
// `./storage/framework/scripts/publish-commit` and measure the export size of
// `./storage/framework/core/*`. A generated app has neither path, and the
// default unvendor deletes `storage/framework` outright, so it never will.
//
// The app-shaped set lives at `defaults/vcs/github`. It was not, however,
// app-shaped: its `release.yml` was a verbatim copy of the framework's own
// release pipeline, which publishes @stacksjs/* to npm, ships the Stacks VS
// Code extension, builds the buddy binaries and pushes to stacksjs/homebrew-tap.
// Shipping THAT to an app is not an improvement over shipping the other one.
//
// So the directory being copied is only half the fix; the other half is that
// nothing in it may reference the framework's own layout. That is a property,
// not a list, which is why it is asserted by walking the tree.

import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** The app-shaped template: what a generated app's `.github/` becomes. */
const APP_VCS = join(import.meta.dir, '../../../defaults/vcs/github')

/** This repository's own `.github/`: what the app used to inherit instead. */
const FRAMEWORK_VCS = join(import.meta.dir, '../../../../../.github')

const CREATE_COMMAND = join(import.meta.dir, '../src/commands/create.ts')

function filesUnder(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory())
      found.push(...filesUnder(full))
    else
      found.push(full)
  }
  return found
}

const appTemplateFiles = existsSync(APP_VCS) ? filesUnder(APP_VCS) : []

/** `create.ts` itself, asserted on as text: the scaffold's ordering is a property of the source. */
const source = readFileSync(CREATE_COMMAND, 'utf8')

describe('the app CI template exists and is measurable (#2239)', () => {
  test('the template directory is present', () => {
    // create.ts degrades to a warning when this is missing, so its absence
    // would not fail a scaffold — it would silently leave the framework's own
    // workflows in the app. This is the check that keeps that from happening.
    expect(existsSync(APP_VCS)).toBeTrue()
  })

  test('it holds the workflows an app needs', () => {
    // Guards against the walk below passing because it found nothing.
    expect(appTemplateFiles.length).toBeGreaterThan(5)
    expect(existsSync(join(APP_VCS, 'workflows/ci.yml'))).toBeTrue()
    expect(existsSync(join(APP_VCS, 'workflows/release.yml'))).toBeTrue()
  })

  // Every workflow that reads a config file has to ship that file, or the app
  // gets a job that fails on its first pull request. labeler.yml shipped
  // without `.github/labeler.yml` for exactly that reason: `HttpError: Not
  // Found`, on every PR, in every generated app.
  test('every workflow config a workflow reads is shipped alongside it', () => {
    const workflows = join(APP_VCS, 'workflows')
    for (const file of readdirSync(workflows)) {
      if (!file.endsWith('.yml'))
        continue

      const source = readFileSync(join(workflows, file), 'utf8')

      // The template directory IS the app's `.github/`, so a configured path
      // resolves inside it once the `.github/` prefix is stripped.
      for (const [, configured] of source.matchAll(/configuration-path:\s*['"]?([^'"\s]+)/g))
        expect(existsSync(join(APP_VCS, configured.replace(/^\.github\//, '')))).toBeTrue()

      // actions/labeler defaults to .github/labeler.yml when no path is given.
      if (/uses:\s*actions\/labeler@/.test(source))
        expect(existsSync(join(APP_VCS, 'labeler.yml'))).toBeTrue()
    }
  })

  test('the labeler config matches the action version that reads it', () => {
    // v5 changed the config format: flat glob lists became structured
    // `changed-files > any-glob-to-any-file` rules. A v6 action pointed at a
    // v4-format file parses to zero rules and labels nothing, silently.
    const workflow = readFileSync(join(APP_VCS, 'workflows/labeler.yml'), 'utf8')
    const config = readFileSync(join(APP_VCS, 'labeler.yml'), 'utf8')

    const version = workflow.match(/actions\/labeler@v(\d+)/)?.[1]
    expect(version).toBeDefined()
    expect(Number(version)).toBeGreaterThanOrEqual(5)
    expect(config).toContain('any-glob-to-any-file')
  })

  test('the labeler config only claims paths an app owns', () => {
    // The framework's own labeler is written around storage/framework/core/**,
    // one label per package. In an app those are node_modules, and the default
    // unvendor deletes the tree outright, so such rules can never match.
    const config = readFileSync(join(APP_VCS, 'labeler.yml'), 'utf8')
    expect(config).not.toContain('storage/framework/core/')
    expect(config).toContain('app/Models/**')
  })
})

describe('the app CI template is app-shaped (#2239)', () => {
  test('no file in it references the framework tree', () => {
    // The property that matters. `storage/framework` is deleted by the default
    // unvendor, so any file mentioning it is broken in every app that does not
    // pass --with-core.
    const offenders = appTemplateFiles
      .filter(file => /storage\/framework\/(?!runtime\/)/.test(readFileSync(file, 'utf8')))
      .map(file => file.slice(APP_VCS.length + 1))

    expect(offenders).toEqual([])
  })

  test('no workflow runs a framework release step', () => {
    // These are the specific jobs that made the old release.yml unusable: they
    // publish the FRAMEWORK, from the app's repository, using the app's secrets.
    const forbidden = ['publish-commit', 'publish-dummy-libs', 'vsce publish', 'homebrew-tap']
    const offenders: string[] = []

    for (const file of appTemplateFiles.filter(f => f.includes('/workflows/'))) {
      const contents = readFileSync(file, 'utf8')
      for (const step of forbidden) {
        if (contents.includes(step))
          offenders.push(`${file.slice(APP_VCS.length + 1)}: ${step}`)
      }
    }

    expect(offenders).toEqual([])
  })

  test('the framework workflows really do differ (the guard is not vacuous)', () => {
    // If the framework's own `.github/` were clean too, both assertions above
    // would pass for a template that simply copied it. This proves the two sets
    // are genuinely different and that the check discriminates.
    const frameworkOffenders = filesUnder(FRAMEWORK_VCS)
      .filter(file => readFileSync(file, 'utf8').includes('storage/framework'))

    expect(frameworkOffenders.length).toBeGreaterThan(0)
  })
})

describe('the app template runs exactly one dependency bot (#2574)', () => {
  const SCAFFOLD_CONFIG = join(import.meta.dir, '../../../defaults/scaffold/config')

  test('buddy-bot is the bot it ships', () => {
    // AGENTS.md states the policy - "buddy-bot handles dependency updates, not
    // renovatebot" - and the template used to contradict it, shipping a
    // `renovate.json` and no buddy-bot workflow at all. An app scaffolded then
    // got the wrong bot, or both, which is what #2574 costs: the same bump
    // arrives twice, two dashboards disagree, and each duplicate burns a full
    // CI matrix.
    expect(existsSync(join(APP_VCS, 'workflows/buddy-bot.yml'))).toBeTrue()
  })

  test('it ships no configuration for any other dependency bot', () => {
    // A property rather than a list of two filenames: whatever the next bot is
    // called, its config landing in this directory is the same regression.
    const offenders = appTemplateFiles
      .map(file => file.slice(APP_VCS.length + 1))
      .filter(name => /^(?:renovate|dependabot|\.renovaterc)/.test(name.split('/').pop() ?? ''))

    expect(offenders).toEqual([])
  })

  test('the workflow ships the config it reads, pointed at the app', () => {
    // The same rule as the labeler above, one directory over: buddy-bot reads
    // `config/buddy-bot.ts`, and `repository.owner` / `repository.name` are not
    // optional to it. The framework's own copy names stacksjs/stacks, so
    // without a scaffold template a generated app inherits a bot aimed at this
    // repository - which it has no token for, so every run fails.
    const template = join(SCAFFOLD_CONFIG, 'buddy-bot.ts')
    expect(existsSync(template)).toBeTrue()

    const contents = readFileSync(template, 'utf8')
    expect(contents).toContain('__APP_SLUG__')
    expect(contents).not.toContain('stacksjs\'')
    expect(contents).toContain('GITHUB_REPOSITORY_OWNER')
  })

  test('a dry run passes --dry-run only to commands that accept it (#3357)', () => {
    // @buddysh/buddy 0.11.18: `update` and `update-check` take --dry-run,
    // `dashboard` rejects it ("Unknown option `--dryRun`"), so a manual run
    // with "Dry run" checked failed at the dashboard step. The dry-run preview
    // for the dashboard is `scan`, which writes nothing.
    const workflow = readFileSync(join(APP_VCS, 'workflows/buddy-bot.yml'), 'utf8')
    const runs = workflow.split('\n').filter(line => line.includes('bunx @buddysh/buddy'))
    expect(runs.length).toBeGreaterThan(0)
    const passing = runs
      .filter(line => line.includes('--dry-run'))
      .map(line => line.match(/bunx @buddysh\/buddy ([a-z-]+)/)?.[1])
    expect(passing.sort()).toEqual(['update', 'update-check'])

    const dashboard = runs.find(line => line.includes("'dashboard'") || line.includes('buddy dashboard'))
    expect(dashboard).toContain("inputs.dry_run && 'scan' || 'dashboard'")
  })

  test('the scaffold renders that template, so the placeholder never ships', () => {
    // applyAppConfigTemplate is what substitutes __APP_SLUG__; it copies every
    // .ts in the directory, so adding the file is enough - this pins that the
    // pass still exists and still runs on the config directory.
    expect(source).toContain('applyAppConfigTemplate')
    expect(source).toContain('defaults/scaffold/config')
    expect(readFileSync(join(import.meta.dir, '../src/scaffold-app.ts'), 'utf8')).toContain('__APP_SLUG__')
  })
})

describe('the scaffold installs it (#2239)', () => {
  test('create.ts applies the template', () => {
    expect(source).toContain('applyAppVcsTemplate')
    expect(source).toContain('defaults/vcs/github')
  })

  test('it is applied before the framework tree is removed', () => {
    // Ordering is load-bearing: unvendorCore deletes storage/framework, which
    // is where the template is read from. Applied after, it would find nothing
    // and warn — leaving the framework's workflows in place, which is the bug.
    const applied = source.indexOf('applyAppVcsTemplate(path)')
    const unvendored = source.indexOf('await unvendorCore(path')

    expect(applied).toBeGreaterThan(-1)
    expect(unvendored).toBeGreaterThan(-1)
    expect(applied).toBeLessThan(unvendored)
  })

  test('the whole directory is replaced, not merged', () => {
    // A merge leaves desktop-app-store.yml, browser-extension-release.yml and
    // buddy-bot.yml behind — framework-only workflows the app cannot run.
    expect(source).toContain('rmSync(destination')
  })
})

describe('the app template speaks for the app, not for Stacks', () => {
  // It shipped the framework's community files: FUNDING.yml put Stacks'
  // sponsor buttons on every app's repository, SECURITY.md and the code of
  // conduct sent an app's vulnerability reports and conduct complaints to
  // chris@stacksjs.com, and the issue templates sent its users to the Stacks
  // Discord. Workflows may use stacksjs actions; nothing else may name Stacks'
  // people or community.
  test('no file outside the workflows names a Stacks contact, sponsor or community', () => {
    const offenders = filesUnder(APP_VCS)
      .filter(file => !file.includes('/workflows/'))
      .filter(file => /chris@stacksjs\.com|chrisbbreuer|stacksjs\.com\/discord|github\.com\/stacksjs\/(?:stacks|contribut|\.github)/.test(readFileSync(file, 'utf8')))
    expect(offenders).toEqual([])
  })

  test('ships no FUNDING.yml', () => {
    expect(existsSync(join(APP_VCS, 'FUNDING.yml'))).toBe(false)
  })
})

// The template replaces `.github/` wholesale, so an app only has issue forms if
// the template ships them. They are copied into every app, so they must not
// point at the framework's own community links or code of conduct.
describe('issue forms ship with the app', () => {
  const forms = join(APP_VCS, 'ISSUE_TEMPLATE')

  test('bug and feature forms are present and labelled', () => {
    const bug = readFileSync(join(forms, 'bug_report.yml'), 'utf8')
    const feature = readFileSync(join(forms, 'feature_request.yml'), 'utf8')
    expect(Bun.YAML.parse(bug)).toMatchObject({ labels: ['pending triage'] })
    expect(Bun.YAML.parse(feature)).toMatchObject({ labels: ['enhancement'] })
  })

  test('they name no framework-owned community links', () => {
    const offenders = filesUnder(forms).filter(file => /stacksjs|discord\.gg/i.test(readFileSync(file, 'utf8')))
    expect(offenders).toEqual([])
  })
})
