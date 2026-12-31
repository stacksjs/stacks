/**
 * Lightweight runtime validation for `~/config/*.ts` so a typo in user
 * config (e.g. `ports: { api: '8000' }` as a string, or
 * `database: { default: 'mysq' }`) surfaces with a readable error at boot
 * instead of trickling into a confusing runtime failure later.
 *
 * Implementation note: we deliberately do NOT depend on
 * `@stacksjs/validation` here — that package imports `@stacksjs/config`
 * transitively, which would create the same static cycle the
 * `overridesReady` plumbing exists to avoid. The handful of checks we
 * need are easy enough to express by hand.
 */

import type { StacksConfig } from '@stacksjs/types/stacks'
import { capabilityDrivers, findCapability, type CapabilityCategory } from './capabilities'
import { isCiphertext } from './plain-env'

export interface ConfigValidationIssue {
  path: string
  message: string
}

// eslint-disable-next-line pickier/no-unused-vars
type Check = (value: unknown, path: string) => ConfigValidationIssue[]

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function checkInteger(min: number, max: number): Check {
  return (value, path) => {
    if (value == null) return []
    // Env-var-sourced values arrive as strings ("3000") because process.env
    // is typed as Record<string, string>. Be lenient: a string that parses
    // to an integer counts as an integer for the purpose of this check.
    // The actual coercion happens at the consumer site (Bun.serve etc.
    // both accept string and number).
    let num: number | null = null

    if (typeof value === 'number' && Number.isInteger(value)) {
      num = value
    }
    else if (typeof value === 'string' && /^-?\d+$/.test(value)) {
      num = Number.parseInt(value, 10)
    }

    if (num === null) {
      return [{ path, message: `expected integer, got ${typeof value} (${JSON.stringify(value)})` }]
    }

    if (num < min || num > max) {
      return [{ path, message: `expected integer in [${min}, ${max}], got ${num}` }]
    }

    return []
  }
}

function checkOneOf(values: readonly string[]): Check {
  return (value, path) => {
    if (value == null) return []

    if (typeof value !== 'string' || !values.includes(value)) {
      return [{ path, message: `expected one of [${values.join(', ')}], got ${JSON.stringify(value)}` }]
    }

    return []
  }
}

function checkCapability(category: CapabilityCategory): Check {
  return (value, path) => {
    if (value == null) return []

    const drivers = capabilityDrivers(category)
    if (typeof value !== 'string')
      return [{ path, message: `expected ${category} driver name, got ${typeof value}` }]

    const capability = findCapability(category, value)
    if (!capability)
      return [{ path, message: `unknown ${category} driver ${JSON.stringify(value)}; known drivers: [${drivers.map(driver => driver.name).join(', ')}]` }]
    if (capability.status === 'unsupported')
      return [{ path, message: `${category} driver ${JSON.stringify(value)} is unsupported: ${capability.limitations.join(' ')}` }]

    return []
  }
}

function checkString(): Check {
  return (value, path) => {
    if (value == null) return []

    return typeof value === 'string'
      ? []
      : [{ path, message: `expected string, got ${typeof value}` }]
  }
}

function checkBoolean(): Check {
  return (value, path) => {
    if (value == null) return []

    return typeof value === 'boolean'
      ? []
      : [{ path, message: `expected boolean, got ${typeof value}` }]
  }
}

/**
 * Any name, because a project declares its own environments in
 * config/cloud.ts (`qa`, `preview`) and `APP_ENV` carries that name. What is
 * caught is a value that cannot be one, such as a sentence or a path.
 */
function checkEnvironmentName(): Check {
  return (value, path) => {
    if (value == null) return []

    return typeof value === 'string' && /^[a-z][\w-]*$/i.test(value.trim())
      ? []
      : [{ path, message: `expected an environment name such as local, staging or production, got ${JSON.stringify(value)}` }]
  }
}

interface SchemaSection {
  /** Each entry: dot-path under the section, plus the check to apply. */
  rules: Record<string, Check>
}

const PORT_CHECK = checkInteger(1, 65535)

/**
 * Section-by-section schema. Only the fields we want to lock down are
 * listed — anything else is allowed through unchanged. This keeps the
 * surface low-maintenance: when a new config field shows up that the
 * framework doesn't care about strictly, no schema update is needed.
 */
const SCHEMA: Partial<Record<keyof StacksConfig, SchemaSection>> = {
  app: {
    rules: {
      'name': checkString(),
      'env': checkEnvironmentName(),
      'debug': checkBoolean(),
      'url': checkString(),
    },
  },
  ports: {
    rules: {
      'frontend': PORT_CHECK,
      'backend': PORT_CHECK,
      'library': PORT_CHECK,
      'email': PORT_CHECK,
      'inspect': PORT_CHECK,
      'database': PORT_CHECK,
      // The API entry supports an OS-assigned listener and announces its
      // actual address over IPC. Keep the other services on fixed ports.
      'api': checkInteger(0, 65535),
      'admin': PORT_CHECK,
      'docs': PORT_CHECK,
      'systemTray': PORT_CHECK,
      'desktop': PORT_CHECK,
    },
  },
  database: {
    rules: {
      'default': checkCapability('database'),
    },
  },
  cache: {
    rules: {
      'driver': checkCapability('cache'),
    },
  },
  debugbar: {
    rules: {
      // The two switches a typo would silently change. Rules address one
      // level, and the nested limits are clamped by the package itself.
      'enabled': checkBoolean(),
      'allowRemote': checkBoolean(),
    },
  },
  featureFlags: {
    rules: {
      'default': checkOneOf(['memory', 'database']),
      'missing': checkOneOf(['false', 'throw']),
    },
  },
  malware: {
    rules: {
      'driver': checkOneOf(['auto', 'guardian', 'clamd', 'eicar', 'none']),
    },
  },
  compliance: {
    rules: {
      // `false` is a value here, not an absence, so checkOneOf (strings only) does not fit.
      'profile': (value, path) => value == null || value === false || value === 'soc2' || value === 'hipaa' || value === 'gdpr'
        ? []
        : [{ path, message: `expected false, 'soc2', 'hipaa' or 'gdpr', got ${JSON.stringify(value)}` }],
    },
  },
  queue: {
    rules: {
      'default': checkCapability('queue'),
    },
  },
  logging: {
    rules: {
      'level': checkOneOf(['trace', 'debug', 'info', 'warn', 'error', 'fatal']),
    },
  },
  email: {
    rules: {
      // Every driver Mail.registerDefaultDrivers() ships, including the
      // tests-only in-memory 'capture' driver — its own docblock tells
      // tests to set `config.email.default = 'capture'`, which this list
      // used to reject (and a failed validation degrades unrelated boot
      // consumers like the ORM search hook).
      'default': checkCapability('mail'),
    },
  },
}

/**
 * Validate a config snapshot. Returns the list of issues — caller decides
 * whether to throw, log, or just print a summary. Returns an empty array
 * when everything checks out.
 */
export function validateConfig(config: Partial<StacksConfig>): ConfigValidationIssue[] {
  const issues: ConfigValidationIssue[] = []

  for (const [section, schema] of Object.entries(SCHEMA) as Array<[keyof StacksConfig, SchemaSection]>) {
    const sectionValue = (config as Record<string, unknown>)[section]
    if (sectionValue == null) continue

    if (!isPlainObject(sectionValue)) {
      issues.push({ path: section, message: `expected object, got ${typeof sectionValue}` })
      continue
    }

    for (const [field, check] of Object.entries(schema.rules)) {
      const v = sectionValue[field]
      const path = `${section}.${field}`
      // A value that is still ciphertext reached config unread, and no rule
      // here can say anything true about it: the schema would report a
      // 300-character base64 blob as a bad port or an unknown driver, which
      // is how the real cause (a private key the process never found) gets
      // read as a broken config. `plain-env.ts` keeps this package's own
      // reads from producing one; a user config file reading `process.env`
      // directly, rather than the `env` proxy that decrypts, still can.
      // Still an issue, because the value is unusable either way, but named
      // for what it is (stacksjs/stacks#2903).
      if (isCiphertext(v)) {
        issues.push({ path, message: 'value is still encrypted; no usable private key opened it, so config read the ciphertext. Set the matching DOTENV_PRIVATE_KEY_<ENV> or ship .env.keys, and read it through `env` from @stacksjs/env rather than process.env' })
        continue
      }

      issues.push(...check(v, path))
    }
  }

  return issues
}

/**
 * Convenience: validate and pretty-print to stderr. Returns true when
 * the config is clean. Used by the boot path so users see issues
 * immediately on startup rather than digging into a stack trace later.
 */
export function reportConfigIssues(config: Partial<StacksConfig>): boolean {
  const issues = validateConfig(config)
  if (issues.length === 0) return true
  // eslint-disable-next-line no-console
  console.warn('[config] Configuration issues detected:')

  for (const issue of issues) {
    // eslint-disable-next-line no-console
    console.warn(`  • ${issue.path}: ${issue.message}`)
  }

  return false
}
