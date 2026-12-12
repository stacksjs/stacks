import { cpSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { $ } from 'bun'
import { log } from '@stacksjs/cli'
import { defaultsPackagePath, frameworkPath } from '@stacksjs/path'

log.info('Building Server...')

const serverDir = frameworkPath('server')
if (!existsSync(join(serverDir, 'build.ts'))) {
  const packagedServer = join(defaultsPackagePath(), 'project/storage/framework/server')
  if (existsSync(join(packagedServer, 'build.ts')))
    cpSync(packagedServer, serverDir, { recursive: true })
}

$.cwd(frameworkPath('server'))

await $`bun build.ts`
