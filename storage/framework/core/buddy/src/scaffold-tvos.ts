import type { AppIdentity } from './scaffold-app'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Extend Buddy's generated mobile config after the minimal scaffold has trimmed optional files. */
export function scaffoldTvosApp(root: string, identity: AppIdentity): void {
  const file = join(root, 'config/mobile.ts')
  const screen = join(root, 'resources/native/tv/TV.stx')
  const mobile = existsSync(file)
    ? readFileSync(file, 'utf8')
    : "import type { MobileConfig } from '@stacksjs/types'\n\nexport default {\n} satisfies MobileConfig\n"

  if (!/^\s*tvos\s*:/m.test(mobile)) {
    const start = /^export default \{/m
    if (!start.test(mobile))
      throw new Error('Expected the generated mobile config to export an object in config/mobile.ts')

    const target = `export default {
  tvos: {
    appName: ${JSON.stringify(identity.displayName)},
    bundleId: ${JSON.stringify(identity.bundleId + '.tv')},
    nativeScreens: { '/': 'TV' },
  },`
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, mobile.replace(start, target))
  }

  if (!existsSync(screen)) {
    mkdirSync(dirname(screen), { recursive: true })
    writeFileSync(screen, `<View class="flex-1 items-center justify-center">
  <Text class="font-bold text-4xl">${identity.displayName}</Text>
</View>
`)
  }
}
