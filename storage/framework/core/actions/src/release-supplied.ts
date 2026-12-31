/**
 * Apps get these packages through `stacks` rather than declaring them, so a
 * new release reaches an app only once Stacks asks for it. An app's lockfile
 * keeps whatever still satisfies the range: publishing ts-cloud 0.17.15 and
 * then a Stacks release that still said `^0.17.14` would move nobody.
 */
export const SUPPLIED_PACKAGES = ['@stacksjs/ts-cloud'] as const

export interface SuppliedBehind { name: string, declared: string, latest: string }

/** The newest version npm has published, or undefined when it cannot say. */
export async function npmLatestVersion(name: string): Promise<string | undefined> {
  try {
    const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}/latest`, { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) return undefined

    const { version } = await response.json() as { version?: unknown }
    return typeof version === 'string' ? version : undefined
  }
  catch {
    return undefined
  }
}

/** Supplied packages with a newer release than the minimum Stacks asks for. */
export async function suppliedBehind(dependencies: Record<string, string> = {}, latestOf: (name: string) => Promise<string | undefined> = npmLatestVersion): Promise<SuppliedBehind[]> {
  const behind: SuppliedBehind[] = []

  for (const name of SUPPLIED_PACKAGES) {
    const declared = dependencies[name]
    const minimum = declared?.match(/^[\^~]?(\d+\.\d+\.\d+)$/)?.[1]
    if (!declared || !minimum) continue

    const latest = await latestOf(name)
    if (latest && Bun.semver.order(latest, minimum) > 0) behind.push({ name, declared, latest })
  }

  return behind
}
