import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { renderStubTemplate } from './commands/stubs'

export interface ScaffoldBaseOptions {
  cwd?: string
  force?: boolean
  dryRun?: boolean
}

export interface ScaffoldResult {
  name: string
  path: string
  content: string
  written: boolean
  usedCustomStub: boolean
}

function toPascalCase(raw: string): string {
  return raw
    .replace(/\.test\.ts$/i, '')
    .replace(/\.ts$/i, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

function toKebabCase(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
}

function toConstantCase(raw: string): string {
  return toKebabCase(raw).replace(/-/g, '_').toUpperCase()
}

function toEventSlug(raw: string): string {
  const cleaned = raw.replace(/Event$/i, '')
  const words = toKebabCase(cleaned).split('-').filter(Boolean)
  if (words.length >= 2)
    return `${words[0]}:${words.slice(1).join('-')}`

  return words[0] || 'app:event'
}

/**
 * Parse a scaffold name that may include nested directories (e.g. `Billing/OrderPaid`),
 * rejecting path traversal outside the target directory.
 */
function parseScaffoldName(rawName: string, suffix = ''): { className: string, relDir: string, fileStem: string } {
  const cleaned = rawName
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.test\.ts$/i, '')
    .replace(/\.ts$/i, '')

  if (!cleaned || cleaned.split('/').some(seg => seg === '..' || seg === '.')) {
    throw new Error(`Invalid scaffold name "${rawName}".`)
  }

  const segments = cleaned.split('/').filter(Boolean)
  const rawBase = segments.pop()!
  const pascal = toPascalCase(rawBase)
  if (!pascal)
    throw new Error(`Invalid scaffold name "${rawName}".`)

  const className = suffix && !pascal.endsWith(suffix) ? `${pascal}${suffix}` : pascal
  const relDir = segments.join('/')
  return { className, relDir, fileStem: className }
}

function writeScaffoldFile(
  targetPath: string,
  content: string,
  name: string,
  usedCustomStub: boolean,
  options: ScaffoldBaseOptions,
): ScaffoldResult {
  if (options.dryRun) {
    return {
      name,
      path: targetPath,
      content,
      written: false,
      usedCustomStub,
    }
  }

  if (existsSync(targetPath) && !options.force) {
    throw new Error(`File already exists: ${targetPath}. Pass --force to overwrite.`)
  }

  mkdirSync(dirname(targetPath), { recursive: true })
  writeFileSync(targetPath, content, 'utf8')

  return {
    name,
    path: targetPath,
    content,
    written: true,
    usedCustomStub,
  }
}

export function scaffoldEvent(rawName: string, options: ScaffoldBaseOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)
  const eventName = toEventSlug(className)

  const { content, usedCustomStub } = renderStubTemplate('event', {
    Name: className,
    name: className,
    CONSTANT_NAME: toConstantCase(className),
    eventName,
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Events', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export interface ScaffoldListenerOptions extends ScaffoldBaseOptions {
  event?: string
  queued?: boolean
}

export function scaffoldListener(rawName: string, options: ScaffoldListenerOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)
  const eventName = options.event?.trim() || 'user:registered'
  const queuedBlock = options.queued
    ? '\n  shouldQueue: true,\n  queue: \'default\',\n  tries: 3,'
    : ''

  const { content, usedCustomStub } = renderStubTemplate('listener', {
    Name: className,
    name: className,
    eventName,
    Event: eventName,
    queuedBlock,
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Listeners', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export function scaffoldSeeder(rawName: string, options: ScaffoldBaseOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)

  const { content, usedCustomStub } = renderStubTemplate('seeder', {
    Name: className,
    name: className,
  }, cwd)

  const targetPath = resolve(cwd, 'database', 'seeders', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export interface ScaffoldTestOptions extends ScaffoldBaseOptions {
  unit?: boolean
}

export function scaffoldTest(rawName: string, options: ScaffoldTestOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)
  const folder = options.unit ? 'unit' : 'feature'

  const { content, usedCustomStub } = renderStubTemplate('test', {
    Name: className,
    name: className,
    suite: folder,
  }, cwd)

  const targetPath = resolve(cwd, 'tests', folder, relDir, `${fileStem}.test.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export interface ScaffoldControllerOptions extends ScaffoldBaseOptions {
  resource?: boolean
  api?: boolean
  model?: string
}

function buildControllerMethods(options: { resource?: boolean, api?: boolean, model?: string }): string {
  const modelName = options.model?.trim() ? toPascalCase(options.model.trim()) : undefined
  const reqType = modelName ? `RequestInstance<'${modelName}'>` : 'RequestInstance'

  if (options.api) {
    return [
      `  async index(_request: ${reqType}) {`,
      '    return { data: [] }',
      '  }',
      '',
      `  async store(request: ${reqType}) {`,
      '    return { created: true, url: request.url }',
      '  }',
      '',
      `  async show(request: ${reqType}) {`,
      '    return { id: request.getParam?.(\'id\') ?? null }',
      '  }',
      '',
      `  async update(request: ${reqType}) {`,
      '    return { updated: true, id: request.getParam?.(\'id\') ?? null }',
      '  }',
      '',
      `  async destroy(request: ${reqType}) {`,
      '    return { deleted: true, id: request.getParam?.(\'id\') ?? null }',
      '  }',
    ].join('\n')
  }

  if (options.resource) {
    return [
      `  async index(_request: ${reqType}) {`,
      '    return { data: [] }',
      '  }',
      '',
      `  async create(_request: ${reqType}) {`,
      '    return { view: \'create\' }',
      '  }',
      '',
      `  async store(request: ${reqType}) {`,
      '    return { created: true, url: request.url }',
      '  }',
      '',
      `  async show(request: ${reqType}) {`,
      '    return { id: request.getParam?.(\'id\') ?? null }',
      '  }',
      '',
      `  async edit(request: ${reqType}) {`,
      '    return { view: \'edit\', id: request.getParam?.(\'id\') ?? null }',
      '  }',
      '',
      `  async update(request: ${reqType}) {`,
      '    return { updated: true, id: request.getParam?.(\'id\') ?? null }',
      '  }',
      '',
      `  async destroy(request: ${reqType}) {`,
      '    return { deleted: true, id: request.getParam?.(\'id\') ?? null }',
      '  }',
    ].join('\n')
  }

  return [
    `  async handle(_request: ${reqType}) {`,
    '    return { ok: true }',
    '  }',
  ].join('\n')
}

export function scaffoldController(rawName: string, options: ScaffoldControllerOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)
  const controllerMethods = buildControllerMethods(options)

  const { content, usedCustomStub } = renderStubTemplate('controller', {
    Name: className,
    name: className,
    controllerMethods,
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Controllers', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export interface ScaffoldObserverOptions extends ScaffoldBaseOptions {
  model?: string
}

export function scaffoldObserver(rawName: string, options: ScaffoldObserverOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)
  const inferredModel = className.replace(/Observer$/i, '') || 'Model'
  const modelName = options.model?.trim() ? toPascalCase(options.model.trim()) : inferredModel

  const { content, usedCustomStub } = renderStubTemplate('observer', {
    Name: className,
    name: className,
    Model: modelName,
    model: modelName.toLowerCase(),
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Observers', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export function scaffoldRule(rawName: string, options: ScaffoldBaseOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)

  const { content, usedCustomStub } = renderStubTemplate('rule', {
    Name: className,
    name: className,
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Rules', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export function scaffoldValidator(rawName: string, options: ScaffoldBaseOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)

  const { content, usedCustomStub } = renderStubTemplate('validator', {
    Name: className,
    name: className,
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Validators', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export function scaffoldChannel(rawName: string, options: ScaffoldBaseOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)

  const { content, usedCustomStub } = renderStubTemplate('channel', {
    Name: className,
    name: className,
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Broadcasting', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export interface ScaffoldExceptionOptions extends ScaffoldBaseOptions {
  status?: number | string
}

export function scaffoldException(rawName: string, options: ScaffoldExceptionOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)

  let status = 500

  if (options.status !== undefined && options.status !== '') {
    const rawStatus = String(options.status).trim()
    const parsed = /^\d+$/.test(rawStatus) ? Number(rawStatus) : Number.NaN
    if (!Number.isInteger(parsed) || parsed < 100 || parsed > 599)
      throw new Error(`Invalid HTTP status code "${options.status}": expected an integer between 100 and 599.`)

    status = parsed
  }

  const { content, usedCustomStub } = renderStubTemplate('exception', {
    Name: className,
    name: className,
    status: String(status),
    Status: String(status),
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Exceptions', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export interface ScaffoldEnumOptions extends ScaffoldBaseOptions {
  backed?: string
}

export function scaffoldEnum(rawName: string, options: ScaffoldEnumOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)
  const backed = options.backed?.trim().toLowerCase()

  if (backed && backed !== 'string' && backed !== 'int' && backed !== 'number') {
    throw new Error(`Invalid --backed type "${options.backed}": expected "string", "int", or "number".`)
  }

  const enumMembers = backed === 'int' || backed === 'number'
    ? '  Active = 1,\n  Inactive = 0,'
    : '  Active = \'active\',\n  Inactive = \'inactive\','

  const { content, usedCustomStub } = renderStubTemplate('enum', {
    Name: className,
    name: className,
    enumMembers,
    backed: backed || 'string',
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Enums', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export function scaffoldCast(rawName: string, options: ScaffoldBaseOptions = {}): ScaffoldResult {
  const cwd = options.cwd ?? process.cwd()
  const { className, relDir, fileStem } = parseScaffoldName(rawName)

  const { content, usedCustomStub } = renderStubTemplate('cast', {
    Name: className,
    name: className,
  }, cwd)

  const targetPath = resolve(cwd, 'app', 'Casts', relDir, `${fileStem}.ts`)
  return writeScaffoldFile(targetPath, content, className, usedCustomStub, options)
}

export function relativeScaffoldPath(filePath: string, cwd: string = process.cwd()): string {
  const normalizedCwd = resolve(cwd)
  const prefix = `${normalizedCwd}${join('/', '')}`
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath
}
