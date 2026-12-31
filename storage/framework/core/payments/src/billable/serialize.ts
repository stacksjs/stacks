/**
 * Queue operations on one provider resource in this process. Each waiter
 * re-reads persisted state after its predecessor, including after a failure.
 */
export function serializeById(): <T>(id: string, run: () => Promise<T>) => Promise<T> {
  const pending = new Map<string, Promise<void>>()
  return async (id, run) => {
    const previous = pending.get(id)
    const { promise, resolve } = Promise.withResolvers<void>()
    pending.set(id, promise)

    try {
      if (previous)
        await previous
      return await run()
    }
    finally {
      if (pending.get(id) === promise)
        pending.delete(id)
      resolve()
    }
  }
}
