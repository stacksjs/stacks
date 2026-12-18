/**
 * CMS table prefix & subsystem resolution helpers (stacksjs/stacks#3710).
 *
 * Imports only `@stacksjs/config/cms` (a leaf module with zero database or ORM
 * imports), so root `@stacksjs/cms` imports never trigger eager DB setup.
 */

import {
  CMS_PREFIXABLE_TABLES,
  CMS_SUBSYSTEMS,
  cmsSubsystem,
  cmsSubsystems,
  cmsTable,
  cmsTablePrefix,
  type CmsSubsystem,
  type CmsTableName,
} from '@stacksjs/config/cms'

export {
  CMS_PREFIXABLE_TABLES,
  CMS_SUBSYSTEMS,
  cmsSubsystem,
  cmsSubsystems,
  cmsTable,
  cmsTablePrefix,
}
export type { CmsSubsystem, CmsTableName }

/**
 * Resolve a CMS table name with `config.cms.tablePrefix` applied while
 * preserving the canonical schema literal type for query-builder column checks.
 */
export function cmsTableRef<T extends string>(table: T): T {
  return cmsTable(table) as T
}
