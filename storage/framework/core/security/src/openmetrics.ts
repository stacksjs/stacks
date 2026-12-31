/**
 * Prometheus / OpenMetrics 0.0.4 text format serializer with strict metric
 * name and label escaping.
 */

export interface OpenMetricSample {
  name: string
  help: string
  type: 'gauge' | 'counter'
  value: number
  labels?: Record<string, string | number>
}

function safeMetricName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_:]/g, '_').replace(/^[^a-zA-Z_:]/, '_')
}

function escapeLabelValue(raw: string | number): string {
  return String(raw)
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"')
}

export function buildOpenMetricsText(samples: readonly OpenMetricSample[]): string {
  const families = new Map<string, { help: string, type: 'gauge' | 'counter', lines: string[] }>()

  for (const sample of samples) {
    if (!Number.isFinite(sample.value))
      continue

    const name = safeMetricName(sample.name)
    let family = families.get(name)

    if (!family) {
      family = {
        help: sample.help.replace(/[\r\n]+/g, ' '),
        type: sample.type,
        lines: [],
      }
      families.set(name, family)
    }

    const labelPairs = sample.labels
      ? Object.entries(sample.labels)
          .filter(([k]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k))
          .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
      : []
    const labelStr = labelPairs.length > 0 ? `{${labelPairs.join(',')}}` : ''
    family.lines.push(`${name}${labelStr} ${sample.value}`)
  }

  const lines: string[] = []

  for (const [name, family] of families.entries()) {
    lines.push(`# HELP ${name} ${family.help}`)
    lines.push(`# TYPE ${name} ${family.type}`)
    lines.push(...family.lines)
  }

  lines.push('')
  return lines.join('\n')
}
