import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import {
  checkHibpUncompromised,
  FormRequest,
  getErrorBags,
  getErrors,
  hasErrors,
  Password,
  schema,
  validate,
  validateWithBag,
  withValidationContext,
} from '../src'

afterEach(() => {
  Password.resetDefaults()
  Password.useUncompromisedVerifier(null)
  Password.useRangeFetcher(null)
})

describe('Password rule builder & HIBP uncompromised()', () => {
  it('validates min, max, letters, mixedCase, numbers, symbols', () => {
    const rule = Password.min(8).max(32).letters().mixedCase().numbers().symbols()

    expect(rule.validate('short').valid).toBe(false)
    expect(rule.validate('alllowercase1!').valid).toBe(false)
    expect(rule.validate('ALLUPPERCASE1!').valid).toBe(false)
    expect(rule.validate('NoNumbersHere!').valid).toBe(false)
    expect(rule.validate('NoSymbolsHere1').valid).toBe(false)
    expect(rule.validate('12345678!@#').valid).toBe(false)
    expect(rule.validate('StrongP@ss1').valid).toBe(true)
  })

  it('supports Password.defaults() and Password.default()', () => {
    expect(Password.default().validate('1234567').valid).toBe(false)
    expect(Password.default().validate('12345678').valid).toBe(true)

    Password.defaults(() => Password.min(10).mixedCase().numbers().symbols())
    expect(Password.default().validate('weakpass12').valid).toBe(false)
    expect(Password.default().validate('Str0ng!Pass').valid).toBe(true)
  })

  it('performs k-anonymity SHA-1 prefix HIBP checks offline with threshold support', async () => {
    // Real SHA-1 of 'password123' is CBFDAC6008F9CAB4083784CBD1874F76618D2A97
    // Prefix: CBFDA, Suffix: C6008F9CAB4083784CBD1874F76618D2A97
    const requestedPrefixes: string[] = []
    Password.useRangeFetcher(async (prefix) => {
      requestedPrefixes.push(prefix)
      return [
        '00000000000000000000000000000000000:0',
        'C6008F9CAB4083784CBD1874F76618D2A97:42',
        'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:3',
      ].join('\r\n')
    })

    // Breach count 42 > default threshold 0 => compromised
    expect(await checkHibpUncompromised('password123', 0, async (prefix) => {
      expect(prefix).toBe('CBFDA')
      return 'C6008F9CAB4083784CBD1874F76618D2A97:42'
    })).toBe(false)

    // Breach count 42 <= threshold 100 => allowed
    expect(await checkHibpUncompromised('password123', 100, async () => 'C6008F9CAB4083784CBD1874F76618D2A97:42')).toBe(true)

    // Integrated inside validate()
    await expect(
      validate(
        { password: 'password123' },
        { password: Password.min(8).uncompromised() },
      ),
    ).rejects.toMatchObject({
      status: 422,
      details: { errors: { password: ['The given password has appeared in a data leak. Please choose a different password.'] } },
    })
    expect(requestedPrefixes).toEqual(['CBFDA'])

    // Safe password passes
    const ok = await validate(
      { password: 'Unique!Safe#Password99' },
      { password: Password.min(8).mixedCase().numbers().symbols().uncompromised() },
    )
    expect(ok.password).toBe('Unique!Safe#Password99')

    // Custom verifier override
    Password.useUncompromisedVerifier(pwd => pwd !== 'blocked-by-policy')
    await expect(
      validate(
        { password: 'blocked-by-policy' },
        { password: Password.min(8).uncompromised() },
      ),
    ).rejects.toMatchObject({ status: 422 })
  })
})

describe('Password.uncompromised() when the breach service is down', () => {
  it('accepts the password and says so, unless it is strict', async () => {
    const down = async () => { throw new Error('HIBP range request failed with status 503') }
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      Password.useUncompromisedVerifier(null)
      Password.useRangeFetcher(down)
      expect(await Password.min(8).uncompromised().validateAsync('password123')).toEqual({ valid: true, errors: [] })
      expect(String(warn.mock.calls[0]?.[0])).toContain('accepted without it')
      expect(Password.min(8).uncompromised(0, { strict: true }).validateAsync('password123')).rejects.toThrow('503')
      expect(Password.uncompromised(0, { strict: true }).validateAsync('password123')).rejects.toThrow('503')

      // An app's own verifier is not second-guessed.
      Password.useUncompromisedVerifier(down)
      expect(Password.min(8).uncompromised().validateAsync('password123')).rejects.toThrow('503')
    }
    finally {
      Password.useRangeFetcher(null)
      Password.useUncompromisedVerifier(null)
      warn.mockRestore()
    }
  })
})

describe('FormRequest base class & named error bags', () => {
  interface RegisterPayload {
    email: string
    username: string
    password: string
    slug: string
  }

  class RegisterFormRequest extends FormRequest<RegisterPayload> {
    override errorBag = 'register'
    public passed = false
    private readonly allow: boolean

    constructor(request?: Record<string, unknown>, allow = true) {
      super(request)
      this.allow = allow
    }

    override authorize(): boolean {
      return this.allow
    }

    override prepareForValidation(): void {
      const raw = String(this.get('username', '')).trim().toLowerCase()
      this.merge({
        username: raw,
        slug: raw.replace(/\s+/g, '-'),
      })
    }

    override rules() {
      return {
        email: schema.string().required().email(),
        username: schema.string().required().min(3),
        password: Password.min(8).numbers(),
        slug: schema.string().required(),
      }
    }

    override messages() {
      return {
        'email.email': 'Please enter a valid :attribute.',
      }
    }

    override attributes() {
      return {
        email: 'email address',
      }
    }

    override after() {
      return [
        (ctx: { data: RegisterPayload, addError: (f: string, m: string) => void }) => {
          if (ctx.data.username === 'admin')
            ctx.addError('username', 'The username "admin" is reserved.')
        },
      ]
    }

    override passedValidation(): void {
      this.passed = true
    }
  }

  it('executes full FormRequest lifecycle: authorize, prepareForValidation, rules, after, passedValidation, validated, safe', async () => {
    // 1. Unauthorized throws 403
    const forbiddenReq = new RegisterFormRequest({ email: 'a@b.com' }, false)
    await expect(forbiddenReq.validate()).rejects.toMatchObject({ status: 403 })

    // 2. Valid request normalizes input, runs rules + after, calls passedValidation, exposes validated() & safe()
    const validReq = new RegisterFormRequest({
      email: 'ada@example.com',
      username: '  Ada Lovelace ',
      password: 'password1',
      ignored_extra: 'should-not-leak',
    })
    const out = await validReq.validate()
    expect(out).toEqual({
      email: 'ada@example.com',
      username: 'ada lovelace',
      password: 'password1',
      slug: 'ada-lovelace',
    })
    expect(validReq.passed).toBe(true)
    expect(validReq.validated('slug')).toBe('ada-lovelace')
    expect(validReq.safe().only(['email', 'slug'])).toEqual({ email: 'ada@example.com', slug: 'ada-lovelace' })
    expect(validReq.safe().except(['password'])).toEqual({
      email: 'ada@example.com',
      username: 'ada lovelace',
      slug: 'ada-lovelace',
    })
    expect(validReq.safe().merge({ role: 'member' }).get('role')).toBe('member')

    // 3. after() hook failure records into errorBag and throws 422
    await withValidationContext(async () => {
      const reservedReq = new RegisterFormRequest({
        email: 'admin@example.com',
        username: 'Admin',
        password: 'password1',
      })
      let caught: any
      try {
        await reservedReq.validate()
      }
      catch (err) {
        caught = err
      }
      expect(caught?.status).toBe(422)
      expect(caught?.details?.errorBag).toBe('register')
      expect(caught?.details?.errors?.username).toEqual(['The username "admin" is reserved.'])
      expect(getErrors('register')).toEqual([
        { field: 'username', message: 'The username "admin" is reserved.', value: 'admin' },
      ])
    })

    // 4. Custom messages + attributes applied
    const badEmailReq = new RegisterFormRequest({
      email: 'nope',
      username: 'grace',
      password: 'password1',
    })
    await expect(badEmailReq.validate()).rejects.toMatchObject({
      status: 422,
      details: {
        errorBag: 'register',
        errors: { email: ['Please enter a valid email address.'] },
      },
    })
  })

  it('isolates named error bags with validateWithBag() and getErrors(bagName?)', async () => {
    await withValidationContext(async () => {
      let loginErr: any
      try {
        await validateWithBag('login', { email: 'bad' }, { email: schema.string().required().email() })
      }
      catch (err) {
        loginErr = err
      }
      expect(loginErr?.status).toBe(422)
      expect(loginErr?.details?.errorBag).toBe('login')

      let signupErr: any
      try {
        await validateWithBag('signup', { name: '' }, { name: schema.string().required() })
      }
      catch (err) {
        signupErr = err
      }
      expect(signupErr?.status).toBe(422)
      expect(signupErr?.details?.errorBag).toBe('signup')

      expect(hasErrors('login')).toBe(true)
      expect(hasErrors('signup')).toBe(true)
      expect(hasErrors('default')).toBe(false)

      expect(getErrors('login').map(e => e.field)).toEqual(['email'])
      expect(getErrors('signup').map(e => e.field)).toEqual(['name'])
      expect(getErrors()).toEqual([])

      const allBags = getErrorBags()
      expect(Object.keys(allBags).sort()).toEqual(['default', 'login', 'signup'])
    })
  })
})

it('rejects malformed adapter bodies and array payloads before spreading form data', async () => {
  class Profile extends FormRequest {
    rules() { return { name: schema.string() } }
  }
  for (const source of [{ jsonBody: [] }, { formBody: 'abc' }, { all: () => [] }, []]) {
    await expect(Profile.validate(source as never)).rejects.toMatchObject({ status: 422 })
  }
})

it('clears the validated payload when the success hook rejects', async () => {
  class Profile extends FormRequest {
    rules() { return { name: schema.string() } }
    async passedValidation() {
      expect(this.validated('name')).toBe('Jo')
      throw new Error('Save failed')
    }
  }
  const form = new Profile()
  await expect(form.validate({ name: 'Jo' })).rejects.toThrow('Save failed')
  expect(() => form.validated()).toThrow()
  expect(() => form.safe()).toThrow()
})

it('returns field errors for data that cannot be converted to a string', async () => {
  await withValidationContext(async () => {
    await expect(validate({ rows: [{ code: { toString: null } }] }, {
      'rows.*.code': schema.number().required(),
    })).rejects.toMatchObject({ status: 422 })
    expect(getErrors()[0]?.field).toBe('rows.0.code')
  })
})

it('uses field-wide form messages as a fallback to more specific messages', async () => {
  class Profile extends FormRequest {
    rules() { return { 'users.*.name': schema.string().required().min(3) } }
    messages() {
      return { 'users.*.name': 'Check this name', 'users.*.name.required': 'Enter a name' }
    }
  }
  await expect(Profile.validate({ users: [{ name: 'Jo' }, {}] })).rejects.toMatchObject({
    details: { errors: { 'users.0.name': ['Check this name'], 'users.1.name': ['Enter a name'] } },
  })
})
