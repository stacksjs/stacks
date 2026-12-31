/**
 * Bun plugin entry point for automatic .env loading
 * This file can be imported in bunfig.toml preload or used programmatically
 */

import { autoLoadEnv } from './src/plugin'

// Auto-load .env files when this module is imported
const result = autoLoadEnv({ quiet: false })

// Per-key decryption errors are already summarized once per file by
// `[env] warning: skipped N encrypted value(s)` inside `autoLoadEnv`.
// Only dump the full per-key array when non-decryption errors occur or
// explicit verbose env debugging is requested.
const nonDecryptionErrors = result.errors.filter(err => !err.startsWith('Failed to decrypt '))

if (nonDecryptionErrors.length > 0) {
  console.error('[env-plugin] Errors:', nonDecryptionErrors)
}
else if (result.errors.length > 0 && process.env.STACKS_ENV_VERBOSE === '1') {
  console.error('[env-plugin] Errors:', result.errors)
}

// Export for programmatic usage
export { autoLoadEnv, envPlugin, loadEnv } from './src/plugin'
export * from './src/crypto'
export * from './src/parser'
export * from './src/cli'
