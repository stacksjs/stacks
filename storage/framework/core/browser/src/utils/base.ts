export { toString } from '@stacksjs/strings'

// export function assert(condition: boolean, message: string): asserts condition {
//   if (!condition)
//     throw new Error(message)
// }

// export function noop() {}

export async function loop(times: number, callback: (index: number) => unknown): Promise<void> {
  const count = Number.isFinite(times) ? Math.max(0, Math.floor(times)) : 0
  for (let i = 0; i < count; i++)
    await callback(i)
}
