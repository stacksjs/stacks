/**
 * Configuration for `buddy-bot` (`config/buddy-bot.ts`).
 *
 * Defined in `@stacksjs/types` so Stacks applications and scaffolded projects
 * typecheck `config/buddy-bot.ts` without installing `@buddysh/buddy` into
 * `node_modules` (whose binaries collide with Stacks' own `buddy`/`stacks`
 * executables under hoisted installs; CI runs it via `bunx @buddysh/buddy`).
 */
export interface BuddyBotConfig {
  repository?: {
    provider?: 'github' | 'gitlab' | 'bitbucket' | (string & {})
    owner?: string
    name?: string
    token?: string
    baseBranch?: string
    [key: string]: unknown
  }
  dashboard?: {
    enabled?: boolean
    title?: string
    issueNumber?: number
    pin?: boolean
    labels?: string[]
    [key: string]: unknown
  }
  workflows?: {
    enabled?: boolean
    outputDir?: string
    templates?: {
      daily?: boolean
      weekly?: boolean
      monthly?: boolean
      [key: string]: unknown
    }
    custom?: unknown[]
    [key: string]: unknown
  }
  packages?: {
    strategy?: 'all' | 'major' | 'minor' | 'patch' | (string & {})
    ignore?: string[]
    ignorePaths?: string[]
    respectLatest?: boolean
    pin?: boolean
    groups?: unknown[]
    [key: string]: unknown
  }
  pullRequests?: Record<string, unknown>
  verbose?: boolean
  [key: string]: unknown
}
