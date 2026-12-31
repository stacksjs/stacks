import type { CLI } from '@stacksjs/types'
import { existsSync, readdirSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { bold, cyan, dim, formatTable, green, intro, log, onUnknownSubcommand, outro, yellow } from '@stacksjs/cli'
import { plural, snakeCase } from '@stacksjs/strings'
import { ExitCode } from '@stacksjs/types'

export interface ResolvedModelFile {
  name: string
  filePath: string
  relativePath: string
  source: 'app' | 'default'
}

export interface ModelAttributeInfo {
  name: string
  type: string
  nullable: boolean
  unique: boolean
  fillable: boolean
  guarded: boolean
  hidden: boolean
  sensitive?: boolean
  personal?: boolean
  encrypted: boolean
  default: string | null
  cast: string | null
  enumValues?: string[]
  dashboardFormat?: string | null
}

export interface ModelRelationshipInfo {
  kind: string
  target: string
  details: string
}

export interface ModelInspection {
  name: string
  table: string
  primaryKey: string
  autoIncrement: boolean
  file: string
  source: 'app' | 'default'
  attributes: ModelAttributeInfo[]
  casts: Record<string, string>
  relationships: ModelRelationshipInfo[]
  traits: Array<{ name: string, config: string }>
  scopes: string[]
  hooks: string[]
  states?: Record<string, Record<string, unknown>>
  softDeletes?: boolean
  auditable?: boolean
  uuid?: boolean
  timestamps?: boolean
  optimisticLocking?: boolean
  prunable?: boolean
}

const RELATIONSHIP_KEYS = [
  'belongsTo',
  'hasMany',
  'hasOne',
  'belongsToMany',
  'hasOneThrough',
  'hasManyThrough',
  'morphOne',
  'morphMany',
  'morphTo',
  'morphToMany',
  'morphedByMany',
  'hasOneOfMany',
  'hasManyOfMany',
] as const

const LIFECYCLE_HOOK_KEYS = [
  'beforeCreate',
  'afterCreate',
  'beforeUpdate',
  'afterUpdate',
  'beforeDelete',
  'afterDelete',
  'beforeSave',
  'afterSave',
  'creating',
  'created',
  'updating',
  'updated',
  'deleting',
  'deleted',
  'saving',
  'saved',
  'retrieved',
  'restoring',
  'restored',
] as const

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir))
    return out

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)

    if (entry.isDirectory()) {
      walkTsFiles(full, out)
    }
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(full)
    }
  }

  return out
}

function normalizeModelLookup(raw: string): string {
  return raw
    .trim()
    .replace(/\.ts$/i, '')
    .replace(/[-_\s]/g, '')
    .toLowerCase()
}

function singularCandidates(normalized: string): string[] {
  const candidates = new Set<string>([normalized])
  if (normalized.endsWith('ies') && normalized.length > 3)
    candidates.add(`${normalized.slice(0, -3)}y`)
  if (normalized.endsWith('es') && normalized.length > 2)
    candidates.add(normalized.slice(0, -2))
  if (normalized.endsWith('s') && normalized.length > 1)
    candidates.add(normalized.slice(0, -1))
  return [...candidates]
}

/**
 * Discover all model `.ts` files from `app/Models/` (taking precedence) and
 * `storage/framework/defaults/app/Models/`.
 */
export function discoverModelFiles(projectRoot: string = process.cwd()): ResolvedModelFile[] {
  const appDir = resolve(projectRoot, 'app/Models')
  const defaultDir = resolve(projectRoot, 'storage/framework/defaults/app/Models')
  const seen = new Map<string, ResolvedModelFile>()

  for (const [dir, source] of [
    [appDir, 'app'] as const,
    [defaultDir, 'default'] as const,
  ]) {
    for (const filePath of walkTsFiles(dir)) {
      const name = basename(filePath, extname(filePath))
      const key = normalizeModelLookup(name)

      if (!seen.has(key)) {
        seen.set(key, {
          name,
          filePath,
          relativePath: relative(projectRoot, filePath),
          source,
        })
      }
    }
  }

  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Resolve a single model by name (case-insensitive, supports singular/plural
 * and kebab/snake/pascal forms). Searches `app/Models/` before defaults.
 */
export function findModelFile(query: string, projectRoot: string = process.cwd()): ResolvedModelFile | null {
  const all = discoverModelFiles(projectRoot)
  const candidates = singularCandidates(normalizeModelLookup(query))

  for (const candidate of candidates) {
    const exact = all.find(m => normalizeModelLookup(m.name) === candidate)
    if (exact)
      return exact
  }

  return null
}

function inferAttributeType(attr: Record<string, unknown>): string {
  if (typeof attr.type === 'string' && attr.type.trim())
    return attr.type.trim()
  if (typeof attr.cast === 'string' && attr.cast.trim())
    return attr.cast.trim()

  const validation = attr.validation as { rule?: Record<string, unknown> } | undefined
  const rule = validation?.rule

  if (rule && typeof rule === 'object') {
    if (typeof rule.name === 'string' && rule.name)
      return rule.name
    if (typeof rule.type === 'string' && rule.type)
      return rule.type
    if (typeof rule._type === 'string' && rule._type)
      return rule._type

    const ctor = (rule as { constructor?: { name?: string } }).constructor?.name
    if (ctor && ctor !== 'Object')
      return ctor.replace(/Validator$/i, '').toLowerCase()
  }

  if (attr.default !== undefined && attr.default !== null)
    return typeof attr.default

  return 'string'
}

function isRuleOptional(attr: Record<string, unknown>): boolean {
  if (typeof attr.nullable === 'boolean')
    return attr.nullable

  const validation = attr.validation as { rule?: Record<string, unknown> } | undefined
  const rule = validation?.rule
  if (!rule || typeof rule !== 'object')
    return true
  if (rule.isOptional === true || rule.isNullable === true)
    return true
  if (rule.isRequired === true)
    return false
  if (Array.isArray(rule.rules) && rule.rules.some(r => typeof r === 'object' && r !== null && (r as { name?: unknown }).name === 'required'))
    return false

  return false
}

function extractRelationships(def: Record<string, unknown>): ModelRelationshipInfo[] {
  const list: ModelRelationshipInfo[] = []

  const addEntry = (kind: string, entry: unknown, keyHint?: string) => {
    if (typeof entry === 'string') {
      list.push({ kind, target: entry, details: keyHint ? `as ${keyHint}` : '-' })
      return
    }

    if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>
      const target = String(obj.model ?? obj.related ?? obj.table ?? keyHint ?? 'polymorphic')
      const detailParts: string[] = []
      if (obj.foreignKey) detailParts.push(`fk=${String(obj.foreignKey)}`)
      if (obj.localKey) detailParts.push(`lk=${String(obj.localKey)}`)
      if (obj.pivotTable) detailParts.push(`pivot=${String(obj.pivotTable)}`)
      if (obj.through) detailParts.push(`through=${String(obj.through)}`)
      if (obj.morphName) detailParts.push(`morph=${String(obj.morphName)}`)
      if (obj.orderBy) detailParts.push(`orderBy=${typeof obj.orderBy === 'string' ? obj.orderBy : JSON.stringify(obj.orderBy)}`)
      list.push({
        kind,
        target,
        details: detailParts.length > 0 ? detailParts.join(', ') : (keyHint ? `as ${keyHint}` : '-'),
      })
    }
  }

  for (const kind of RELATIONSHIP_KEYS) {
    const raw = def[kind]
    if (!raw)
      continue

    if (typeof raw === 'string') {
      addEntry(kind, raw)
    }
    else if (Array.isArray(raw)) {
      for (const item of raw)
        addEntry(kind, item)
    }
    else if (typeof raw === 'object') {
      if ('model' in raw || 'foreignKey' in raw || 'morphName' in raw || 'through' in raw) {
        addEntry(kind, raw)
      }
      else {
        for (const [relKey, relVal] of Object.entries(raw as Record<string, unknown>))
          addEntry(kind, relVal, relKey)
      }
    }
  }

  return list
}

function extractEnumValues(attr: Record<string, unknown>): string[] | undefined {
  if (Array.isArray(attr.enum) && attr.enum.length > 0)
    return attr.enum.map(String)

  const validation = attr.validation as { rule?: Record<string, unknown> } | undefined
  const rule = validation?.rule
  if (!rule || typeof rule !== 'object')
    return undefined

  const direct = rule.allowedValues ?? rule.values ?? rule.enumValues ?? rule.options
  if (Array.isArray(direct) && direct.length > 0)
    return direct.map(String)

  if (Array.isArray(rule.rules)) {
    for (const sub of rule.rules) {
      if (sub && typeof sub === 'object') {
        const vals = (sub as Record<string, unknown>).allowedValues
          ?? (sub as Record<string, unknown>).values
          ?? (sub as Record<string, unknown>).params
        if (Array.isArray(vals) && vals.length > 0 && ((sub as Record<string, unknown>).name === 'enum' || (sub as Record<string, unknown>).name === 'in'))
          return vals.map(String)
      }
    }
  }

  return undefined
}

/**
 * Extract structured introspection metadata from a Stacks model definition object
 * (or a `defineModel(...)` runtime object exposing `definition` / properties).
 */
export function inspectModelDefinition(
  rawModel: Record<string, unknown>,
  meta: { name: string, file: string, source: 'app' | 'default' },
): ModelInspection {
  const def: Record<string, unknown> = (rawModel?.definition && typeof rawModel.definition === 'object')
    ? rawModel.definition as Record<string, unknown>
    : rawModel

  const name = String(def.name ?? meta.name)
  const table = String(def.table ?? snakeCase(plural(name)))
  const primaryKey = String(def.primaryKey ?? 'id')
  const autoIncrement = def.autoIncrement !== false

  const rawAttrs = (def.attributes && typeof def.attributes === 'object')
    ? def.attributes as Record<string, Record<string, unknown>>
    : {}

  const casts: Record<string, string> = {}

  if (def.casts && typeof def.casts === 'object') {
    for (const [k, v] of Object.entries(def.casts as Record<string, unknown>)) {
      casts[k] = typeof v === 'string' ? v : String(v)
    }
  }

  const dashboardFields = (def.dashboard && typeof def.dashboard === 'object' && typeof (def.dashboard as Record<string, unknown>).fields === 'object')
    ? (def.dashboard as Record<string, Record<string, unknown>>).fields
    : undefined

  const attributes: ModelAttributeInfo[] = Object.entries(rawAttrs).map(([attrName, attrDef]) => {
    const attr = attrDef ?? {}
    const attrCast = typeof attr.cast === 'string' ? attr.cast : (casts[attrName] ?? null)
    if (attrCast && !casts[attrName])
      casts[attrName] = attrCast
    const enumValues = extractEnumValues(attr)
    const fieldFmt = dashboardFields?.[attrName]
    const dashboardFormat = typeof fieldFmt === 'string'
      ? fieldFmt
      : (fieldFmt && typeof fieldFmt === 'object' && typeof (fieldFmt as Record<string, unknown>).format === 'string'
          ? String((fieldFmt as Record<string, unknown>).format)
          : null)

    return {
      name: attrName,
      type: inferAttributeType(attr),
      nullable: isRuleOptional(attr),
      unique: Boolean(attr.unique),
      fillable: Boolean(attr.fillable),
      guarded: Boolean(attr.guarded),
      hidden: Boolean(attr.hidden),
      sensitive: Boolean(attr.sensitive),
      personal: Boolean(attr.personal),
      encrypted: Boolean(attr.encrypted || attrCast === 'encrypted'),
      default: attr.default !== undefined ? String(attr.default) : null,
      cast: attrCast,
      ...(enumValues ? { enumValues } : {}),
      ...(dashboardFormat ? { dashboardFormat } : {}),
    }
  })

  const relationships = extractRelationships(def)

  const traitsObj = (def.traits && typeof def.traits === 'object')
    ? def.traits as Record<string, unknown>
    : {}
  const traits: Array<{ name: string, config: string }> = []

  for (const [traitName, traitVal] of Object.entries(traitsObj)) {
    if (traitVal === false || traitVal === undefined || traitVal === null)
      continue

    traits.push({
      name: traitName,
      config: traitVal === true ? 'enabled' : JSON.stringify(traitVal),
    })
  }

  const scopes = def.scopes && typeof def.scopes === 'object'
    ? Object.keys(def.scopes)
    : []

  const hookSet = new Set<string>()

  if (def.hooks && typeof def.hooks === 'object') {
    for (const k of Object.keys(def.hooks))
      hookSet.add(k)
  }

  if (def.observers && typeof def.observers === 'object') {
    for (const k of Object.keys(def.observers))
      hookSet.add(k)
  }

  for (const key of LIFECYCLE_HOOK_KEYS) {
    if (typeof def[key] === 'function')
      hookSet.add(key)
  }

  const states = (def.states && typeof def.states === 'object')
    ? def.states as Record<string, Record<string, unknown>>
    : undefined

  return {
    name,
    table,
    primaryKey,
    autoIncrement,
    file: meta.file,
    source: meta.source,
    attributes,
    casts,
    relationships,
    traits,
    scopes,
    hooks: [...hookSet],
    ...(states ? { states } : {}),
    softDeletes: Boolean(traitsObj.useSoftDeletes),
    auditable: Boolean(traitsObj.useAudit || traitsObj.useActivityLog),
    uuid: Boolean(traitsObj.useUuid),
    timestamps: traitsObj.useTimestamps !== false && Boolean(traitsObj.useTimestamps),
    optimisticLocking: Boolean(traitsObj.optimisticLocking || def.optimisticLocking),
    prunable: typeof def.pruning === 'function' || Boolean(traitsObj.usePrunable),
  }
}

/**
 * Render a `ModelInspection` into human-readable formatted tables.
 */
export function formatModelInspection(info: ModelInspection): string {
  const sections: string[] = []

  sections.push(bold(green(`Model: ${info.name}`)))
  sections.push(formatTable(
    ['Property', 'Value'],
    [
      ['Table', info.table],
      ['Primary Key', `${info.primaryKey}${info.autoIncrement ? ' (auto-increment)' : ''}`],
      ['File', info.file],
      ['Source', info.source],
    ],
  ))

  if (info.attributes.length > 0) {
    sections.push('')
    sections.push(bold('Attributes'))
    sections.push(formatTable(
      ['Name', 'Type', 'Nullable', 'Unique', 'Fillable', 'Guarded', 'Hidden', 'Encrypted', 'Default'],
      info.attributes.map(a => [
        cyan(a.name),
        a.type,
        a.nullable ? 'yes' : 'no',
        a.unique ? 'yes' : '-',
        a.fillable ? 'yes' : '-',
        a.guarded ? 'yes' : '-',
        a.hidden ? 'yes' : '-',
        a.encrypted ? 'yes' : '-',
        a.default ?? '-',
      ]),
    ))
  }

  const castEntries = Object.entries(info.casts)

  if (castEntries.length > 0) {
    sections.push('')
    sections.push(bold('Casts'))
    sections.push(formatTable(['Attribute', 'Cast'], castEntries.map(([k, v]) => [cyan(k), v])))
  }

  if (info.relationships.length > 0) {
    sections.push('')
    sections.push(bold('Relationships'))
    sections.push(formatTable(
      ['Type', 'Related Model', 'Details'],
      info.relationships.map(r => [yellow(r.kind), r.target, r.details]),
    ))
  }

  if (info.traits.length > 0) {
    sections.push('')
    sections.push(bold('Traits'))
    sections.push(formatTable(
      ['Trait', 'Configuration'],
      info.traits.map(t => [cyan(t.name), t.config.length > 80 ? `${t.config.slice(0, 77)}...` : t.config]),
    ))
  }

  if (info.scopes.length > 0) {
    sections.push('')
    sections.push(`${bold('Scopes:')} ${info.scopes.map(s => cyan(s)).join(', ')}`)
  }

  if (info.hooks.length > 0) {
    sections.push('')
    sections.push(`${bold('Hooks:')} ${info.hooks.map(h => cyan(h)).join(', ')}`)
  }

  return sections.join('\n')
}

async function loadModelModule(filePath: string): Promise<Record<string, unknown>> {
  const mod = await import(pathToFileURL(filePath).href) as Record<string, unknown>
  return (mod.default && typeof mod.default === 'object' ? mod.default : mod) as Record<string, unknown>
}

export function model(buddy: CLI): void {
  buddy
    .command('model:list', 'List all discovered application and framework models')
    .option('--json', 'Output models as JSON', { default: false })
    .option('--full', 'Include full schema, attributes, relationships, traits, and states', { default: false })
    .option('--app-only', 'Only include application models from app/Models', { default: false })
    .example('buddy model:list')
    .example('buddy model:list --json --full')
    .action(async (options: { json?: boolean, full?: boolean, appOnly?: boolean }) => {
      try {
        const discovered = discoverModelFiles(process.cwd())
          .filter(m => !options.appOnly || m.source === 'app')

        const models: ModelInspection[] = []

        for (const item of discovered) {
          try {
            const loaded = await loadModelModule(item.filePath)
            models.push(inspectModelDefinition(loaded, {
              name: item.name,
              file: item.relativePath,
              source: item.source,
            }))
          }
          catch {
            models.push({
              name: item.name,
              table: snakeCase(plural(item.name)),
              primaryKey: 'id',
              autoIncrement: true,
              file: item.relativePath,
              source: item.source,
              attributes: [],
              casts: {},
              relationships: [],
              traits: [],
              scopes: [],
              hooks: [],
            })
          }
        }

        if (options.json) {
          const payload = options.full
            ? models
            : models.map(m => ({
                name: m.name,
                table: m.table,
                source: m.source,
                file: m.file,
                attributes: m.attributes.length,
                relationships: m.relationships.length,
                traits: m.traits.map(t => t.name),
              }))
          process.stdout.write(`${JSON.stringify({ models: payload }, null, 2)}\n`)
        }
        else {
          process.stdout.write(`${formatTable(
            ['Model', 'Table', 'Source', 'Attributes', 'Relations', 'File'],
            models.map(m => [
              cyan(m.name),
              m.table,
              m.source,
              String(m.attributes.length),
              String(m.relationships.length),
              dim(m.file),
            ]),
          )}\n`)
        }

        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to list models:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('model:show <model>', 'Display detailed schema, attributes, casts, relationships, traits, scopes, and hooks for a model')
    .option('--json', 'Output model information as JSON', { default: false })
    .example('buddy model:show User')
    .example('buddy model:show Post --json')
    .action(async (modelName: string, options: { json?: boolean }) => {
      try {
        const resolved = findModelFile(modelName, process.cwd())

        if (!resolved) {
          const available = discoverModelFiles(process.cwd()).map(m => m.name)
          const hint = available.length > 0
            ? ` Available models include: ${available.slice(0, 12).join(', ')}${available.length > 12 ? ', ...' : ''}`
            : ''
          await log.error(`Model "${modelName}" could not be found.${hint}`)
          process.exit(ExitCode.FatalError)
        }

        const loaded = await loadModelModule(resolved.filePath)
        const inspection = inspectModelDefinition(loaded, {
          name: resolved.name,
          file: resolved.relativePath,
          source: resolved.source,
        })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`)
        }
        else {
          process.stdout.write(`${formatModelInspection(inspection)}\n`)
        }

        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to inspect model:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('model:prune', 'Prune expired records from prunable models')
    .option('--model [names]', 'Comma-separated model names to prune')
    .option('--pretend', 'Display the number of prunable records without deleting them', { default: false })
    .option('--mass', 'Use mass deletion instead of per-record pruning', { default: false })
    .option('--chunk [size]', 'Number of records to process per chunk')
    .option('--json', 'Output pruning results as JSON', { default: false })
    .example('buddy model:prune')
    .example('buddy model:prune --model User,Session --pretend')
    .example('buddy model:prune --mass --chunk 500')
    .action(async (options: { model?: string, pretend?: boolean, mass?: boolean, chunk?: string, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy model:prune')

      try {
        const { pruneAllModels } = await import('@stacksjs/orm')

        let explicitModels: NonNullable<Parameters<typeof pruneAllModels>[0]>['models']

        if (options.model) {
          const names = options.model.split(',').map(s => s.trim()).filter(Boolean)
          explicitModels = []

          for (const name of names) {
            const resolved = findModelFile(name, process.cwd())

            if (!resolved) {
              await log.error(`Model "${name}" could not be found.`)
              process.exit(ExitCode.FatalError)
            }

            explicitModels.push(await loadModelModule(resolved.filePath) as NonNullable<NonNullable<Parameters<typeof pruneAllModels>[0]>['models']>[number])
          }
        }

        let chunkSize: number | undefined

        if (options.chunk !== undefined && options.chunk !== '') {
          const parsed = Number.parseInt(String(options.chunk), 10)

          if (!Number.isFinite(parsed) || parsed <= 0) {
            await log.error(`Invalid --chunk value "${options.chunk}": expected a positive integer.`)
            process.exit(ExitCode.InvalidArgument)
          }

          chunkSize = parsed
        }

        const result = await pruneAllModels({
          ...(explicitModels ? { models: explicitModels } : {}),
          pretend: Boolean(options.pretend),
          ...(options.mass ? { mass: true } : {}),
          ...(chunkSize !== undefined ? { chunkSize } : {}),
        })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        if (result.results.length === 0) {
          log.info('No prunable models found.')
        }
        else {
          const rows = result.results.map(r => [
            cyan(r.model),
            r.table,
            String(r.pruned),
            r.pretend ? yellow('pretend') : (r.mass ? 'mass' : 'standard'),
          ])
          process.stdout.write(`${formatTable(['Model', 'Table', options.pretend ? 'Would Prune' : 'Pruned', 'Mode'], rows)}\n`)
        }

        const verb = options.pretend ? 'Would prune' : 'Pruned'
        await outro(`${verb} ${result.totalPruned} total record(s) ${dim(`across ${result.results.length} model(s)`)}`, {
          startTime: perf,
          useSeconds: true,
        })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to prune models:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'model')
}
