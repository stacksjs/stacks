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
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"')
}

export function buildOpenMetricsText(samples: readonly OpenMetricSample[]): string {
  const seenHeaders = new Set<string>()
  const lines: string[] = []

  for (const sample of samples) {
    if (!Number.isFinite(sample.value))
      continue
    const name = safeMetricName(sample.name)
    if (!seenHeaders.has(name)) {
      seenHeaders.add(name)
      lines.push(`# HELP ${name} ${sample.help.replace(/[\r\n]+/g, ' ')}`)
      lines.push(`# TYPE ${name} ${sample.type}`)
    }
    const labelPairs = sample.labels
      ? Object.entries(sample.labels)
          .filter(([k]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k))
          .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
      : []
    const labelStr = labelPairs.length > 0 ? `{${labelPairs.join(',')}}` : ''
    lines.push(`${name}${labelStr} ${sample.value}`)
  }

  lines.push('')
  return lines.join('\n')
}
