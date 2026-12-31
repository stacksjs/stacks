function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseSettings(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw)
      return isPlainObject(parsed) ? parsed : {}
    }
    catch {
      return {}
    }
  }

  return isPlainObject(raw) ? raw : {}
}

export function mergeSettings(
  existing: Readonly<Record<string, unknown>>,
  incoming?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (!incoming)
    return { ...existing }

  const merged: Record<string, unknown> = { ...existing }

  for (const [key, value] of Object.entries(incoming)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      continue

    if (isPlainObject(value) && isPlainObject(merged[key]))
      merged[key] = mergeSettings(merged[key] as Record<string, unknown>, value)
    else
      merged[key] = value
  }

  return merged
}
