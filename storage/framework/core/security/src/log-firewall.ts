// ANSI CSI/OSC escape sequences, C0/C1 controls, and Unicode BiDi trojan-source overrides
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g
const BIDI_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/g
const CONTROL_RE = /[\x00-\x1f\x7f]/g

export function sanitizeLogLine(raw: string, maxLength = 512): string {
  const clean = raw
    .replace(ANSI_RE, '')
    .replace(BIDI_RE, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(CONTROL_RE, '')
    .trim()
  return clean.length > maxLength ? `${clean.slice(0, maxLength)}...[truncated]` : clean
}

export function sanitizeLogRecord<T>(value: T, maxStringLength = 512, maxDepth = 6): T {
  function walk(node: unknown, depth: number): unknown {
    if (typeof node === 'string') return sanitizeLogLine(node, maxStringLength)
    if (node == null || typeof node !== 'object') return node
    if (depth >= maxDepth) return '[MAX_DEPTH]'
    if (Array.isArray(node)) return node.slice(0, 100).map(item => walk(item, depth + 1))

    const out: Record<string, unknown> = {}

    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[sanitizeLogLine(k, 64)] = walk(v, depth + 1)
    }

    return out
  }

  return walk(value, 0) as T
}
