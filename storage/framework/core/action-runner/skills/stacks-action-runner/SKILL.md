---
name: stacks-action-runner
description: Cycle-breaking action runner hook (`@stacksjs/action-runner`) for invoking named Stacks actions from queue, scheduler, DNS, or standalone packages without circular imports.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, Stacks framework (`@stacksjs/action-runner`)
allowed-tools: Read, Glob, Grep, Edit, Write, Bash
---

# Stacks Action Runner

`@stacksjs/action-runner` decouples invoking a named action from `@stacksjs/actions`. Packages that `@stacksjs/actions` itself imports (`@stacksjs/queue`, `@stacksjs/scheduler`, `@stacksjs/dns`) call `runNamedAction()` here instead of creating a circular dependency back to `@stacksjs/actions`.

Use `stacks-actions` for authoring `app/Actions/` classes and HTTP action handlers. Use this skill when wiring, embedding, or testing action dispatch through `@stacksjs/action-runner`.

## Exports

```ts
import {
  getActionRunner,
  resetActionRunner,
  runNamedAction,
  setActionRunner,
  type ActionRunner,
} from '@stacksjs/action-runner'
```

| Export | Purpose |
|---|---|
| `runNamedAction(action, options?)` | Runs a named action using the registered runner, lazily importing `@stacksjs/actions/run-action` on first call if none is registered. |
| `setActionRunner(runner \| null)` | Registers a custom `ActionRunner` (called automatically when `@stacksjs/actions` is imported), or clears it with `null`. |
| `getActionRunner()` | Returns the currently registered `ActionRunner` or `null`. |
| `resetActionRunner()` | Clears the registered/cached runner (use in test teardown). |

## Embedding or Mocking a Runner

```ts
import { afterEach, describe, expect, it } from 'bun:test'
import { resetActionRunner, runNamedAction, setActionRunner } from '@stacksjs/action-runner'

describe('scheduled action dispatch', () => {
  afterEach(() => {
    resetActionRunner()
  })

  it('dispatches through the registered runner', async () => {
    const calls: string[] = []
    setActionRunner(async (action, options) => {
      calls.push(`${String(action)}:${JSON.stringify(options ?? {})}`)
      return { ok: true }
    })

    const result = await runNamedAction('Actions/SendDigestAction', { dryRun: true })
    expect(result).toEqual({ ok: true })
    expect(calls).toHaveLength(1)
  })
})
```

## Gotchas

- **Never silently no-ops:** If no runner is registered and `@stacksjs/actions/run-action` is not installed, `runNamedAction()` throws rather than letting a queued job or scheduled task appear successful without executing.
- **Lazy fallback caches the runner:** Once `runNamedAction()` resolves `@stacksjs/actions/run-action`, it caches `runAction` as the active runner so subsequent calls skip dynamic import overhead.
- **Non-module load errors propagate with cause:** If `@stacksjs/actions/run-action` exists but throws during evaluation, `runNamedAction()` wraps and rethrows that error instead of treating the package as absent.
- **Reset in tests:** Always call `resetActionRunner()` in `afterEach` so a mocked runner never leaks into unrelated test files.
- **Related skills:** `stacks-actions`, `stacks-queue`, `stacks-scheduler`, `stacks-dns`.
