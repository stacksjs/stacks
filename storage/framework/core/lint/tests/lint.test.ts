import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import codeStyleConfig from '../../../../../config/code-style'
import { defaultConfig, formatCode } from '../src'

describe('@stacksjs/lint', () => {
  it('enforces STX component linting with one attribute per line in Stacks defaults', () => {
    expect(codeStyleConfig.format?.extensions).toContain('stx')
    expect(codeStyleConfig.pluginRules?.['stx/max-attributes-per-line']).toEqual(['warn', { singleline: 1, multiline: 1 }])
    expect(codeStyleConfig.pluginRules?.['stx/element-newline']).toBe('warn')
    expect(codeStyleConfig.pluginRules?.['stx/html-indent']).toBe('warn')
    expect(codeStyleConfig.pluginRules?.['stx/require-for-key']).toBe('warn')
    expect(codeStyleConfig.pluginRules?.['stx/no-duplicate-attributes']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['stx/no-unclosed-tags']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['stx/valid-else']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['stx/no-dupe-else-if']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['stx/no-aria-hidden-on-focusable']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['stx/no-nested-interactive']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['stx/no-script-url']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['stx/no-void-element-children']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['stx/prefer-shorthand-boolean-attribute']).toBe('warn')
    expect(codeStyleConfig.pluginRules?.['stx/consistent-directive-style']).toBe('warn')
    expect(codeStyleConfig.pluginRules?.['stx/script-no-var']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['stx/script-sort-imports']).toBe('warn')
    expect(codeStyleConfig.pluginRules?.['css/no-invalid-hex']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['css/zero-unit']).toBe('warn')
    expect(codeStyleConfig.pluginRules?.['json/valid-json']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['pickier/no-handrolled-migrations']).toBeDefined()
    expect(codeStyleConfig.pluginRules?.['json/no-duplicate-keys']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['yaml/valid-yaml']).toBe('error')
    expect(codeStyleConfig.pluginRules?.['yaml/no-tabs']).toBe('error')
  })
  it('retains default and namespace type bindings through the public formatter', () => {
    const source = `import type Emitter from 'node:events'
import type * as Events from 'node:events'

export type Emitters = [Emitter, Events.EventEmitter]
`
    const formatted = formatCode(source, defaultConfig, 'emitters.ts')
    expect(formatted).toContain("import type Emitter from 'node:events'")
    expect(formatted).toContain("import type * as Events from 'node:events'")
    expect(formatCode(formatted, defaultConfig, 'emitters.ts')).toBe(formatted)
  })

  it('keeps independent runtime bindings from one module', async () => {
    const source = `import First from 'node:events'
import Second from 'node:events'
import * as Events from 'node:events'
import { EventEmitter } from 'node:events'

export const sameEmitter = First === Second && First === Events.EventEmitter && EventEmitter === Events.EventEmitter
`
    const formatted = formatCode(source, defaultConfig, 'emitters.ts')
    const directory = await mkdtemp(join(tmpdir(), 'stacks-lint-imports-'))
    try {
      const file = join(directory, 'emitters.mjs')
      await writeFile(file, formatted)
      const module = await import(pathToFileURL(file).href)
      expect(module.sameEmitter).toBe(true)
      expect(formatCode(formatted, defaultConfig, 'emitters.ts')).toBe(formatted)
    }
    finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
