import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Missing hooks are optional; present hooks and their imports must succeed. */
async function runDeployHook(cwd: string, name: 'beforeDeploy' | 'afterDeploy', context: () => object | Promise<object>): Promise<boolean> {
  const file = ['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs'].map(extension => join(cwd, `cloud/deploy-script${extension}`)).find(existsSync)
  if (!file) return false

  const module = await import(pathToFileURL(file).href) as { [hook: string]: unknown, default?: { [hook: string]: unknown } }
  const owner = Object.hasOwn(module, name) ? module : module.default
  if (!owner || !Object.hasOwn(owner, name)) return false

  const hook = owner[name]
  if (typeof hook !== 'function') throw new Error(`cloud/deploy-script ${name} must be a function`)

  await hook(await context())
  return true
}

export function runBeforeDeployHook(cwd: string, context: { environment: string, region: string }): Promise<boolean> {
  return runDeployHook(cwd, 'beforeDeploy', () => context)
}

/** `context` is a function because reading the stack's outputs is wasted without a hook to read them. */
export function runAfterDeployHook(cwd: string, context: () => Promise<{ environment: string, region: string, outputs: Record<string, string> }>): Promise<boolean> {
  return runDeployHook(cwd, 'afterDeploy', context)
}
