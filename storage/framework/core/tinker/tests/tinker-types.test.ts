import type {
  ReplDotCommand,
  ReplDotCommandOutcome,
  TinkerCutReason,
  TinkerEvaluation,
  TinkerExplainDialect,
  TinkerFeatureSource,
  TinkerFrameChunk,
  TinkerFunctionKind,
  TinkerHtmlKind,
  TinkerLogLevel,
  TinkerModelRelation,
  TinkerQueryKind,
  TinkerRelationKind,
  TinkerRequestOp,
  TinkerRouteMethod,
  TinkerWireFrameType,
} from '../src/index'
import { describe, expect, test } from 'bun:test'
import { createFrameReader, encodeFrame, relationsOf, REPL_DOT_COMMANDS } from '../src/index'

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
function assertType<T extends true>(_value?: T): void {}

describe('@stacksjs/tinker type contracts', () => {
  test('discriminates TinkerEvaluation on ok', () => {
    const check = (evaluation: TinkerEvaluation): void => {
      if (evaluation.ok) {
        assertType<Same<typeof evaluation.thrown, undefined>>(true)
        assertType<Same<typeof evaluation.cancelled, false | undefined>>(true)
      }
      else {
        assertType<Same<typeof evaluation.value, undefined>>(true)
        assertType<Same<typeof evaluation.cancelled, boolean | undefined>>(true)
      }
    }
    void check

    // @ts-expect-error successful evaluation cannot carry thrown error
    const badSuccess: TinkerEvaluation = { id: '1', ok: true, thrown: new Error('boom'), frames: [], durationMs: 1 }
    // @ts-expect-error failed evaluation cannot carry a value
    const badFailure: TinkerEvaluation = { id: '2', ok: false, value: 42, frames: [], durationMs: 1 }
    void [badSuccess, badFailure]

    expect(true).toBe(true)
  })

  test('discriminates TinkerFrameChunk and narrows protocol/session enums', () => {
    const reader = createFrameReader()
    const chunks = reader.push(encodeFrame({ type: 'pong', id: 'p1' }))
    assertType<Same<typeof chunks, TinkerFrameChunk[]>>(true)

    const first = chunks[0]!

    if (first.frame) {
      assertType<Same<typeof first.stray, undefined>>(true)
      expect(first.frame.type).toBe('pong')
    }
    else {
      assertType<Same<typeof first.stray, string>>(true)
    }

    assertType<Same<TinkerExplainDialect, 'sqlite' | 'postgres' | 'mysql' | 'unknown'>>(true)
    assertType<Same<TinkerFeatureSource, 'override' | 'config' | 'env' | 'runtime' | 'database'>>(true)
    assertType<Same<TinkerFunctionKind, 'function' | 'async' | 'class' | 'generator'>>(true)
    assertType<Same<TinkerHtmlKind, 'mail' | 'view' | 'html'>>(true)
    assertType<Same<TinkerCutReason, 'depth' | 'nodes'>>(true)
    assertType<Same<ReplDotCommand, (typeof REPL_DOT_COMMANDS)[number]>>(true)
    assertType<Same<ReplDotCommandOutcome, 'continue' | 'exit' | 'editor'>>(true)

    const rels = relationsOf({ hasMany: ['Post'], belongsTo: 'Team' })
    assertType<Same<typeof rels, TinkerModelRelation[]>>(true)
    expect(rels.map(r => r.kind)).toEqual(['hasMany', 'belongsTo'])

    const okMethod: TinkerRouteMethod = 'GET'
    const okLog: TinkerLogLevel = 'warn'
    const okQuery: TinkerQueryKind = 'select'
    const okOp: TinkerRequestOp = 'eval'
    const okWireType: TinkerWireFrameType = 'cancelled'
    void [okMethod, okLog, okQuery, okOp, okWireType]

    // @ts-expect-error invalid relation kind
    const badRel: TinkerRelationKind = 'invalidRelation'
    // @ts-expect-error invalid dot command
    const badCmd: ReplDotCommand = '.unknown'
    // @ts-expect-error invalid explain dialect
    const badDialect: TinkerExplainDialect = 'oracle'
    void [badRel, badCmd, badDialect]
  })
})
