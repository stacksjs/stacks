import { declaredEnvironmentName } from '@stacksjs/env/environment-names'
import { path as p } from '@stacksjs/path'

/**
 * The environments `config/cloud.ts` declares, as it spells them. Read before
 * any environment's own secrets are loaded, because which file those are in
 * depends on the answer, so under a query that keeps it out of the way of the
 * evaluation a deploy uses. No config, or one that cannot be read yet, declares none.
 */
export async function declaredEnvironments(): Promise<string[]> {
  try {
    const { tsCloud } = await import(`${p.projectPath('config/cloud.ts')}?names`) as { tsCloud?: { environments?: Record<string, unknown> } }
    return Object.keys(tsCloud?.environments ?? {})
  }
  catch {
    return []
  }
}

/** The name this project deploys `requested` under: see {@link declaredEnvironmentName}. */
export async function deployedEnvironmentName(requested: string): Promise<string> {
  return declaredEnvironmentName(requested, await declaredEnvironments())
}
