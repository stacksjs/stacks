/** Only numbers and decimal strings are ids. Number(true) and Number([1]) both alias row 1. */
export function decimalInput(value: unknown): number {
  if (typeof value === 'number')
    return value

  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN
}

export function kanbanId(value: unknown): number {
  const id = decimalInput(value)
  return Number.isSafeInteger(id) && id > 0 ? id : 0
}
