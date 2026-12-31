/**
 * Copy an Object with its values
 *
 * @param obj Object which needs to be copied
 * @returns A copy of the object
 */
export function shallowCopy<T>(obj: T): T {
  if (Array.isArray(obj)) {
    return obj.slice() as T // Clone the array
  }

  if (typeof obj === 'object' && obj !== null) {
    const copy: Record<string, unknown> = {}
    const source = obj as Record<string, unknown>

    for (const key in source) {
      if (Object.prototype.hasOwnProperty.call(source, key))
        copy[key] = shallowCopy(source[key])
    }

    return copy as T
  }

  return obj // For primitive values, return as is
}
