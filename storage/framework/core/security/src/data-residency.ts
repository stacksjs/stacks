/**
 * EU / GDPR Data-Residency & PII Export Policy Guard.
 *
 * Validates outbound destination regions against an approved EEA/adequacy
 * allowlist and flags unredacted personal-data keys before payloads cross
 * tenant or regional boundaries.
 */

export type ApprovedRegion = 'eu-central-1' | 'eu-west-1' | 'eu-north-1' | 'eu-west-3' | 'ch-zurich'

const DEFAULT_EU_ADEQUATE_REGIONS = new Set<string>([
  'eu-central-1',
  'eu-west-1',
  'eu-north-1',
  'eu-west-3',
  'eu-south-1',
  'ch-zurich',
  'eea',
  'eu',
])

const PII_FIELD_RE = /(email|phone|mobile|iban|ssn|tax_id|license_plate|street_address|home_lat|home_lon|full_name|birth_date)/i

export interface DataResidencyCheckResult {
  allowed: boolean
  destinationRegion: string
  regionApproved: boolean
  unredactedPiiFields: string[]
  reasons: string[]
}

function findPiiFields(obj: unknown, prefix = '', depth = 0): string[] {
  if (depth > 8 || obj === null || obj === undefined || typeof obj !== 'object')
    return []
  if (Array.isArray(obj))
    return obj.slice(0, 20).flatMap((item, idx) => findPiiFields(item, `${prefix}[${idx}]`, depth + 1))

  const found: string[] = []

  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (PII_FIELD_RE.test(key) && val !== null && val !== undefined && val !== '' && val !== '[REDACTED]')
      found.push(path)
    else if (typeof val === 'object' && val !== null)
      found.push(...findPiiFields(val, path, depth + 1))
  }

  return found
}

export function evaluateDataResidencyExport(input: {
  destinationRegion: string
  payload: unknown
  allowPiiInApprovedRegion?: boolean
  approvedRegions?: string[]
}): DataResidencyCheckResult {

  const region = input.destinationRegion.trim().toLowerCase()
  const allowSet = input.approvedRegions
    ? new Set(input.approvedRegions.map(r => r.trim().toLowerCase()))
    : DEFAULT_EU_ADEQUATE_REGIONS
  const regionApproved = allowSet.has(region)
  const unredactedPiiFields = findPiiFields(input.payload)
  const reasons: string[] = []

  if (!regionApproved)
    reasons.push(`Destination region '${region}' is outside the approved EU/EEA data-residency allowlist.`)

  if (unredactedPiiFields.length > 0 && (!regionApproved || !input.allowPiiInApprovedRegion))
    reasons.push(`Unredacted personal-data field(s) detected: ${unredactedPiiFields.slice(0, 6).join(', ')}.`)

  return {
    allowed: reasons.length === 0,
    destinationRegion: region,
    regionApproved,
    unredactedPiiFields,
    reasons,
  }
}
