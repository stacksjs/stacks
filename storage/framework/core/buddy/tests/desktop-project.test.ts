import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { Action } from '@stacksjs/enums'
import { configuredDesktopAction } from '../src/commands/build'
import {
  DESKTOP_ROOT_ENV,
  planInvocation,
  resolveDesktopCommandRoot,
  resolveDesktopConfigTarget,
  resolveDesktopProjectDir,
} from '../src/launcher'
import { getCommandNames } from '../src/lazy-commands'

const builtInCommands = new Set(getCommandNames())

let sandbox: string
let previousHome: string | undefined

function makeProjectWithSample(): { repo: string, sample: string, ownCli: string } {
  const repo = join(sandbox, 'mapshq')
  const sample = join(repo, 'examples/native/address-form')
  mkdirSync(join(repo, 'config'), { recursive: true })
  mkdirSync(join(repo, 'node_modules/@stacksjs/buddy/dist'), { recursive: true })
  mkdirSync(join(sample, 'config'), { recursive: true })
  mkdirSync(join(sample, 'resources/native'), { recursive: true })

  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'mapshq', version: '0.1.0' }))
  writeFileSync(join(repo, 'config/app.ts'), 'export default {}')
  writeFileSync(join(repo, 'config/desktop.ts'), `export default {
  webview: { appName: 'MapsHQ Studio', appId: 'com.mapshq.studio', agent: {} },
  macos: { appName: 'MapsHQ Studio', bundleId: 'com.mapshq.studio', url: 'https://mapshq.localhost', nativeScreens: ['Studio'] },
}\n`)
  writeFileSync(join(repo, 'node_modules/@stacksjs/buddy/dist/cli.js'), '')
  writeFileSync(join(repo, 'buddy'), '#!/bin/sh\n')
  chmodSync(join(repo, 'buddy'), 0o755)

  writeFileSync(join(sample, 'config/desktop.ts'), `export default {
  macos: {
    appName: 'MapsHQ Address Form Sample',
    bundleId: 'com.mapshq.sample.address-form',
    url: 'https://mapshq.localhost',
    nativeScreens: ['AddressForm'],
  },
}\n`)
  writeFileSync(join(sample, 'resources/native/AddressForm.stx'), '<div><h1>Address Form</h1></div>\n')

  const realRepo = realpathSync(repo)
  return {
    repo: realRepo,
    sample: realpathSync(sample),
    ownCli: join(realRepo, 'node_modules/@stacksjs/buddy/dist/cli.js'),
  }
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'stacks-desktop-project-')))
  previousHome = process.env.STACKS_HOME
  process.env.STACKS_HOME = join(sandbox, '.stacks')
})

afterEach(() => {
  if (previousHome === undefined)
    delete process.env.STACKS_HOME
  else
    process.env.STACKS_HOME = previousHome
  rmSync(sandbox, { recursive: true, force: true })
})

describe('standalone desktop config directory targeting (stacksjs/stacks#3714)', () => {
  it('targets a sample config directory with dev:desktop --native --project <dir>', () => {
    const { repo, sample, ownCli } = makeProjectWithSample()

    expect(resolveDesktopProjectDir('examples/native/address-form', repo)).toBe(sample)
    expect(resolveDesktopProjectDir(repo, repo)).toBeNull()

    const invocation = planInvocation({
      args: ['dev:desktop', '--native', '--project', 'examples/native/address-form'],
      cwd: repo,
      main: ownCli,
      execArgv: [],
      builtInCommands,
    })

    expect(invocation).toEqual({
      kind: 'run',
      root: repo,
      args: ['dev:desktop', '--native'],
      desktopRoot: sample,
    })
  })

  it('targets a sample config directory with build:desktop --project and dev desktop --project', () => {
    const { repo, sample, ownCli } = makeProjectWithSample()

    expect(planInvocation({
      args: ['build:desktop', '--project', 'examples/native/address-form'],
      cwd: repo,
      main: ownCli,
      execArgv: [],
      builtInCommands,
    })).toEqual({
      kind: 'run',
      root: repo,
      args: ['build:desktop'],
      desktopRoot: sample,
    })

    expect(planInvocation({
      args: ['dev', 'desktop', '--native', '--project=examples/native/address-form'],
      cwd: repo,
      main: ownCli,
      execArgv: [],
      builtInCommands,
    })).toEqual({
      kind: 'run',
      root: repo,
      args: ['dev', 'desktop', '--native'],
      desktopRoot: sample,
    })
  })

  it('hands off to the enclosing repo buddy with desktopRoot when invoked from outside or inside the sample', () => {
    const { repo, sample, ownCli } = makeProjectWithSample()

    expect(planInvocation({
      args: ['dev:desktop', '--native', '--project', sample],
      cwd: sandbox,
      main: '/opt/global/buddy/dist/cli.js',
      execArgv: [],
      builtInCommands,
    })).toEqual({
      kind: 'handoff',
      root: repo,
      command: [join(repo, 'buddy'), 'dev:desktop', '--native'],
      desktopRoot: sample,
    })

    // Running inside the sample directory itself also preserves the sample's config/desktop.ts.
    expect(planInvocation({
      args: ['dev:desktop', '--native'],
      cwd: sample,
      main: ownCli,
      execArgv: [],
      builtInCommands,
    })).toEqual({
      kind: 'handoff',
      root: repo,
      command: [process.execPath, ownCli, 'dev:desktop', '--native'],
      desktopRoot: sample,
    })
  })

  it('supports --config <dir|config/desktop.ts> and --root <dir> including from subdirectories, and rejects missing configs', () => {
    const { repo, sample, ownCli } = makeProjectWithSample()

    expect(resolveDesktopConfigTarget(sample, repo)).toEqual({ root: sample })
    expect(resolveDesktopConfigTarget(join(sample, 'config/desktop.ts'), repo)).toEqual({ root: sample })
    expect(resolveDesktopConfigTarget(join(repo, 'examples/native/missing'), repo)).toMatchObject({ error: expect.stringContaining('does not exist') })
    expect(resolveDesktopConfigTarget(join(repo, 'examples'), repo)).toMatchObject({ error: expect.stringContaining('has no config/desktop.ts') })

    for (const flag of ['--root', '--config']) {
      const plan = planInvocation({
        args: ['build', 'desktop', flag, 'address-form'],
        cwd: join(repo, 'examples/native'),
        main: ownCli,
        execArgv: [],
        builtInCommands,
      })
      expect(plan).toEqual({
        kind: 'handoff',
        root: repo,
        command: [process.execPath, ownCli, 'build', 'desktop'],
        desktopRoot: sample,
      })
      if (plan.kind === 'handoff')
        expect(resolveDesktopCommandRoot(undefined, repo, { [DESKTOP_ROOT_ENV]: plan.desktopRoot })).toEqual({ root: sample, explicit: true })
    }

    // Relative --config from a subdirectory resolves against the caller's cwd before handing off to repo root.
    expect(planInvocation({
      args: ['dev:desktop', '--native', '--config', 'address-form/config/desktop.ts'],
      cwd: join(repo, 'examples/native'),
      main: ownCli,
      execArgv: [],
      builtInCommands,
    })).toEqual({
      kind: 'handoff',
      root: repo,
      command: [process.execPath, ownCli, 'dev:desktop', '--native'],
      desktopRoot: sample,
    })

    expect(planInvocation({
      args: ['build:desktop', '--root', 'examples/native/missing'],
      cwd: repo,
      main: ownCli,
      execArgv: [],
      builtInCommands,
    })).toMatchObject({
      kind: 'refuse',
      message: expect.stringContaining('does not exist'),
    })
  })

  it('supports a standalone desktop sample directory located outside any Stacks project', () => {
    const { repo, ownCli } = makeProjectWithSample()
    const external = join(sandbox, 'standalone-sample')
    mkdirSync(join(external, 'config'), { recursive: true })
    writeFileSync(join(external, 'config/desktop.ts'), 'export default { macos: { appName: "External", bundleId: "com.example.ext", standalone: true, nativeScreens: ["Main"] } }\n')
    const realExternal = realpathSync(external)

    expect(planInvocation({
      args: ['dev:desktop', '--native', '--project', realExternal],
      cwd: repo,
      main: ownCli,
      execArgv: [],
      builtInCommands,
    })).toEqual({
      kind: 'run',
      root: repo,
      args: ['dev:desktop', '--native'],
      desktopRoot: realExternal,
    })
  })

  it('clears desktopRoot when --project explicitly targets a full Stacks project and leaves non-desktop commands unchanged', () => {
    const { repo, sample, ownCli } = makeProjectWithSample()

    expect(planInvocation({
      args: ['dev:desktop', '--native', '--project', repo],
      cwd: sample,
      main: ownCli,
      execArgv: [],
      builtInCommands,
    })).toEqual({
      kind: 'handoff',
      root: repo,
      command: [process.execPath, ownCli, 'dev:desktop', '--native'],
      clearDesktopRoot: true,
    })

    expect(planInvocation({
      args: ['migrate', '--project', 'examples/native/address-form'],
      cwd: repo,
      main: ownCli,
      execArgv: [],
      builtInCommands,
    })).toEqual({
      kind: 'run',
      root: repo,
      args: ['migrate'],
    })
  })

  it('selects BuildDesktopMacos for a macOS-only sample even when the enclosing repo defaults to webview', async () => {
    const { repo, sample } = makeProjectWithSample()

    expect(await configuredDesktopAction(false, repo)).toEqual({ action: Action.BuildDesktopWebview })
    expect(await configuredDesktopAction(false, sample)).toEqual({ action: Action.BuildDesktopMacos })
    expect(resolveDesktopCommandRoot({}, repo, { [DESKTOP_ROOT_ENV]: sample })).toEqual({ root: sample, explicit: true })
    expect(resolveDesktopCommandRoot({ config: join(sample, 'config/desktop.ts') }, repo, {})).toEqual({ root: sample, explicit: true })
    expect(resolveDesktopCommandRoot({}, repo, {})).toEqual({ root: repo, explicit: false })
  })
})
