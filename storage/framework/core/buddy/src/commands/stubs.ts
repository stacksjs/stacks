import type { CLI } from '@stacksjs/types'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { formatTable, intro, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

export const STUB_NAMES = [
  'model',
  'action',
  'job',
  'event',
  'listener',
  'policy',
  'observer',
  'rule',
  'validator',
  'cast',
  'exception',
  'enum',
  'seeder',
  'test',
  'controller',
  'channel',
] as const

export type StubName = (typeof STUB_NAMES)[number]

export const DEFAULT_STUBS: Record<StubName, string> = {
  model: `import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: '{{Name}}',
  table: '{{table}}',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    useTimestamps: true,
  },

  attributes: {
    name: {
      fillable: true,
      validation: {
        rule: schema.string().min(1).max(255),
      },
    },
  },
} as const)
`,
  action: `import { Action } from '@stacksjs/actions'
import type { RequestInstance } from '@stacksjs/types'

export default new Action({
  name: '{{Name}}',
  description: '{{Name}} action',
  method: 'GET',

  async handle(request: RequestInstance) {
    return { ok: true, action: '{{Name}}', url: request.url }
  },
})
`,
  job: `import { Job } from '@stacksjs/queue'

export default new Job({
  name: '{{Name}}',
  description: '{{Name}} background job',
  queue: '{{queue}}',
  tries: {{tries}},
  backoff: {{backoff}},

  async handle(payload: Record<string, unknown>) {
    return payload
  },
})
`,
  event: `import { dispatch } from '@stacksjs/events'

export interface {{Name}}Payload {
  [key: string]: unknown
}

export const {{CONSTANT_NAME}}_EVENT = '{{eventName}}' as const

export class {{Name}} {
  static readonly eventName = {{CONSTANT_NAME}}_EVENT

  constructor(public readonly payload: {{Name}}Payload) {}

  dispatch(): void {
    dispatch({{Name}}.eventName as never, this.payload as never)
  }

  static dispatch(payload: {{Name}}Payload): void {
    new {{Name}}(payload).dispatch()
  }
}

export default {{Name}}
`,
  listener: `import { defineListener } from '@stacksjs/events'

export default defineListener({
  name: '{{Name}}',
  listensTo: '{{eventName}}' as never,{{queuedBlock}}
  async handle(payload) {
    // Handle the {{eventName}} event
    void payload
  },
})
`,
  policy: `export default class {{Name}} {
  viewAny(user: { id: number | string } | null): boolean {
    return Boolean(user)
  }

  view(user: { id: number | string } | null, _model: unknown): boolean {
    return Boolean(user)
  }

  create(user: { id: number | string } | null): boolean {
    return Boolean(user)
  }

  update(user: { id: number | string } | null, _model: unknown): boolean {
    return Boolean(user)
  }

  delete(user: { id: number | string } | null, _model: unknown): boolean {
    return Boolean(user)
  }
}
`,
  observer: `export interface {{Model}}ObserverRecord {
  id?: number | string
  [key: string]: unknown
}

export class {{Name}} {
  creating(_model: {{Model}}ObserverRecord): void | boolean | Promise<void | boolean> {}

  created(_model: {{Model}}ObserverRecord): void | Promise<void> {}

  updating(_model: {{Model}}ObserverRecord): void | boolean | Promise<void | boolean> {}

  updated(_model: {{Model}}ObserverRecord): void | Promise<void> {}

  deleting(_model: {{Model}}ObserverRecord): void | boolean | Promise<void | boolean> {}

  deleted(_model: {{Model}}ObserverRecord): void | Promise<void> {}
}

export default new {{Name}}()
`,
  rule: `export interface ValidationRuleResult {
  valid: boolean
  message?: string
}

export class {{Name}} {
  passes(value: unknown, _attribute?: string): boolean | Promise<boolean> {
    return value !== undefined && value !== null && value !== ''
  }

  message(attribute = 'field'): string {
    return \`The \${attribute} failed {{Name}} validation.\`
  }

  async validate(value: unknown, attribute = 'field'): Promise<ValidationRuleResult> {
    const valid = await this.passes(value, attribute)
    return valid ? { valid: true } : { valid: false, message: this.message(attribute) }
  }
}

export default {{Name}}
`,
  validator: `import { defineValidator } from '@stacksjs/validation'

export default defineValidator({
  name: '{{Name}}',
  rule: schema => schema.string().trim().min(1).required(),

  async validate(value, { field, data, request, args }) {
    void field
    void data
    void request
    void args

    if (!value)
      return 'The {{name}} value is invalid.'

    return true
  },
})
`,
  cast: `import type { CastsAttributes } from '@stacksjs/orm'

export class {{Name}}<TValue = unknown> implements CastsAttributes<TValue, TValue> {
  get(_model: unknown, _key: string, value: unknown, _attributes: Record<string, unknown>): TValue {
    return value as TValue
  }

  set(_model: unknown, _key: string, value: TValue, _attributes: Record<string, unknown>): unknown {
    return value
  }
}

export default {{Name}}
`,
  exception: `import { HttpError } from '@stacksjs/error-handling'

export class {{Name}} extends HttpError {
  constructor(message = '{{Name}}', details?: unknown) {
    super({{status}}, message, details)
    this.name = '{{Name}}'
  }

  report(): void {
    // Report or log this exception when needed
  }

  render(_request?: Request): Response {
    return Response.json(
      {
        error: this.name,
        message: this.message,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
      { status: this.status },
    )
  }
}

export default {{Name}}
`,
  enum: `export enum {{Name}} {
{{enumMembers}}
}

export type {{Name}}Value = \`\${{{Name}}}\`

export default {{Name}}
`,
  seeder: `import { Seeder } from '@stacksjs/database'

export default class {{Name}} extends Seeder {
  async run(): Promise<void> {
    // Seed application records here
  }
}
`,
  test: `import { describe, expect, it } from 'bun:test'

describe('{{Name}}', () => {
  it('works as expected', () => {
    expect(true).toBe(true)
  })
})
`,
  controller: `import { Controller } from '@stacksjs/server'
import type { RequestInstance } from '@stacksjs/types'

export default class {{Name}} extends Controller {
{{controllerMethods}}
}
`,
  channel: `export interface ChannelUser {
  id: number | string
  name?: string
  [key: string]: unknown
}

export class {{Name}} {
  /**
   * Authenticate the user's access to the channel.
   * Return true for private channels, or a user payload object for presence channels.
   */
  join(user: ChannelUser | null, ..._params: string[]): boolean | Record<string, unknown> | Promise<boolean | Record<string, unknown>> {
    if (!user)
      return false

    return {
      id: user.id,
      ...(user.name ? { name: user.name } : {}),
    }
  }
}

export default new {{Name}}()
`,
}

export interface PublishStubsOptions {
  cwd?: string
  outputDir?: string
  force?: boolean
}

export interface PublishStubsResult {
  outputDir: string
  published: string[]
  skipped: string[]
}

export function resolveStubOutputDir(cwd: string = process.cwd(), outputDir?: string): string {
  const rawOutput = outputDir?.trim() || 'stubs'
  return isAbsolute(rawOutput) ? rawOutput : resolve(cwd, rawOutput)
}

export interface StubListingEntry {
  name: StubName
  file: string
  published: boolean
  path: string
}

export function listStubs(options: { cwd?: string, outputDir?: string } = {}): { outputDir: string, stubs: StubListingEntry[] } {
  const outputDir = resolveStubOutputDir(options.cwd ?? process.cwd(), options.outputDir)
  return {
    outputDir,
    stubs: STUB_NAMES.map((name) => {
      const filePath = join(outputDir, `${name}.stub`)
      return {
        name,
        file: `${name}.stub`,
        published: existsSync(filePath),
        path: filePath,
      }
    }),
  }
}

/**
 * Publish customizable `.stub` generator templates into `stubs/` (or `--output`).
 */
export function publishStubs(options: PublishStubsOptions = {}): PublishStubsResult {
  const outputDir = resolveStubOutputDir(options.cwd ?? process.cwd(), options.outputDir)

  mkdirSync(outputDir, { recursive: true })

  const published: string[] = []
  const skipped: string[] = []

  for (const name of STUB_NAMES) {
    const filePath = join(outputDir, `${name}.stub`)
    if (existsSync(filePath) && !options.force) {
      skipped.push(filePath)
      continue
    }
    writeFileSync(filePath, DEFAULT_STUBS[name], 'utf8')
    published.push(filePath)
  }

  return {
    outputDir,
    published,
    skipped,
  }
}

/**
 * Resolve a stub template from `<cwd>/stubs/<type>.stub` when published by the
 * application, falling back to the built-in default template, and interpolate
 * `{{placeholder}}` variables.
 */
export function renderStubTemplate(
  stubName: StubName,
  vars: Record<string, string>,
  cwd: string = process.cwd(),
): { content: string, usedCustomStub: boolean } {
  const customPath = join(cwd, 'stubs', `${stubName}.stub`)
  const usedCustomStub = existsSync(customPath)
  const template = usedCustomStub
    ? readFileSync(customPath, 'utf8')
    : DEFAULT_STUBS[stubName]

  let rendered = template
  for (const [key, value] of Object.entries(vars)) {
    rendered = rendered.replaceAll(`{{${key}}}`, value)
  }

  return { content: rendered, usedCustomStub }
}

export function stubs(buddy: CLI): void {
  buddy
    .command('stub:publish', 'Publish customizable code-generator stub templates into stubs/')
    .option('--output <path>', 'Directory to publish stub templates into (default: stubs)')
    .option('--force', 'Overwrite any existing stub files', { default: false })
    .option('--list', 'List available stub templates and whether each is published', { default: false })
    .option('--json', 'Output publish result as JSON', { default: false })
    .example('buddy stub:publish')
    .example('buddy stub:publish --list')
    .example('buddy stub:publish --force')
    .example('buddy stub:publish --output resources/stubs')
    .action(async (options: { output?: string, force?: boolean, list?: boolean, json?: boolean }) => {
      if (options.list) {
        const listing = listStubs({ outputDir: options.output })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(listing, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        const rows = listing.stubs.map(entry => [
          entry.name,
          entry.file,
          entry.published ? 'published' : 'default',
        ])
        process.stdout.write(`${formatTable(['Stub', 'File', 'Status'], rows)}\n`)
        process.exit(ExitCode.Success)
      }

      const perf = options.json ? undefined : await intro('buddy stub:publish')

      try {
        const result = publishStubs({
          outputDir: options.output || undefined,
          force: Boolean(options.force),
        })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(`Published ${result.published.length} stub template(s) into ${result.outputDir}`)
        if (result.skipped.length > 0)
          log.info(`Skipped ${result.skipped.length} existing stub(s). Pass --force to overwrite.`)
        if (result.outputDir !== resolveStubOutputDir())
          log.warn('The generators read stubs/ in your project. Move the templates there for them to take effect.')

        await outro('Stubs published successfully', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to publish stubs:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'stub')
}
