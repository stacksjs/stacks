import type {
  CreateFormInput,
  FieldConditionAction,
  FieldConditionLogic,
  FieldConditionOperator,
  FieldConditions,
  FieldWidth,
  FormConfirmationType,
  FormCurrencyCode,
  FormFieldDefinition,
  FormPaymentMode,
  FormSettings,
  FormStatus,
  FormStep,
} from '../src/index'
import { evaluateConditions, visibleFields } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Named union exports match exact literal sets
type _Action = Expect<Equal<FieldConditionAction, 'show' | 'hide'>>
type _Logic = Expect<Equal<FieldConditionLogic, 'all' | 'any'>>
type _Op = Expect<Equal<FieldConditionOperator, 'eq' | 'neq' | 'contains' | 'gt' | 'lt' | 'empty' | 'not_empty'>>
type _Width = Expect<Equal<FieldWidth, 'full' | 'half'>>
type _Confirm = Expect<Equal<FormConfirmationType, 'message' | 'redirect'>>
type _PayMode = Expect<Equal<FormPaymentMode, 'fixed' | 'user_amount' | 'field_sum'>>
type _Status = Expect<Equal<FormStatus, 'draft' | 'active' | 'closed'>>

// Currency supports major codes + custom ISO 4217 codes
const _usd: FormCurrencyCode = 'usd'
const _custom: FormCurrencyCode = 'zar'
void _usd
void _custom

// Readonly arrays work across conditions, options, steps, settings, and createForm
const _cond: FieldConditions = {
  action: 'show',
  logic: 'all',
  rules: [{ field: 'plan', op: 'eq', value: 'pro' }] as const,
}

const _step: FormStep = {
  id: 'step-1',
  title: 'Details',
  fields: ['name', 'email'] as const,
  condition: _cond,
}

const _settings: FormSettings = {
  confirmation: { type: 'message', value: 'Thanks!' },
  notifyEmails: ['ops@example.com'] as const,
  steps: [_step] as const,
  payment: { mode: 'fixed', amountCents: 1500, currency: 'usd' },
}

const _createInput: CreateFormInput = {
  handle: 'contact',
  name: 'Contact',
  status: 'active',
  settings: _settings,
  fields: [
    {
      name: 'plan',
      label: 'Plan',
      type: 'select',
      width: 'half',
      options: { choices: [{ label: 'Pro', value: 'pro' }] as const },
      conditions: _cond,
    },
  ] as const,
}
void _createInput

// evaluateConditions and visibleFields accept readonly inputs
const _eval = evaluateConditions(_cond, { plan: 'pro' })
declare const fields: readonly FormFieldDefinition[]
const _vis = visibleFields(fields, { plan: 'pro' })
void _eval
void _vis

type _All = [_Action, _Logic, _Op, _Width, _Confirm, _PayMode, _Status]
export type { _All }
