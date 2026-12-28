import type { DiscoveredModel } from './dev/dashboard-utils'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { config, feature } from '@stacksjs/config'
import { storagePath } from '@stacksjs/path'
import { buildManifest, discoverProjectModels, modelsWithEnabledFeatures, writeFileIfChanged } from './dev/dashboard-utils'
import { resolveDefaultsRoot } from './dev/defaults-resources'

/**
 * Write what the sidebar knows about the app: its models, the section toggles
 * and the app's own nav sections. The web sidebar runs in STX server-script
 * context and reads this file synchronously.
 *
 * Both page servers call it. Only the dev one did, so a deployed panel listed
 * none of the app's models.
 *
 * Under `framework/runtime/`, which `.gitignore` covers: the manifest is made
 * per app from its own models and config, so it is local state.
 */
export async function writeDashboardManifest(models?: DiscoveredModel[]): Promise<DiscoveredModel[]> {
  const functions = join(resolveDefaultsRoot(), 'resources/functions/dashboard')
  const [{ frameworkModelFeature }, { readDashboardPageAvailability }, { resolveDashboardNav }, found] = await Promise.all([
    import('@stacksjs/orm'),
    import(join(functions, 'page-availability.ts')),
    import(join(functions, 'toggles.ts')),
    models ?? discoverProjectModels(),
  ])
  const discovered = modelsWithEnabledFeatures(found, frameworkModelFeature, name => feature(name as Parameters<typeof feature>[0]))
  const { schemaModels, sections } = readDashboardPageAvailability()

  const manifestPath = storagePath('framework/runtime/dashboard/.discovered-models.json')
  mkdirSync(dirname(manifestPath), { recursive: true })
  writeFileIfChanged(manifestPath, JSON.stringify({
    models: buildManifest(discovered),
    schemaModels,
    sections,
    nav: resolveDashboardNav(config.dashboard),
  }, null, 2))
  return discovered
}
