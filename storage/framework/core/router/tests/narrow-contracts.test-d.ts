import type { resolveActionHandler } from '../src/action-runtime'
import type { entryRule, modelValidationRules, SyncValidationRule } from '../src/action-validation'
import type { StacksRouterInstance } from '../src/stacks-router'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// entryRule returns SyncValidationRule | undefined (no any)
type RuleReturn = NonNullable<ReturnType<typeof entryRule>>
export type _EntryRuleValidateNotAny = AssertTrue<IsAny<Parameters<RuleReturn['validate']>[0]> extends false ? true : false>
export type _EntryRuleMatchesSyncRule = AssertTrue<RuleReturn extends SyncValidationRule ? true : false>

// modelValidationRules accepts structured model attributes, never any
export type _ModelValidationRulesNotAny = AssertTrue<IsAny<Parameters<typeof modelValidationRules>[0]> extends false ? true : false>

// resolveActionHandler request parameter is narrowly typed RequestInstance (no any)
type ResolvedHandler = Awaited<ReturnType<typeof resolveActionHandler>>
export type _ResolvedHandlerReqNotAny = AssertTrue<IsAny<Parameters<ResolvedHandler>[0]> extends false ? true : false>

// Inline route handlers infer path params cleanly without explicit Request annotations
declare const r: StacksRouterInstance
export const _typedGet = r.get('/users/{id}/posts/{slug}', (req) => {
  const _id: string = req.param('id')
  const _slug: string = req.param('slug')
  return { id: _id, slug: _slug }
})
