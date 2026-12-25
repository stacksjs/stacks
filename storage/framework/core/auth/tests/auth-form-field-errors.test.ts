/**
 * When the sign-in and register forms call a field wrong. The components live
 * in `defaults/` and are userland-copied, so this runs their own client script
 * with plain values in place of the page: no copy of the rules to drift from.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const AUTH = resolve(__dirname, '../../../defaults/resources/components/Dashboard/Auth')

type Signal<T> = (() => T) & { set: (value: T) => void }

function state<T>(initial: T): Signal<T> {
  let value = initial
  return Object.assign(() => value, { set: (next: T) => { value = next } })
}

interface AuthForm {
  email: Signal<string>
  password: Signal<string>
  fieldError: (field: string) => string
  handleSubmit: () => void
  blur: (field: 'email' | 'password') => void
}

function mount(component: 'Login' | 'Register'): AuthForm {
  const source = readFileSync(resolve(AUTH, `${component}.stx`), 'utf-8')
  const script = source.match(/<script client>([\s\S]*?)<\/script>/)![1]!.replace(/^import .*$/gm, '')
  // What the field's own @blur runs, read from the markup.
  const onBlur = (field: string): string => source.match(new RegExp(`v-model:value="${field}"[^>]*?@blur="([^"]+)"`))![1]!
  const js = new Bun.Transpiler({ loader: 'ts', deadCodeElimination: false }).transformSync(`${script}
globalThis.__authForm = { email, password, fieldError, handleSubmit, blur: field => field === 'email' ? ${onBlur('email')} : ${onBlur('password')} }`)

  const page: Record<string, unknown> = {
    state,
    derived: (compute: () => unknown) => compute,
    useReactiveProp: (_name: string, initial: unknown) => state(initial),
    defineEmits: () => () => {},
    authMessage: (_messages: unknown, key: string) => key,
    ssrMinimumLength: 8,
  }
  // Every other name the script takes from the page is unused by these rules.
  const scope = new Proxy(page, {
    has: (target, key) => key in target || (typeof key === 'string' && !(key in globalThis)),
    get: (target, key) => key === Symbol.unscopables ? undefined : key in target ? target[key as string] : () => ({ fields: () => ({}) }),
  })
  // eslint-disable-next-line no-new-func
  new Function('scope', `with (scope) { ${js} }`)(scope)
  const holder = globalThis as unknown as { __authForm?: AuthForm }
  const form = holder.__authForm!
  delete holder.__authForm
  return form
}

describe.each(['Login', 'Register'] as const)('%s field errors', (component) => {
  test('leaving an empty field reports nothing', () => {
    const form = mount(component)
    form.blur('email')
    form.blur('password')
    expect(form.fieldError('email')).toBe('')
    expect(form.fieldError('password')).toBe('')
  })

  test('leaving a malformed email reports it, and clearing the field takes that back', () => {
    const form = mount(component)
    form.email.set('chris@')
    form.blur('email')
    expect(form.fieldError('email')).toMatch(/^errors\.emailInvalid/)
    form.email.set('')
    form.blur('email')
    expect(form.fieldError('email')).toBe('')
  })

  test('sending an empty form reports the missing email, and leaving the field keeps it', () => {
    const form = mount(component)
    form.handleSubmit()
    expect(form.fieldError('email')).toBe('errors.emailRequired')
    form.blur('email')
    expect(form.fieldError('email')).toBe('errors.emailRequired')
    form.email.set('someone@example.com')
    form.blur('email')
    expect(form.fieldError('email')).toBe('')
  })
})
