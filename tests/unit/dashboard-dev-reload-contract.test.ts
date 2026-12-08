import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  dashboardBackendWatchRoots,
  isDashboardBackendSource,
  isDashboardCoreSource,
} from '../../storage/framework/core/actions/src/dev/dashboard-supervisor'

describe('dashboard backend reload contract', () => {
  test('watches application, framework action, and core source roots', () => {
    const roots = dashboardBackendWatchRoots().map(root => resolve(root))

    expect(roots).toContain(resolve('app'))
    expect(roots).toContain(resolve('routes'))
    expect(roots).toContain(resolve('config'))
    expect(roots).toContain(resolve('storage/framework/defaults/app'))
    // Core is one root rather than a recursive watcher for each of its
    // ninety-odd packages' `src`. What it reports is narrowed below.
    expect(roots).toContain(resolve('storage/framework/core'))
    expect(roots.some(root => root.includes('/dist'))).toBeFalse()
  })

  test('of what the core root reports, only a package\'s own source restarts the backend', () => {
    // The supervisor's watcher is handed paths relative to the core root.
    expect(isDashboardCoreSource('auth/src/index.ts')).toBeTrue()
    expect(isDashboardCoreSource('auth/src/drivers/session.ts')).toBeTrue()
    expect(isDashboardCoreSource('auth\\src\\index.ts')).toBeTrue()
    expect(isDashboardCoreSource('auth/dist/index.js')).toBeFalse()
    expect(isDashboardCoreSource('auth/dist/src/index.js')).toBeFalse()
    expect(isDashboardCoreSource('auth/tests/login.test.ts')).toBeFalse()
    expect(isDashboardCoreSource('auth/package.json')).toBeFalse()
    expect(isDashboardCoreSource('auth/node_modules/ts-auth/src/index.ts')).toBeFalse()

    const source = readFileSync(resolve('storage/framework/core/actions/src/dev/dashboard-supervisor.ts'), 'utf8')
    expect(source).toContain('if (isCoreRoot && changed && !isDashboardCoreSource(changed))')
  })

  test('restarts for runtime source without taking over STX template HMR', () => {
    expect(isDashboardBackendSource('Actions/Dashboard/IndexAction.ts')).toBeTrue()
    expect(isDashboardBackendSource('config/dashboard.json')).toBeTrue()
    expect(isDashboardBackendSource('components/Dashboard.stx')).toBeFalse()
    expect(isDashboardBackendSource('types/dashboard.d.ts')).toBeFalse()
  })

  test('runs the long-lived STX server only inside the supervised worker', () => {
    const source = readFileSync(
      resolve('storage/framework/core/actions/src/dev/dashboard.ts'),
      'utf8',
    )

    expect(source).toContain("process.env.STACKS_DASHBOARD_WORKER !== '1'")
    expect(source).toContain('runDashboardSupervisor(import.meta.path, process.argv.slice(2))')
  })

  test('pins the STX template root for app and dashboard serving', () => {
    const dashboard = readFileSync(resolve('storage/framework/core/actions/src/dev/dashboard.ts'), 'utf8')
    const uiConfig = readFileSync(resolve('config/ui.ts'), 'utf8')

    expect(dashboard).toContain("root: projectPath('resources')")
    expect(uiConfig).toContain("root: 'resources'")
  })
})
