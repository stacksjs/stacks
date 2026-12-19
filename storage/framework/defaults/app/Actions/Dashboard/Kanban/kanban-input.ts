/** Only numbers and decimal strings are ids. Number(true) and Number([1]) both alias row 1. */
export function kanbanId(value: unknown): number {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : 0
}
