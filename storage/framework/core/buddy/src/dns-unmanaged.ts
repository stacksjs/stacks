/**
 * DNS records a deploy cannot write itself: no provider credentials are set,
 * or none of the configured providers holds the zone. Kept apart from the
 * deploy command, with nothing to import, so it can be tested on its own.
 */

/** The A records a name has now, or none when it does not resolve. Never throws. */
export async function resolveAddresses(fqdn: string): Promise<string[]> {
  try {
    const { resolve4 } = await import('node:dns/promises')
    return await resolve4(fqdn)
  }
  catch {
    return []
  }
}

/**
 * Report names this deploy cannot write: each one that already points at the
 * box reads as correct, and only the rest ask to be set by hand. Returns how
 * many still need it, so a deploy that has nothing left to do says so.
 *
 * `why` finishes the sentence for a name that needs work, such as "no DNS
 * provider credentials are set".
 */
export async function reportUnmanagedRecords(
  fqdns: string[],
  ip: string,
  why: string,
  logger: { success: (message: string) => void, warn: (message: string) => void },
  resolve: (fqdn: string) => Promise<string[]> = resolveAddresses,
): Promise<number> {
  const answers = await Promise.all(fqdns.map(fqdn => resolve(fqdn).catch(() => [] as string[])))
  let left = 0
  fqdns.forEach((fqdn, index) => {
    const current = answers[index]!

    if (current.includes(ip)) {
      logger.success(`  DNS: ${fqdn} → ${ip} (externally managed, already correct)`)
      return
    }

    left++
    if (current.length === 0)
      logger.warn(`  DNS: ${fqdn} does not resolve and ${why} - create it manually: A ${fqdn} → ${ip}`)
    else
      logger.warn(`  DNS: ${fqdn} resolves to ${current.join(', ')} but this deploy targets ${ip}, and ${why} - update it manually: A ${fqdn} → ${ip}`)
  })
  return left
}
