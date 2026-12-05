import { describe, expect, test } from 'bun:test'
import { $ } from '../src/index'

describe('@stacksjs/shell deep edge cases', () => {
  test('escapes shell metacharacters safely in interpolated values', async () => {
    const untrusted = `hello; echo INJECTED $(whoami) \`id\` 'quoted' "dbl"`
    const output = await $`printf %s ${untrusted}`.text()
    expect(output).toBe(untrusted)
  })

  test('preserves empty strings and Unicode text through interpolation', async () => {
    const empty = ''
    expect(await $`printf %s ${empty}`.text()).toBe('')

    const unicode = '🚀 café — 日本語\nline2'
    expect(await $`printf %s ${unicode}`.text()).toBe(unicode)
  })

  test('supports nothrow() on non-zero exit codes without throwing', async () => {
    const result = await $`sh -c "exit 7"`.nothrow().quiet()
    expect(result.exitCode).toBe(7)
  })
})
