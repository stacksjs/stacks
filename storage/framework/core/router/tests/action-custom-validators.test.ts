import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Action } from '@stacksjs/actions'
import { config, createRequestContext, FORM_FLASH_COOKIE, openFormFlash, overridesReady } from '@stacksjs/config'
import {
  clearRegisteredValidators,
  clearValidatorResolverCache,
  defineValidator,
  registerValidator,
  Rule,
  schema,
} from '@stacksjs/validation'
import { createStacksRouter, validateActionPayload } from '../src/index'

await overridesReady

const KEY = 'base64:custom-validator-router-test-key'
const app = config.app as { key?: string }
let keyBefore: string | undefined

beforeAll(() => {
  keyBefore = app.key
  app.key = KEY
})

afterAll(() => {
  app.key = keyBefore
})

afterEach(() => {
  Rule.useDatabaseRunner(null)
  clearRegisteredValidators()
  clearValidatorResolverCache()
})

function jsonPost(url: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function jsonPatch(url: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function browserFormPost(url: string, fields: string, referer = 'http://localhost/signup'): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'origin': 'http://localhost',
      referer,
      'sec-fetch-site': 'same-origin',
    },
    body: fields,
  })
}

describe('Action.validations custom validators', () => {
  it('supports string name, alias, parameterized string, parameterized tuple, array, combined object, and inline validator', async () => {
    Rule.useDatabaseRunner(async (spec) => {
      if (spec.kind === 'unique' && spec.table === 'users' && spec.column === 'email')
        return spec.value === 'taken@example.com'
      if (spec.kind === 'unique' && spec.table === 'publications' && spec.column === 'slug')
        return spec.value === 'taken-slug'
      if (spec.kind === 'exists' && spec.table === 'teams' && spec.column === 'id')
        return spec.value === 10
      return false
    })

    registerValidator('NoReservedHandle', defineValidator<string>({
      name: 'NoReservedHandle',
      validate: value => value !== 'admin' || 'That handle is reserved.',
    }))
    registerValidator('AlphaHandle', defineValidator<string>({
      name: 'AlphaHandle',
      validate: value => /^[a-z0-9-]+$/i.test(value) || 'Handle may only contain letters, numbers, and dashes.',
    }))

    let capturedValidated: Record<string, unknown> | undefined
    let capturedSafe: Record<string, unknown> | undefined
    const inlineValidator = defineValidator({
      name: 'EvenCount',
      rule: s => s.number().required(),
      validate: value => value % 2 === 0 || 'Count must be even.',
    })

    const action = new Action({
      name: 'CreatePublication',
      skipCsrf: true,
      validations: {
        email: 'UniqueEmail',
        slug: 'Unique:publications,slug',
        team_id: ['Exists', 'teams', 'id'],
        handle: ['NoReservedHandle', 'AlphaHandle'],
        title: { rule: schema.string().min(3).required(), validator: 'NoReservedHandle' },
        count: inlineValidator,
      },
      async handle(request: any) {
        capturedValidated = request.getValidated()
        capturedSafe = request.safe().all()
        return { ok: true, validated: capturedValidated }
      },
    })

    const router = createStacksRouter()
    router.post('/api/publications', action as any)

    // Invalid payload collects ALL custom validator errors across fields before handle() runs
    const badRes = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/publications', {
      email: 'taken@example.com',
      slug: 'taken-slug',
      team_id: 999,
      handle: 'admin',
      title: 'admin',
      count: 3,
    }))
    expect(badRes.status).toBe(422)
    const badJson = await badRes.json() as { success: boolean, errors: Record<string, string[]> }
    expect(badJson.success).toBe(false)
    expect(badJson.errors.email).toEqual(['An account with this email already exists.'])
    expect(badJson.errors.slug).toEqual(['The slug has already been taken.'])
    expect(badJson.errors.team_id).toEqual(['The selected id does not exist.'])
    expect(badJson.errors.handle).toEqual(['That handle is reserved.'])
    expect(badJson.errors.title).toEqual(['That handle is reserved.'])
    expect(badJson.errors.count).toEqual(['Count must be even.'])
    expect(capturedValidated).toBeUndefined()

    // Valid payload reaches handle() with cleaned validated values
    const okRes = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/publications', {
      email: 'fresh@example.com',
      slug: 'fresh-slug',
      team_id: 10,
      handle: 'stacks-team',
      title: 'Stacks Weekly',
      count: 4,
      ignored_extra: 'drop-me',
    }))
    expect(okRes.status).toBe(200)
    expect(capturedValidated).toEqual({
      email: 'fresh@example.com',
      slug: 'fresh-slug',
      team_id: 10,
      handle: 'stacks-team',
      title: 'Stacks Weekly',
      count: 4,
    })
    expect(capturedSafe).toEqual(capturedValidated)
  })

  it('runs all sync schema rules across every field before invoking any custom async validate()', async () => {
    let asyncCalls = 0
    registerValidator('SlowCheck', defineValidator({
      name: 'SlowCheck',
      rule: s => s.string().email().required(),
      async validate() {
        asyncCalls++
        return true
      },
    }))

    const action = new Action({
      name: 'SyncFirst',
      skipCsrf: true,
      validations: {
        email: 'SlowCheck',
        age: { rule: schema.number().min(18).required() },
      },
      async handle() {
        return { ok: true }
      },
    })

    const router = createStacksRouter()
    router.post('/api/sync-first', action as any)

    // Email is valid format, but age fails sync validation -> SlowCheck.validate() must NOT run
    const res1 = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/sync-first', {
      email: 'alice@example.com',
      age: 12,
    }))
    expect(res1.status).toBe(422)
    expect(asyncCalls).toBe(0)

    // Email fails SlowCheck's own sync rule -> SlowCheck.validate() must NOT run
    const res2 = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/sync-first', {
      email: 'not-an-email',
      age: 25,
    }))
    expect(res2.status).toBe(422)
    expect(asyncCalls).toBe(0)

    // Both sync rules pass -> SlowCheck.validate() runs once
    const res3 = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/sync-first', {
      email: 'alice@example.com',
      age: 25,
    }))
    expect(res3.status).toBe(200)
    expect(asyncCalls).toBe(1)
  })

  it('skips async validators on omitted PATCH fields unless runWhenEmpty is true', async () => {
    const calls: string[] = []
    registerValidator('OptionalUnique', defineValidator<string, false>({
      name: 'OptionalUnique',
      required: false,
      async validate(val) {
        calls.push(`optional:${val}`)
        return val !== 'taken' || 'Already taken.'
      },
    }))
    registerValidator('AlwaysRuns', defineValidator<string | undefined, false>({
      name: 'AlwaysRuns',
      required: false,
      runWhenEmpty: true,
      async validate(val) {
        calls.push(`always:${String(val)}`)
        return val === 'allow-empty' ? true : (val ? true : 'Cannot stay empty.')
      },
    }))
    Rule.useDatabaseRunner(async () => {
      calls.push('unique-email-db')
      return true
    })

    const action = new Action({
      name: 'PatchProfile',
      skipCsrf: true,
      validations: {
        // Optional outer rule wrapping UniqueEmail: omitted email must skip UniqueEmail!
        email: { rule: schema.string().email(), validator: 'UniqueEmail' },
        slug: 'OptionalUnique',
        bio: { rule: schema.string() },
      },
      async handle(request: any) {
        return { validated: request.getValidated() }
      },
    })

    const router = createStacksRouter()
    router.patch('/api/profile', action as any)

    const okPatch = await router.bunRouter.handleRequest(jsonPatch('http://localhost/api/profile', {
      bio: 'Updated bio only',
    }))
    expect(okPatch.status).toBe(200)
    expect(calls).toEqual([])

    // When email IS supplied on PATCH, UniqueEmail runs and rejects
    const conflictPatch = await router.bunRouter.handleRequest(jsonPatch('http://localhost/api/profile', {
      email: 'taken@example.com',
    }))
    expect(conflictPatch.status).toBe(422)
    expect(calls).toEqual(['unique-email-db'])

    // runWhenEmpty: true executes even when omitted
    const emptyCheckAction = new Action({
      name: 'PatchAlways',
      skipCsrf: true,
      validations: {
        code: 'AlwaysRuns',
      },
      async handle() {
        return { ok: true }
      },
    })
    router.patch('/api/always', emptyCheckAction as any)
    const emptyRes = await router.bunRouter.handleRequest(jsonPatch('http://localhost/api/always', {}))
    expect(emptyRes.status).toBe(422)
    expect(calls).toContain('always:undefined')
  })

  it('passes cross-field data, request context, and applies explicit transform() to getValidated() and safe()', async () => {
    let seenData: Record<string, unknown> | undefined
    let seenParamId: string | undefined

    registerValidator('NormalizedSlug', defineValidator({
      name: 'NormalizedSlug',
      rule: s => s.string().required(),
      transform: value => value.trim().toLowerCase().replace(/\s+/g, '-'),
      async validate(value, { data, request }) {
        seenData = { ...data }
        seenParamId = request?.params?.id
        if (value === data.forbidden)
          return 'Slug cannot match forbidden value.'
        return true
      },
    }))

    let validated: Record<string, unknown> | undefined
    let safe: Record<string, unknown> | undefined
    const action = new Action({
      name: 'UpdatePost',
      skipCsrf: true,
      validations: {
        slug: 'NormalizedSlug',
        forbidden: { rule: schema.string() },
      },
      async handle(request: any) {
        validated = request.getValidated()
        safe = request.safe().all()
        return { validated }
      },
    })

    const router = createStacksRouter()
    router.post('/api/posts/{id}', action as any)

    const res = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/posts/42', {
      slug: '  Hello World  ',
      forbidden: 'other',
    }))
    expect(res.status).toBe(200)
    expect(seenParamId).toBe('42')
    expect(seenData?.slug).toBe('hello-world')
    expect(validated).toEqual({ slug: 'hello-world', forbidden: 'other' })
    expect(safe).toEqual({ slug: 'hello-world', forbidden: 'other' })
  })

  it('answers HTML browser forms with 303 + flash cookie and supports validationResponse and Precognition', async () => {
    registerValidator('TakenEmail', defineValidator({
      name: 'TakenEmail',
      rule: s => s.string().email().required(),
      async validate(value) {
        return value === 'taken@example.com' ? 'Email already registered.' : true
      },
    }))

    let handleRuns = 0
    const action = new Action({
      name: 'RegisterUser',
      skipCsrf: true,
      validations: {
        email: 'TakenEmail',
        name: { rule: schema.string().min(2).required() },
      },
      async handle() {
        handleRuns++
        return { ok: true }
      },
    })

    const router = createStacksRouter()
    router.post('/signup', action as any)

    // 1. HTML form refusal redirects 303 with signed flash cookie
    const formRes = await router.bunRouter.handleRequest(browserFormPost('http://localhost/signup', 'email=taken%40example.com&name=Ada'))
    expect(formRes.status).toBe(303)
    expect(formRes.headers.get('location')).toBe('/signup')
    const setCookie = formRes.headers.get('set-cookie') ?? ''
    expect(setCookie.startsWith(`${FORM_FLASH_COOKIE}=`)).toBe(true)
    const token = setCookie.slice(FORM_FLASH_COOKIE.length + 1, setCookie.indexOf(';'))
    const flash = openFormFlash(token, KEY, '/signup')!
    expect(flash.errors.email).toEqual(['Email already registered.'])
    expect(flash.old.email).toBe('taken@example.com')

    const page = createRequestContext(() => ({ path: '/signup', cookies: { [FORM_FLASH_COOKIE]: token } }), () => KEY)
    expect(page.error('email')).toBe('Email already registered.')
    expect(page.old('email')).toBe('taken@example.com')

    // 2. Precognition valid & invalid without executing handle()
    const precogBad = await router.bunRouter.handleRequest(jsonPost(
      'http://localhost/signup',
      { email: 'taken@example.com', name: 'Ada' },
      { 'precognition': 'true', 'precognition-validate-only': 'email' },
    ))
    expect(precogBad.status).toBe(422)
    const precogBadBody = await precogBad.json() as { errors: Record<string, string[]> }
    expect(precogBadBody.errors.email).toEqual(['Email already registered.'])

    const precogGood = await router.bunRouter.handleRequest(jsonPost(
      'http://localhost/signup',
      { email: 'fresh@example.com', name: 'A' }, // name invalid, but Validate-Only only checks email!
      { 'precognition': 'true', 'precognition-validate-only': 'email' },
    ))
    expect(precogGood.status).toBe(204)
    expect(precogGood.headers.get('Precognition')).toBe('true')
    expect(precogGood.headers.get('Precognition-Success')).toBe('true')
    expect(handleRuns).toBe(0)

    // 3. Custom action.validationResponse override
    const customResponseAction = new Action({
      name: 'CustomRefusal',
      skipCsrf: true,
      validations: { email: 'TakenEmail' },
      validationResponse: errors => Response.json({ custom: true, errors }, { status: 400 }),
      async handle() {
        return { ok: true }
      },
    })
    router.post('/api/custom-refusal', customResponseAction as any)
    const customRes = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/custom-refusal', { email: 'taken@example.com' }))
    expect(customRes.status).toBe(400)
    expect(await customRes.json()).toMatchObject({ custom: true, errors: { email: ['Email already registered.'] } })
  })

  it('propagates operational errors thrown inside custom validate() as 500 instead of 422', async () => {
    registerValidator('ExplodingDb', defineValidator({
      name: 'ExplodingDb',
      rule: s => s.string().required(),
      async validate() {
        throw new Error('database connection reset')
      },
    }))

    const action = new Action({
      name: 'OpError',
      skipCsrf: true,
      validations: { email: 'ExplodingDb' },
      async handle() {
        return { ok: true }
      },
    })

    const router = createStacksRouter()
    router.post('/api/op-error', action as any)

    const res = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/op-error', { email: 'a@b.com' }))
    expect(res.status).toBe(500)
  })

  it('supports non-HTTP validateActionPayload() with request === undefined', async () => {
    let seenRequest: unknown = 'sentinel'
    registerValidator('EventEmail', defineValidator({
      name: 'EventEmail',
      rule: s => s.string().email().required(),
      transform: v => v.trim().toLowerCase(),
      async validate(v, ctx) {
        seenRequest = ctx.request
        return v === 'blocked@example.com' ? 'Blocked domain.' : true
      },
    }))

    const passed = await validateActionPayload({ email: 'USER@Example.com' }, { email: 'EventEmail' })
    expect(passed.valid).toBe(true)
    expect(passed.validated).toEqual({ email: 'user@example.com' })
    expect(seenRequest).toBeUndefined()

    const failed = await validateActionPayload({ email: 'blocked@example.com' }, { email: 'EventEmail' })
    expect(failed.valid).toBe(false)
    expect(failed.errors).toEqual({ email: ['Blocked domain.'] })
  })

  it('supports custom validators in explicit request.validate() while rejecting Laravel pipe strings', async () => {
    registerValidator('MustBeStacks', defineValidator({
      name: 'MustBeStacks',
      rule: s => s.string().required(),
      validate: value => value === 'stacks' || 'Must equal stacks.',
    }))

    const action = new Action({
      name: 'ManualValidate',
      skipCsrf: true,
      async handle(request: any) {
        await request.validate({ name: 'MustBeStacks' })
        return { ok: true }
      },
    })

    const pipeAction = new Action({
      name: 'PipeStringRejected',
      skipCsrf: true,
      async handle(request: any) {
        await request.validate({ email: 'required|email' })
        return { ok: true }
      },
    })

    const router = createStacksRouter()
    router.post('/api/manual-validate', action as any)
    router.post('/api/pipe-rejected', pipeAction as any)

    const failRes = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/manual-validate', { name: 'other' }))
    expect(failRes.status).toBe(422)
    const failBody = await failRes.json() as { errors: Record<string, string[]> }
    expect(failBody.errors.name).toEqual(['Must equal stacks.'])

    const okRes = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/manual-validate', { name: 'stacks' }))
    expect(okRes.status).toBe(200)

    const pipeRes = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/pipe-rejected', { email: 'a@b.com' }))
    expect(pipeRes.status).toBe(500)
  })

  it('runs built-in domain validators with transforms and optional PATCH semantics over HTTP', async () => {
    let captured: Record<string, unknown> | undefined
    const createStore = new Action({
      name: 'CreateStorefront',
      skipCsrf: true,
      validations: {
        slug: 'slug:3,40',
        webhook_url: 'safe-url:https,public',
        timezone: 'timezone',
        currency: 'currency-code:USD,EUR',
        external_id: 'uuid:4',
        price_cents: 'minor-units:positive',
      },
      async handle(request: any) {
        captured = request.getValidated()
        return { ok: true, validated: captured }
      },
    })

    const patchStore = new Action({
      name: 'PatchStorefront',
      skipCsrf: true,
      validations: {
        slug: { rule: schema.string(), validator: 'slug' },
        price_cents: { rule: schema.number(), validator: 'minor-units' },
      },
      async handle(request: any) {
        return { validated: request.getValidated() }
      },
    })

    const router = createStacksRouter()
    router.post('/api/storefronts', createStore as any)
    router.patch('/api/storefronts', patchStore as any)

    const invalid = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/storefronts', {
      slug: 'Bad Slug!',
      webhook_url: 'https://127.0.0.1/internal',
      timezone: 'Mars/Olympus',
      currency: 'JPY',
      external_id: 'not-a-uuid',
      price_cents: 19.99,
    }))
    expect(invalid.status).toBe(422)
    const invalidJson = await invalid.json() as { errors: Record<string, string[]> }
    expect(invalidJson.errors.slug?.[0]).toContain('lowercase letters')
    expect(invalidJson.errors.webhook_url?.[0]).toContain('public host')
    expect(invalidJson.errors.timezone?.[0]).toContain('IANA timezone')
    expect(invalidJson.errors.currency?.[0]).toContain('USD, EUR')
    expect(invalidJson.errors.external_id?.[0]).toContain('UUIDv4')
    expect(invalidJson.errors.price_cents?.[0]).toContain('whole integer')

    const valid = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/storefronts', {
      slug: '  Acme-Shop  ',
      webhook_url: '  https://hooks.example.com/events  ',
      timezone: '  Asia/Manila ',
      currency: ' usd ',
      external_id: ' 550E8400-E29B-41D4-A716-446655440000 ',
      price_cents: 2500,
    }))
    expect(valid.status).toBe(200)
    expect(captured).toEqual({
      slug: 'acme-shop',
      webhook_url: 'https://hooks.example.com/events',
      timezone: 'Asia/Manila',
      currency: 'USD',
      external_id: '550e8400-e29b-41d4-a716-446655440000',
      price_cents: 2500,
    })

    const patchOk = await router.bunRouter.handleRequest(jsonPatch('http://localhost/api/storefronts', {
      price_cents: 0,
    }))
    expect(patchOk.status).toBe(200)
    expect(await patchOk.json()).toEqual({ validated: { price_cents: 0 } })
  })

  it('executes custom validators passed in { rule, message } without silently skipping (stacksjs/stacks#3760, #3761)', async () => {
    Rule.useDatabaseRunner(async (spec) => {
      if (spec.kind === 'unique' && spec.table === 'users' && spec.column === 'email')
        return spec.value === 'taken@example.com'
      if (spec.kind === 'unique' && spec.table === 'publications' && spec.column === 'slug')
        return spec.value === 'taken-slug'
      return false
    })

    // #3761: validateActionPayload is exported directly from @stacksjs/router root
    expect(typeof validateActionPayload).toBe('function')

    // #3760 case 1: string validator name in { rule, message }
    const badFormat = await validateActionPayload(
      { email: 'not-an-email' },
      { email: { rule: 'UniqueEmail', message: 'Enter a valid email' } },
    )
    expect(badFormat).toEqual({
      valid: false,
      errors: { email: ['Enter a valid email'] },
      validated: {},
    })

    const takenEmail = await validateActionPayload(
      { email: 'taken@example.com' },
      { email: { rule: 'UniqueEmail', message: 'Enter a valid email' } },
    )
    expect(takenEmail).toEqual({
      valid: false,
      errors: { email: ['Enter a valid email'] },
      validated: {},
    })

    const goodEmail = await validateActionPayload(
      { email: 'fresh@example.com' },
      { email: { rule: 'UniqueEmail', message: 'Enter a valid email' } },
    )
    expect(goodEmail).toEqual({
      valid: true,
      errors: {},
      validated: { email: 'fresh@example.com' },
    })

    // #3760 case 2: imported validator object without transform in { rule, message }
    const TimeZone = defineValidator<string | null>({
      name: 'TimeZone',
      message: 'must be an IANA time zone',
      validate: v => v === null || (typeof v === 'string' && v === 'UTC'),
    })
    const badTz = await validateActionPayload(
      { tz: 'Nowhere' },
      { tz: { rule: TimeZone, message: 'Pick a real zone' } },
    )
    expect(badTz).toEqual({
      valid: false,
      errors: { tz: ['Pick a real zone'] },
      validated: {},
    })

    const nullTz = await validateActionPayload(
      { tz: null },
      { tz: { rule: TimeZone, message: 'Pick a real zone' } },
    )
    expect(nullTz).toEqual({
      valid: true,
      errors: {},
      validated: { tz: null },
    })

    // #3760 case 3: tuple in { rule, message } and HTTP Action.validations parity
    const action = new Action({
      name: 'ObjectRuleCustomValidators',
      skipCsrf: true,
      validations: {
        email: { rule: 'UniqueEmail', message: 'Enter a valid email' },
        tz: { rule: TimeZone, message: 'Pick a real zone' },
        slug: { rule: ['Unique', 'publications', 'slug'] as const, message: 'Slug already taken' },
      },
      async handle(request: any) {
        return { validated: request.getValidated() }
      },
    })
    const router = createStacksRouter()
    router.post('/api/object-rule-validators', action as any)

    const httpBad = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/object-rule-validators', {
      email: 'taken@example.com',
      tz: 'Nowhere',
      slug: 'taken-slug',
    }))
    expect(httpBad.status).toBe(422)
    expect(await httpBad.json()).toMatchObject({
      success: false,
      errors: {
        email: ['Enter a valid email'],
        tz: ['Pick a real zone'],
        slug: ['Slug already taken'],
      },
    })

    const httpOk = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/object-rule-validators', {
      email: 'ok@example.com',
      tz: 'UTC',
      slug: 'fresh-slug',
    }))
    expect(httpOk.status).toBe(200)
    expect(await httpOk.json()).toEqual({
      validated: { email: 'ok@example.com', tz: 'UTC', slug: 'fresh-slug' },
    })

    // Unknown string validator or invalid non-rule in { rule } fails loudly instead of passing
    await expect(validateActionPayload(
      { email: 'a@b.com' },
      { email: { rule: 'DoesNotExist' as any, message: 'Bad' } },
    )).rejects.toThrow('Unknown custom validator')
    await expect(validateActionPayload(
      { email: 'a@b.com' },
      { email: { rule: 123 as any, message: 'Bad' } },
    )).rejects.toThrow('Invalid rule for "email"')
  })

  it('runs built-in E164Phone, Domain, IpAddress, IsoDate, HexColor, and Handle validators end-to-end over HTTP', async () => {
    const action = new Action({
      name: 'CreateTenantProfile',
      skipCsrf: true,
      validations: {
        phone: 'e164-phone:1,44',
        domain: 'domain:public',
        ip: 'ip-address:v4,public',
        launch_date: 'iso-date:2020-01-01,2035-12-31',
        brand_color: 'hex-color:6',
        handle: 'handle:3,24',
      },
      async handle(request: any) {
        return { validated: request.getValidated() }
      },
    })

    const router = createStacksRouter()
    router.post('/api/tenant-profile', action as any)

    const badRes = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/tenant-profile', {
      phone: '415-555-2671',
      domain: 'db.internal',
      ip: '127.0.0.1',
      launch_date: '2025-02-29',
      brand_color: '#fff',
      handle: '__invalid__',
    }))
    expect(badRes.status).toBe(422)
    const badBody = await badRes.json() as { errors: Record<string, string[]> }
    expect(badBody.errors.phone?.length).toBeGreaterThan(0)
    expect(badBody.errors.domain?.length).toBeGreaterThan(0)
    expect(badBody.errors.ip?.length).toBeGreaterThan(0)
    expect(badBody.errors.launch_date?.length).toBeGreaterThan(0)
    expect(badBody.errors.brand_color?.length).toBeGreaterThan(0)
    expect(badBody.errors.handle?.length).toBeGreaterThan(0)

    const okRes = await router.bunRouter.handleRequest(jsonPost('http://localhost/api/tenant-profile', {
      phone: ' +14155552671 ',
      domain: ' App.Example.COM ',
      ip: ' 93.184.216.34 ',
      launch_date: ' 2026-04-15 ',
      brand_color: ' #3B82F6 ',
      handle: ' Ada_Lovelace ',
    }))
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({
      validated: {
        phone: '+14155552671',
        domain: 'app.example.com',
        ip: '93.184.216.34',
        launch_date: '2026-04-15',
        brand_color: '#3b82f6',
        handle: 'ada_lovelace',
      },
    })
  })

  it('rejects embedded credentials and IPv6 transition/special ranges in SafeUrl:https,public (stacksjs/stacks#3764)', async () => {
    const blockedUrls = [
      'https://user:pass@example.com/hook',
      'https://[::127.0.0.1]/hook',
      'https://[::7f00:1]/hook',
      'https://[2002:7f00:1::]/hook',
      'https://[2001:0:4136:e378::1]/hook',
      'https://[64:ff9b::127.0.0.1]/hook',
      'https://[2001:db8::1]/hook',
      'https://[fec0::1]/hook',
    ]
    for (const url of blockedUrls) {
      const res = await validateActionPayload({ url }, { url: 'SafeUrl:https,public' })
      expect(res.valid, url).toBe(false)
      expect(res.errors.url?.length, url).toBeGreaterThan(0)
    }

    const ok = await validateActionPayload(
      { url: 'https://hooks.example.com/events' },
      { url: 'SafeUrl:https,public' },
    )
    expect(ok.valid).toBe(true)
  })
})
