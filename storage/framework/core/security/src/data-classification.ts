export type DataClassificationLevel = 'public' | 'internal' | 'confidential' | 'restricted_pii' | 'critical_infra'

export const DATA_CLASSIFICATION_RANK: Record<DataClassificationLevel, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted_pii: 3,
  critical_infra: 4,
}

export interface ClassificationRule {
  fieldPattern: RegExp
  level: DataClassificationLevel
  reason: string
}

export interface ClassificationFinding {
  path: string
  level: DataClassificationLevel
  reason: string
}

export interface PayloadClassificationResult {
  highestLevel: DataClassificationLevel
  findings: ClassificationFinding[]
}

export interface EgressPolicy {
  destination: string
  maxAllowedLevel: DataClassificationLevel
  allowRedaction?: boolean
  rules?: ClassificationRule[]
}

export interface EgressPolicyDecision {
  allowed: boolean
  destination: string
  highestLevel: DataClassificationLevel
  maxAllowedLevel: DataClassificationLevel
  blockedPaths: string[]
  redactedPayload?: unknown
}

const DEFAULT_RULES: ClassificationRule[] = [
  { fieldPattern: /(secret|private_?key|api_?key|bearer|mtls|signing_?key|duress|pin_?hash)/i, level: 'critical_infra', reason: 'cryptographic or control-plane credential' },
  { fieldPattern: /(c2_?channel|radar_?blind|camera_?feed|dock_?credentials|fence_?bypass)/i, level: 'critical_infra', reason: 'cyber-physical infrastructure secret' },
  { fieldPattern: /(iban|bic|passport|ssn|tax_?id|email|phone|mobile|address|birth|dob|license_?plate)/i, level: 'restricted_pii', reason: 'personal identifiable information' },
  { fieldPattern: /(margin|price|invoice|salary|revenue|contract|lease|subsidy_?amount)/i, level: 'confidential', reason: 'commercial or financial record' },
  { fieldPattern: /(internal_?note|operator_?id|audit|farm_?id|holding)/i, level: 'internal', reason: 'internal operational metadata' },
]

function higherLevel(a: DataClassificationLevel, b: DataClassificationLevel): DataClassificationLevel {
  return DATA_CLASSIFICATION_RANK[a] >= DATA_CLASSIFICATION_RANK[b] ? a : b
}

function classifyFieldName(key: string, value: unknown, rules: ClassificationRule[]): { level: DataClassificationLevel, reason: string } | null {
  for (const rule of rules) {
    if (rule.fieldPattern.test(key)) {
      return { level: rule.level, reason: rule.reason }
    }
  }
  if (typeof value === 'string') {
    if (/\b[A-Z]{2}\d{2}[A-Z0-9]{11,28}\b/.test(value)) {
      return { level: 'restricted_pii', reason: 'detected IBAN value' }
    }
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      return { level: 'restricted_pii', reason: 'detected email address value' }
    }
    if (/-----BEGIN [A-Z ]+PRIVATE KEY-----/.test(value)) {
      return { level: 'critical_infra', reason: 'detected PEM private key material' }
    }
  }
  return null
}

function walkClassify(
  node: unknown,
  prefix: string,
  rules: ClassificationRule[],
  findings: ClassificationFinding[],
): void {
  if (node == null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach((item, index) => walkClassify(item, `${prefix}[${index}]`, rules, findings))
    return
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    const match = classifyFieldName(key, value, rules)
    if (match) {
      findings.push({ path, level: match.level, reason: match.reason })
    }
    if (value && typeof value === 'object') {
      walkClassify(value, path, rules, findings)
    }
  }
}

export function classifyPayload(payload: unknown, customRules: ClassificationRule[] = []): PayloadClassificationResult {
  const rules = [...customRules, ...DEFAULT_RULES]
  const findings: ClassificationFinding[] = []
  walkClassify(payload, '', rules, findings)
  let highestLevel: DataClassificationLevel = 'public'
  for (const f of findings) {
    highestLevel = higherLevel(highestLevel, f.level)
  }
  return { highestLevel, findings }
}

export function redactForClearance(
  payload: unknown,
  maxAllowedLevel: DataClassificationLevel,
  customRules: ClassificationRule[] = [],
): unknown {
  const rules = [...customRules, ...DEFAULT_RULES]
  const maxRank = DATA_CLASSIFICATION_RANK[maxAllowedLevel]

  function transform(node: unknown): unknown {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(item => transform(item))
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const match = classifyFieldName(key, value, rules)
      if (match && DATA_CLASSIFICATION_RANK[match.level] > maxRank) {
        out[key] = `[REDACTED:${match.level}]`
      }
      else {
        out[key] = transform(value)
      }
    }
    return out
  }

  return transform(payload)
}

export function evaluateEgressPolicy(payload: unknown, policy: EgressPolicy): EgressPolicyDecision {
  const classification = classifyPayload(payload, policy.rules)
  const maxRank = DATA_CLASSIFICATION_RANK[policy.maxAllowedLevel]
  const blockedPaths = classification.findings
    .filter(f => DATA_CLASSIFICATION_RANK[f.level] > maxRank)
    .map(f => f.path)

  if (blockedPaths.length === 0) {
    return {
      allowed: true,
      destination: policy.destination,
      highestLevel: classification.highestLevel,
      maxAllowedLevel: policy.maxAllowedLevel,
      blockedPaths: [],
      redactedPayload: payload,
    }
  }

  if (policy.allowRedaction) {
    return {
      allowed: true,
      destination: policy.destination,
      highestLevel: classification.highestLevel,
      maxAllowedLevel: policy.maxAllowedLevel,
      blockedPaths,
      redactedPayload: redactForClearance(payload, policy.maxAllowedLevel, policy.rules),
    }
  }

  return {
    allowed: false,
    destination: policy.destination,
    highestLevel: classification.highestLevel,
    maxAllowedLevel: policy.maxAllowedLevel,
    blockedPaths,
  }
}
