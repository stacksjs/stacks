import { join } from 'node:path'

export async function dashboardAppIconPath(defaultsRoot: string, projectRoot: string, choice?: unknown): Promise<string | undefined> {
  const images = 'resources/assets/images'

  if (choice !== undefined) {
    const { DEFAULT_DASHBOARD_APP_ICON, isDashboardAppIcon } = await import(
      join(defaultsRoot, 'views/dashboard/composables/dashboard-app-icon.ts')
    )

    if (isDashboardAppIcon(choice) && choice !== DEFAULT_DASHBOARD_APP_ICON) {
      const path = join(defaultsRoot, images, 'dashboard-icons', `${choice}.png`)
      if (await Bun.file(path).exists()) return path
    }
  }

  const app = join(projectRoot, images, 'app-icon.png')
  if (await Bun.file(app).exists()) return app

  const fallback = join(defaultsRoot, images, 'app-icon.png')
  return await Bun.file(fallback).exists() ? fallback : undefined
}
