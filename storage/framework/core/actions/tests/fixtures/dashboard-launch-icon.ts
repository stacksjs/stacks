import { equal } from 'node:assert/strict'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultsPath, projectPath } from '@stacksjs/path'
import { patchDashboardPreferences } from '../../../../defaults/app/Actions/Dashboard/Settings/dashboard-preferences-store'
import { openDashboardNativeWindow } from '../../src/dev/dashboard-native'

if (import.meta.main) {
  const directory = process.env.XDG_CONFIG_HOME!
  const argumentsFile = join(directory, 'craft-arguments')
  const executable = join(directory, 'craft')
  await Bun.write(executable, '#!/bin/sh\nprintf "%s\\n" "$@" > "${0%/*}/craft-arguments"\n')
  await chmod(executable, 0o700)
  const sdk = join(directory, 'craft.ts')
  await Bun.write(sdk, 'export const resolveCraftBinary = (path: string) => path\n')
  process.env.CRAFT_SDK_SRC = sdk
  process.env.CRAFT_BIN = executable

  const defaults = defaultsPath('resources/assets/images')
  const app = projectPath('resources/assets/images/app-icon.png')
  for (const [appIcon, path] of [
    ['midnight', join(defaults, 'dashboard-icons/midnight.png')],
    ['app', await Bun.file(app).exists() ? app : join(defaults, 'app-icon.png')],
  ] as const) {
    await patchDashboardPreferences('local', {
      appearance: { sidebarStyle: 'macos', colorMode: 'system', hiddenSections: [], appIcon },
    })
    const child = await openDashboardNativeWindow('http://127.0.0.1:3002', false)
    equal(await child?.exited, 0)
    const args = (await Bun.file(argumentsFile).text()).trimEnd().split('\n')
    equal(args[args.indexOf('--icon') + 1], path)
    equal(await Bun.file(path).exists(), true)
  }
  console.log('dashboard launcher icon OK')
}
