import { log } from '@stacksjs/logging'
import * as p from '@stacksjs/path'
import { get, writeFile } from '@stacksjs/storage'
import { parseScaffoldName, renderStubTemplate, resolveScaffoldPath } from './scaffold-utils'
import { isDryRunActive, writeScaffold } from './scaffold-write'

export interface MakePolicyOptions {
  name?: string
  /** The model this policy is for */
  model?: string
  /** Whether to register the policy in Gates.ts */
  register?: boolean
  [key: string]: any
}

/**
 * Create a new policy file in app/Policies
 */
export async function makePolicy(options: MakePolicyOptions): Promise<boolean> {
  const name = options.name

  if (!name) {
    log.error('Policy name is required')
    return false
  }

  // Validate and ensure name ends with Policy
  const parsed = parseScaffoldName(name, { suffix: 'Policy' })
  const policyName = parsed.className
  const modelName = options.model
    ? parseScaffoldName(options.model).className
    : policyName.replace(/Policy$/, '')

  // Honor published custom stub (`stubs/policy.stub`) when present
  const customStub = renderStubTemplate('policy', {
    Name: policyName,
    name: policyName,
    Model: modelName,
    model: modelName.toLowerCase(),
  })

  // Generate policy content
  const content = customStub
    ? customStub.content
    : generatePolicyContent(policyName, modelName)

  // Write the file within app/Policies
  const policiesDir = p.appPath('Policies')
  const filePath = resolveScaffoldPath(policiesDir, `${parsed.relativeStem}.ts`)

  try {
    await writeScaffold(filePath, content, { force: options.force })
    if (isDryRunActive())
      return true
    log.success(`Created policy: ${filePath}`)

    // Register in Gates.ts if requested
    if (options.register !== false) {
      await registerPolicy(modelName, policyName)
    }

    return true
  }
  catch (error) {
    await log.error(`Failed to create policy: ${(error as Error).message}`)
    return false
  }
}

/**
 * Generate policy file content
 */
function generatePolicyContent(policyName: string, modelName: string): string {
  return `import type { GateUser } from '@stacksjs/auth'
import { BasePolicy } from '@stacksjs/auth'

/**
 * ${policyName}
 *
 * This policy controls authorization for ${modelName} model actions.
 *
 * Usage:
 * 1. Register in app/Gates.ts:
 *    policies: { '${modelName}': '${policyName}' }
 *
 * 2. Use in your code:
 *    import { Gate } from '@stacksjs/auth'
 *    await Gate.authorize('view', user, ${modelName.toLowerCase()})
 *
 * 3. Or use the middleware:
 *    route.put('/${modelName.toLowerCase()}s/:${modelName.toLowerCase()}', 'Update${modelName}')
 *      .middleware('can:update,${modelName.toLowerCase()}')
 */

// TODO: Import or define your ${modelName} type
interface ${modelName} {
  id: number
  user_id: number
  // Add your model properties here
}

export default class ${policyName} extends BasePolicy<${modelName}> {
  /**
   * Run before any other checks.
   * Return true to allow, false to deny, null to continue.
   */
  before(user: GateUser | null, ability: string): boolean | null {
    // Example: Admins can do anything
    // if (user?.role === 'admin') return true
    return null
  }

  /**
   * Determine if the user can view any ${modelName.toLowerCase()}s.
   */
  viewAny(user: GateUser | null): boolean {
    return true
  }

  /**
   * Determine if the user can view the ${modelName.toLowerCase()}.
   */
  view(user: GateUser | null, model: ${modelName}): boolean {
    return true
  }

  /**
   * Determine if the user can create ${modelName.toLowerCase()}s.
   */
  create(user: GateUser | null): boolean {
    return user !== null
  }

  /**
   * Determine if the user can update the ${modelName.toLowerCase()}.
   */
  update(user: GateUser | null, model: ${modelName}): boolean {
    return user?.id === model.user_id
  }

  /**
   * Determine if the user can delete the ${modelName.toLowerCase()}.
   */
  delete(user: GateUser | null, model: ${modelName}): boolean {
    return user?.id === model.user_id
  }

  /**
   * Determine if the user can restore the ${modelName.toLowerCase()}.
   */
  restore(user: GateUser | null, model: ${modelName}): boolean {
    return user?.id === model.user_id
  }

  /**
   * Determine if the user can permanently delete the ${modelName.toLowerCase()}.
   */
  forceDelete(user: GateUser | null, model: ${modelName}): boolean {
    return user?.id === model.user_id
  }
}
`
}

/**
 * Insert a policy entry into a Gates.ts file (pure helper, testable without disk).
 * Supports both modern `defineGates({ ..., policies: { ... } })` and legacy
 * `export const policies = { ... }` shapes.
 */
export function registerPolicyInGatesContent(
  content: string,
  modelName: string,
  policyName: string,
): { updated: string, status: 'added' | 'exists' | 'unmatched' } {
  const alreadyRegistered = (body: string): boolean => {
    const escaped = modelName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const keyRegex = new RegExp(`(^|\\n)\\s*(?:['"]${escaped}['"]|${escaped})\\s*:`)
    return keyRegex.test(body)
  }

  // 1) Modern `defineGates({ ..., policies: { ... } })` shape
  const defineGatesPoliciesRegex = /(policies\s*:\s*\{)([^}]*)(\})/
  if (content.includes('defineGates') && defineGatesPoliciesRegex.test(content)) {
    const match = content.match(defineGatesPoliciesRegex)
    const existingBody = match?.[2] ?? ''
    if (alreadyRegistered(existingBody))
      return { updated: content, status: 'exists' }

    const entry = `    '${modelName}': '${policyName}',\n`
    const trimmedBody = existingBody.trimEnd()
    const nextBody = trimmedBody ? `${trimmedBody}\n${entry}  ` : `\n${entry}  `
    const updated = content.replace(defineGatesPoliciesRegex, `$1${nextBody}$3`)
    return { updated, status: 'added' }
  }

  // 2) Legacy `export const policies ... = { ... }` shape
  const legacyRegex = /(export const policies[^{]*\{)([^}]*)(\})/
  if (legacyRegex.test(content)) {
    const match = content.match(legacyRegex)
    const existingBody = match?.[2] ?? ''
    if (alreadyRegistered(existingBody))
      return { updated: content, status: 'exists' }

    const entry = `  '${modelName}': '${policyName}',\n`
    const nextBody = `${existingBody.trimEnd()}\n${entry}`
    const updated = content.replace(legacyRegex, `$1${nextBody}$3`)
    return { updated, status: 'added' }
  }

  return { updated: content, status: 'unmatched' }
}

/**
 * Register the policy in app/Gates.ts
 */
async function registerPolicy(modelName: string, policyName: string): Promise<void> {
  const gatesPath = p.appPath('Gates.ts')

  try {
    const content = await get(gatesPath)
    const result = registerPolicyInGatesContent(content, modelName, policyName)

    if (result.status === 'exists') {
      log.info(`Policy for '${modelName}' already registered in Gates.ts`)
      return
    }

    if (result.status === 'added') {
      await writeFile(gatesPath, result.updated)
      log.success(`Registered policy '${policyName}' for '${modelName}' in Gates.ts`)
      return
    }

    log.warn(`Policy '${policyName}' is not registered: app/Gates.ts has no \`policies\` list to add it to.`)
    log.info(`Add \`policies: { '${modelName}': '${policyName}' }\` to the gates in app/Gates.ts.`)
  }
  catch (error) {
    log.warn(`Could not register policy in Gates.ts: ${(error as Error).message}`)
    log.info('You may need to manually add it to app/Gates.ts')
  }
}
