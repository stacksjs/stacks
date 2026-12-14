---
name: stacks-tinker
description: Stateful TypeScript REPL and evaluation engine (`@stacksjs/tinker`) powering `buddy tinker`, MCP `tinker_eval`, sandboxed SQL/code runs, and the stdio frame protocol.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, Stacks framework (`@stacksjs/tinker`)
allowed-tools: Read, Glob, Grep, Edit, Write, Bash
---

# Stacks Tinker

`@stacksjs/tinker` runs stateful TypeScript evaluations against a booted Stacks application (config, models, jobs, and framework globals). It powers interactive `buddy tinker` sessions, one-shot `eval`/`print` runs, the `tinker_eval` dev MCP tool, and the record-delimited JSON frame protocol used by desktop/remote clients.

Use `stacks-repl` for interactive `buddy tinker` workflows and REPL usage. Use this skill when embedding `createTinkerSession()`, speaking the wire protocol, or extending `.tinkerbelle/driver.ts`.

## Key Exports

| Area | Exports |
|---|---|
| CLI & one-shot entry | `startTinker`, `tinkerEval`, `tinkerPrint`, `REPL_DOT_COMMANDS`, `executeReplDotCommand`, `buildReplCompleter`, `buildReplHelpText`, `isIncompleteSnippet` |
| Programmatic session | `createTinkerSession`, `compileSnippet`, `serialize`, `renderValue`, `DEFAULT_MAX_OUTPUT_BYTES` |
| Wire protocol (stdio) | `serveTinker`, `encodeFrame`, `createFrameReader`, `FRAME_MARKER` (`'\x1E'`), `PROTOCOL_VERSION` (`3`) |
| History | `getHistoryPath`, `readHistory`, `appendHistory`, `clearHistory` |

## Programmatic Evaluation Session

```ts
import { createTinkerSession, renderValue, serialize } from '@stacksjs/tinker'

const session = await createTinkerSession({
  cwd: process.cwd(),
  boot: true, // set false for bare TypeScript evaluation in tests
  onFrame: (frame) => {
    if (frame.type === 'query')
      console.log(`SQL (${frame.durationMs}ms): ${frame.sql}`)
  },
})

try {
  // Declarations persist across calls; top-level promises auto-settle
  await session.evaluate('const count = User.count()')
  const run = await session.evaluate('count')
  if (run.ok)
    console.log(renderValue(serialize(run.value)))

  // Safe sandboxed SQL (always rolls back) or strict read-only SQL
  const preview = await session.sql('SELECT id, email FROM users LIMIT 5', [], { readOnly: true })
  console.log(preview.rows)
}
finally {
  session.dispose()
}
```

### Frame Protocol Over Stdio

Run `startTinker({ serve: true })` (or `serveTinker({ cwd, boot })`) to speak `PROTOCOL_VERSION = 3`:
- **Requests** arrive on stdin as newline-delimited JSON (`op`: `eval`, `sql`, `explain`, `models`, `routes`, `schema`, `config`, `queue`, `cache`, `features`, `complete`, `driver`, `panels`, `reset`, `cancel`, `ping`, `exit`).
- **Frames** emit on stdout prefixed with ASCII record separator `FRAME_MARKER` (`\x1E`), so `createFrameReader()` cleanly separates protocol frames from stray native stdout.

## Gotchas

- **Top-level promises auto-settle:** `const user = User.find(1)` binds the resolved row without `await`, while `await` is still required inside functions or callbacks.
- **`sandbox` vs `readOnly`:** Pass `{ sandbox: true }` to wrap `eval` or `sql` in a transaction that always rolls back; pass `{ readOnly: true }` to reject mutating SQL statements outright.
- **Dispose sessions:** `createTinkerSession()` hooks stdout/stderr and session state; always call `session.dispose()` in a `finally` block.
- **History file permissions:** `~/.stacks_tinker_history` is written with mode `0600` (owner-only) because interactive snippets can contain pasted tokens or credentials.
- **Custom project drivers:** Place `.tinkerbelle/driver.ts` in the project root to export `{ name, boot, globals, panels }`; reload live with `.reload` or `{ op: 'driver', reload: true }`.
- **Related skills:** `stacks-repl`, `stacks-debugbar`, `stacks-ai`, `stacks-orm`.
