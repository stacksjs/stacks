import { afterEach, describe, expect, test } from 'bun:test'
import {
  applyStateDefaultsToPayload,
  clearObservers,
  clearStateHistory,
  createModelStateMachineHelper,
  defineStateMachine,
  exportModelStream,
  exportRecordsStream,
  formatDelimitedCell,
  formatImportErrorsCsv,
  getObservers,
  importRecordsStream,
  InvalidTransitionError,
  MissingTenantError,
  neutralizeFormulaCell,
  observe,
  ObserverCancelledError,
  resolveDefaultStateField,
  resolveOptimisticLockingConfig,
  resolveTenancyConfig,
  runObserverHook,
  StaleObjectError,
  Tenancy,
} from '../src'

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new TextDecoder('utf-8').decode(await readStreamBytes(stream))
}

afterEach(() => {
  clearStateHistory()
  clearObservers()
  Tenancy.clear()
})

describe('@stacksjs/orm deep edge cases', () => {
  describe('state-machine prototype safety, guards, rollback & history bounds', () => {
    test('rejects prototype-property state names and field names without invoking Object.prototype methods', async () => {
      const machine = defineStateMachine({
        field: 'status',
        initial: 'draft',
        transitions: {
          draft: ['published'],
          published: ['archived'],
        },
        guards: {
          'draft->published': () => true,
        },
        before: {
          'draft->published': () => {},
        },
      })

      for (const protoKey of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty']) {
        expect(machine.availableTransitions(protoKey as any)).toEqual([])
        const check = await machine.checkTransition(protoKey as any, 'published' as any)
        expect(check.allowed).toBe(false)
        expect(await machine.canTransition('draft', protoKey as any)).toBe(false)
        expect(() => resolveDefaultStateField({ status: machine }, protoKey)).toThrow(/No state machine configured/)
      }

      // Even when a state legitimately transitions to a state named 'toString' (if configured),
      // Object.prototype.toString must NOT be invoked as a guard or hook!
      const oddMachine = defineStateMachine({
        initial: 'start',
        transitions: { start: ['toString'] },
        guards: {},
        before: {},
        after: {},
      })
      const rec = { status: 'start' }
      await oddMachine.transition(rec, 'toString')
      expect(rec.status).toBe('toString')
    })

    test('normalizes all guard return types, wildcard matching order, and propagates unexpected guard errors', async () => {
      const order: string[] = []
      const machine = defineStateMachine<'a' | 'b' | 'c', { status: string, flag?: string }>({
        initial: 'a',
        transitions: {
          a: ['b', 'c'],
          '*': ['c'],
        },
        guards: {
          'a->b': (m) => {
            order.push('a->b')
            if (m.flag === 'empty-str') return '' // empty string means allowed
            if (m.flag === 'reason-str') return 'blocked by string'
            if (m.flag === 'obj-deny') return { allowed: false, reason: 'blocked by obj' }
            if (m.flag === 'obj-deny-default') return { allowed: false }
            if (m.flag === 'bool-deny') return false
            if (m.flag === 'throw-invalid') throw new InvalidTransitionError('a', 'b', 'status', 'custom invalid')
            if (m.flag === 'throw-boom') throw new Error('unexpected db failure')
            return { allowed: true }
          },
          'a->*': () => {
            order.push('a->*')
            return true
          },
          '*->b': () => {
            order.push('*->b')
            return true
          },
          b: () => {
            order.push('b')
            return true
          },
          '*': () => {
            order.push('*')
            return true
          },
        },
      })

      // Guard precedence order on allowed transition
      expect(await machine.checkTransition('a', 'b', { status: 'a', flag: 'empty-str' })).toEqual({ allowed: true })
      expect(order).toEqual(['a->b', 'a->*', '*->b', 'b', '*'])

      expect(await machine.checkTransition('a', 'b', { status: 'a', flag: 'reason-str' })).toEqual({ allowed: false, reason: 'blocked by string' })
      expect(await machine.checkTransition('a', 'b', { status: 'a', flag: 'obj-deny' })).toEqual({ allowed: false, reason: 'blocked by obj' })
      expect(await machine.checkTransition('a', 'b', { status: 'a', flag: 'obj-deny-default' })).toEqual({ allowed: false, reason: 'Transition blocked by guard' })
      expect(await machine.checkTransition('a', 'b', { status: 'a', flag: 'bool-deny' })).toEqual({ allowed: false, reason: 'Transition blocked by guard' })
      expect(await machine.checkTransition('a', 'b', { status: 'a', flag: 'throw-invalid' })).toEqual({ allowed: false, reason: 'custom invalid' })

      // Unexpected error propagates out of checkTransition
      await expect(machine.checkTransition('a', 'b', { status: 'a', flag: 'throw-boom' })).rejects.toThrow('unexpected db failure')
    })

    test('reverts in-memory state when save() throws, aborts cleanly when before-hook throws, and bounds history to 200 entries', async () => {
      let afterCalled = 0
      const failingSaveModel = {
        status: 'pending',
        _exists: true,
        async save() {
          throw new Error('DB write failed')
        },
      }

      const machine = defineStateMachine<'pending' | 'paid'>({
        initial: 'pending',
        transitions: { pending: ['paid'], paid: ['pending'] },
        before: {
          'pending->paid': ({ context }) => {
            if (context?.abortBefore) throw new Error('before hook aborted')
          },
        },
        after: () => {
          afterCalled++
        },
      })

      // before hook throws: state untouched, save not called, no history, no after
      await expect(machine.transition(failingSaveModel, 'paid', { abortBefore: true })).rejects.toThrow('before hook aborted')
      expect(failingSaveModel.status).toBe('pending')
      expect(machine.history(failingSaveModel)).toHaveLength(0)
      expect(afterCalled).toBe(0)

      // save() throws: state reverted to 'pending', no history, no after
      await expect(machine.transition(failingSaveModel, 'paid')).rejects.toThrow('DB write failed')
      expect(failingSaveModel.status).toBe('pending')
      expect(machine.history(failingSaveModel)).toHaveLength(0)
      expect(afterCalled).toBe(0)

      // History cap at 200 entries per field & defensive copy on read
      const toggle = defineStateMachine<'on' | 'off'>({
        initial: 'off',
        transitions: { off: ['on'], on: ['off'] },
      })
      const plain = { status: 'off' }
      for (let i = 0; i < 210; i++) {
        await toggle.transition(plain, plain.status === 'off' ? 'on' : 'off', { step: i })
      }
      const hist = toggle.history(plain)
      expect(hist).toHaveLength(200)
      expect(hist[0]!.context).toEqual({ step: 10 })
      expect(hist[199]!.context).toEqual({ step: 209 })

      // Mutating returned history does not affect internal storage
      hist[0]!.from = 'corrupted' as any
      expect(toggle.history(plain)[0]!.from).not.toBe('corrupted')

      // trackHistory: false records nothing
      const noHist = defineStateMachine<'a' | 'b'>({
        initial: 'a',
        transitions: { a: ['b'] },
        trackHistory: false,
      })
      const m2 = { status: 'a' }
      await noHist.transition(m2, 'b')
      expect(noHist.history(m2)).toEqual([])
    })

    test('applyStateDefaultsToPayload handles snake_case/camelCase, null skip, unknown state rejection, and createModelStateMachineHelper', async () => {
      const states = {
        reviewState: defineStateMachine({
          field: 'reviewState',
          initial: 'open',
          transitions: { open: ['closed'] },
        }),
      }

      // Omitted -> fills initial
      expect(applyStateDefaultsToPayload(states, { title: 'x' })).toEqual({ title: 'x', reviewState: 'open' })
      // Explicit snake_case valid -> preserves original object reference without mutating
      const withSnake = { title: 'x', review_state: 'closed' }
      expect(applyStateDefaultsToPayload(states, withSnake)).toBe(withSnake)
      // Explicit null -> allowed without throwing
      expect(applyStateDefaultsToPayload(states, { reviewState: null })).toEqual({ reviewState: null })
      // Invalid state -> throws InvalidTransitionError
      expect(() => applyStateDefaultsToPayload(states, { reviewState: 'bogus' })).toThrow(InvalidTransitionError)
      // Empty states map throws on resolveDefaultStateField
      expect(() => resolveDefaultStateField({})).toThrow(/no declarative state machines/)

      const instance = { _attributes: { review_state: 'open' }, review_state: 'open' }
      const helper = createModelStateMachineHelper(instance, states)
      expect(helper.availableTransitions()).toEqual(['closed'])
      expect(await helper.canTransitionTo('closed')).toBe(true)
      await helper.transitionTo('closed')
      expect(instance.review_state).toBe('closed')
      expect(helper.stateHistory()).toHaveLength(1)
    })
  })

  describe('optimistic-lock & tenancy isolation', () => {
    test('resolveOptimisticLockingConfig & StaleObjectError edge cases', () => {
      expect(resolveOptimisticLockingConfig(undefined)).toBeNull()
      expect(resolveOptimisticLockingConfig(null)).toBeNull()
      expect(resolveOptimisticLockingConfig({ optimisticLocking: false })).toBeNull()
      expect(resolveOptimisticLockingConfig({ optimisticLocking: 'yes' })).toBeNull()
      expect(resolveOptimisticLockingConfig({ optimisticLocking: true })).toEqual({ column: 'version' })
      expect(resolveOptimisticLockingConfig({ optimisticLocking: {} })).toEqual({ column: 'version' })
      expect(resolveOptimisticLockingConfig({ optimisticLocking: { column: '   ' } })).toEqual({ column: 'version' })
      expect(resolveOptimisticLockingConfig({ optimisticLocking: { column: '  lock_version  ' } })).toEqual({ column: 'lock_version' })

      const err = new StaleObjectError('Invoice', undefined, 7, 'rev')
      expect(err).toBeInstanceOf(Error)
      expect(err.name).toBe('StaleObjectError')
      expect(err.model).toBe('Invoice')
      expect(err.id).toBeUndefined()
      expect(err.expectedVersion).toBe(7)
      expect(err.column).toBe('rev')
      expect(err.message).toContain('Invoice#unknown')
      expect(err.message).toContain('rev=7')
    })

    test('Tenancy isolates nested scopes, concurrent async work, exceptions, and withoutTenancy suspension', async () => {
      expect(resolveTenancyConfig(null)).toBeNull()
      expect(resolveTenancyConfig({ belongsToTenant: false })).toBeNull()
      expect(resolveTenancyConfig({ belongsToTenant: true })).toEqual({ column: 'tenant_id', required: false })
      expect(resolveTenancyConfig({ belongsToTenant: { column: '  org_id  ', required: true } })).toEqual({ column: 'org_id', required: true })
      expect(resolveTenancyConfig({ belongsToTenant: { column: '' } })).toEqual({ column: 'tenant_id', required: false })

      const mErr = new MissingTenantError('Project', 'org_id')
      expect(mErr.name).toBe('MissingTenantError')
      expect(mErr.model).toBe('Project')
      expect(mErr.column).toBe('org_id')

      // Nested scope + throw restores outer scope cleanly
      Tenancy.run('tenant-outer', () => {
        expect(Tenancy.current()).toBe('tenant-outer')
        expect(Tenancy.isSuspended()).toBe(false)

        expect(() => Tenancy.run('tenant-inner', () => {
          expect(Tenancy.current()).toBe('tenant-inner')
          throw new Error('inner crash')
        })).toThrow('inner crash')

        expect(Tenancy.current()).toBe('tenant-outer')

        // withoutTenancy suspends inside active run and restores even on throw
        expect(() => Tenancy.withoutTenancy(() => {
          expect(Tenancy.isSuspended()).toBe(true)
          expect(Tenancy.current()).toBeNull()
          throw new Error('suspended crash')
        })).toThrow('suspended crash')

        expect(Tenancy.isSuspended()).toBe(false)
        expect(Tenancy.current()).toBe('tenant-outer')

        // Tenancy.set inside withoutTenancy re-activates only the inner store
        Tenancy.withoutTenancy(() => {
          Tenancy.set(99)
          expect(Tenancy.isSuspended()).toBe(false)
          expect(Tenancy.current()).toBe(99)
        })
        expect(Tenancy.current()).toBe('tenant-outer')
      })

      expect(Tenancy.current()).toBeNull()

      // Concurrent async isolation across interleaved awaits
      const observed = await Promise.all([
        Tenancy.run('t1', async () => {
          await Bun.sleep(15)
          return Tenancy.current()
        }),
        Tenancy.run('t2', async () => {
          await Bun.sleep(5)
          return Tenancy.current()
        }),
        Tenancy.withoutTenancy(async () => {
          await Bun.sleep(10)
          return [Tenancy.current(), Tenancy.isSuspended()]
        }),
      ])
      expect(observed).toEqual(['t1', 't2', [null, true]])
    })
  })

  describe('observers sync/async paths, cancellation, snapshot stability & error handling', () => {
    test('validates inputs, preserves class instance binding, sync fast-path, before-hook cancellation, and after-hook non-cancellation', async () => {
      expect(() => observe(null, {})).toThrow()
      expect(() => observe('', {})).toThrow()
      expect(() => observe('Order', null as any)).toThrow(TypeError)
      expect(() => observe('Order', 'invalid' as any)).toThrow(TypeError)

      const err = new ObserverCancelledError('Order', 'creating')
      expect(err.name).toBe('ObserverCancelledError')
      expect(err.model).toBe('Order')
      expect(err.hook).toBe('creating')

      class StatefulObserver {
        seen: string[] = []
        creating(m: { id: string }) {
          this.seen.push(`creating:${m.id}`)
          return m.id !== 'deny'
        }
        created(m: { id: string }) {
          this.seen.push(`created:${m.id}`)
          return false as any // after-hook returning false must NOT cancel
        }
      }

      const unreg = observe('Order', StatefulObserver)
      const [instance] = getObservers('Order') as [StatefulObserver]

      // Sync fast path returns plain boolean, not a Promise
      const allowSync = runObserverHook('Order', 'creating', { id: '1' })
      expect(allowSync).toBe(true)

      const denySync = runObserverHook('Order', 'creating', { id: 'deny' })
      expect(denySync).toBe(false)

      // After-hook returning false still returns true
      expect(runObserverHook('Order', 'created', { id: '1' })).toBe(true)
      expect(instance.seen).toEqual(['creating:1', 'creating:deny', 'created:1'])

      // Suppressed callback skips execution completely
      expect(runObserverHook('Order', 'creating', { id: 'deny' }, () => true)).toBe(true)
      expect(instance.seen).toHaveLength(3)

      // Async before-hook returning Promise<false> cancels and short-circuits later observers
      let secondCalled = false
      const unreg2 = observe('Order', {
        async saving() {
          await Bun.sleep(1)
          return false
        },
      })
      const unreg3 = observe('Order', {
        saving() {
          secondCalled = true
        },
      })
      const asyncResult = runObserverHook('Order', 'saving', { id: '2' })
      expect(asyncResult).toBeInstanceOf(Promise)
      expect(await asyncResult).toBe(false)
      expect(secondCalled).toBe(false)

      // Double unregister is idempotent and does not disturb sibling observers
      unreg2()
      unreg2()
      expect(getObservers('Order')).toHaveLength(2)
      unreg()
      unreg3()
      expect(getObservers('Order')).toHaveLength(0)
    })

    test('iterates over a stable snapshot when an observer unregisters itself mid-dispatch', () => {
      const log: string[] = []
      let unregFirst: (() => void) | null = null
      unregFirst = observe('User', {
        updated() {
          log.push('first')
          unregFirst?.()
        },
      })
      observe('User', {
        updated() {
          log.push('second')
        },
      })

      expect(runObserverHook('User', 'updated', {})).toBe(true)
      expect(log).toEqual(['first', 'second'])
      expect(getObservers('User')).toHaveLength(1)
    })
  })

  describe('data-transfer CSV/TSV/NDJSON formula neutralization, byte-chunk streaming & error isolation', () => {
    test('neutralizeFormulaCell & formatDelimitedCell handle every formula prefix, numbers, dates, JSON, and RFC 4180 quoting', () => {
      for (const prefix of ['=SUM(A1)', '+1+1', '-2+3', '@cmd', '\tcell', '\rcell']) {
        expect(neutralizeFormulaCell(prefix)).toBe(`'${prefix}`)
      }
      expect(neutralizeFormulaCell('safe text')).toBe('safe text')
      expect(neutralizeFormulaCell('')).toBe('')

      // Numeric negative value is NOT neutralized; string negative value IS neutralized
      expect(formatDelimitedCell(-42, ',', true)).toBe('-42')
      expect(formatDelimitedCell('-42', ',', true)).toBe("'-42")
      expect(formatDelimitedCell('=1+1', ',', false)).toBe('=1+1')
      expect(formatDelimitedCell(null)).toBe('')
      expect(formatDelimitedCell(undefined)).toBe('')
      expect(formatDelimitedCell(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z')
      expect(formatDelimitedCell('a,"b"\nc', ',', true)).toBe('"a,""b""\nc"')
      expect(formatDelimitedCell('a\tb', '\t', true)).toBe('"a\tb"')
      expect(formatDelimitedCell({ k: 'v' }, ',', true)).toBe('"{""k"":""v""}"')
    })

    test('exportRecordsStream handles empty datasets with BOM/headers, cancellation cleanup, and exportModelStream validation', async () => {
      // Empty dataset with explicit columns + BOM emits BOM + header row
      const emptyBytes = await readStreamBytes(exportRecordsStream([], {
        columns: [{ key: 'id', header: 'ID' }, 'formula'],
        headers: { formula: '=BAD' },
        bom: true,
      }))
      expect(Array.from(emptyBytes.slice(0, 3))).toEqual([0xEF, 0xBB, 0xBF])
      const emptyText = new TextDecoder().decode(emptyBytes.slice(3))
      expect(emptyText).toBe("ID,'=BAD\r\n")

      // Empty dataset without columns + BOM emits BOM only
      const bomOnly = await readStreamBytes(exportRecordsStream([], { bom: true }))
      expect(Array.from(bomOnly)).toEqual([0xEF, 0xBB, 0xBF])

      // NDJSON always uses \n and skips null/undefined transformed rows
      const progress: number[] = []
      const ndjson = await readStreamText(exportRecordsStream([{ id: 1 }, { id: 2 }, { id: 3 }], {
        format: 'ndjson',
        transform: (r) => (r.id === 2 ? null : { id: r.id, tag: '日本語' }),
        onProgress: ({ exported }) => { progress.push(exported) },
      }))
      expect(ndjson).toBe('{"id":1,"tag":"日本語"}\n{"id":3,"tag":"日本語"}\n')
      expect(progress).toEqual([1, 2])

      // Cancelling the stream invokes underlying async generator cleanup
      let cleanedUp = false
      async function* infiniteSource() {
        try {
          let i = 0
          while (true) yield { id: ++i }
        }
        finally {
          cleanedUp = true
        }
      }
      const stream = exportRecordsStream(infiniteSource(), { format: 'ndjson' })
      const reader = stream.getReader()
      const first = await reader.read()
      expect(first.done).toBe(false)
      await reader.cancel()
      expect(cleanedUp).toBe(true)

      // exportModelStream rejects targets lacking lazyById()
      expect(() => exportModelStream({} as any)).toThrow(TypeError)
    })

    test('importRecordsStream handles 1-byte UTF-8 chunks, BOM, multiline quotes, __proto__ headers, NaN batchSize, and NDJSON errors', async () => {
      // Byte-by-byte stream with UTF-8 BOM, multi-byte emoji/CJK, multiline quoted cell, escaped quotes, and __proto__ header
      const csv = '\uFEFF__proto__,name,note\r\npayload,"Ada ""The First""","line1\nline2 🚀"\r\n\r\nval2,日本語,"a,b"\r'
      const rawBytes = new TextEncoder().encode(csv)
      const oneByteStream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < rawBytes.byteLength; i++) {
            controller.enqueue(rawBytes.subarray(i, i + 1))
          }
          controller.close()
        },
      })

      const batches: Record<string, unknown>[][] = []
      const result = await importRecordsStream(oneByteStream, {
        batchSize: Number.NaN, // must not disable batching!
        insertBatch(rows) {
          batches.push(rows)
          return rows.length
        },
      })

      expect(result.totalRows).toBe(2)
      expect(result.imported).toBe(2)
      expect(result.failed).toBe(0)
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(batches).toHaveLength(1)
      expect(Object.hasOwn(batches[0]![0]!, '__proto__')).toBe(true)
      expect(batches[0]![0]!.name).toBe('Ada "The First"')
      expect(batches[0]![0]!.note).toBe('line1\nline2 🚀')
      expect(batches[0]![1]!.name).toBe('日本語')
      expect(batches[0]![1]!.note).toBe('a,b')

      // NDJSON with BOM, blank lines, non-object JSON, malformed JSON, and valid rows
      const ndjson = '\uFEFF{"ok":1}\n\n[1,2,3]\n"primitive"\n{broken\n{"ok":2}\r\n'
      const ndjsonRes = await importRecordsStream(ndjson, { format: 'ndjson' })
      expect(ndjsonRes.totalRows).toBe(5)
      expect(ndjsonRes.imported).toBe(2)
      expect(ndjsonRes.failed).toBe(3)
      expect(ndjsonRes.errors.map(e => e.row)).toEqual([2, 3, 4])
    })

    test('importRecordsStream isolates row-by-row model fallback errors, validation error shapes, and formats error CSV safely', async () => {
      const inserted: Record<string, unknown>[] = []
      const model = {
        async createMany() {
          throw new Error('batch constraint failure')
        },
        async create(row: Record<string, unknown>) {
          if (row.email === 'dup@example.com') throw new Error('=UNIQUE_ERR')
          inserted.push(row)
        },
      }

      const csv = 'email,age\nok@example.com,30\ndup@example.com,25\nbad-val@example.com,10\nskip@example.com,99\n'
      const res = await importRecordsStream(csv, {
        model,
        batchSize: 10,
        fallbackRowByRow: true,
        transform: (r) => (r.email === 'skip@example.com' ? null : r),
        validate: (r) => (Number(r.age) < 18 ? { valid: false, errors: { age: ['must be >= 18'] } } : true),
      })

      expect(res.totalRows).toBe(4)
      expect(res.imported).toBe(1)
      expect(res.skipped).toBe(1)
      expect(res.failed).toBe(2)
      expect(inserted).toEqual([{ email: 'ok@example.com', age: '30' }])

      // Error CSV neutralizes formula injection in error message (`'=UNIQUE_ERR`)
      const errCsv = formatImportErrorsCsv(res.errors)
      expect(errCsv).toContain("'=UNIQUE_ERR")
      expect(errCsv).toContain('age: must be >= 18')
    })
  })
})
