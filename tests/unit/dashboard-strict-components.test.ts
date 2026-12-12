import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const components = join(import.meta.dir, '../../storage/framework/defaults/resources/components/Dashboard')

test('dashboard social sign-in reads the handoff fragment through the reactive route', () => {
  const login = readFileSync(join(components, 'Auth/LoginDashboard.stx'), 'utf8')
  expect(login).toContain('route.hash')
  expect(login).not.toContain('window.location')
})

test('dashboard components avoid raw timers under strict STX', () => {
  const offenders = []
  for (const file of new Bun.Glob('**/*.stx').scanSync(components)) {
    const source = readFileSync(join(components, file), 'utf8')
    if (/\b(?:set|clear)(?:Timeout|Interval)\s*\(/.test(source))
      offenders.push(file)
  }
  expect(offenders.sort()).toEqual([])
})
