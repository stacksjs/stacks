import type { MobileProjectInference } from '@stacksjs/mobile'
import { resolveAndroidMobileConfig, resolveIosMobileConfig } from '@stacksjs/mobile'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export { resolveAndroidMobileConfig, resolveIosMobileConfig }

const CONVENTIONAL_MOBILE_ICON_PATHS: readonly string[] = [
  'resources/desktop/icon-phone.png',
  'resources/mobile/icon.png',
  'resources/desktop/icon.png',
  'resources/assets/images/app-icon.png',
  'resources/app-icons/icon.png',
]

const CONVENTIONAL_MOBILE_SPLASH_LOGOS: readonly string[] = [
  'resources/mobile/launch-logo.png',
  'resources/desktop/launch-logo.png',
]

function hasStxFiles(dir: string): boolean {
  if (!existsSync(dir)) return false

  try {
    return readdirSync(dir).some(entry => entry.endsWith('.stx') && statSync(join(dir, entry)).isFile())
  }
  catch {
    return false
  }
}

function displayNameFromPkg(rawName: string | undefined): string | undefined {
  const cleaned = (rawName ?? '').trim().replace(/^@[^/]+\//, '')
  if (!cleaned) return undefined
  if (/[A-Z]/.test(cleaned) && !/[-_]/.test(cleaned)) return cleaned

  return cleaned.replace(/[-_]+/g, ' ').replace(/(^|\s)\w/g, c => c.toUpperCase())
}

function slugFromPkg(rawName: string | undefined): string | undefined {
  const slug = (rawName ?? '').trim().replace(/^@[^/]+\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || undefined
}

/**
 * Inspect a project root's `package.json` and conventional asset/screen
 * directories to feed inferred defaults into `resolveIosMobileConfig` and
 * `resolveAndroidMobileConfig`.
 */
export function probeMobileProjectDefaults(root: string): MobileProjectInference {
  let pkg: { name?: string, version?: string, homepage?: string } = {}
  const pkgPath = join(root, 'package.json')

  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as typeof pkg
    }
    catch {}
  }

  let appIcon: string | undefined

  for (const rel of CONVENTIONAL_MOBILE_ICON_PATHS) {
    const abs = join(root, rel)

    if (existsSync(abs) && statSync(abs).isFile()) {
      appIcon = rel
      break
    }
  }

  let splashLogo: string | undefined

  for (const rel of CONVENTIONAL_MOBILE_SPLASH_LOGOS) {
    const abs = join(root, rel)

    if (existsSync(abs) && statSync(abs).isFile()) {
      splashLogo = rel
      break
    }
  }

  const mobileDir = 'resources/native/mobile'
  const defaultDir = 'resources/native'
  const nativeScreensDir = hasStxFiles(join(root, mobileDir))
    ? mobileDir
    : hasStxFiles(join(root, defaultDir))
      ? defaultDir
      : existsSync(join(root, mobileDir))
        ? mobileDir
        : defaultDir

  const appName = displayNameFromPkg(pkg.name)
  const slug = slugFromPkg(pkg.name)

  return {
    ...(appName ? { appName } : {}),
    ...(slug ? { slug } : {}),
    ...(pkg.version?.trim() ? { version: pkg.version.trim() } : {}),
    ...(pkg.homepage?.trim() ? { url: pkg.homepage.trim() } : {}),
    ...(appIcon ? { appIcon } : {}),
    ...(splashLogo ? { splashLogo } : {}),
    nativeScreensDir,
  }
}
