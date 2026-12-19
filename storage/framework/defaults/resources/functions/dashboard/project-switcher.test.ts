import { describe, expect, it } from 'bun:test'
import { dashboardProjectIdentity, parseEnvAppName } from './project-switcher'

describe('the project a dashboard names in its sidebar', () => {
  it('is the directory it serves, with a switcher on the developer\'s machine', () => {
    expect(dashboardProjectIdentity('/Users/dev/Code/shop', { STACKS_DASHBOARD_PROJECTS: '1' })).toEqual({ enabled: true, name: 'shop' })
  })

  it('has no switcher where the dev dashboard server did not ask for one', () => {
    // A deployed dashboard: one project, and a release directory for a name.
    expect(dashboardProjectIdentity('/var/www/shop/releases/42', {}).enabled).toBe(false)
    expect(dashboardProjectIdentity('/var/www/shop', { STACKS_DASHBOARD_PROJECTS: '0' }).enabled).toBe(false)
  })
})

it('uses the fallback name when the app name contains only a comment', () => {
  expect(parseEnvAppName('APP_NAME=  # choose a name')).toBeNull()
  expect(parseEnvAppName('APP_NAME="#1 Shop"')).toBe('#1 Shop')
})

it('keeps escaped quotes inside a quoted dashboard name', () => {
  expect(parseEnvAppName('APP_NAME="The \\"Best\\" Store" # local')).toBe('The "Best" Store')
})

it('ignores apparent name assignments embedded inside other multiline values', () => {
  expect(parseEnvAppName('NOTES="demo\nAPP_NAME=Example\n"\nAPP_NAME=Shop')).toBe('Shop')
})
