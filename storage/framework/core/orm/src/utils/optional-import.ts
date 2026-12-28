/**
 * Load an optional peer package only when the calling trait or helper actually
 * executes, without causing `bun build --compile` to statically bundle that
 * package (Stripe, AWS, Search, Realtime, Queue, Auth) into every compiled
 * application that merely imports `@stacksjs/orm`.
 */
export function loadOptionalPackage<T = Record<string, unknown>>(specifier: string): Promise<T> {
  return import(specifier) as Promise<T>
}
