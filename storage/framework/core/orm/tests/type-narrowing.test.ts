/**
 * Type narrowing verification for the zero-generation ORM.
 *
 * Since bun doesn't do type checking at test time, we verify type narrowing
 * through structural analysis of the source files:
 * - defineModel() definitions have narrow literal types via `as const`
 * - RequestInstance<TFields> narrows all input methods
 * - Action class smart inference from model property
 * - ModelRow/NewModelData/UpdateModelData derive from definitions
 * - No wide `any` escape hatches in core type utilities
 * - Consumer files use properly typed patterns
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const rootDir = resolve(import.meta.dir, '../../../../..')
const coreOrmDir = join(rootDir, 'storage/framework/core/orm/src')
const typesDir = join(rootDir, 'storage/framework/types')
const defaultModelsDir = join(rootDir, 'storage/framework/defaults/app/Models')
const userModelsDir = join(rootDir, 'app/Models')
const cmsDir = join(rootDir, 'storage/framework/core/cms/src')
const commerceDir = join(rootDir, 'storage/framework/core/commerce/src')
const defaultActionsDir = join(rootDir, 'storage/framework/defaults/app/Actions')

// ─── Helpers ──────────────────────────────────────────────────────────

function getModelFiles(dir: string): { file: string, fullPath: string }[] {
  if (!existsSync(dir)) return []
  const out: { file: string, fullPath: string }[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      out.push(...getModelFiles(full))
      continue
    }
    if (!entry.endsWith('.ts') || entry === 'index.ts' || entry.endsWith('.d.ts')) continue
    const content = readFileSync(full, 'utf-8').trim()
    if (content.length > 0) out.push({ file: entry, fullPath: full })
  }
  return out
}

function findModel(name: string): string | undefined {
  const all = [...getModelFiles(userModelsDir), ...getModelFiles(defaultModelsDir)]
  return all.find(m => m.file === `${name}.ts`)?.fullPath
}

// ─── 1. defineModel definitions have narrow types ─────────────────────

describe('defineModel definitions preserve literal types via as const', () => {
  test('Post model has narrow attribute keys', () => {
    const postPath = findModel('Post')
    expect(postPath).toBeDefined()
    const content = readFileSync(postPath!, 'utf-8')
    // Should contain specific attribute names as object keys
    expect(content).toContain('title:')
    expect(content).toContain('content:')
    expect(content).toContain('views:')
    expect(content).toContain('status:')
    // Should use as const for literal preservation (inline or via const definition)
    expect(content).toMatch(/\}\s+as const(?:\)|\b)/)
  })

  test('Post model has narrow belongsTo relation', () => {
    const postPath = findModel('Post')
    expect(postPath).toBeDefined()
    const content = readFileSync(postPath!, 'utf-8')
    // Site joined Author when posts became site-scoped; the point of this
    // test is the literal-array shape, not the exact relation set.
    expect(content).toContain("belongsTo: ['Author', 'Site']")
  })

  test('User model has narrow attribute keys', () => {
    const userPath = findModel('User')
    expect(userPath).toBeDefined()
    const content = readFileSync(userPath!, 'utf-8')
    expect(content).toContain('name:')
    expect(content).toContain('email:')
    expect(content).toContain('password:')
    expect(content).toMatch(/\}\s+as const(?:\)|\b)/)
  })

  test('all model files have name and table as string literals', () => {
    const allModels = [...getModelFiles(userModelsDir), ...getModelFiles(defaultModelsDir)]

    for (const { fullPath } of allModels) {
      const content = readFileSync(fullPath, 'utf-8')
      // name should be a string literal like name: 'Post'
      expect(content).toMatch(/name:\s*'[A-Z]/)
      // table should be a string literal like table: 'posts'
      expect(content).toMatch(/table:\s*'[a-z]/)
    }
  })
})

// ─── 2. Model files do NOT import generated types ─────────────────────

describe('model files are self-contained (no generated type imports)', () => {
  const allModels = [...getModelFiles(userModelsDir), ...getModelFiles(defaultModelsDir)]

  for (const { file, fullPath } of allModels) {
    const modelName = file.replace('.ts', '')

    test(`${modelName}: imports defineModel from @stacksjs/orm`, () => {
      const content = readFileSync(fullPath, 'utf-8')
      // A model may pull other helpers from the barrel alongside defineModel
      // (Receipt imports `formatDate` for its timestamp setter), so match the
      // import rather than one exact spelling of it.
      expect(content).toMatch(/import \{[^}]*\bdefineModel\b[^}]*\} from '@stacksjs\/orm'/)
    })

    test(`${modelName}: does NOT import from orm/src/types`, () => {
      const content = readFileSync(fullPath, 'utf-8')
      expect(content).not.toContain('orm/src/types')
    })

    test(`${modelName}: does NOT import from orm/src/models`, () => {
      const content = readFileSync(fullPath, 'utf-8')
      expect(content).not.toContain('orm/src/models')
    })

    test(`${modelName}: does NOT import BaseOrm`, () => {
      const content = readFileSync(fullPath, 'utf-8')
      expect(content).not.toContain('BaseOrm')
    })

    test(`${modelName}: does NOT use satisfies Model`, () => {
      const content = readFileSync(fullPath, 'utf-8')
      expect(content).not.toContain('satisfies Model')
    })
  }
})

// ─── 3. RequestInstance narrowing structure ────────────────────────────

describe('RequestInstance<TFields> narrowing structure', () => {
  const requestFile = join(rootDir, 'storage/framework/core/types/src/request.ts')
  const content = readFileSync(requestFile, 'utf-8')

  test('all input methods use keyof TFields & string (not plain string)', () => {
    // Count occurrences of narrowed vs wide patterns
    const narrowedPatterns = (content.match(/keyof TFields & string/g) || []).length
    expect(narrowedPatterns).toBeGreaterThanOrEqual(15) // get, input, only, except, has, hasAny, filled, missing, merge, keys, string, integer, float, boolean, etc.
  })

  test('get() return type is TFields[K] (not any)', () => {
    // Method-shorthand, because `get` is overloaded (narrow + wide forms);
    // an arrow property cannot carry overloads.
    // See the note in `type-compile-check.test.ts`: keyed on the merged
    // input bag, so a path param is as typed as a validated body field.
    expect(content).toContain('get<K extends keyof TInput<TFields, TParams> & string>(key: K, defaultValue?: TInput<TFields, TParams>[K]): TInput<TFields, TParams>[K]')
  })

  test('validate() return type is TFields (not any)', () => {
    expect(content).toContain('(): Promise<TFields>')
  })

  test('getValidated() return type is TFields (not any)', () => {
    expect(content).toContain('getValidated: () => TFields')
  })

  test('merge() accepts Partial<TFields> (not Record<string, any>)', () => {
    expect(content).toContain('merge(data: Partial<TFields>): void')
  })

  test('SafeData interface narrows to TFields', () => {
    expect(content).toContain('interface SafeData<T extends Record<string, any>')
    expect(content).toContain('only<K extends keyof T>(keys: K[]): Pick<T, K>')
    expect(content).toContain('get<K extends keyof T>(key: K): T[K]')
  })
})

// ─── 4. Action class smart model inference ────────────────────────────

describe('Action class InferRequest type resolution', () => {
  const actionFile = join(rootDir, 'storage/framework/core/actions/src/action.ts')
  const content = readFileSync(actionFile, 'utf-8')

  test('InferRequest resolves RequestInstance<TModel> when _isStacksModel is true', () => {
    // Discriminator stays as a literal string — it's the load-bearing
    // marker. The InferRequest body now routes through `ResolveBody<
    // TModel, TValidations>` instead of `TModel` directly, so match
    // the structural shape (RequestInstance<…something with TModel…>)
    // rather than the exact one-arg form.
    expect(content).toContain('TModel extends { _isStacksModel: true }')
    expect(content).toMatch(/RequestInstance<[^>]*TModel[^>]*>/)
  })

  test('ActionOptions model property accepts object references', () => {
    // model should be TModel, not just string
    expect(content).toContain('model?: TModel')
  })

  test('Action handle uses InferRequest', () => {
    // Post stacksjs/stacks#1851 InferRequest is three-generic
    // (TModel, TValidations, TPath) and the signature wraps across
    // lines; match tolerantly.
    // `handle` is declared through a bivariance hack —
    // `handle: { bivarianceHack: (request: InferRequest<…>) => … }['bivarianceHack']`
    // — so match the request type it carries rather than a bare `handle: (`.
    // The request type is now gated on TPayload, so that non-router callers
    // (event listeners) can be typed with the payload they actually pass:
    // `request: [TPayload] extends [never] ? InferRequest<…> : TPayload`.
    // Anything between `request:` and `InferRequest<TModel` is that gate.
    expect(content).toMatch(/bivarianceHack:\s*\(\s*request:[^)]*?InferRequest<TModel/)
  })

  test('falls back to bare RequestInstance when model is a string', () => {
    // Default TModel = string. Header is multi-line, so match the
    // structural shape rather than a single-line regex.
    expect(content).toMatch(/class Action<\s*TModel\s*=\s*string/)
  })
})

// ─── 5. Consumer files name a row type rather than repeating it ───────

/*
 * Two ways to name a row, both fine, and the test accepts either.
 *
 * `ModelRow<typeof Post>` derives it from the model definition.
 * `RowOf<'posts'>` reads it out of the generated schema - which is what a
 * package uses once the table is one the framework ships, because then the
 * query already answers that type and the alias is only a name for it.
 *
 * What is being guarded here is the thing that matters: the file names the
 * shape once instead of asserting it at every call site.
 */
function namesARowType(content: string, model: string, table: string): boolean {
  return content.includes(`ModelRow<typeof ${model}>`) || content.includes(`RowOf<'${table}'>`)
}

describe('CMS consumer files name their row type', () => {
  const postsFetchFile = join(cmsDir, 'posts/fetch.ts')
  const authorsFetchFile = join(cmsDir, 'authors/fetch.ts')

  if (existsSync(postsFetchFile)) {
    test('posts/fetch.ts names the post row', () => {
      const content = readFileSync(postsFetchFile, 'utf-8')
      expect(namesARowType(content, 'Post', 'posts')).toBe(true)
      // Should NOT import ModelRow (it's global)
      expect(content).not.toContain("import type { ModelRow }")
    })
  }

  if (existsSync(authorsFetchFile)) {
    test('authors/fetch.ts names the author row', () => {
      const content = readFileSync(authorsFetchFile, 'utf-8')
      expect(namesARowType(content, 'Author', 'authors')).toBe(true)
    })
  }
})

describe('Commerce consumer files name their row type', () => {
  const categoriesFetchFile = join(commerceDir, 'products/categories/fetch.ts')

  if (existsSync(categoriesFetchFile)) {
    test('categories/fetch.ts names the category row', () => {
      const content = readFileSync(categoriesFetchFile, 'utf-8')
      expect(namesARowType(content, 'Category', 'categories')).toBe(true)
    })
  }
})

// ─── 6. No wide any in core type utilities ────────────────────────────

describe('core type utilities avoid unnecessary any', () => {
  test('model-types.ts has no any escape hatches', () => {
    const content = readFileSync(join(coreOrmDir, 'model-types.ts'), 'utf-8')
    // model-types.ts should be fully typed with no `any`
    expect(content).not.toContain(': any')
    expect(content).not.toContain('as any')
  })

  test('define-model.ts _isStacksModel is true as const (not boolean)', () => {
    const content = readFileSync(join(coreOrmDir, 'define-model.ts'), 'utf-8')
    expect(content).toContain('_isStacksModel: true as const')
    // Should NOT be just `_isStacksModel: true` without as const
    // (as const preserves the literal type for discriminant narrowing)
  })

  test('orm-globals.d.ts has no any escape hatches', () => {
    const content = readFileSync(join(typesDir, 'orm-globals.d.ts'), 'utf-8')
    expect(content).not.toContain(': any')
    expect(content).not.toContain('as any')
  })
})

// ─── 7. Action files use model: ModelObject (not string) ──────────────

describe('action files with model property use object references', () => {
  // Check default action files that have model property
  if (existsSync(defaultActionsDir)) {
    const actionSubdirs = ['Cms', 'Commerce']
    for (const subdir of actionSubdirs) {
      const dir = join(defaultActionsDir, subdir)
      if (!existsSync(dir)) continue

      const files = readdirSync(dir).filter(f => f.endsWith('.ts'))
      for (const file of files) {
        const content = readFileSync(join(dir, file), 'utf-8')
        // If file has model property, it should be a reference not a string
        if (content.includes('model:')) {
          test(`${subdir}/${file}: model property is a reference (not a string literal)`, () => {
            // model: Post (not model: 'Post')
            const modelMatch = content.match(/model:\s*(\S+)/)
            if (modelMatch && modelMatch[1]) {
              const value = modelMatch[1].replace(/,?\s*$/, '')
              // Should not be a quoted string
              expect(value).not.toMatch(/^'/)
              expect(value).not.toMatch(/^"/)
            }
          })
        }
      }
    }
  }
})

// ─── 8. No generated ORM imports in consumer files ────────────────────

describe('consumer files do not import from deleted generated directories', () => {
  function checkDirectory(dir: string, label: string): void {
    if (!existsSync(dir)) return
    const files: string[] = []
    const scanDir = (d: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        if (entry.isDirectory()) scanDir(join(d, entry.name))
        else if (entry.name.endsWith('.ts')) files.push(join(d, entry.name))
      }
    }
    scanDir(dir)

    for (const file of files) {
      const content = readFileSync(file, 'utf-8')
      const relativePath = file.replace(rootDir + '/', '')

      if (content.includes('orm/src/types/')) {
        test(`${label} ${relativePath}: does NOT import from orm/src/types/`, () => {
          expect(content).not.toContain("from '")
          // This test body intentionally always passes if we reach this point,
          // the actual check is the if condition above generating the test
        })
      }

      if (content.includes('orm/src/models/')) {
        test(`${label} ${relativePath}: does NOT import from orm/src/models/`, () => {
          expect(content).not.toContain("from '")
        })
      }
    }
  }

  // Verify key consumer directories
  test('CMS files do not import from deleted orm/src/types', () => {
    const scanForBadImports = (dir: string): string[] => {
      const violations: string[] = []
      if (!existsSync(dir)) return violations
      const files: string[] = []
      const scanDir = (d: string) => {
        for (const entry of readdirSync(d, { withFileTypes: true })) {
          if (entry.isDirectory()) scanDir(join(d, entry.name))
          else if (entry.name.endsWith('.ts')) files.push(join(d, entry.name))
        }
      }
      scanDir(dir)
      for (const file of files) {
        const content = readFileSync(file, 'utf-8')
        if (content.includes("from '") && content.includes('orm/src/types/')) {
          violations.push(file.replace(rootDir + '/', ''))
        }
      }
      return violations
    }

    expect(scanForBadImports(cmsDir)).toEqual([])
    expect(scanForBadImports(commerceDir)).toEqual([])
  })
})

// ─── 9. server-auto-imports.d.ts covers all models ────────────────────

describe('server-auto-imports.d.ts covers all model definitions', () => {
  const autoImportsFile = join(typesDir, 'server-auto-imports.d.ts')
  const autoImportsContent = readFileSync(autoImportsFile, 'utf-8')

  // Models whose name would shadow a JavaScript global are skipped at codegen
  // on purpose (GLOBAL_SHADOW_BLOCKLIST in core/server/src/imports.ts), so that
  // `instanceof Error` / `instanceof Request` keep working inside user actions.
  // They stay importable by file path.
  const GLOBAL_SHADOWING_MODELS = new Set(['Error', 'Request', 'Response', 'URL', 'Map', 'Set', 'Object', 'Array'])

  test('every default model is declared as a global', () => {
    const models = getModelFiles(defaultModelsDir)
    for (const { file } of models) {
      const modelName = file.replace('.ts', '')
      if (GLOBAL_SHADOWING_MODELS.has(modelName)) {
        expect(autoImportsContent).not.toContain(`const ${modelName}:`)
        continue
      }
      expect(autoImportsContent).toContain(`const ${modelName}:`)
    }
  })

  test('every user model override is declared as a global', () => {
    const models = getModelFiles(userModelsDir)
    for (const { file } of models) {
      const modelName = file.replace('.ts', '')
      expect(autoImportsContent).toContain(`const ${modelName}:`)
    }
  })

  test('no model is declared more than once', () => {
    const declarations = autoImportsContent.match(/const \w+:/g) || []
    const names = declarations.map(d => d.replace('const ', '').replace(':', ''))
    const uniqueNames = [...new Set(names)]
    expect(names.length).toBe(uniqueNames.length)
  })
})

// ─── 10. Commerce categories/update.ts uses proper return types ───────

describe('commerce update functions use ModelRow return types', () => {
  const updateFile = join(commerceDir, 'products/categories/update.ts')

  if (existsSync(updateFile)) {
    test('update() does NOT return Promise<Record<string, any>>', () => {
      const content = readFileSync(updateFile, 'utf-8')
      expect(content).not.toContain('Promise<Record<string, any>>')
    })

    test('updateDisplayOrder() does NOT return Promise<Record<string, any>>', () => {
      const content = readFileSync(updateFile, 'utf-8')
      // Count occurrences — should be zero
      const matches = content.match(/Promise<Record<string, any>/g)
      expect(matches).toBeNull()
    })
  }
})

// ─── 11. Global type chain verification ───────────────────────────────

describe('full type inference chain is structurally correct', () => {
  test('defineModel returns object with _isStacksModel + getDefinition', () => {
    const content = readFileSync(join(coreOrmDir, 'define-model.ts'), 'utf-8')
    expect(content).toContain('_isStacksModel: true as const')
    expect(content).toContain('getDefinition: () => definition')
  })

  test('model-types.ts Def type prefers the exact definition marker', () => {
    const content = readFileSync(join(coreOrmDir, 'model-types.ts'), 'utf-8')
    expect(content).toContain('readonly [MODEL_DEFINITION]')
    expect(content).toContain('getDefinition: () => infer TDefinition')
  })

  test('ModelRow infers directly from the preserved model definition', () => {
    const content = readFileSync(join(coreOrmDir, 'model-types.ts'), 'utf-8')
    expect(content).toContain('export type ModelRow<T> = InferredModelRow<Def<T>>')
    expect(content).toContain('BelongsToForeignKeys<TDef>')
  })

  test('orm-globals.d.ts maps RequestInstance<TModel> to _RequestInstance<_ModelRow<TModel>>', () => {
    const content = readFileSync(join(typesDir, 'orm-globals.d.ts'), 'utf-8')
    expect(content).toContain('_RequestInstance<_ModelRow<TModel>>')
  })

  test('Action InferRequest uses _isStacksModel to resolve RequestInstance', () => {
    const content = readFileSync(join(rootDir, 'storage/framework/core/actions/src/action.ts'), 'utf-8')
    expect(content).toContain("TModel extends { _isStacksModel: true }")
  })
})

// ─── 12. model-types.ts no leaky abstractions ─────────────────────────

describe('model-types.ts has no leaky abstractions', () => {
  const content = readFileSync(join(coreOrmDir, 'model-types.ts'), 'utf-8')

  test('does NOT reference Kysely types', () => {
    expect(content).not.toContain('Kysely')
    expect(content).not.toContain('Generated<')
    expect(content).not.toContain('Selectable<')
    expect(content).not.toContain('Insertable<')
  })

  test('does NOT reference generated type file names', () => {
    expect(content).not.toContain('PostType')
    expect(content).not.toContain('UserType')
    expect(content).not.toContain('PostsTable')
    expect(content).not.toContain('UsersTable')
  })

  test('uses the validator and preserved model-definition contracts', () => {
    expect(content).toContain("from '@stacksjs/validation'")
    for (const util of ['MODEL_DEFINITION', 'AttributeValue', 'InferFillableAttributes', 'InferNumericColumns', 'ModelRow'])
      expect(content).toContain(util)
  })
})
