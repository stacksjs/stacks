import type { RequestInstance } from '@stacksjs/types'
import { deepEqual, equal, notEqual } from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { migrateFrameworkFeatureTables } from '@stacksjs/database/runtime'
import { eraseSubject, exportSubjectData } from '@stacksjs/orm'
import show from '../../../../defaults/app/Actions/Dashboard/Settings/DashboardPreferencesShowAction'
import update from '../../../../defaults/app/Actions/Dashboard/Settings/DashboardPreferencesUpdateAction'
import DashboardPreference from '../../../../defaults/app/Models/DashboardPreference'
import User from '../../../../defaults/app/Models/User'
import { join } from 'node:path'

if (import.meta.main) {
  const sqlite = new Database(process.env.DB_DATABASE_PATH!)
  sqlite.exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, password TEXT, avatar TEXT
  );
  INSERT INTO users (id, name, email, password) VALUES
    (1, 'Ada', 'ada@example.test', 'hash'),
    (2, 'Bess', 'bess@example.test', 'hash');`)
  sqlite.exec(await Bun.file(join(import.meta.dir, '../../../../../../database/migrations/1789486698558-create-gdpr_requests-table.sql')).text())
  sqlite.close()

  const migration = await migrateFrameworkFeatureTables({ tables: ['dashboard_preferences'] })
  equal(migration.success, true, migration.error)
  deepEqual(migration.tables, ['dashboard_preferences'])
  const request = (id?: number, jsonBody?: unknown) => ({
    user: async () => id ? { id } : null,
    jsonBody,
  }) as RequestInstance
  const read = (id: number) => show.handle(request(id)).then(response => response.json())
  const save = (id: number, jsonBody: unknown) => update.handle(request(id, jsonBody))

  equal((await show.handle(request())).status, 401)
  equal((await update.handle(request())).status, 401)
  const ada = await read(1)
  const bess = await read(2)
  notEqual(ada.scope, bess.scope)
  deepEqual(ada.preferences, {})
  deepEqual(bess.preferences, {})
  const appearance = { colorMode: 'dark', sidebarStyle: 'macos', hiddenSections: [], appIcon: 'glacier', desktopPresence: 'both', openAtLogin: true }
  const themes = { light: 'original', dark: 'system-cleaner', installed: [], tint: true }
  const onboarding = { version: 1, completedAt: null, skippedAt: null }
  const saves = await Promise.all([
    save(1, { scope: ada.scope, preferences: { appearance } }),
    save(1, { scope: ada.scope, preferences: { themes } }),
    save(2, { scope: bess.scope, preferences: { onboarding } }),
  ])
  for (const response of saves) equal(response.status, 200, await response.text())
  equal((await save(2, { scope: ada.scope, preferences: { themes } })).status, 409)
  equal((await save(1, { scope: ada.scope, userId: 2, preferences: { themes } })).status, 422)
  const savedAda = await read(1)
  deepEqual(savedAda.preferences, { appearance, themes })
  deepEqual((await read(2)).preferences, { onboarding })
  const refusedIcon = await save(1, { scope: ada.scope, preferences: { appearance: { ...appearance, appIcon: '../outside.png' } } })
  equal(refusedIcon.status, 422)
  const refusedPresence = await save(1, { scope: ada.scope, preferences: { appearance: { ...appearance, desktopPresence: 'taskbar' } } })
  equal(refusedPresence.status, 422)
  const refusedLogin = await save(1, { scope: ada.scope, preferences: { appearance: { ...appearance, openAtLogin: 'yes' } } })
  equal(refusedLogin.status, 422)
  deepEqual((await read(1)).preferences.appearance, appearance)

  const response = await save(1, {
    scope: ada.scope,
    preferences: { appearance: { ...appearance, colorMode: 'light' }, onboarding },
    initialize: true,
  })
  equal(response.status, 200)
  deepEqual((await response.json()).preferences, { appearance, themes, onboarding })

  const models = { User, DashboardPreference }
  const exported = await exportSubjectData(1, { models })
  const [row] = exported.data.DashboardPreference ?? []
  deepEqual(JSON.parse(String(row?.appearance)), appearance)
  deepEqual(JSON.parse(String(row?.themes)), themes)
  const erased = await eraseSubject(1, { models, revokeCredentials: false })
  equal(erased.changes.find(model => model.model === 'DashboardPreference')?.changed, 1)
  deepEqual((await read(1)).preferences, {})
  deepEqual((await read(2)).preferences, { onboarding })
  console.log('dashboard account preferences OK')
}
