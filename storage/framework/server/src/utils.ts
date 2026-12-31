import { cpSync, existsSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import process from 'node:process'
import { log, runCommand } from '@stacksjs/cli'
import { app } from '@stacksjs/config'
import { cloudPath, frameworkCloudPath, frameworkPath, projectPath, userServerPath } from '@stacksjs/path'
import { hasFiles } from '@stacksjs/storage'
import { slug } from '@stacksjs/strings'
import { $ } from 'bun'

export async function cleanCopy(sourcePath: string, targetPath: string, options: { excludePaths?: string[] } = {}) {
  try {
    log.debug(`Deleting ${targetPath} ...`)
    rmSync(targetPath, { recursive: true, force: true })
    if (!existsSync(sourcePath))
      return

    const excluded = (options.excludePaths ?? []).map(p => resolve(p))
    const isExcluded = (src: string): boolean => {
      const normalized = resolve(src)
      return excluded.some(ex => normalized === ex || normalized.startsWith(`${ex}${sep}`))
    }

    log.debug(`Copying ${sourcePath} to ${targetPath} ...`)
    cpSync(sourcePath, targetPath, {
      recursive: true,
      filter: src => !isExcluded(src),
    })
    log.debug(`Done copying ${sourcePath} to ${targetPath}`)
  }
  catch (error) {
    log.error(`Error copying ${sourcePath} to ${targetPath}: ${error}`)
  }
}

/**
 * Remove every file matching `pattern` under `rootDir` using `Bun.Glob` +
 * `rmSync` (avoiding literal `**` argv strings that `rm` does not expand).
 */
export function removeMatchingFiles(rootDir: string, pattern: string): number {
  if (!existsSync(rootDir))
    return 0

  let removed = 0
  const glob = new Bun.Glob(pattern)

  for (const rel of glob.scanSync({ cwd: rootDir, dot: true, onlyFiles: true })) {
    rmSync(join(rootDir, rel), { force: true })
    removed++
  }

  return removed
}

export async function useCustomOrDefaultServerConfig() {
  if (hasFiles(projectPath('server'))) {
    $.cwd(frameworkPath('server'))

    // if we have a custom server configuration, use it by copying it to the server directory
    await $`cp -r ../../../server .`

    return log.debug('Using custom server configuration')
  }

  log.debug('Using default server configuration')
}

export async function buildDockerImage() {
  log.info('Preparing build...')

  // delete old CDK relating files, to always build fresh
  log.info('Deleting old CDK files...')
  log.info('Deleting old cdk.out ...')
  rmSync(frameworkCloudPath('cdk.out/'), { recursive: true, force: true })
  log.success('Deleted old cdk.out')

  log.info('Deleting old CDK context file...')
  rmSync(frameworkCloudPath('cdk.context.json'), { force: true })
  log.success('Deleted old cdk.context.json')

  log.info('Deleting old dist.zip file...')
  rmSync(cloudPath('dist.zip'), { force: true })
  log.success('Deleted old dist.zip')

  log.info('Deleting .DS_Store files...')
  removeMatchingFiles(frameworkPath(), '**/.DS_Store')
  log.success('Deleted .DS_Store files')

  log.info('Deleting sourcemaps...')
  removeMatchingFiles(frameworkPath(), '**/*.map')
  log.success('Deleted sourcemaps')

  log.info('Deleting cache files...')
  rmSync(frameworkPath('cache/dashboard'), { recursive: true, force: true })
  rmSync(frameworkPath('cache/docs'), { recursive: true, force: true })
  log.success('Deleted cache files')

  log.info('Copying project files...')
  log.info('Copying config files...')
  await cleanCopy(projectPath('config'), frameworkPath('server/config'))
  log.success('Copied config files')

  log.info('Copying docs files...')
  await cleanCopy(projectPath('docs'), frameworkPath('server/docs'))
  log.success('Copied docs files')

  // Exclude `storage/framework/server` itself so staging `storage/` never
  // recursively copies the server build directory into itself.
  log.info('Copying storage files...')
  await cleanCopy(projectPath('storage'), frameworkPath('server/storage'), {
    excludePaths: [frameworkPath('server')],
  })
  log.success('Copied storage files')

  // Never copy plaintext `.env` into the Docker build context — runtime secrets
  // must be supplied via container environment / secret manager.

  const stagedServer = userServerPath()
  removeMatchingFiles(join(stagedServer, 'storage/framework'), '**/dist/*.js.map')
  removeMatchingFiles(join(stagedServer, 'storage'), '**/*.lockb')
  removeMatchingFiles(stagedServer, '**/.DS_Store')
  removeMatchingFiles(stagedServer, '**/README.md')
  removeMatchingFiles(stagedServer, '**/browser-auto-imports.json')
  removeMatchingFiles(stagedServer, '**/server-auto-imports.json')

  Bun.$.cwd(stagedServer)
  await Bun.$`rm -rf ./storage/framework/core/**/tests`.nothrow()
  await Bun.$`rm -rf ./storage/framework/**/src`.nothrow()
  await Bun.$`rm -rf ./storage/framework/docs`.nothrow()
  await Bun.$`rm -rf ./storage/framework/types`.nothrow()
  await Bun.$`rm -rf ./storage/framework/cloud/cdk_out`.nothrow()
  await Bun.$`rm -rf ./storage/**/node_modules`.nothrow()

  await log.success('Optimized Docker Image size')
  await log.success('Server ready to be built')

  if (!app.name) {
    await log.error('Please provide a name for your app in your config file')
    process.exit(1)
  }

  await runCommand(['docker', 'build', '--pull', '-t', slug(app.name), '.'], { cwd: frameworkPath('server') })

  log.debug('Server built')
}
