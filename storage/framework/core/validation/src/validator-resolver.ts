import type { ActionValidationField, ActionValidationRuleObject, ActionValidatorRef, StacksValidator } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { path as stacksPath, resolveModulePath } from '@stacksjs/path'
import { isCustomValidator, parseValidatorSpecString } from './custom-validator'

export interface ResolvedCustomValidatorCall {
  readonly reference: string
  readonly validator: StacksValidator<unknown, boolean>
  readonly args: readonly string[]
}

export interface ValidatorResolveOptions {
  /** Override the project root (used by isolated tests). */
  projectRoot?: string
  /** Override the framework defaults root (used by isolated tests). */
  defaultsRoot?: string
}

export type ValidatorAliasSource =
  | Record<string, string>
  | (() => Promise<{ default?: Record<string, unknown> } | Record<string, unknown>>)

const registeredValidators = new Map<string, StacksValidator<unknown, boolean>>()
const providedValidatorLoaders = new Map<string, () => Promise<{ default?: unknown }>>()
const providedAliasSources: ValidatorAliasSource[] = []

let cachedAliasesPromise: Promise<Record<string, string>> | null = null
let cachedRegistryPromise: Promise<Record<string, string> | null> | null = null
const cachedLoadedValidators = new Map<string, StacksValidator<unknown, boolean> | null>()

/**
 * Programmatically register a custom validator by name (takes precedence over
 * disk discovery; useful for plugins and deterministic unit tests).
 */
export function registerValidator(name: string, validator: StacksValidator<unknown, boolean>): void {
  if (!isCustomValidator(validator))
    throw new TypeError(`[validation] registerValidator('${name}') requires a validator created with defineValidator().`)

  registeredValidators.set(name, validator)
  cachedLoadedValidators.delete(name)
}

/** Remove a programmatically registered custom validator. */
export function unregisterValidator(name: string): boolean {
  cachedLoadedValidators.delete(name)
  return registeredValidators.delete(name)
}

/** Retrieve a programmatically registered custom validator by exact name. */
export function getRegisteredValidator(name: string): StacksValidator<unknown, boolean> | undefined {
  return registeredValidators.get(name)
}

/** Remove all programmatically registered custom validators. */
export function clearRegisteredValidators(): void {
  registeredValidators.clear()
  cachedLoadedValidators.clear()
}

/**
 * Supply build-time validator module loaders (mirrors `provideMiddleware` for
 * compiled standalone binaries).
 */
export function provideValidators(loaders: Record<string, () => Promise<{ default?: unknown }>>): void {
  for (const [name, load] of Object.entries(loaders)) {
    const normalized = name.replace(/\\/g, '/').replace(/\.ts$/, '')
    providedValidatorLoaders.set(normalized, load)
  }

  cachedLoadedValidators.clear()
}

/**
 * Supply build-time validator alias registries (static maps or lazy module
 * loaders for default and user `Validators.ts`) so compiled standalone binaries
 * resolve short aliases without reading the source tree from disk.
 * Later entries override earlier ones, matching `defaults` then `app`.
 */
export function provideValidatorAliases(sources: ValidatorAliasSource | readonly ValidatorAliasSource[]): void {
  const list = Array.isArray(sources) ? sources : [sources]
  providedAliasSources.push(...list)
  cachedAliasesPromise = null
  cachedLoadedValidators.clear()
}

/** Clear all build-provided validator loaders and alias registries (used by tests). */
export function clearProvidedValidators(): void {
  providedValidatorLoaders.clear()
  providedAliasSources.length = 0
  cachedAliasesPromise = null
  cachedLoadedValidators.clear()
}

/** Clear cached alias maps, registry lookups, and loaded validator modules. */
export function clearValidatorResolverCache(): void {
  cachedAliasesPromise = null
  cachedRegistryPromise = null
  cachedLoadedValidators.clear()
}

function normalizeValidatorPath(name: string): string | null {
  const normalized = name.replace(/\\/g, '/').replace(/\.ts$/, '').trim()
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0'))
    return null

  const segments = normalized.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..'))
    return null

  return normalized
}

function isContainedInDir(candidate: string, rootDir: string): boolean {
  const resolvedRoot = resolve(rootDir)
  const resolvedCandidate = resolve(candidate)
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${sep}`)
}

function resolveDirs(options?: ValidatorResolveOptions): {
  userValidatorsDir: string
  defaultValidatorsDir: string
  userAliasFile: string
  defaultAliasFile: string
  autoImportsDir: string
  useGlobalCache: boolean
} {
  if (options?.projectRoot || options?.defaultsRoot) {
    const projectRoot = options.projectRoot ?? stacksPath.projectPath()
    const defaultsRoot = options.defaultsRoot ?? stacksPath.defaultsPath()
    return {
      userValidatorsDir: join(projectRoot, 'app', 'Validators'),
      defaultValidatorsDir: join(defaultsRoot, 'app', 'Validators'),
      userAliasFile: join(projectRoot, 'app', 'Validators.ts'),
      defaultAliasFile: join(defaultsRoot, 'app', 'Validators.ts'),
      autoImportsDir: join(projectRoot, 'storage', 'framework', 'auto-imports'),
      useGlobalCache: false,
    }
  }
  return {
    userValidatorsDir: stacksPath.appPath('Validators'),
    defaultValidatorsDir: stacksPath.defaultsPath('app/Validators'),
    userAliasFile: stacksPath.appPath('Validators.ts'),
    defaultAliasFile: stacksPath.defaultsPath('app/Validators.ts'),
    autoImportsDir: stacksPath.storagePath('framework/auto-imports'),
    useGlobalCache: true,
  }
}

function extractAliasRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return null

  const record = raw as Record<string, unknown>
  if ('default' in record && record.default && typeof record.default === 'object' && !Array.isArray(record.default))
    return record.default as Record<string, unknown>

  return record
}

function mergeAliasRecord(merged: Record<string, string>, raw: unknown): void {
  const map = extractAliasRecord(raw)
  if (!map)
    return

  for (const [alias, target] of Object.entries(map)) {
    if (typeof target === 'string' && target.trim())
      merged[alias] = target.trim()
  }
}

async function loadResolvedAliases(defaultAliasFile: string, userAliasFile: string): Promise<Record<string, string>> {
  const merged: Record<string, string> = Object.create(null)

  for (const filePath of [defaultAliasFile, userAliasFile]) {
    if (!existsSync(filePath))
      continue

    try {
      const mod = await import(filePath) as { default?: Record<string, unknown> }
      mergeAliasRecord(merged, mod.default)
    }
    catch (error) {
      throw new Error(`[validation] Failed to load validator alias registry at ${filePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }

  for (const source of providedAliasSources) {
    try {
      const loaded = typeof source === 'function' ? await source() : source
      mergeAliasRecord(merged, loaded)
    }
    catch (error) {
      throw new Error(`[validation] Failed to load provided validator alias registry: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }

  return merged
}

async function getValidatorAliases(options?: ValidatorResolveOptions): Promise<Record<string, string>> {
  const dirs = resolveDirs(options)
  if (!dirs.useGlobalCache)
    return loadResolvedAliases(dirs.defaultAliasFile, dirs.userAliasFile)

  if (!cachedAliasesPromise)
    cachedAliasesPromise = loadResolvedAliases(dirs.defaultAliasFile, dirs.userAliasFile)
  return cachedAliasesPromise
}

async function loadGeneratedRegistry(autoImportsDir: string): Promise<Record<string, string> | null> {
  const registryPath = join(autoImportsDir, 'validators.ts')
  if (!existsSync(registryPath))
    return null

  try {
    const mod = await import(registryPath) as { validators?: Record<string, string> }
    if (!mod.validators || typeof mod.validators !== 'object')
      return null

    const resolved: Record<string, string> = Object.create(null)

    for (const [key, rel] of Object.entries(mod.validators)) {
      if (typeof rel === 'string')
        resolved[key] = resolveModulePath(rel, autoImportsDir)
    }

    return resolved
  }
  catch {
    return null
  }
}

async function getGeneratedRegistry(options?: ValidatorResolveOptions): Promise<Record<string, string> | null> {
  const dirs = resolveDirs(options)
  if (!dirs.useGlobalCache)
    return loadGeneratedRegistry(dirs.autoImportsDir)

  if (!cachedRegistryPromise)
    cachedRegistryPromise = loadGeneratedRegistry(dirs.autoImportsDir)
  return cachedRegistryPromise
}

function scanValidatorFiles(dir: string): Map<string, string> {
  const files = new Map<string, string>()
  if (!existsSync(dir))
    return files

  const glob = new Bun.Glob('**/*.ts')

  for (const match of glob.scanSync({ cwd: dir, onlyFiles: true })) {
    const name = basename(match)
    if (name.endsWith('.d.ts') || name.endsWith('.test.ts') || name.endsWith('.spec.ts') || name === 'index.ts')
      continue

    const normalized = match.replace(/\\/g, '/').replace(/\.ts$/, '')
    files.set(normalized, join(dir, match))
  }

  return files
}

async function loadValidatorFromFile(filePath: string, reference: string): Promise<StacksValidator<unknown, boolean>> {
  const mod = await import(filePath) as { default?: unknown }
  const exported = mod.default
  if (!isCustomValidator(exported)) {
    throw new Error(`[validation] Validator '${reference}' at ${filePath} must default-export a defineValidator() definition.`)
  }

  return exported
}

/**
 * Look up a custom validator module by name (after alias resolution).
 * Returns `null` when no validator exists under that name.
 * Throws if the file exists but fails to load, is invalid, or is ambiguous.
 */
export async function lookupCustomValidator(
  rawName: string,
  options?: ValidatorResolveOptions,
): Promise<StacksValidator<unknown, boolean> | null> {
  const dirs = resolveDirs(options)
  const aliases = await getValidatorAliases(options)
  const aliased = Object.hasOwn(aliases, rawName) ? aliases[rawName]! : rawName

  // 1. Programmatically registered validators (always checked first, exact or aliased)
  const registered = registeredValidators.get(rawName) ?? registeredValidators.get(aliased)
  if (registered)
    return registered

  const targetName = normalizeValidatorPath(aliased)
  if (!targetName)
    return null

  if (dirs.useGlobalCache && cachedLoadedValidators.has(targetName))
    return cachedLoadedValidators.get(targetName) ?? null

  // 2. Build-provided loaders (standalone compiled binaries)
  let provided = providedValidatorLoaders.get(targetName) ?? providedValidatorLoaders.get(rawName)

  if (!provided && !targetName.includes('/')) {
    const suffix = `/${targetName}`
    const matches: Array<[string, () => Promise<{ default?: unknown }>]> = []

    for (const [key, loader] of providedValidatorLoaders) {
      if (key === targetName || key.endsWith(suffix))
        matches.push([key, loader])
    }

    if (matches.length > 1) {
      const display = matches.map(([key]) => `${key}.ts`).join(', ')
      throw new Error(`[validation] Validator '${rawName}' is ambiguous (${display}); use its qualified path.`)
    }

    if (matches.length === 1)
      provided = matches[0]![1]
  }

  if (provided) {
    const mod = await provided()
    if (!isCustomValidator(mod.default))
      throw new Error(`[validation] Provided validator '${rawName}' must default-export a defineValidator() definition.`)

    if (dirs.useGlobalCache)
      cachedLoadedValidators.set(targetName, mod.default)
    return mod.default
  }

  // 3. Direct app/Validators/ override (always takes precedence over defaults & stale registry)
  const directUserPath = join(dirs.userValidatorsDir, `${targetName}.ts`)

  if (isContainedInDir(directUserPath, dirs.userValidatorsDir) && existsSync(directUserPath)) {
    const loaded = await loadValidatorFromFile(directUserPath, rawName)
    if (dirs.useGlobalCache)
      cachedLoadedValidators.set(targetName, loaded)
    return loaded
  }

  // 4. Generated auto-imports/validators.ts registry
  const registry = await getGeneratedRegistry(options)
  const registeredPath = registry?.[targetName]

  if (registeredPath && existsSync(registeredPath)) {
    const loaded = await loadValidatorFromFile(registeredPath, rawName)
    if (dirs.useGlobalCache)
      cachedLoadedValidators.set(targetName, loaded)
    return loaded
  }

  // 5. Direct framework defaults fallback (storage/framework/defaults/app/Validators/)
  const directDefaultPath = join(dirs.defaultValidatorsDir, `${targetName}.ts`)

  if (isContainedInDir(directDefaultPath, dirs.defaultValidatorsDir) && existsSync(directDefaultPath)) {
    const loaded = await loadValidatorFromFile(directDefaultPath, rawName)
    if (dirs.useGlobalCache)
      cachedLoadedValidators.set(targetName, loaded)
    return loaded
  }

  // 6. Bare filename recursive lookup (when no '/' in targetName): app overrides defaults
  if (!targetName.includes('/')) {
    const mergedFiles = new Map<string, string>()
    for (const [key, full] of scanValidatorFiles(dirs.userValidatorsDir))
      mergedFiles.set(key, full)

    for (const [key, full] of scanValidatorFiles(dirs.defaultValidatorsDir)) {
      if (!mergedFiles.has(key))
        mergedFiles.set(key, full)
    }

    const suffix = `/${targetName}`
    const matches: string[] = []

    for (const [key, full] of mergedFiles) {
      if (key === targetName || key.endsWith(suffix))
        matches.push(full)
    }

    if (matches.length > 1) {
      const display = matches.map(m => relative(dirs.userValidatorsDir, m)).join(', ')
      throw new Error(`[validation] Validator '${rawName}' is ambiguous (${display}); use its qualified path.`)
    }

    if (matches.length === 1) {
      const loaded = await loadValidatorFromFile(matches[0]!, rawName)
      if (dirs.useGlobalCache)
        cachedLoadedValidators.set(targetName, loaded)
      return loaded
    }
  }

  if (dirs.useGlobalCache)
    cachedLoadedValidators.set(targetName, null)
  return null
}

/**
 * Resolve a single validator reference (string, parameterized string, tuple, or
 * inline `defineValidator()` instance) into one or more concrete validator calls.
 */
export async function resolveValidatorRef(
  ref: ActionValidatorRef | readonly ActionValidatorRef[] | string | readonly (ActionValidatorRef | string)[],
  options?: ValidatorResolveOptions,
): Promise<ResolvedCustomValidatorCall[]> {
  if (isCustomValidator(ref)) {
    return [{ reference: ref.name ?? 'anonymous', validator: ref, args: [] }]
  }

  if (typeof ref === 'string') {
    const aliases = await getValidatorAliases(options)
    const parsed = parseValidatorSpecString(ref, aliases)
    const validator = await lookupCustomValidator(parsed.name, options)
    if (!validator) {
      throw new Error(`[validation] Unknown custom validator '${ref}'. Define it under app/Validators/ or register an alias in app/Validators.ts.`)
    }

    return [{ reference: ref, validator, args: parsed.args }]
  }

  if (Array.isArray(ref)) {
    if (ref.length === 0)
      return []

    const items = ref as readonly unknown[]
    const allStrings = items.every(item => typeof item === 'string')

    if (allStrings) {
      const strItems = items as readonly string[]
      const aliases = await getValidatorAliases(options)
      const firstParsed = parseValidatorSpecString(strItems[0]!, aliases)
      const firstValidator = await lookupCustomValidator(firstParsed.name, options)
      if (!firstValidator) {
        throw new Error(`[validation] Unknown custom validator '${strItems[0]}'. Define it under app/Validators/ or register an alias in app/Validators.ts.`)
      }

      // Single-element list: ['UniqueEmail']
      if (strItems.length === 1) {
        return [{ reference: strItems[0]!, validator: firstValidator, args: firstParsed.args }]
      }

      // Parameterized tuple: ['Unique', 'publications', 'slug']
      // If the first validator declares `parameterized: true` (and did not
      // already receive `:args` inline), treat remaining elements as positional
      // arguments. Otherwise treat every element as a validator reference so a
      // typo in `['UniqueUserEmail', 'TypoValidator']` fails loudly instead of
      // silently turning into an unused positional argument.
      if (firstValidator.parameterized && firstParsed.args.length === 0) {
        return [{ reference: strItems[0]!, validator: firstValidator, args: strItems.slice(1) }]
      }

      // Treat every element in the array as a separate validator reference.
      const calls: ResolvedCustomValidatorCall[] = [
        { reference: strItems[0]!, validator: firstValidator, args: firstParsed.args },
      ]

      for (let i = 1; i < strItems.length; i++) {
        const sub = await resolveValidatorRef(strItems[i]!, options)
        calls.push(...sub)
      }

      return calls
    }

    // Mixed array containing nested tuples or inline CustomValidator objects
    const calls: ResolvedCustomValidatorCall[] = []

    for (const item of items) {
      const sub = await resolveValidatorRef(item as ActionValidatorRef, options)
      calls.push(...sub)
    }

    return calls
  }

  throw new TypeError(`[validation] Unsupported validator reference: ${String(ref)}`)
}

function isCustomValidatorRefValue(value: unknown): boolean {
  return typeof value === 'string' || Array.isArray(value) || isCustomValidator(value)
}

/** True when an `ActionValidations` entry references any custom validator. */
export function hasCustomValidatorEntry(entry: ActionValidationField): boolean {
  if (isCustomValidatorRefValue(entry))
    return true

  if (entry && typeof entry === 'object') {
    const obj = entry as ActionValidationRuleObject
    return isCustomValidatorRefValue(obj.rule)
      || obj.validator !== undefined
      || (Array.isArray(obj.validators) && obj.validators.length > 0)
  }

  return false
}

/**
 * Extract and resolve all custom validators attached to one `ActionValidations`
 * field entry (supporting string, array, tuple, inline `defineValidator()`, or
 * `{ rule?, validator?, validators? }`).
 */
export async function resolveFieldCustomValidators(
  entry: ActionValidationField,
  options?: ValidatorResolveOptions,
): Promise<ResolvedCustomValidatorCall[]> {
  if (isCustomValidatorRefValue(entry))
    return resolveValidatorRef(entry as ActionValidatorRef, options)

  if (entry && typeof entry === 'object') {
    const obj = entry as ActionValidationRuleObject
    const calls: ResolvedCustomValidatorCall[] = []

    if (isCustomValidatorRefValue(obj.rule)) {
      calls.push(...await resolveValidatorRef(obj.rule as ActionValidatorRef, options))
    }

    if (obj.validator !== undefined) {
      calls.push(...await resolveValidatorRef(obj.validator, options))
    }

    if (Array.isArray(obj.validators)) {
      for (const item of obj.validators) {
        calls.push(...await resolveValidatorRef(item, options))
      }
    }

    return calls
  }

  return []
}
