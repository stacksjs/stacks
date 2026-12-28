import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearProvidedValidators,
  clearRegisteredValidators,
  clearValidatorResolverCache,
  defineValidator,
  defineValidators,
  hasCustomValidatorEntry,
  isCustomValidator,
  lookupCustomValidator,
  parseValidatorSpecString,
  provideValidatorAliases,
  provideValidators,
  registerValidator,
  resolveFieldCustomValidators,
  resolveValidatorRef,
  resolveValidatorSyncRule,
  Rule,
  unregisterValidator,
} from '../src/index'

const tempDirs: string[] = []

function makeTempWorkspace(prefix: string): { projectRoot: string, defaultsRoot: string } {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(root)
  const projectRoot = join(root, 'project')
  const defaultsRoot = join(root, 'defaults')
  mkdirSync(join(projectRoot, 'app', 'Validators'), { recursive: true })
  mkdirSync(join(defaultsRoot, 'app', 'Validators'), { recursive: true })
  return { projectRoot, defaultsRoot }
}

afterEach(() => {
  Rule.useDatabaseRunner(null)
  clearProvidedValidators()
  clearRegisteredValidators()
  clearValidatorResolverCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('defineValidator & defineValidators', () => {
  it('marks custom validators with __isStacksValidator and rejects invalid definitions', () => {
    const v = defineValidator({
      name: 'AlphaOnly',
      rule: schema => schema.string().required(),
      validate: value => /^[a-z]+$/i.test(value) || 'Letters only.',
    })

    expect(isCustomValidator(v)).toBe(true)
    expect(isCustomValidator(null)).toBe(false)
    expect(isCustomValidator({ validate: () => true })).toBe(false)

    const syncRule = resolveValidatorSyncRule(v)
    expect(syncRule).toBeDefined()
    expect(syncRule!.validate('abc').valid).toBe(true)
    expect(syncRule!.validate('').valid).toBe(false)

    expect(() => defineValidator({} as any)).toThrow(TypeError)
  })

  it('preserves alias mappings via defineValidators', () => {
    const aliases = defineValidators({
      'unique-email': 'UniqueEmail',
    })
    expect(aliases['unique-email']).toBe('UniqueEmail')
  })

  it('parses bare names, parameterized specs, and colon-containing aliases', () => {
    expect(parseValidatorSpecString('UniqueEmail')).toEqual({ name: 'UniqueEmail', args: [] })
    expect(parseValidatorSpecString('Unique:publications,slug,self')).toEqual({
      name: 'Unique',
      args: ['publications', 'slug', 'self'],
    })
    expect(parseValidatorSpecString('unique:posts, slug', { unique: 'Unique' })).toEqual({
      name: 'Unique',
      args: ['posts', 'slug'],
    })
    expect(parseValidatorSpecString('auth:unique-email', { 'auth:unique-email': 'Auth/UniqueUserEmail' })).toEqual({
      name: 'Auth/UniqueUserEmail',
      args: [],
    })
    expect(() => parseValidatorSpecString('   ')).toThrow('cannot be empty')
  })
})

describe('validator discovery, override precedence, and aliases', () => {
  it('resolves app/Validators/ over defaults/app/Validators/ and programmatic overrides above both', async () => {
    const { projectRoot, defaultsRoot } = makeTempWorkspace('stacks-validators-')
    const validationEntry = join(import.meta.dir, '../src/index.ts')

    writeFileSync(
      join(defaultsRoot, 'app', 'Validators', 'SharedName.ts'),
      `import { defineValidator } from ${JSON.stringify(validationEntry)}\nexport default defineValidator({ name: 'DefaultCopy', validate: () => 'from-default' })\n`,
    )
    writeFileSync(
      join(projectRoot, 'app', 'Validators', 'SharedName.ts'),
      `import { defineValidator } from ${JSON.stringify(validationEntry)}\nexport default defineValidator({ name: 'AppCopy', validate: () => 'from-app' })\n`,
    )

    const fromApp = await lookupCustomValidator('SharedName', { projectRoot, defaultsRoot })
    expect(fromApp?.name).toBe('AppCopy')

    const programmatic = defineValidator({ name: 'ProgrammaticCopy', validate: () => true })
    registerValidator('SharedName', programmatic)
    const fromRegistry = await lookupCustomValidator('SharedName', { projectRoot, defaultsRoot })
    expect(fromRegistry?.name).toBe('ProgrammaticCopy')

    unregisterValidator('SharedName')
    const backToApp = await lookupCustomValidator('SharedName', { projectRoot, defaultsRoot })
    expect(backToApp?.name).toBe('AppCopy')
  })

  it('merges app/Validators.ts aliases over defaults/app/Validators.ts without dropping defaults', async () => {
    const { projectRoot, defaultsRoot } = makeTempWorkspace('stacks-validator-aliases-')
    const validationEntry = join(import.meta.dir, '../src/index.ts')

    writeFileSync(
      join(defaultsRoot, 'app', 'Validators', 'DefaultOne.ts'),
      `import { defineValidator } from ${JSON.stringify(validationEntry)}\nexport default defineValidator({ name: 'DefaultOne', validate: () => true })\n`,
    )
    writeFileSync(
      join(defaultsRoot, 'app', 'Validators', 'DefaultTwo.ts'),
      `import { defineValidator } from ${JSON.stringify(validationEntry)}\nexport default defineValidator({ name: 'DefaultTwo', validate: () => true })\n`,
    )
    writeFileSync(
      join(projectRoot, 'app', 'Validators', 'CustomTwo.ts'),
      `import { defineValidator } from ${JSON.stringify(validationEntry)}\nexport default defineValidator({ name: 'CustomTwo', validate: () => true })\n`,
    )
    writeFileSync(
      join(defaultsRoot, 'app', 'Validators.ts'),
      `export default { one: 'DefaultOne', two: 'DefaultTwo' }\n`,
    )
    writeFileSync(
      join(projectRoot, 'app', 'Validators.ts'),
      `export default { two: 'CustomTwo', custom: 'CustomTwo' }\n`,
    )

    const one = await lookupCustomValidator('one', { projectRoot, defaultsRoot })
    const two = await lookupCustomValidator('two', { projectRoot, defaultsRoot })
    const custom = await lookupCustomValidator('custom', { projectRoot, defaultsRoot })

    expect(one?.name).toBe('DefaultOne')
    expect(two?.name).toBe('CustomTwo')
    expect(custom?.name).toBe('CustomTwo')
  })

  it('supports nested paths, unambiguous bare names, and rejects ambiguous bare names or traversal', async () => {
    const { projectRoot, defaultsRoot } = makeTempWorkspace('stacks-validator-nested-')
    const validationEntry = join(import.meta.dir, '../src/index.ts')

    mkdirSync(join(projectRoot, 'app', 'Validators', 'Auth'), { recursive: true })
    mkdirSync(join(projectRoot, 'app', 'Validators', 'Billing'), { recursive: true })

    writeFileSync(
      join(projectRoot, 'app', 'Validators', 'Auth', 'UniqueHandle.ts'),
      `import { defineValidator } from ${JSON.stringify(validationEntry)}\nexport default defineValidator({ name: 'AuthUniqueHandle', validate: () => true })\n`,
    )
    writeFileSync(
      join(projectRoot, 'app', 'Validators', 'Auth', 'Duplicate.ts'),
      `import { defineValidator } from ${JSON.stringify(validationEntry)}\nexport default defineValidator({ name: 'AuthDuplicate', validate: () => true })\n`,
    )
    writeFileSync(
      join(projectRoot, 'app', 'Validators', 'Billing', 'Duplicate.ts'),
      `import { defineValidator } from ${JSON.stringify(validationEntry)}\nexport default defineValidator({ name: 'BillingDuplicate', validate: () => true })\n`,
    )

    expect((await lookupCustomValidator('Auth/UniqueHandle', { projectRoot, defaultsRoot }))?.name).toBe('AuthUniqueHandle')
    expect((await lookupCustomValidator('UniqueHandle', { projectRoot, defaultsRoot }))?.name).toBe('AuthUniqueHandle')

    await expect(lookupCustomValidator('Duplicate', { projectRoot, defaultsRoot })).rejects.toThrow('is ambiguous')
    expect((await lookupCustomValidator('Billing/Duplicate', { projectRoot, defaultsRoot }))?.name).toBe('BillingDuplicate')

    await expect(resolveValidatorRef('../Outside', { projectRoot, defaultsRoot })).rejects.toThrow('Unknown custom validator')
    await expect(resolveValidatorRef('DoesNotExist', { projectRoot, defaultsRoot })).rejects.toThrow('Unknown custom validator')
  })

  it('rejects validator modules that do not default-export a defineValidator() definition', async () => {
    const { projectRoot, defaultsRoot } = makeTempWorkspace('stacks-validator-bad-')
    writeFileSync(
      join(projectRoot, 'app', 'Validators', 'BrokenValidator.ts'),
      `export default { notAValidator: true }\n`,
    )

    await expect(lookupCustomValidator('BrokenValidator', { projectRoot, defaultsRoot })).rejects.toThrow('must default-export a defineValidator()')
  })

  it('distinguishes parameterized tuples from validator arrays and fails loudly on unknown array entries', async () => {
    registerValidator('ParamCheck', defineValidator({
      name: 'ParamCheck',
      parameterized: true,
      validate: () => true,
    }))
    registerValidator('PlainFirst', defineValidator({
      name: 'PlainFirst',
      validate: () => true,
    }))
    registerValidator('PlainSecond', defineValidator({
      name: 'PlainSecond',
      validate: () => true,
    }))

    const tupleResolved = await resolveValidatorRef(['ParamCheck', 'publications', 'slug'])
    expect(tupleResolved).toHaveLength(1)
    expect(tupleResolved[0]!.validator.name).toBe('ParamCheck')
    expect(tupleResolved[0]!.args).toEqual(['publications', 'slug'])

    const listResolved = await resolveValidatorRef(['PlainFirst', 'PlainSecond'])
    expect(listResolved.map(c => c.validator.name)).toEqual(['PlainFirst', 'PlainSecond'])

    await expect(resolveValidatorRef(['PlainFirst', 'TypoSecond'])).rejects.toThrow('Unknown custom validator \'TypoSecond\'')

    expect(hasCustomValidatorEntry('PlainFirst')).toBe(true)
    expect(hasCustomValidatorEntry({ validator: 'PlainFirst' })).toBe(true)
    expect(hasCustomValidatorEntry({ validators: ['PlainFirst'] })).toBe(true)
    expect(hasCustomValidatorEntry({ rule: { validate: () => ({ valid: true }) } })).toBe(false)

    const combined = await resolveFieldCustomValidators({
      validator: 'PlainFirst',
      validators: [['ParamCheck', 'posts', 'slug']],
    })
    expect(combined.map(c => c.validator.name)).toEqual(['PlainFirst', 'ParamCheck'])
    expect(combined[1]!.args).toEqual(['posts', 'slug'])
  })
})

describe('built-in Unique, Exists, and UniqueEmail validators', () => {
  it('resolves built-in validators and aliases from defaults', async () => {
    const queries: Array<{ kind: string, table: string, column: string, value: unknown, ignore?: { id: unknown, idColumn: string } }> = []
    Rule.useDatabaseRunner(async (spec) => {
      queries.push({
        kind: spec.kind,
        table: spec.table,
        column: spec.column,
        value: spec.value,
        ignore: spec.ignore,
      })
      if (spec.kind === 'unique')
        return spec.value === 'taken-slug' || spec.value === 'taken@example.com'
      if (spec.kind === 'exists')
        return spec.value === 42
      return false
    })

    // Unique via parameterized string and alias
    const [uniqueCall] = await resolveValidatorRef('unique:publications,slug,param:id')
    expect(uniqueCall!.validator.name).toBe('Unique')
    expect(await uniqueCall!.validator.validate('taken-slug', {
      field: 'slug',
      data: { slug: 'taken-slug' },
      request: { params: { id: '77' } } as any,
      args: uniqueCall!.args,
    })).toBe('The slug has already been taken.')
    expect(queries.at(-1)).toEqual({
      kind: 'unique',
      table: 'publications',
      column: 'slug',
      value: 'taken-slug',
      ignore: { id: '77', idColumn: 'id' },
    })

    // Unique with self exclusion
    const [selfCall] = await resolveValidatorRef(['Unique', 'users', 'handle', 'self'])
    expect(await selfCall!.validator.validate('fresh-handle', {
      field: 'handle',
      data: { handle: 'fresh-handle' },
      request: { user: async () => ({ id: 99 }) } as any,
      args: selfCall!.args,
    })).toBe(true)
    expect(queries.at(-1)?.ignore).toEqual({ id: 99, idColumn: 'id' })

    // Missing table throws operational error
    const [missingTableCall] = await resolveValidatorRef('Unique')
    await expect(missingTableCall!.validator.validate('abc', {
      field: 'slug',
      data: { slug: 'abc' },
      args: [],
    })).rejects.toThrow('requires a table argument')

    // Exists via alias
    const [existsCall] = await resolveValidatorRef('exists:teams,id')
    expect(await existsCall!.validator.validate(42, { field: 'team_id', data: {}, args: existsCall!.args })).toBe(true)
    expect(await existsCall!.validator.validate(999, { field: 'team_id', data: {}, args: existsCall!.args })).toBe('The selected id does not exist.')

    // UniqueEmail normalizes case/whitespace and ignores signed-in user
    const [emailCall] = await resolveValidatorRef('unique-email')
    expect(emailCall!.validator.name).toBe('UniqueEmail')
    expect(await emailCall!.validator.validate('  TAKEN@Example.com ', {
      field: 'email',
      data: {},
      request: { user: { id: 12 } } as any,
      args: [],
    })).toBe('An account with this email already exists.')
    expect(queries.at(-1)).toEqual({
      kind: 'unique',
      table: 'users',
      column: 'email',
      value: 'taken@example.com',
      ignore: { id: 12, idColumn: 'id' },
    })
  })

  it('propagates database operational errors rather than returning validation failure', async () => {
    Rule.useDatabaseRunner(async () => {
      throw new Error('ECONNREFUSED database unreachable')
    })

    const [uniqueCall] = await resolveValidatorRef('Unique:users,email')
    await expect(uniqueCall!.validator.validate('alice@example.com', {
      field: 'email',
      data: {},
      args: uniqueCall!.args,
    })).rejects.toThrow('ECONNREFUSED database unreachable')
  })

  it('detects and resolves custom validator names, tuples, and instances passed in { rule, message } (stacksjs/stacks#3760)', async () => {
    const inlineNoTransform = defineValidator<string | null>({
      name: 'NullableTimezone',
      message: 'must be an IANA time zone',
      validate: v => v === null || v === 'UTC',
    })

    expect(hasCustomValidatorEntry({ rule: 'UniqueEmail', message: 'Enter a valid email' })).toBe(true)
    expect(hasCustomValidatorEntry({ rule: inlineNoTransform, message: 'Invalid zone' })).toBe(true)
    expect(hasCustomValidatorEntry({ rule: ['Unique', 'users', 'email'], message: 'Taken' })).toBe(true)

    const [emailCall] = await resolveFieldCustomValidators({ rule: 'UniqueEmail', message: 'Enter a valid email' })
    expect(emailCall?.validator.name).toBe('UniqueEmail')

    const [tzCall] = await resolveFieldCustomValidators({ rule: inlineNoTransform, message: 'Invalid zone' })
    expect(tzCall?.validator).toBe(inlineNoTransform)

    const [tupleCall] = await resolveFieldCustomValidators({ rule: ['Unique', 'users', 'email'], message: 'Taken' })
    expect(tupleCall?.validator.name).toBe('Unique')
    expect(tupleCall?.args).toEqual(['users', 'email'])
  })

  it('resolves bundled validators, basename suffixes, ambiguity errors, and provided alias registries without disk files (stacksjs/stacks#3768)', async () => {
    const { projectRoot, defaultsRoot } = makeTempWorkspace('stacks-val-provided-')
    const opts = { projectRoot, defaultsRoot }

    const isoDate = defineValidator<string>({
      name: 'IsoDate',
      parameterized: true,
      validate: (value, ctx) => (value === '' && ctx.args.includes('allow-empty')) || /^\d{4}-\d{2}-\d{2}$/.test(value) || 'Invalid ISO date.',
    })
    const channelHandle = defineValidator<string>({
      name: 'ChannelHandle',
      validate: value => /^@[a-z0-9_]+$/.test(value) || 'Invalid handle.',
    })
    const adminSlug = defineValidator<string>({
      name: 'AdminSlug',
      validate: value => /^[a-z-]+$/.test(value) || 'Invalid admin slug.',
    })
    const blogSlug = defineValidator<string>({
      name: 'BlogSlug',
      validate: value => /^[a-z0-9-]+$/.test(value) || 'Invalid blog slug.',
    })

    provideValidators({
      'IsoDate': async () => ({ default: isoDate }),
      'Postline/ChannelHandle.ts': async () => ({ default: channelHandle }),
      'Admin/Slug': async () => ({ default: adminSlug }),
      'Blog/Slug': async () => ({ default: blogSlug }),
    })

    // Default aliases first, user aliases second (later overrides earlier), plus static maps.
    provideValidatorAliases([
      async () => ({ default: { 'iso-date': 'IsoDate', 'handle': 'Admin/Slug' } }),
      async () => ({ default: { 'handle': 'Postline/ChannelHandle' } }),
      { 'custom-date': 'IsoDate' },
    ])

    const [isoCall] = await resolveValidatorRef('iso-date:allow-empty', opts)
    expect(isoCall!.validator).toBe(isoDate)
    expect(isoCall!.args).toEqual(['allow-empty'])
    expect(await isoCall!.validator.validate('', { field: 'scheduled_at', data: {}, args: isoCall!.args })).toBe(true)

    const [customDateCall] = await resolveValidatorRef('custom-date:allow-empty', opts)
    expect(customDateCall!.validator).toBe(isoDate)
    expect(customDateCall!.args).toEqual(['allow-empty'])

    // User alias overrides default alias.
    const [handleCall] = await resolveValidatorRef('handle', opts)
    expect(handleCall!.validator).toBe(channelHandle)

    // Unique basename lookup across provided loaders when no `/` is present.
    const foundByBasename = await lookupCustomValidator('ChannelHandle', opts)
    expect(foundByBasename).toBe(channelHandle)

    // Qualified path disambiguates colliding basenames; unqualified basename throws ambiguity error.
    expect(await lookupCustomValidator('Admin/Slug', opts)).toBe(adminSlug)
    expect(await lookupCustomValidator('Blog/Slug', opts)).toBe(blogSlug)
    await expect(lookupCustomValidator('Slug', opts)).rejects.toThrow("Validator 'Slug' is ambiguous (Admin/Slug.ts, Blog/Slug.ts); use its qualified path.")
  })
})
