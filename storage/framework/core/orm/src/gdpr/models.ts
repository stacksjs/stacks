import type { RegisteredModelDefinition } from '../model-registry'
import { path } from '@stacksjs/path'
import { loadEveryModel } from '../model-registry'

/**
 * The model definitions GDPR requests run against: the framework defaults,
 * with the app's own `app/Models` overriding them by name - the same merge the
 * generated API routes and the OpenAPI spec read.
 *
 * A default whose table this app never migrated is still in the set; the
 * engine reports it as skipped rather than querying a table that is not there.
 * One that cannot be loaded stops the request: its rows would be left out of an
 * export, or left behind by an erasure, with nobody told.
 */
export async function loadGdprModels(): Promise<Record<string, RegisteredModelDefinition>> {
  return loadEveryModel({
    defaultsRoot: path.frameworkPath('defaults/app/Models'),
    userRoot: path.userModelsPath(),
  })
}
