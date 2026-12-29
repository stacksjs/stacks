import type {
  BinaryFieldConditionOperator,
  CreateFormInput,
  FieldConditionAction,
  FieldConditionLogic,
  FieldConditionOperator,
  FieldConditions,
  FieldWidth,
  FormConfirmationType,
  FormCurrencyCode,
  FormDraftToken,
  FormFieldDefinition,
  FormPaymentMode,
  FormRenderToken,
  FormSettings,
  FormStatus,
  FormStep,
  SpamSignals,
  UnaryFieldConditionOperator,
} from '../src/index'
import { normalizeFieldValue } from '../src/conditions'
import { createFormDraftToken, evaluateConditions, signFormRenderTimestamp, visibleFields } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Named union exports match exact literal sets
type _Action = Expect<Equal<FieldConditionAction, 'show' | 'hide'>>
type _Logic = Expect<Equal<FieldConditionLogic, 'all' | 'any'>>
type _UnaryOp = Expect<Equal<UnaryFieldConditionOperator, 'empty' | 'not_empty'>>
type _BinaryOp = Expect<Equal<BinaryFieldConditionOperator, 'eq' | 'neq' | 'contains' | 'gt' | 'lt'>>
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
  webhook: { url: 'https://hooks.example.com', headers: { 'x-app': 'stacks' } as const },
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
const _values = { plan: 'pro' } as const
const _eval = evaluateConditions(_cond, _values)
declare const fields: readonly FormFieldDefinition[]
const _vis = visibleFields(fields, _values)
void _eval
void _vis

// normalizeFieldValue narrows return type for literal field types
const _normCheck = normalizeFieldValue('checkbox', 'true')
const _normNum = normalizeFieldValue('number', '42')
const _normUrl = normalizeFieldValue('url', 'https://example.com')
const _normBreak = normalizeFieldValue('section_break', 'ignored')
type _NormCheck = Expect<Equal<typeof _normCheck, boolean | undefined>>
type _NormNum = Expect<Equal<typeof _normNum, number | undefined>>
type _NormUrl = Expect<Equal<typeof _normUrl, string | undefined>>
type _NormBreak = Expect<Equal<typeof _normBreak, undefined>>

// Signed render and draft tokens carry literal prefixes
const _renderTok = signFormRenderTimestamp(1000, 'secret')
const _draftTok = createFormDraftToken({ formUuid: 'u1' }, 'secret')
type _RenderTok = Expect<Equal<typeof _renderTok, FormRenderToken>>
type _DraftTok = Expect<Equal<typeof _draftTok, FormDraftToken>>

const _spamSignals: SpamSignals = { names: ['Ada'] as const }
void _spamSignals

type _All = [
  _Action,
  _Logic,
  _UnaryOp,
  _BinaryOp,
  _Op,
  _Width,
  _Confirm,
  _PayMode,
  _Status,
  _NormCheck,
  _NormNum,
  _NormUrl,
  _NormBreak,
  _RenderTok,
  _DraftTok,
]
export type { _All }
