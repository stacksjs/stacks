import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

/**
 * A vendored app lints the framework templates it carries, with the scaffold's
 * severities. A rule Stacks only warns about for itself must not be an error
 * there: the app would fail lint, and its deploy, on files it does not own.
 */
const ROOT = resolve(import.meta.dir, '../../../../..')

function severity(rule: unknown): unknown {
  return Array.isArray(rule) ? rule[0] : rule
}

test('the scaffold is no stricter about templates than Stacks is about its own', async () => {
  const { default: own } = await import(resolve(ROOT, 'config/code-style.ts'))
  const { default: scaffold } = await import(resolve(ROOT, 'storage/framework/defaults/scaffold/config/code-style.ts'))

  const scaffolded = Object.entries(scaffold.pluginRules as Record<string, unknown>)
    .filter(([name, rule]) => name.startsWith('stx/') && severity(rule) === 'error')
    .map(([name]) => name)

  expect(scaffolded.length).toBeGreaterThan(0)
  expect(scaffolded.filter(name => severity(own.pluginRules[name]) !== 'error')).toEqual([])
})
