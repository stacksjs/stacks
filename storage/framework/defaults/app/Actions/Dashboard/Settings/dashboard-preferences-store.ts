import type { RequestInstance } from '@stacksjs/types'
import type { DashboardPreferences, DashboardPreferencesResponse } from '../../../../views/dashboard/composables/dashboard-preferences'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { db, lockRow, readCommittedTransactionOptions } from '@stacksjs/database/runtime'
import { isLocalDeployment } from '@stacksjs/env'
import { installBrandTheme } from '../../../../resources/functions/dashboard/brand'
import { InvalidDashboardPreference, parseDashboardPreferences, PREFERENCE_GROUPS } from '../../../../views/dashboard/composables/dashboard-preferences'
import { sidebarOrderPath, sidebarOrderScope } from './sidebar-order-store'

export type DashboardPreferenceViewer = 'local' | number

declare module '@stacksjs/database/runtime' {
  interface DatabaseSchema {
    dashboard_preferences: {
      id: number
      user_id: number
      appearance: string | null
      themes: string | null
      onboarding: string | null
    }
  }
}

export function dashboardPreferenceUserId(value: unknown): number | undefined {
  const id = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export async function dashboardPreferenceViewer(request: RequestInstance): Promise<DashboardPreferenceViewer | undefined> {
  // The app's own theme is one a person can have saved.
  installBrandTheme()
  if (isLocalDeployment()) return 'local'

  return dashboardPreferenceUserId((await request.user())?.id)
}

function location(viewer: DashboardPreferenceViewer, projectRoot?: string) {
  return { viewer: viewer === 'local' ? 'preferences:local' : `preferences:user:${viewer}`, projectRoot }
}

export function dashboardPreferenceScope(viewer: DashboardPreferenceViewer, projectRoot?: string): string {
  return viewer === 'local'
    ? sidebarOrderScope(location(viewer, projectRoot))
    : createHash('sha256').update(`dashboard-preferences:user:${viewer}`).digest('hex').slice(0, 32)
}

async function readLocal(path: string): Promise<DashboardPreferences> {
  try { return parseDashboardPreferences(JSON.parse(await readFile(path, 'utf8'))) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}

    throw error
  }
}

// The local dashboard runs in a single process. Serialize read/merge/write
// cycles so two tabs changing different groups preserve one another's edits.
const localWrites = new Map<string, Promise<DashboardPreferences>>()

async function patchLocal(path: string, patch: DashboardPreferences, initialize: boolean): Promise<DashboardPreferences> {
  const previous = localWrites.get(path)
  const pending = (async () => {
    await previous?.catch(() => undefined)
    const current = await readLocal(path)
    const next = initialize ? { ...patch, ...current } : { ...current, ...patch }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temp = `${path}.${randomUUID()}.tmp`

    try {
      await writeFile(temp, `${JSON.stringify(next)}\n`, { flag: 'wx', mode: 0o600 })
      await rename(temp, path)
    }
    finally { await rm(temp, { force: true }) }
    return next
  })()
  localWrites.set(path, pending)
  try { return await pending }
  finally { if (localWrites.get(path) === pending) localWrites.delete(path) }
}

function decodeRow(row: Partial<Record<typeof PREFERENCE_GROUPS[number], unknown>> | undefined): DashboardPreferences {
  const groups: Record<string, unknown> = {}

  for (const group of PREFERENCE_GROUPS) {
    const value = row?.[group]
    if (value !== undefined && value !== null)
      groups[group] = typeof value === 'string' ? JSON.parse(value) : value
  }

  try {
    return parseDashboardPreferences(groups)
  }
  catch (error) {
    // The app may have renamed or dropped the theme this account had picked.
    if (!(error instanceof InvalidDashboardPreference) || !error.field.startsWith('themes.'))
      throw error

    return parseDashboardPreferences({ ...groups, themes: undefined })
  }
}

export async function readDashboardPreferences(viewer: DashboardPreferenceViewer, projectRoot?: string): Promise<DashboardPreferencesResponse> {
  const preferences = viewer === 'local'
    ? await readLocal(sidebarOrderPath(location(viewer, projectRoot)))
    : decodeRow(await db.selectFrom('dashboard_preferences').selectAll().where('user_id', '=', viewer).executeTakeFirst())
  return { scope: dashboardPreferenceScope(viewer, projectRoot), preferences }
}

export async function patchDashboardPreferences(viewer: DashboardPreferenceViewer, patch: DashboardPreferences, initialize = false): Promise<DashboardPreferencesResponse> {
  const preferences = viewer === 'local'
    ? await patchLocal(sidebarOrderPath(location(viewer)), patch, initialize)
    : await db.transaction(async (trx) => {
        // Lock the account before querying the preference row, including the
        // first edit when the row does not exist. This also works across servers.
        await lockRow(trx, 'users', { id: viewer })
        const row = await db.selectFrom('dashboard_preferences').selectAll().where('user_id', '=', viewer).executeTakeFirst()
        const current = decodeRow(row)
        const next = initialize ? { ...patch, ...current } : { ...current, ...patch }
        const changes = {
          appearance: next.appearance ? JSON.stringify(next.appearance) : null,
          themes: next.themes ? JSON.stringify(next.themes) : null,
          onboarding: next.onboarding ? JSON.stringify(next.onboarding) : null,
        }
        if (row) await db.updateTable('dashboard_preferences').set(changes).where('user_id', '=', viewer).execute()
        else await db.insertInto('dashboard_preferences').values({ ...changes, user_id: viewer }).execute()
        return next
      }, readCommittedTransactionOptions())
  return { scope: dashboardPreferenceScope(viewer), preferences }
}
