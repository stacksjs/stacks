import type { ParsedFrame } from './error-page-template'

/**
 * Path fragments that mark a stack frame as framework- or runtime-internal.
 * Frames matching any of these are filtered out by default so user-facing
 * errors and alert summaries point at user code instead of buried in
 * `@stacksjs/*` plumbing or JS engine internals.
 */
const FRAMEWORK_FRAME_FRAGMENTS: readonly string[] = [
  '/storage/framework/core/',
  '/node_modules/@stacksjs/',
  'node:internal/',
  'bun:wrap',
]

export function isNativeFrame(file: string): boolean {
  const trimmed = file.trim().toLowerCase()
  return trimmed === 'native' || trimmed === '[native code]' || trimmed === '<native>' || trimmed === 'native code'
}

export function isFrameworkFrame(file: string): boolean {
  if (!file) return false
  if (isNativeFrame(file)) return true

  return FRAMEWORK_FRAME_FRAGMENTS.some(f => file.includes(f))
}

function stripBalancedWrapper(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith('(') && trimmed.endsWith(')'))
    return trimmed.slice(1, -1).trim()

  return trimmed
}

/**
 * Repair a truncated or unbalanced location string such as `map (native`
 * (caused when a parser splits a native frame before its closing `)`).
 */
export function sanitizeFrameLocation(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''

  const expected: string[] = []

  for (const ch of trimmed) {
    if (ch === '(') expected.push(')')
    else if (ch === '[') expected.push(']')
    else if ((ch === ')' || ch === ']') && expected.at(-1) === ch) expected.pop()
  }

  let fixed = trimmed
  while (expected.length > 0)
    fixed += expected.pop()!

  // Normalize bare `fn ([native code])` / `fn (native)` spacing
  return fixed.replace(/\(\s*native\s*\)/gi, '(native)')
}

export interface RawParsedStackLine {
  fn: string
  file: string
  line: number
  column: number
}

/**
 * Parse a single V8, Bun, or JavaScriptCore/Safari stack line.
 * Handles:
 * - `at fn (path/to/file.ts:10:5)`
 * - `at path/to/file.ts:10:5`
 * - `at map (native)` / `at Array.map (native:1:1)`
 * - `fn@path/to/file.ts:10:5` / `map@[native code]`
 */
export function parseStackLine(rawLine: string): RawParsedStackLine | null {
  const line = rawLine.trim()
  if (!line) return null

  // 1. V8 / Bun with parenthesized location + line:col: `at fn (file:12:34)`
  const atParenLoc = line.match(/^at\s+(.+?)\s+\((.+):(\d+):(\d+)\)$/)
  if (atParenLoc) {
    return {
      fn: atParenLoc[1]!.trim() || '<anonymous>',
      file: atParenLoc[2]!.trim(),
      line: Number.parseInt(atParenLoc[3]!, 10) || 0,
      column: Number.parseInt(atParenLoc[4]!, 10) || 0,
    }
  }

  // 2. V8 / Bun with parenthesized native/non-line location: `at map (native)` or `at eval (<anonymous>)`
  const atParenPlain = line.match(/^at\s+(.+?)\s+\(([^()]+)\)$/)

  if (atParenPlain) {
    const location = atParenPlain[2]!.trim()
    const lineOnly = location.match(/^(.+):(\d+)$/)
    if (lineOnly) {
      return {
        fn: atParenPlain[1]!.trim() || '<anonymous>',
        file: lineOnly[1]!.trim(),
        line: Number.parseInt(lineOnly[2]!, 10) || 0,
        column: 0,
      }
    }

    return {
      fn: atParenPlain[1]!.trim() || '<anonymous>',
      file: location,
      line: 0,
      column: 0,
    }
  }

  // 3. V8 / Bun bare location: `at path/to/file.ts:12:34`
  const atBareLoc = line.match(/^at\s+(.+):(\d+):(\d+)$/)
  if (atBareLoc) {
    return {
      fn: '<anonymous>',
      file: stripBalancedWrapper(atBareLoc[1]!),
      line: Number.parseInt(atBareLoc[2]!, 10) || 0,
      column: Number.parseInt(atBareLoc[3]!, 10) || 0,
    }
  }

  // 4. Bun/V8 bare native: `at native` or `at map (native` (truncated)
  const atTruncatedParen = line.match(/^at\s+(.+?)\s+\(([^()]+)$/)
  if (atTruncatedParen) {
    return {
      fn: atTruncatedParen[1]!.trim() || '<anonymous>',
      file: atTruncatedParen[2]!.trim(),
      line: 0,
      column: 0,
    }
  }

  // 5. JSC / Safari / Bun `@` style: `fn@file:12:34` or `map@[native code]`
  const jscLoc = line.match(/^([^@\s]*)@(.+):(\d+):(\d+)$/)
  if (jscLoc) {
    return {
      fn: jscLoc[1]!.trim() || '<anonymous>',
      file: jscLoc[2]!.trim(),
      line: Number.parseInt(jscLoc[3]!, 10) || 0,
      column: Number.parseInt(jscLoc[4]!, 10) || 0,
    }
  }

  const jscPlain = line.match(/^([^@\s]*)@(\[native code\]|native)$/i)
  if (jscPlain) {
    return {
      fn: jscPlain[1]!.trim() || '<anonymous>',
      file: 'native',
      line: 0,
      column: 0,
    }
  }

  return null
}

export interface ParseStackTraceOptions {
  includeFrameworkFrames?: boolean
}

/**
 * Parse a JS/Bun stack trace into structured frames.
 * Filters out framework/runtime frames by default, falling back to all frames
 * if every frame belongs to the framework or JS engine.
 */
export function parseStackTrace(
  stack: string | undefined,
  basePaths?: readonly string[],
  options: ParseStackTraceOptions = {},
): ParsedFrame[] {
  if (!stack) return []

  const allLines = stack.split('\n')
  const startIdx = allLines[0] && /^\s*at\s+/.test(allLines[0]) ? 0 : 1
  const lines = allLines.slice(startIdx)
  const frames: ParsedFrame[] = []
  const includeAll = options.includeFrameworkFrames === true

  for (const line of lines) {
    const parsed = parseStackLine(line)
    if (!parsed || !parsed.file) continue

    const original = parsed.file
    const isFramework = isFrameworkFrame(original)
    let file = original

    if (basePaths) {
      for (const basePath of basePaths) {
        if (file.startsWith(basePath)) {
          file = file.slice(basePath.length + 1)
          break
        }
      }
    }

    if (!includeAll && isFramework) continue

    frames.push({
      function: parsed.fn || '<anonymous>',
      file,
      absoluteFile: original,
      isFramework,
      line: parsed.line,
      column: parsed.column,
    })
  }

  if (!includeAll && frames.length === 0) {
    return parseStackTrace(stack, basePaths, { includeFrameworkFrames: true })
  }

  return frames
}

/**
 * Format a parsed stack frame as a concise, balanced human-readable location
 * string for error pages, notifications, and alert metadata ("Where").
 */
export function formatFrameLocation(frame: Pick<ParsedFrame, 'function' | 'file' | 'line' | 'column'>): string {
  const fn = frame.function && frame.function !== '<anonymous>' ? frame.function.trim() : ''
  const file = frame.file.trim()

  if (isNativeFrame(file)) {
    return fn ? `${fn} (native)` : 'native'
  }

  const loc = frame.line > 0 ? `${file}:${frame.line}` : file
  return fn ? `${fn} (${loc})` : loc
}

/**
 * Summarize the best "Where" location from an Error or stack string.
 * Prefers the first application frame (skipping native and framework frames)
 * and guarantees balanced formatting.
 */
export function summarizeErrorLocation(errorOrStack: Error | string | undefined, basePaths?: readonly string[]): string | undefined {
  const stack = typeof errorOrStack === 'string' ? errorOrStack : errorOrStack?.stack
  if (!stack) return undefined

  const frames = parseStackTrace(stack, basePaths, { includeFrameworkFrames: false })
  const preferred = frames.find(frame => !isNativeFrame(frame.file)) ?? frames[0]
  if (!preferred) return undefined

  return formatFrameLocation(preferred)
}
