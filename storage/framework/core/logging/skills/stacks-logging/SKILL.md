---
name: stacks-logging
description: Use for logging - log facade, flush/fatal, dump/dd, redaction, file/LogHQ sinks.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Logging

Use the native log facade, request context and transports. Console output,
local files, remote log shipping and exception reporting are separate sinks.

## Calls and context

~~~ts
import { log, withLogContext } from '@stacksjs/logging'

await withLogContext({ requestId: 'request-7', userId: 7 }, async () => {
  await log.info('Order created', { orderId: 42 })
})
~~~

info/debug accept multiple arguments; success accepts a message; warn(message,
context?) and warning(message) are aliases with different signatures.
Prefer log.error(message, error?, context?) so Error name/message/stack/cause
are retained. withLogContext uses an async scope; getLogContext reads it.
Do not hold one user's context in a global object for later requests.

log.time(label) returns an async completion callback accepting optional metadata.
logger() is an async function returning the underlying `@stacksjs/ts-logs`
Logger, not an exported instance. dump/dd/echo are async inspection helpers;
dd exits after inspection and does not belong in a serving request path.

## Testing expected failures

Use `expectLog` from `@stacksjs/logging/testing` to verify an intentional
failure without printing its diagnostic. It returns the operation's result.
The first argument of `log.warn` (or `log.warning`) or `log.error` must match
the exact string. The optional fourth argument is the expected count, default 1.
Other messages, fatal errors and logs outside the operation still go through.

~~~ts
const result = await expectLog('warn', 'Provider unavailable', () => retryPayment())
~~~

## Shutdown and synchronous paths

Ordinary log methods return promises. struct.request/query/slowQuery/job and
other structured helpers queue tracked writes and return void. Use log.flush()
before an explicit exit to drain writes, transport buffers and error reporters.
The native beforeExit hook drains once on natural shutdown; process.exit bypasses
that opportunity. log.exit(message?, code?) flushes before exiting.

The console line is never lost to an immediate process.exit, awaited or not:
once the logger exists it is written before the log.* call returns, and a line
logged while the logger is still initializing is printed by a synchronous exit
listener (stderr, plain text or JSON per LOG_FORMAT). Only the log file,
transports and error reporters need the await or log.flush().

syncWarn/syncError write synchronously; fatal(message, code?) synchronously
prints and exits. Legacy shouldExit error options remain compatibility behavior;
use the explicit exit API for a CLI and return/throw from an HTTP action instead.

## Levels, formats and destinations

Effective settings resolve env override, then config, then framework default.
parseLogLevel/currentLevel use debug/info/success/warning/error (warn aliases
warning). LOG_FORMAT chooses text/json and
LOG_TO_FILE=false turns the file off (packaged desktop apps set it);
resolveLogSettings supports configured format/file-writing options. Read config/logging.ts rather than inventing a
separate severity vocabulary from another logger.

Default local logs live under storage/logs; selected file paths and runtime
fallbacks come from the logger/config. Daily files (`stacks-YYYY-MM-DD.log`)
are kept for `retentionDays` in config/logging.ts (default 14, `0` keeps every
file, LOG_RETENTION_DAYS overrides it); older ones are deleted when the logger
starts and once a day after, and `stacks.log` and other files there are left
alone. `pruneDailyLogs(directory, days)` runs the same pass on demand.
`auditRetentionDays`, `activityRetentionDays` and `requestRetentionDays`
(AUDIT_, ACTIVITY_ and REQUEST_RETENTION_DAYS) are row retention for the audit
tables, `activities` and `requests`: unset, 0 (keep every row) or the
compliance profile's minimum, resolved by `resolveProfileRetentionDays` in
`@stacksjs/logging/retention`. `audit/prune` and `gdpr/prune` apply them
daily. The Log model does not automatically make
every log call a database insert. normalizeError/normalizeContext retain embedded
Error detail and bound cause traversal; they are not secret redaction policies.

registerTransport(transport) returns a detach function; transports() returns a
copy. A LogTransport has name, log(record), optional level and flush(). log must
return immediately; buffer external I/O and drain it through flush. Records retain
args and scoped context before formatting. Transport exceptions are contained
and reported once, so logging a failure does not throw a second one at the caller.

LogHQ transport is exported from `@stacksjs/logging/loghq`. config/logging.ts
uses LOGHQ_KEY/project/baseUrl and initializeIntegration; the shared environment
gate normally allows production/staging. Credentials alone do not justify sending
local or CI telemetry. BugHQ reporters are a separate error-reporting sink.

Scrubbing is on by default: values under sensitive keys become `[REDACTED]` in
console and file lines, transport and channel records and error-report context,
at any depth (#3612). `DEFAULT_SCRUB_KEYS` in `scrub.ts` covers passwords,
tokens, secrets, API keys, cookies, session ids, CSRF, JWTs, signatures,
one-time and recovery codes and card numbers. config/logging.ts `scrub.keys`
adds keys (a string matches any key containing it, a RegExp is tested against
the key, so use `/^q$/` for an exact key); `addScrubKeys()` adds keys at
runtime. `defineModel()` registers every `encrypted: true` attribute with
`addScrubFields()` (`sensitive-fields.ts`, kept on `globalThis` and exported
from `@stacksjs/logging/runtime` without loading the logger), matched by whole
name in any spelling. Hidden and `personal` attributes are not registered: a
model is logged as its `toJSON()`, which drops hidden ones, and personal names
(`name`, `email`, `data`) are ordinary keys elsewhere, so a logged record keeps
its personal values. In strings, bearer and basic credentials,
URL passwords and query parameters whose name passes `isSensitiveKey()` are
redacted. `readScrubSettings()` reads `scrub` the way the logger applies it,
for the `log-redaction` compliance check, which fails on
`scrub.enabled: false`.

When a route puts a credential in its path, declare the literal parent path in
`scrub.pathPrefixes`, for example `['/api/orders/track']`. Logs redact the next
segment, including in request paths and full URLs, while retaining the route
suffix. This does not change the request sent to the handler or upstream API.

report(error, options?) is the framework exception chokepoint: ordinary 4xx are
debug diagnostics; server failures reach captureError and log.error, with the ambient log context
under the caller's. Failed jobs (once retries are spent) and failed scheduled
tasks are reported too, and `reportClientErrors: true` reports a 4xx from code
with no client. Duplicate
Error identity is deduplicated at the reporter layer. See stacks-error-handling.

## Gotchas

- `@stacksjs/logging` runs on `@stacksjs/ts-logs` (formerly `@stacksjs/clarity`); do not import `@stacksjs/clarity`.
- Logs emitted during boot before declared transports finish attaching are buffered and drained once transports register; still call `await log.flush()` (or `log.exit()`) before explicit `process.exit()` in CLI commands and packaged servers so remote sinks drain.
- `log.info` / `log.error` return promises; `struct.*` helpers queue tracked writes and return `void`.
- Never store per-request context globally; wrap async work with `withLogContext(...)`.
- Setting `scrub.enabled: false` in `config/logging.ts` fails the `log-redaction` compliance check.

## Source and verification

Public narrow runtime: `@stacksjs/logging/runtime`. Implementation:
`storage/framework/core/logging/src/index.ts` and loghq.ts.
Tests under core/logging/tests: log-redaction.test.ts, trace-context.test.ts,
transports.test.ts, level-filtering.test.ts, context-normalization.test.ts,
beforeexit-drain.test.ts, exit-flushes.test.ts and loghq.test.ts.
