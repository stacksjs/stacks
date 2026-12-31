import type { HqServicesConfig } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'

const supportPackage = '@stacksjs/support'

async function readPackageLocks(directory: string): Promise<(Buffer | null)[]> {
  return Promise.all(['bun.lock', 'bun.lockb', 'pantry.lock'].map(async (name) => {
    try {
      return await readFile(resolve(directory, name))
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null

      throw error
    }
  }))
}

/** Keep the opt-in SDK available to apps with isolated dependency linking. */
export async function installSupportSdk(directory: string, frameworkVersion: string, deps: {
  install: (directory: string, args: string[]) => Promise<boolean>
  installPantry?: (directory: string) => Promise<boolean>
  print: (line: string) => void
}, requestedVersion?: string): Promise<boolean> {

  const path = resolve(directory, 'package.json')

  try {
    const original = await readFile(path, 'utf8')
    const manifest = JSON.parse(original) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      overrides?: Record<string, unknown>
      resolutions?: Record<string, unknown>
    }

    if (requestedVersion && [manifest.overrides, manifest.resolutions].some((entries) => {
      const override = entries?.[supportPackage]
      return override !== undefined && override !== requestedVersion
    })) {
      deps.print('The app has a conflicting HQ Support SDK override. Update the override to match --sdk-version before installing.')
      return false
    }

    const runtimeVersion = manifest.dependencies?.[supportPackage]
    const development = manifest.devDependencies
    const devVersion = development?.[supportPackage]
    const version = requestedVersion ?? (runtimeVersion || devVersion || frameworkVersion)
    const spec = `${supportPackage}@${version}`
    const usesPantry = existsSync(resolve(directory, 'pantry.lock'))

    if (usesPantry && !deps.installPantry) {
      deps.print('This app has a pantry.lock. Make Pantry available and retry `buddy support:install --sdk-only`.')
      return false
    }

    const pantryInstall = usesPantry ? deps.installPantry : undefined
    const install = async () => {
      if (!pantryInstall) {
        if (!await deps.install(directory, ['install'])) throw new Error('SDK install failed')

        return true
      }

      const ok = await pantryInstall(directory).catch(() => false)
      if (!ok) deps.print('Pantry could not finish the SDK install. Resolve the Pantry install error and retry `buddy support:install --sdk-only`.')
      return ok
    }

    if (runtimeVersion === version) {
      if (!await install()) return false
    }
    else if (pantryInstall || (!runtimeVersion && development && devVersion)) {
      // Pantry generates both locks from the edited manifest. Bun add keeps an
      // existing development dependency in that section, so promote it here.
      const previousLocks = pantryInstall ? await readPackageLocks(directory) : null
      manifest.dependencies = { ...manifest.dependencies, [supportPackage]: version }
      if (development) delete development[supportPackage]
      const indent = original.match(/\n([ \t]+)"/)?.[1] ?? '  '
      const updated = `${JSON.stringify(manifest, null, indent)}\n`
      await writeFile(path, updated)
      let installed = false

      try {
        installed = await install()
      }
      finally {
        if (!installed) {
          // Keep a partially committed pin aligned with the lock the installer
          // wrote. A later run can finish refreshing the remaining lock.
          const unchanged = !previousLocks || (await readPackageLocks(directory)).every((value, index) => {
            const previous = previousLocks[index]
            return value === previous || (value !== null && previous != null && value.equals(previous))
          })
          if (unchanged && await readFile(path, 'utf8') === updated) await writeFile(path, original)
        }
      }

      if (!installed) return false
    }
    else {
      if (!await deps.install(directory, ['add', '--exact', spec])) throw new Error('SDK install failed')

      const updated = JSON.parse(await readFile(path, 'utf8')) as typeof manifest
      if (updated.dependencies?.[supportPackage] !== version) throw new Error('Requested SDK missing from runtime dependencies')
    }

    deps.print(`Installed ${spec} as an app dependency.`)
    return true
  }
  catch {
    deps.print('Buddy could not install the HQ Support SDK. Check the application package.json and retry `buddy support:install --sdk-only`.')
    return false
  }
}

export async function installSupportMessenger(config: HqServicesConfig, input: { directory: string, origin: string, frameworkVersion: string, componentSource: string, layout?: string }, deps: { fetch: (input: string, init?: RequestInit) => Promise<Response>, print: (line: string) => void, writeEnv: (entries: Record<string, string>) => Promise<void> }): Promise<boolean> {
  try {
    const service = config.supporthq
    if (!service?.key || !service.project) throw new Error('Connect first')

    const endpoint = new URL(service.url), origin = new URL(input.origin)

    for (const url of [endpoint, origin]) {
      if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('Invalid origin')
    }

    const root = await realpath(input.directory)
    const inside = (path: string) => { const result = relative(root, path); if (result.startsWith('..') || result.startsWith('/')) throw new Error('Path outside app'); return result }
    const chosen = input.layout ?? (existsSync(resolve(root, 'resources/views/layouts/default.stx')) ? 'resources/views/layouts/default.stx' : 'resources/layouts/default.stx')
    const layout = await realpath(resolve(root, chosen))
    if (!layout.endsWith('.stx')) throw new Error('Choose an stx layout')

    const layoutName = inside(layout), before = await readFile(layout, 'utf8')
    const component = resolve(root, 'resources/components/HqSupport.stx')
    await mkdir(dirname(component), { recursive: true })
    inside(await realpath(dirname(component)))

    if (existsSync(component)) {
      inside(await realpath(component))
      if (await readFile(component, 'utf8') !== input.componentSource) throw new Error('Existing customized support component')
    }

    const result = await deps.fetch(`${endpoint.origin}/api/v1/projects/${encodeURIComponent(service.project)}/installation`, { method: 'POST', headers: { Authorization: `Bearer ${service.key}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ origin: origin.origin, frameworkVersion: input.frameworkVersion }), redirect: 'error', signal: AbortSignal.timeout(10000) })
    if (!result.ok) { deps.print(`HQ.support refused the installation origin (${result.status}). No messenger was enabled.`); return false }
    const body = await result.json() as Record<string, unknown>
    if (body.project !== service.project || body.origin !== origin.origin || body.allowed !== true) throw new Error('Origin not confirmed')

    await writeFile(component, input.componentSource)

    if (!before.includes('<HqSupport')) {
      const after = /<\/body\s*>/i.test(before) ? before.replace(/<\/body\s*>/i, '  <HqSupport />\n</body>') : `${before.trimEnd()}\n\n<HqSupport />\n`
      await writeFile(layout, after)
    }

    await deps.writeEnv({ SUPPORTHQ_ENABLED: 'true', SUPPORTHQ_MESSENGER: 'true' })
    deps.print('Configured resources/components/HqSupport.stx.')
    deps.print(`Mounted <HqSupport /> in ${layoutName}.`)
    deps.print(`Approved exact messenger origin ${origin.origin}.`)
    deps.print('Enabled SUPPORTHQ_ENABLED and SUPPORTHQ_MESSENGER in .env. Optional name/email sharing remains off.')
    return true
  }
  catch { deps.print('Messenger installation did not complete. Use an app-local stx layout and a public HTTPS or local app origin; existing customized components are preserved.'); return false }
}
