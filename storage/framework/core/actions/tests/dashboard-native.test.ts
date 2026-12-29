import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'
import { dashboardCraftCommand, dashboardWindowTitle, resolveDashboardCraftExecutable } from '../src/dev/dashboard-native'
import { dashboardExitReason } from '../src/dev/dashboard-supervisor'

describe('dashboard native Craft resolution', () => {
  it('skips resolution only through the explicit headless flag', () => {
    let called = false
    const result = resolveDashboardCraftExecutable(() => {
      called = true
      return 'craft'
    }, { disabled: true })

    expect(result).toBeUndefined()
    expect(called).toBe(false)
  })

  it('passes an explicit development binary through the Craft resolver', () => {
    let received: string | undefined
    const result = resolveDashboardCraftExecutable((explicit) => {
      received = explicit
      return explicit || 'craft'
    }, { explicit: '/tmp/craft-native' })

    expect(received).toBe('/tmp/craft-native')
    expect(result).toBe('/tmp/craft-native')
  })

  it('resolves pantry Craft through PATH', () => {
    const result = resolveDashboardCraftExecutable(() => 'craft', {
      findOnPath: () => '/pantry/bin/craft',
    })
    expect(result).toBe('/pantry/bin/craft')
  })

  it('returns undefined when pantry Craft is not installed', () => {
    const result = resolveDashboardCraftExecutable(() => 'craft', {
      findOnPath: () => null,
    })
    expect(result).toBeUndefined()
  })

  it('does not hide invalid explicit binary errors', () => {
    expect(() => resolveDashboardCraftExecutable(() => {
      throw new Error('CRAFT_BIN does not exist')
    }, { explicit: '/missing/craft' })).toThrow('CRAFT_BIN does not exist')
  })

  it('launches the dashboard with the website data store used by its Settings window', () => {
    const url = 'http://127.0.0.1:3002'
    const command = dashboardCraftCommand({ binary: '/pantry/bin/craft', url })
    expect(command.slice(0, 3)).toEqual(['/pantry/bin/craft', '--url', url])
    expect(command).toContain('--persistent-storage')
    expect(command).toContain('--titlebar-hidden')
    const titleIdx = command.indexOf('--title')
    expect(titleIdx).toBeGreaterThan(-1)
    expect(command[titleIdx + 1]).toBe('Stacks Admin Panel')
  })

  it('says when the panel was stopped from outside rather than failing', () => {
    expect(dashboardExitReason(137)).toContain('stopped by the system')
    expect(dashboardExitReason(1)).toBe('code 1')
  })

  it('names the window after the app\'s own brand, as its pages are', () => {
    expect(dashboardWindowTitle({ brand: { name: 'Acme Law' } }, 'acme')).toBe('Acme Law')
    expect(dashboardWindowTitle({ brand: { logo: '/logo.svg' } }, 'Acme')).toBe('Acme')
  })

  it('keeps the framework\'s name on the window of an app without a brand', () => {
    expect(dashboardWindowTitle({}, 'Acme')).toBe('Acme - Stacks Admin Panel')
    expect(dashboardWindowTitle({ brand: {} }, '')).toBe('Stacks Admin Panel')
    expect(dashboardWindowTitle(undefined, 'Stacks')).toBe('Stacks Admin Panel')
  })

  it('uses a project-specific window title when provided', () => {
    const command = dashboardCraftCommand({
      binary: '/pantry/bin/craft',
      url: 'http://127.0.0.1:3002',
      title: 'MyShop — Stacks Admin Panel',
    })
    const titleIdx = command.indexOf('--title')
    expect(titleIdx).toBeGreaterThan(-1)
    expect(command[titleIdx + 1]).toBe('MyShop — Stacks Admin Panel')
  })

  it('passes Craft tray and dock visibility flags for each desktopPresence mode', () => {
    const base = { binary: '/pantry/bin/craft', url: 'http://127.0.0.1:3002' }

    const dockOnly = dashboardCraftCommand({ ...base, presence: 'dock' })
    expect(dockOnly).not.toContain('--system-tray')
    expect(dockOnly).not.toContain('--hide-dock-icon')

    const menuBarOnly = dashboardCraftCommand({ ...base, presence: 'menubar' })
    expect(menuBarOnly).toContain('--system-tray')
    expect(menuBarOnly).toContain('--hide-dock-icon')

    const both = dashboardCraftCommand({ ...base, presence: 'both' })
    expect(both).toContain('--system-tray')
    expect(both).not.toContain('--hide-dock-icon')
  })

  it.skipIf(process.platform === 'win32')('launches Craft with the saved local viewer’s icon and resets to the project icon', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stacks-dashboard-launch-icon-'))
    try {
      const result = await runIsolated(join(import.meta.dir, 'fixtures/dashboard-launch-icon.ts'), {
        env: { APP_ENV: 'test', APP_URL: 'http://localhost:3002', STACKS_NO_NATIVE: '0', XDG_CONFIG_HOME: directory },
        envFile: false,
        preload: [],
      })
      assertIsolatedOk(result, 'dashboard launcher icon OK')
    }
    finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('keeps the dashboard launcher on the canonical Craft contract', async () => {
    const [source, supervisor] = await Promise.all([
      Bun.file(new URL('../src/dev/dashboard-native.ts', import.meta.url)).text(),
      Bun.file(new URL('../src/dev/dashboard-supervisor.ts', import.meta.url)).text(),
    ])

    expect(source).toContain("import('craft-native')")
    expect(source).toContain('CRAFT_SDK_SRC')
    expect(source).toContain('STACKS_NO_NATIVE')
    expect(supervisor).toContain('openDashboardNativeWindow(localUrl, verbose, shutdown.signal)')
    expect(source).not.toContain('/Code/Tools/craft')
    expect(source).not.toContain('/Documents/Projects/craft')
    expect(source).not.toContain('non-existent CRAFT_BIN')
  })
})
