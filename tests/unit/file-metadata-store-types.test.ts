import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')
const STORE_FILE = resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Content/file-metadata-store.ts')
const MODELS_DTS = resolve(ROOT, 'storage/framework/types/models.d.ts')
const DEFAULTS_TSCONFIG = resolve(ROOT, 'storage/framework/tsconfig.defaults.json')
const TSC_ENTRY = resolve(ROOT, 'node_modules/typescript/bin/tsc')

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0)
    rmSync(tempDirs.pop()!, { force: true, recursive: true })
})

function buildLargeSchemaDts(tableCount: number): string {
  const entries: string[] = []

  for (let i = 0; i < tableCount; i++) {
    entries.push(
      `    app_table_${i}: { id: number; uuid: string; col_a_${i}: string; col_b_${i}: number | null; col_c_${i}: boolean; col_d_${i}: string | null; created_at: string; updated_at: string }`,
    )
  }

  return [
    'export {}',
    '',
    "declare module '@stacksjs/database' {",
    '  interface DatabaseSchema {',
    ...entries,
    '  }',
    '}',
    '',
  ].join('\n')
}

describe('file-metadata-store large ModelSchema typecheck (#3769)', () => {
  test('typechecks cleanly when ModelSchema is augmented with 220+ tables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-3769-'))
    tempDirs.push(dir)

    const schemaFile = join(dir, 'large-model-schema.d.ts')
    const tsconfigFile = join(dir, 'tsconfig.json')

    writeFileSync(schemaFile, buildLargeSchemaDts(220))
    writeFileSync(tsconfigFile, JSON.stringify({
      extends: DEFAULTS_TSCONFIG,
      compilerOptions: {
        strict: true,
        noEmit: true,
        incremental: false,
        typeRoots: [resolve(ROOT, 'node_modules/@types')],
      },
      include: [],
      files: [MODELS_DTS, schemaFile, STORE_FILE],
    }, null, 2))

    const proc = Bun.spawnSync([process.execPath, TSC_ENTRY, '--noEmit', '-p', tsconfigFile, '--pretty', 'false'], {
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const output = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim()
    expect(output).not.toContain('TS2589')
    expect(proc.exitCode, output).toBe(0)
  }, 30_000)
})
