/**
 * What the published `dist/*.d.ts` says, not what this repo infers.
 *
 * The declaration emitter cannot infer a class field from `new Map<string, string>()`
 * or a parameter from a numeric default like `12_000`, and emits `unknown`.
 * Inside this repo the import resolves to the source, where inference works,
 * so a type-level test passes either way; an app installing the package got
 * `cdp.inFlight: unknown`. These run the same emitter over the source.
 */
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { processSource } from '@dtsx/dtsx'

const emit = async (file: string) => processSource(await Bun.file(join(import.meta.dir, '../src', file)).text(), file)

/** Declaration lines that published `unknown` where the source meant something. */
const unknowns = (declarations: string) => declarations.split('\n')
  .filter(line => !line.trim().startsWith('*') && /:\s*unknown\b/.test(line.replace(/Record<string, unknown>/g, '')))

describe('published declarations', () => {
  // This was the control: until dtsx 0.11.50 an unannotated `new Map<K, V>()`
  // field published as `m: unknown`, which is why the sources below annotate.
  // The emitter now types it, so the control asserts that instead, and a
  // regression to `unknown` still fails here first.
  test('the emitter types a constructed field (control)', () => {
    const declarations = processSource('export class A { m = new Map<string, string>() }', 'a.ts')
    expect(declarations).toContain('m: InstanceType<typeof Map<string, string>>')
    expect(declarations).not.toContain('m: unknown')
  })

  test('browser.d.ts types the Cdp session and every default', async () => {
    const declarations = await emit('browser.ts')
    expect(declarations).not.toContain('defaults/ai/')
    expect(declarations).toContain('prepareMacChrome(options?: {')
    expect(declarations).toContain('inFlight: Map<string, string>;')
    expect(declarations).toContain('closed: boolean;')
    expect(declarations).toContain('readonly diagnostics: ChromeLaunchDiagnostics;')
    expect(declarations).toContain('intercept(patterns: FetchPattern[], handler: FetchHandler): Promise<() => Promise<void>>;')
    expect(declarations).toContain('export declare function reportable<E extends Error>(error: E): E;')
    // Both the guard and the launch error accept arbitrary thrown values, and
    // what a page logs or evaluates to, or a protocol field nobody typed, can be
    // anything. The source says `unknown` for each of these; reject any other,
    // which the emitter would have put there itself.
    expect(unknowns(declarations)).toEqual([
      'export declare function isReportable(error: unknown): error is Error;',
      "  'Runtime.consoleAPICalled': { type: string, args?: Array<{ value?: unknown, description?: string }> }",
      '    result?: { type?: string, value?: unknown, description?: string }',
      '  [key: string]: unknown',
      '  constructor(cause: unknown, diagnostics: ChromeLaunchDiagnostics);',
    ])
  })

  test('isolated.d.ts carries the bunfig option', async () => {
    const declarations = await emit('isolated.ts')
    expect(declarations).toContain('bunfig?: string')
    expect(unknowns(declarations)).toEqual([])
  })
})
